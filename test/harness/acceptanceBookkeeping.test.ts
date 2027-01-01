import { describe, expect, it } from "vitest";
import { HarnessLoop } from "../../src/harness/core/loop";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { commandServesAcceptance } from "../../src/harness/core/taskLedger";
import { resolveBehaviorProfile } from "../../src/harness/behaviors";
import { buildHarnessContextProjection, buildMemoryNote, factsNote } from "../../src/context/adapters/harnessProjection";
import { project } from "../../src/harness/core/projections";
import type { ModelPort, ToolCall, ToolPort, ToolResult, ToolSpec } from "../../src/harness/core/contracts";
import type { SessionEvent } from "../../src/harness/core/contracts";

/* Regression for qwen 2m-r1: t1's acceptance would have passed at the model's green
 * compile, but only a model task_update could trigger the verifier; verify-starvation then
 * refused 20+ identical edits — chasing a compile error that stale symbol facts still
 * described — until the run paused with no progress. */

const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const acting = (...calls: ToolCall[]) => ({ text: "", calls });
const finish = () => ({ text: "done", calls: [] as ToolCall[] });

function scripted(script: Array<{ text: string; calls: ToolCall[] }>): ModelPort {
	return {
		async complete() {
			const next = script.shift() ?? finish();
			return { text: next.text, toolCalls: next.calls, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
		},
	};
}

const tools = (handler: (name: string, input: unknown) => ToolResult): ToolPort => ({
	specs: () => ["run_command", "write_file", "edit_file"].map((name) => ({ name, description: "", inputSchema: {} }) as ToolSpec),
	execute: async (name, input) => handler(name, input),
});

const ACCEPTANCE = "! grep -q 'new XSSFWorkbook' src/main/java/com/x/ExcelReader.java && mvn compile";

const plan = (steps: unknown[], extra: unknown[] = []) =>
	call("plan", "task_replace", {
		tasks: [{ id: "t1", title: "Streaming reader", acceptance: { kind: "command", command: ACCEPTANCE }, steps }, ...extra],
	});

const run = async (script: Array<{ text: string; calls: ToolCall[] }>, verdict: () => { ok: boolean; detail: string }, extra: Record<string, unknown> = {}) => {
	const log = new MemoryEventLog(() => 1);
	let checks = 0;
	const verifier = { check: async () => { checks++; return verdict(); } };
	const loop = new HarnessLoop({
		runId: "r1",
		log,
		model: scripted(script),
		tools: tools(() => ({ ok: true, output: "BUILD SUCCESS" })),
		writable: true,
		workspaceRoot: "/ws",
		verifier,
		...extra,
	} as never);
	await loop.run("make ExcelReader stream").catch(() => undefined);
	return { events: await log.read(), checks: () => checks };
};

describe("commandServesAcceptance", () => {
	it("matches the verification segment with wrappers and redirects", () => {
		expect(commandServesAcceptance(ACCEPTANCE, "cd /tmp/ws && mvn compile 2>&1")).toBe(true);
		expect(commandServesAcceptance("mvn test", "mvn -q clean test")).toBe(true);
	});
	it("never lets a weaker command serve a stronger acceptance", () => {
		expect(commandServesAcceptance("mvn test", "mvn compile")).toBe(false);
		expect(commandServesAcceptance(ACCEPTANCE, "grep -q 'new XSSFWorkbook' src/x.java")).toBe(false);
	});
	it("an acceptance with no verification segment is never served", () => {
		expect(commandServesAcceptance("! grep -q foo src/x.java", "mvn compile")).toBe(false);
	});
});

describe("harness-run acceptance (bookkeeping is facts)", () => {
	const steps = [
		{ id: "s1", text: "Rewrite `ExcelReader.java` with the event API", signal: { tool: "write_file", path: "src/main/java/com/x/ExcelReader.java" } },
		{ id: "s2", text: "Run `mvn compile`", signal: { tool: "run_command", path: "mvn compile" } },
	];

	it("a model-run green compile that serves the acceptance runs the verifier and closes the task", async () => {
		const { events, checks } = await run(
			[
				acting(plan(steps)),
				acting(call("w", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "class ExcelReader {}" })),
				acting(call("c", "run_command", { command: "cd /ws && mvn compile 2>&1" })),
				finish(),
			],
			() => ({ ok: true, detail: "exit 0" }),
		);
		expect(checks()).toBeGreaterThanOrEqual(1);
		const verdicts = events.filter((e): e is Extract<SessionEvent, { type: "verifier.result" }> => e.type === "verifier.result" && e.taskId === "t1");
		expect(verdicts[0]?.ok).toBe(true);
		const close = events.find((e) => e.type === "task.updated" && (e as { id?: string }).id === "t1" && (e as { to?: string }).to === "done");
		expect((close as { reason?: string } | undefined)?.reason).toBe("harness: acceptance check passed");
		// The close comes after the step that same compile proved — never a note claiming s2 still open.
		const notes = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "acceptance.harness-check").map((e) => (e as { text: string }).text);
		expect(notes.some((t) => /PASSED, and closed t1/.test(t))).toBe(true);
		expect(notes.some((t) => /Still open/.test(t))).toBe(false);
	});

	it("a passing check with open steps reports them instead of closing", async () => {
		const withOpen = [...steps, { id: "s3", text: "Add formula handling to `FormulaCells.java`", signal: { tool: "write_file", path: "src/main/java/com/x/FormulaCells.java" } }];
		const { events } = await run(
			[
				acting(plan(withOpen)),
				acting(call("w", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "class ExcelReader {}" })),
				acting(call("c", "run_command", { command: "mvn compile" })),
				finish(),
			],
			() => ({ ok: true, detail: "exit 0" }),
		);
		const note = events.find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "acceptance.harness-check") as { text: string } | undefined;
		expect(note?.text).toMatch(/PASSED\. Still open in t1: s3/);
		expect(events.some((e) => e.type === "task.updated" && (e as { reason?: string }).reason === "harness: acceptance check passed")).toBe(false);
	});

	it("a passing check closes an open verification step, but not a step whose file was never written", async () => {
		const withVerify = [...steps, { id: "sv", text: "Ensure the tests pass", signal: { tool: "run_command" } }, { id: "s3", text: "Add formula handling to `FormulaCells.java`", signal: { tool: "write_file", path: "src/main/java/com/x/FormulaCells.java" } }];
		const { events } = await run(
			[
				acting(plan(withVerify)),
				acting(call("w", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "class ExcelReader {}" })),
				acting(call("c", "run_command", { command: "mvn compile" })),
				finish(),
			],
			() => ({ ok: true, detail: "exit 0" }),
		);
		// Mid-run: the passing check closes the verification step at once and leaves the file step alone.
		// (The stop-time close is a separate, later rule, so compare positions against the check's note.)
		const checkAt = events.findIndex((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "acceptance.harness-check");
		const doneAt = (id: string) => events.findIndex((e) => e.type === "step.updated" && (e as { stepId?: string; to?: string }).stepId === id && (e as { to?: string }).to === "done");
		expect(doneAt("sv")).toBeGreaterThan(-1);
		expect(doneAt("sv")).toBeLessThan(checkAt);
		expect(doneAt("s3") === -1 || doneAt("s3") > checkAt).toBe(true);
	});

	it("a failing check is reported with its output and leaves the task open", async () => {
		const { events } = await run(
			[
				acting(plan(steps)),
				acting(call("w", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "new XSSFWorkbook(x)" })),
				acting(call("c", "run_command", { command: "mvn compile" })),
				finish(),
			],
			() => ({ ok: false, detail: "exit 1: grep matched new XSSFWorkbook" }),
		);
		const note = events.find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "acceptance.harness-check") as { text: string } | undefined;
		expect(note?.text).toMatch(/FAILED; its output is in the check result above/);
		expect(events.some((e) => e.type === "verifier.result" && (e as { detail?: string }).detail === "exit 1: grep matched new XSSFWorkbook")).toBe(true);
		expect(events.some((e) => e.type === "task.updated" && (e as { id?: string }).id === "t1" && (e as { to?: string }).to === "done")).toBe(false);
	});

	it("a failing Maven check stands in the request once, whole, without Maven's progress lines", async () => {
		const detail = ["failed: mvn compile", ...Array.from({ length: 40 }, (_, i) => `[INFO] Downloading from central: https://repo/a/${i}.jar`), "[ERROR] /ws/src/main/java/com/x/ExcelReader.java:[12,5] cannot find symbol"].join("\n");
		const { events } = await run(
			[acting(plan(steps)), acting(call("w", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "x" })), acting(call("c", "run_command", { command: "mvn compile" })), finish()],
			() => ({ ok: false, detail }),
		);
		const note = events.find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "acceptance.harness-check") as { text: string } | undefined;
		expect(note?.text).not.toContain("cannot find symbol");
		const sent = buildHarnessContextProjection(project(events), [], "").messages.filter((m) => m.kind === "system" && m.text.startsWith("Acceptance check for t1")) as { text: string }[];
		expect(sent.at(-1)!.text).toMatch(/ExcelReader\.java:\[12,5\] cannot find symbol/);
		expect(sent.at(-1)!.text).not.toMatch(/Downloading/);
	});

	it("does not run before any mutation (baseline compile proves nothing about the work)", async () => {
		const { checks } = await run([acting(plan(steps)), acting(call("c", "run_command", { command: "mvn compile" })), finish()], () => ({ ok: true, detail: "exit 0" }));
		// Only the finish-time path may run it; the model-pass path must not have.
		expect(checks()).toBeLessThanOrEqual(1);
	});

	it("an unrelated command does not serve a stronger acceptance", async () => {
		const strongerPlan = call("plan", "task_replace", {
			tasks: [{ id: "t1", title: "Tests", acceptance: { kind: "command", command: "mvn test" }, steps: [steps[0], { id: "s2", text: "Write `ReaderTest.java`", signal: { tool: "write_file", path: "src/test/java/com/x/ReaderTest.java" } }] }],
		});
		const { events } = await run(
			[acting(strongerPlan), acting(call("w", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "x" })), acting(call("c", "run_command", { command: "mvn compile" })), finish()],
			() => ({ ok: true, detail: "exit 0" }),
		);
		// The unrelated `mvn compile` must not trigger the check; the stop does (eager acceptance).
		const noteAt = events.findIndex((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "acceptance.harness-check");
		const unrelatedAt = events.findIndex((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "c");
		expect(unrelatedAt).toBeGreaterThanOrEqual(0);
		expect(noteAt).toBeGreaterThan(unrelatedAt);
	});

	it("a compound acceptance is proven by separate segment runs (csv-solar-r3)", async () => {
		// t2's `mvn compile && mvn test` was never served by one command — the model
		// ran each segment separately, all green, and the task still stranded open.
		const compoundPlan = call("plan", "task_replace", {
			tasks: [{
				id: "t1", title: "CSV support",
				acceptance: { kind: "command", command: "mvn compile && mvn test" },
				steps: [
					{ id: "s1", text: "Write `CSVReader.java`", signal: { tool: "write_file", path: "src/main/java/com/x/CSVReader.java" } },
					{ id: "s2", text: "Verify the build", signal: { tool: "run_command" } },
				],
			}],
		});
		const { events } = await run(
			[
				acting(compoundPlan),
				acting(call("w", "write_file", { path: "src/main/java/com/x/CSVReader.java", content: "class CSVReader {}" })),
				acting(call("c1", "run_command", { command: "cd /ws && mvn compile" })),
				acting(call("c2", "run_command", { command: "cd /ws && mvn test" })),
				finish(),
			],
			() => ({ ok: true, detail: "exit 0" }),
		);
		const close = events.find((e) => e.type === "task.updated" && (e as { id?: string }).id === "t1" && (e as { to?: string }).to === "done");
		expect((close as { reason?: string } | undefined)?.reason).toBe("harness: acceptance check passed");
	});

	it("a repeated passing verification notes instead of pausing (csv-solar-r3)", async () => {
		// The task stays open until `mvn test` lands, so the repeated green
		// `mvn compile` runs while work remains — the r3 shape.
		const openPlan = call("plan", "task_replace", {
			tasks: [{
				id: "t1", title: "CSV support",
				acceptance: { kind: "command", command: "mvn test" },
				steps: [
					{ id: "s1", text: "Write `CSVReader.java`", signal: { tool: "write_file", path: "src/main/java/com/x/CSVReader.java" } },
					{ id: "s2", text: "Run `mvn test`", signal: { tool: "run_command", path: "mvn test" } },
				],
			}],
		});
		const { events } = await run(
			[
				acting(openPlan),
				acting(call("w", "write_file", { path: "src/main/java/com/x/CSVReader.java", content: "class CSVReader {}" })),
				acting(call("c1", "run_command", { command: "mvn compile" })),
				acting(call("c2", "run_command", { command: "mvn compile" })),
				acting(call("c3", "run_command", { command: "mvn test" })),
				finish(),
			],
			() => ({ ok: true, detail: "exit 0" }),
			// Forcing is an autonomy-tier control — off by default in unit tests.
			{ behavior: resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l0-supervised", autonomySource: "run" }) },
		);
		expect(events.some((e) => e.type === "run.status" && (e as { status?: string }).status === "paused")).toBe(false);
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "force.repeat-pass")).toBe(true);
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "force.loop-pause")).toBe(false);
	});
});

describe("verify-starvation escape", () => {
	it("after two ignored starvation refusals the harness runs the acceptance check itself", async () => {
		const log = new MemoryEventLog(() => 1);
		let checks = 0;
		const steps = [{ id: "s1", text: "Rewrite `ExcelReader.java`", signal: { tool: "write_file", path: "src/main/java/com/x/ExcelReader.java" } }];
		const edit = (id: string, n: number) => call(id, "edit_file", { path: "src/main/java/com/x/ExcelReader.java", edits: [{ old_text: `a${n}`, new_text: `b${n}` }] });
		const loop = new HarnessLoop({
			runId: "r1",
			log,
			model: scripted([
				acting(plan(steps)),
				acting(call("w", "write_file", { path: "src/main/java/com/x/ExcelReader.java", content: "class ExcelReader {}" })),
				acting(edit("e1", 1)),
				acting(edit("e2", 2)),
				finish(),
			]),
			// The refusal text exactly as the steering rule emits it reaches finish() the same way.
			tools: tools((name) => (name === "edit_file" ? { ok: false, output: "Refused by implementation.verify-starvation: 30 changes have run while t1 still has no acceptance verdict." } : { ok: true, output: "ok" })),
			writable: true,
			workspaceRoot: "/ws",
			verifier: { check: async () => { checks++; return { ok: false, detail: "exit 1: [ERROR] Foo.java:[3,1] cannot find symbol" }; } },
		} as never);
		await loop.run("make ExcelReader stream").catch(() => undefined);
		const events = await log.read();
		const harnessCheck = events.findIndex((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "acceptance.harness-check");
		const secondRefusal = events.findIndex((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "e2");
		expect(checks).toBeGreaterThanOrEqual(1);
		expect(harnessCheck).toBeGreaterThan(secondRefusal);
		expect((events[harnessCheck] as { text: string }).text).toMatch(/FAILED; its output is in the check result above/);
	});
});

describe("projection: stale facts and build memory", () => {
	const state = (messages: unknown[]) => ({ messages, ledger: { order: [], tasks: {}, verified: [] } }) as never;

	it("drops failure-scoped symbol facts once a later verification passed, keeps classpath facts", () => {
		const msgs = [
			{ kind: "system", rule: "classpath.facts", text: "org.apache.poi.xssf.eventusermodel.XSSFReader", seq: 10 },
			{ kind: "system", rule: "implementation.symbol-facts", text: "getSharedStrings does not exist there", seq: 12 },
		];
		expect(factsNote(state(msgs), 20)).not.toMatch(/getSharedStrings/);
		expect(factsNote(state(msgs), 20)).toMatch(/XSSFReader/);
		expect(factsNote(state(msgs), 11)).toMatch(/getSharedStrings/);
	});

	it("build memory quotes the compiler error, not the tool's exit banner", () => {
		const output = [
			"tool error: exit 1",
			"[harness: removed 2 IDE-compiled class file(s) with baked-in compile errors before building]",
			"[ERROR] /private/var/ws/src/main/java/com/x/ThreadEstimator.java:[26,29] unreported exception java.lang.Exception; must be caught or declared to be thrown",
		].join("\n");
		const msgs = [
			{ kind: "tool", name: "run_command", callId: "a", ok: false, output, seq: 5 },
			// A later run that fails differently keeps the first error unresolved (a later pass would resolve it).
			{ kind: "tool", name: "run_command", callId: "b", ok: false, output: "[ERROR] /private/var/ws/src/main/java/com/x/Other.java:[3,1] cannot find symbol", seq: 9 },
		];
		const note = buildMemoryNote(state(msgs), new Map([["a", { command: "mvn compile" }], ["b", { command: "mvn compile" }]]));
		expect(note).toMatch(/ThreadEstimator\.java:\[26,29\] unreported exception/);
		expect(note).not.toMatch(/error: exit 1/);
	});
});

describe("verification re-runs with no change", () => {
	it("an identical check with no edit since its last run runs, and says the result is the same", async () => {
		const executed: string[] = [];
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r1",
			log,
			model: scripted([
				acting(call("w1", "write_file", { path: "src/A.java", content: "class A {}" })),
				acting(call("c1", "run_command", { command: "mvn compile" })),
				acting(call("c2", "run_command", { command: "mvn compile" })),
				acting(call("w2", "write_file", { path: "src/A.java", content: "class A { int x; }" })),
				acting(call("c3", "run_command", { command: "mvn compile" })),
				finish(),
			]),
			tools: tools((name, input) => {
				if (name === "run_command") executed.push(String((input as { command: string }).command));
				return { ok: true, output: "BUILD SUCCESS" };
			}),
			writable: true,
			workspaceRoot: "/ws",
		} as never);
		await loop.run("add A").catch(() => undefined);
		expect(executed).toEqual(["mvn compile", "mvn compile", "mvn compile"]);
		const events = await log.read();
		const held = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "c2") as { output?: string } | undefined;
		expect(held?.output).toContain("It ran again, with the same result as before");
		const after = events.find((e) => e.type === "tool.finished" && e.callId === "c3") as { output?: string } | undefined;
		expect(after?.output).not.toContain("same result as before");
	});
});
