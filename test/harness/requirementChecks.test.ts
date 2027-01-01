/** Requirement-keyed completion (PLAN-026 phase 2). Measured nemotron adv-v6-r1: both tasks closed on
 *  `mvn -q test` and the run completed while the malformed row printed as `0 B` with nothing on stderr; 4 of 5
 *  completed csv-advanced runs did not do the work. A requirement is met by the checks of the tasks that cover
 *  it, after the latest source edit, and a stop is refused while one is not. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CompletionCheck, ModelPort, ModelResponse, SessionEvent, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { hasTest, judgeCheck, judgeRequirement, runCheckOutcome, type CheckContext } from "../../src/harness/tools/completionChecks";
import { collapseGaps, describingTask, planGaps, provesNothingNew, repairPlan, splitPlan, type PlanTask } from "../../src/harness/planning/planChecks";
import { asksForTests, isTestWritingStep } from "../../src/harness/tools/requirementCheck";
import { taskBoard } from "../../src/context/adapters/harnessProjection";
import { initialState } from "../../src/harness/core/projections";

const ctx = (over: Partial<CheckContext> = {}): CheckContext => ({ runs: [], lastEditSeq: 5, readFile: () => undefined, runResult: () => undefined, ...over });
const PASS = { seq: 10, command: "mvn test", ok: true, output: "Tests run: 3, Failures: 0, Errors: 0\nBUILD SUCCESS" };

describe("judging completion checks", () => {
	it("a run check needs its exit and every expected piece of output, case and spacing ignored", () => {
		const check: Extract<CompletionCheck, { kind: "run" }> = { kind: "run", command: "java Main bad.csv", expect: ["bad.csv", "not-a-size"] };
		expect(runCheckOutcome(check, true, "Skipping BAD.CSV line 3:  Not-A-Size")).toEqual({ ok: true, reason: "output and exit as expected" });
		expect(runCheckOutcome(check, true, "[eta](u),eta,0 B").reason).toBe('output lacks "bad.csv", "not-a-size"');
		expect(runCheckOutcome({ ...check, exit: "nonzero", expect: ["no rows"] }, false, "no rows printed", 1).ok).toBe(true);
		expect(runCheckOutcome({ ...check, exit: "nonzero", expect: ["no rows"] }, true, "no rows printed").reason).toBe("it exited 0, expected a failure exit");
	});

	it("a test check needs the test in the file (comments do not count) and a test run after the latest edit", () => {
		const src = "class T {\n  // @Test void ghost() {}\n  @Test void skipsBadRow() { assertTrue(true); }\n}";
		expect(hasTest("src/test/T.java", src, "skipsBadRow")).toBe(true);
		expect(hasTest("src/test/T.java", src, "ghost")).toBe(false);
		const check: CompletionCheck = { kind: "test", file: "src/test/T.java", name: "T#skipsBadRow" };
		expect(judgeCheck({ id: "t1" }, 0, check, ctx()).reason).toBe("src/test/T.java does not exist yet");
		expect(judgeCheck({ id: "t1" }, 0, check, ctx({ readFile: () => src })).status).toBe("open");
		expect(judgeCheck({ id: "t1" }, 0, check, ctx({ readFile: () => src, runs: [PASS] })).status).toBe("met");
		const failing = { seq: 11, command: "mvn test", ok: false, output: "[ERROR] T.skipsBadRow:12 expected: <1> but was: <0>\nTests run: 3, Failures: 1, Errors: 0" };
		expect(judgeCheck({ id: "t1" }, 0, check, ctx({ readFile: () => src, runs: [PASS, failing] })).status).toBe("unmet");
	});

	it("a behavior requirement covered only by a build check is not shown; a build requirement is", () => {
		const tasks = [{ id: "t1", status: "done" as const, covers: ["r1", "r2"], checks: [{ kind: "build", command: "mvn test" }] satisfies CompletionCheck[] }];
		const behavior = judgeRequirement({ id: "r1", checks: [] }, tasks, ctx({ runs: [PASS] }));
		expect(behavior.status).toBe("open");
		expect(behavior.reason).toContain("a passing build does not show this behavior");
		expect(judgeRequirement({ id: "r2", checks: ["mvn test"] }, tasks, ctx({ runs: [PASS] })).status).toBe("met");
		expect(judgeRequirement({ id: "r3", checks: [] }, tasks, ctx()).reason).toBe("no task covers it with a check");
		expect(judgeRequirement({ id: "done", checks: [] }, tasks, ctx(), new Map([["r1", "open"], ["r2", "met"]])).reason).toBe("waits on r1");
	});

	it("stale tasks cover nothing; a run result older than the latest edit is not proof", () => {
		const check: CompletionCheck = { kind: "run", command: "java Main bad.csv", expect: ["bad"] };
		const stale = [{ id: "t1", status: "stale" as const, covers: ["r1"], checks: [check] }];
		expect(judgeRequirement({ id: "r1", checks: [] }, stale, ctx()).reason).toBe("no task covers it with a check");
		const live = [{ ...stale[0]!, status: "in_progress" as const }];
		const old = ctx({ runResult: () => ({ seq: 3, ok: true, detail: "" }) });
		expect(judgeRequirement({ id: "r1", checks: [] }, live, old).status).toBe("open");
		const fresh = ctx({ runResult: () => ({ seq: 8, ok: true, detail: "" }) });
		expect(judgeRequirement({ id: "r1", checks: [] }, live, fresh).status).toBe("met");
	});
});

const MAIN = "src/main/java/x/Main.java";
const TASK = `Add CSV input. Requirements:
1. A row whose size cannot be parsed is skipped, and a message naming the file and the bad value goes to stderr.
2. mvn -q compile succeeds and mvn test passes.`;
const RUN_CHECK = "java -cp target/classes x.Main bad.csv";

function run(script: ToolCall[][], programOutput: () => string, extra: Partial<ConstructorParameters<typeof HarnessLoop>[0]> = {}, closing = "Done: malformed rows are skipped and reported on stderr.") {
	const root = mkdtempSync(path.join(tmpdir(), "reqchecks-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	writeFileSync(path.join(root, MAIN), "class Main {}\n");
	const requests: string[] = [];
	const model: ModelPort = {
		async complete(req): Promise<ModelResponse> {
			requests.push(JSON.stringify(req));
			const calls = script.shift();
			return { text: calls ? "" : closing, toolCalls: calls ?? [], usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	const tools: ToolPort = {
		specs: () => ["write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })),
		execute: async (name, input): Promise<ToolResult> => {
			const i = input as { path?: string; content?: string; command?: string };
			if (name === "write_file") {
				writeFileSync(path.join(root, i.path!), i.content!);
				return { ok: true, output: `Wrote ${i.path}` };
			}
			return { ok: true, output: "Tests run: 2, Failures: 0, Errors: 0\n[INFO] BUILD SUCCESS" };
		},
	};
	const ran: string[] = [];
	const verifier = new CommandVerifier(async (command) => {
		ran.push(command);
		return command === RUN_CHECK ? { ok: true, output: programOutput() } : { ok: true, output: "Tests run: 2, Failures: 0, Errors: 0\n[INFO] BUILD SUCCESS" };
	});
	const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" });
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({ runId: "r", log, model, tools, verifier, workspaceRoot: root, writable: true, behavior: { ...defaultBehavior(), control }, ...extra });
	return { loop, log, ran, root, requests };
}

const plan = (tasks: unknown[]): ToolCall[] => [{ callId: "plan", name: "task_replace", input: { tasks } }];
const write = (id: string, content: string): ToolCall[] => [{ callId: id, name: "write_file", input: { path: MAIN, content } }];
const shell = (id: string, command: string): ToolCall[] => [{ callId: id, name: "run_command", input: { command } }];
const steps = [
	{ id: "s1", text: "Skip malformed rows in `Main.java`", signal: { tool: "write_file", path: MAIN } },
	{ id: "s2", text: "Run `mvn test`", signal: { tool: "run_command", path: "mvn test" } },
];
const notes = (events: SessionEvent[], rule: string) => events.filter((e) => e.type === "steer.note" && e.rule === rule).map((e) => (e.type === "steer.note" ? e.text : ""));
const lastStatus = (events: SessionEvent[]) => [...events].reverse().find((e) => e.type === "run.status");

describe("requirement-keyed completion in a run", () => {
	const uncovered = [{ id: "t1", title: "CSV input", acceptance: { kind: "none" }, steps }];

	it("a plan that shows no requirement is repaired with a task for it; the project's tests on code written for it show it", async () => {
		const { loop, log } = run([plan(uncovered), write("w1", "class Main { int a; }\n"), shell("c1", "mvn test")], () => "");
		await loop.run(TASK);
		const events = await log.read();
		expect(events.some((e) => e.type === "tool.finished" && e.callId === "plan" && e.ok)).toBe(true);
		expect(notes(events, "plan.checks")).toHaveLength(1);
		// Never retired as investigation, and closed as done, not as no longer needed.
		expect(events.some((e) => e.type === "task.updated" && e.id === "reqr1" && e.to === "stale")).toBe(false);
		expect(events.some((e) => e.type === "task.updated" && e.id === "reqr1" && e.to === "done")).toBe(true);
		expect(lastStatus(events)).toMatchObject({ status: "completed" });
	});

	it("a repaired plan's task holds the stop while no code was written", async () => {
		const { loop, log } = run([plan(uncovered)], () => "");
		await loop.run(TASK);
		const events = await log.read();
		expect(events.some((e) => e.type === "task.updated" && e.id === "reqr1" && e.to === "done")).toBe(false);
		expect(lastStatus(events)).not.toMatchObject({ status: "completed" });
	});

	it("covers and checks carry the plan: the harness runs the run check after the last edit and the run completes", async () => {
		const tasks = [{
			id: "t1", title: "CSV input", acceptance: { kind: "command", command: "mvn test" }, steps,
			covers: ["r1", "r2"],
			checks: [{ kind: "run", command: RUN_CHECK, expect: ["bad.csv", "not-a-size"] }, { kind: "build", command: "mvn test" }],
		}];
		const { loop, log, ran } = run([plan(tasks), write("w1", "class Main { int a; }\n"), shell("c1", "mvn test")], () => "Skipping bad.csv line 3: not-a-size");
		await loop.run(TASK);
		const events = await log.read();
		const created = events.find((e) => e.type === "task.created" && e.task.id === "t1");
		expect(created?.type === "task.created" && [created.task.covers, created.task.checks?.length]).toEqual([["r1", "r2"], 2]);
		expect(ran).toContain(RUN_CHECK);
		expect(events.find((e) => e.type === "check.result")).toMatchObject({ taskId: "t1", check: 0, ok: true });
		const status = (id: string) => [...events].reverse().find((e) => e.type === "requirement.status" && e.id === id);
		expect(status("r1")).toMatchObject({ status: "met" });
		expect(status("r2")).toMatchObject({ status: "met" });
		expect(notes(events, "finish.requirements-unmet")).toEqual([]);
		expect(lastStatus(events)).toMatchObject({ status: "completed" });
	});

	it("a run check whose output lacks what it should show keeps the task open and the stop refused", async () => {
		const tasks = [{
			id: "t1", title: "CSV input", acceptance: { kind: "command", command: "mvn test" }, steps,
			covers: ["r1", "r2"],
			checks: [{ kind: "run", command: RUN_CHECK, expect: ["bad.csv", "not-a-size"] }, { kind: "build", command: "mvn test" }],
		}];
		const { loop, log } = run([plan(tasks), write("w1", "class Main { int a; }\n"), shell("c1", "mvn test")], () => "[eta](u),eta,0 B");
		await loop.run(TASK);
		const events = await log.read();
		expect(events.some((e) => e.type === "task.updated" && e.id === "t1" && e.to === "done")).toBe(false);
		// The task covers r1 and r2; r1's run check failing does not fail r2, which is about the build.
		const status = (id: string) => [...events].reverse().find((e) => e.type === "requirement.status" && e.id === id);
		expect(status("r1")).toMatchObject({ status: "unmet" });
		expect(status("r2")).toMatchObject({ status: "met" });
		expect(notes(events, "acceptance.harness-check").some((t) => t.includes("t1 stays open") && t.includes('output lacks "bad.csv"; your plan also expected "not-a-size"'))).toBe(true);
		expect(lastStatus(events)?.type === "run.status" && lastStatus(events)).not.toMatchObject({ status: "completed" });
	});

	/** The plan's expected text is its own: the request says nothing about it. */
	const guessed = [{ id: "t1", title: "CSV input", acceptance: { kind: "none" }, steps, covers: ["r1", "r2"], checks: [{ kind: "run", command: RUN_CHECK, expect: ["Goodbye"] }, { kind: "build", command: "mvn test" }] }];
	const code = write("w1", "class Main { int a; }\n");

	it("a text only the plan expected is shown beside what was printed, as a comparison and not as a failure", async () => {
		const { loop, log, requests } = run([plan(guessed), code, shell("c1", "mvn test")], () => "skipped bad.csv: not-a-size");
		await loop.run(TASK);
		const events = await log.read();
		expect(events.find((e) => e.type === "check.result")).toMatchObject({ ok: false, guess: true });
		expect(events.some((e) => e.type === "requirement.status" && e.status === "unmet")).toBe(false);
		const asked = requests.find((r) => r.includes("Next: compare."))!;
		expect(asked).toContain("skipped bad.csv: not-a-size");
		expect(asked).toContain("either one may be wrong");
		for (const r of requests) expect(r).not.toMatch(/r1 is not met|r1 \[NOT MET\]|failed the same way/);
		// "Done" says nothing about the comparison: it is asked for, and without an answer the user decides.
		const note = notes(events, "finish.requirements-unmet")[0]!;
		expect(note).toMatch(/^You said the work is done, but what the program printed is not what your plan expected:\n- r1 /);
		expect(note).not.toContain("The work is not done");
		expect(requests.at(-1)).toContain('Next: check. You said the work is done, but your plan expected \\"Goodbye\\"');
		expect(lastStatus(events)).toMatchObject({ status: "paused" });
	});

	it("an answer that names the requirement is enough", async () => {
		const { loop, log } = run([plan(guessed), code, shell("c1", "mvn test")], () => "skipped bad.csv: not-a-size", {}, "r1 is right: the message names the file and the value.");
		await loop.run(TASK);
		const events = await log.read();
		expect(notes(events, "finish.requirements-unmet")).toEqual([]);
		expect(lastStatus(events)).toMatchObject({ status: "completed" });
	});

	it("the requirement list, with ids and status, is in front of the model from the first request", async () => {
		const { loop, log } = run([plan([{ id: "t1", title: "CSV input", acceptance: { kind: "none" }, steps }])], () => "");
		await loop.run(TASK);
		const events = await log.read();
		const first = JSON.stringify(events.find((e) => e.type === "model.request"));
		expect(first).toContain("r1 [open] A row whose size cannot be parsed");
		expect(first).toContain("r2 [open] mvn -q compile succeeds and mvn test passes.");
	});

	it("a run recorded without a requirements list gets one at resume, with no protected-file baseline", async () => {
		const first = run([plan([{ id: "t1", title: "CSV input", acceptance: { kind: "none" }, steps }])], () => "");
		await first.loop.run(`${TASK}\n3. Main.java stays unchanged.`);
		// The recording as an older build left it: no requirements events, and the run still "running".
		const recorded = (await first.log.read()).filter((e) => !e.type.startsWith("requirement") && !(e.type === "run.status" && e.status !== "running"));
		const log = new MemoryEventLog(() => 1);
		for (const { seq: _s, at: _a, ...e } of recorded) await log.append(e as never);
		const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" });
		const model: ModelPort = { async complete() { return { text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools: ToolPort = { specs: () => [], execute: async () => ({ ok: true, output: "" }) };
		const loop = new HarnessLoop({ runId: "r", log, model, tools, writable: true, behavior: { ...defaultBehavior(), control } });
		await loop.recover();
		await loop.resume();
		const set = (await log.read()).find((e) => e.type === "requirements.set");
		expect(set).toMatchObject({ keyed: true });
		expect(set?.type === "requirements.set" && set.requirements.map((r) => [r.id, r.protects.length])).toEqual([["r1", 0], ["r2", 0], ["r3", 0]]);
	});

	it("off (l2/l3, or no control) leaves completion to the board", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "reqchecks-off-"));
		mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
		const script = [plan([{ id: "t1", title: "CSV input", acceptance: { kind: "none" }, steps }]), write("w1", "class Main { int a; }\n"), shell("c1", "mvn test")];
		const model: ModelPort = { async complete() { const calls = script.shift(); return { text: calls ? "" : "done", toolCalls: calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools: ToolPort = {
			specs: () => ["write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })),
			execute: async (name, input) => {
				const i = input as { path?: string; content?: string };
				if (name === "write_file") writeFileSync(path.join(root, i.path!), i.content!);
				return { ok: true, output: "Tests run: 2, Failures: 0, Errors: 0\n[INFO] BUILD SUCCESS" };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l3-autonomous", autonomySource: "run" });
		await new HarnessLoop({ runId: "r", log, model, tools, workspaceRoot: root, writable: true, behavior: { ...defaultBehavior(), control } }).run(TASK);
		const events = await log.read();
		expect(notes(events, "finish.requirements-unmet")).toEqual([]);
		expect(events.find((e) => e.type === "requirements.set")).not.toMatchObject({ keyed: true });
	});
});

const REQS = [
	{ id: "r1", text: "A row whose size cannot be parsed is skipped, with a message on stderr.", checks: [], protects: [] },
	{ id: "r2", text: "mvn -q compile succeeds and mvn test passes.", checks: ["mvn -q compile", "mvn test"], protects: [] },
	{ id: "r3", text: "Add JUnit tests for the malformed-row skip.", checks: [], protects: [] },
	{ id: "done", text: "the build is green", checks: [], protects: [] },
];
const code: PlanTask = { id: "t1", title: "Skip bad rows", dependsOn: [], steps: [{ text: "Edit Main.java", signal: { tool: "edit_file", path: "src/main/java/x/Main.java" } }], covers: ["r1"], checks: [{ kind: "run", command: "java x.Main bad.csv", expect: ["not-a-size"] }] };
const tests: PlanTask = { id: "t2", title: "Tests", dependsOn: ["t1"], steps: [{ text: "Write MainTest.java", signal: { tool: "write_file", path: "src/test/java/x/MainTest.java" } }], covers: ["r3"], checks: [{ kind: "test", file: "src/test/java/x/MainTest.java", name: "skipsBadRow" }] };

describe("plan validation (PLAN-026 phase 3)", () => {
	it("a plan that covers every behavior requirement with a run or test check, tests after code, has no gaps", () => {
		expect(planGaps(REQS, [code, tests], () => false)).toEqual([]);
	});

	it("names each gap: uncovered, build-only, unknown id, missing test file, echo-only run check (tests need no code dependency, r36)", () => {
		const gaps = planGaps(REQS, [
			{ ...code, covers: ["r1", "r9"], checks: [{ kind: "build", command: "mvn test" }] },
			{ ...tests, dependsOn: [], covers: [], checks: [{ kind: "test", file: "src/test/java/x/OtherTest.java", name: "x" }, { kind: "run", command: "java x.Main bad.csv", expect: ["bad.csv"] }] },
		], () => false);
		expect(gaps).toEqual([
			"t1 covers r9, which is not one of the request's requirements (r1–r3).",
			'r1 "A row whose size cannot be parsed is skipped, with a message on stderr." — t1 covers it with no run or test check, and a passing build does not show it: add a run check (a command and the output it must show) or a test check (test file and test name).',
			'r3 "Add JUnit tests for the malformed-row skip." — no task covers it: add its id to covers of the task that delivers it, with a run or test check.',
			"t2's test check names src/test/java/x/OtherTest.java, which does not exist and no step writes it: name the test file a step creates, or add that step.",
			't2\'s run check `java x.Main bad.csv` expects only text that is already in its own command ("bad.csv"): expect what the program prints — a message, a value, a count.',
		]);
	});

	it("an existing test file is a valid target; build requirements and done need no covering task", () => {
		const other = { ...tests, checks: [{ kind: "test" as const, file: "src/test/java/x/OldTest.java", name: "x" }] };
		expect(planGaps(REQS, [code, other], (rel) => rel.endsWith("OldTest.java"))).toEqual([]);
	});

	const gapPlan = plan([{ id: "t1", title: "CSV input", acceptance: { kind: "none" }, steps }]);

	it("a plan with gaps is repaired on the first attempt: the harness adds the missing task, and nobody is asked", async () => {
		const answers: string[] = [];
		const { loop, log } = run([gapPlan], () => "", { answerQuestion: async (q) => (answers.push(q), "Proceed") });
		await loop.run(TASK);
		const events = await log.read();
		const results = events.filter((e) => e.type === "tool.finished" && e.name === "task_replace").map((e) => e.type === "tool.finished" && e.ok);
		expect(results).toEqual([true]);
		expect(answers).toEqual([]);
		const created = events.filter((e) => e.type === "task.created").map((e) => (e.type === "task.created" ? e.task : undefined)!);
		const added = created.filter((t) => t.id.startsWith("req"));
		expect(added.flatMap((t) => t.covers ?? []).sort()).toEqual(["r1", "r2"].slice(0, added.length));
		expect(added.length).toBeGreaterThan(0);
		const note = notes(events, "plan.checks")[0] ?? "";
		expect(note).toContain("The harness repaired the plan");
		expect(note).toContain("from the request's own text");
	});

	it("a covers id the request does not number is dropped by the harness, not refused", async () => {
		const tasks = [{ id: "t1", title: "CSV input", acceptance: { kind: "none" as const }, steps, covers: ["r1", "r9"], checks: [{ kind: "run" as const, command: RUN_CHECK, expect: ["not-a-size"] }] }];
		const { loop, log } = run([[{ callId: "plan", name: "task_replace", input: { tasks } }]], () => "");
		await loop.run(TASK);
		const events = await log.read();
		expect(events.find((e) => e.type === "tool.finished" && e.name === "task_replace")).toMatchObject({ ok: true });
		const created = events.find((e) => e.type === "task.created");
		// r9 is dropped; r2 ("mvn test passes") joins because the task's own step runs `mvn test`.
		expect(created?.type === "task.created" && created.task.covers).toEqual(["r1", "r2"]);
		expect(notes(events, "plan.checks")[0] ?? "").toContain("r9");
	});


	it("a requirement the model's own step describes joins that task's covers instead of a parallel task (nemotron v10-plan-r4)", () => {
		const reqs = [
			{ id: "r2", text: "A githuburl that appears again is dropped (keep the first occurrence) and the number of dropped duplicates is reported on stderr.", checks: [], protects: [] },
			{ id: "r3", text: "A row whose filesize cannot be parsed is skipped, and a message naming the file, the line number and the bad value goes to stderr.", checks: [], protects: [] },
			{ id: "r9", text: "Logs are rotated nightly to an archive bucket.", checks: [], protects: [] },
		];
		const t1: PlanTask = { id: "t1", title: "CSV input", dependsOn: [], covers: [], steps: [
			{ text: "Implement dedupe logic (keep first occurrence of githuburl, report duplicates to stderr)" },
			{ text: "Implement malformed filesize skip with file:line:value message to stderr" },
		] };
		const out = repairPlan(reqs, [t1]);
		expect(out.tasks[0]!.covers).toEqual(["r2", "r3"]);
		expect(out.uncovered.map((r) => r.id)).toEqual(["r9"]);
		expect(out.repairs.join("\n")).toContain("added r2 to t1's covers");
		expect(describingTask("Rows sorted by size", [t1])).toBeUndefined();
	});

	it("the board shows each task's covers, checks and acceptance", () => {
		const state = initialState();
		const task = { id: "t1", title: "CSV input", status: "in_progress" as const, dependsOn: [], evidence: [], acceptance: { kind: "command" as const, command: "mvn -q test" }, covers: ["r1", "r3"],
			checks: [{ kind: "run" as const, command: RUN_CHECK, expect: ["not-a-size"] }, { kind: "test" as const, file: "src/test/java/x/MainTest.java", name: "MainTest#skipsBad" }],
			steps: [{ id: "s1", text: "Skip malformed rows", status: "pending" as const, callIds: [] }] };
		state.ledger.tasks.t1 = task as never;
		state.ledger.order.push("t1");
		const board = taskBoard(state)!;
		expect(board).toContain("- t1 [in_progress] CSV input (covers r1, r3)");
		// The board shows the command without its classpath argument, so each check reads differently.
		expect(board).toContain(`checks: run \`java x.Main bad.csv\` expects "not-a-size"; test MainTest#skipsBad in src/test/java/x/MainTest.java · acceptance \`mvn -q test\``);
	});

	it("one task carrying many requirements is split into one task per requirement, with a tests task when no step writes tests (nemotron v10-plan-r6)", () => {
		const reqs = [
			{ id: "r1", text: "main accepts input paths as CLI arguments; .csv uses a CSV reader and .xlsx uses ExcelReader." },
			{ id: "r2", text: "A githuburl that appears again is dropped and the number of dropped duplicates is reported on stderr." },
			{ id: "r5", text: "--format=csv prints a header line githuburl,reponame,filesize and plain-byte sizes." },
			{ id: "r8", text: "Add JUnit tests for dedupe, sorting and the malformed-row skip." },
		];
		const t1: PlanTask = { id: "t1", title: "Do it all", dependsOn: [], covers: ["r1", "r2", "r5", "r8"], steps: [
			{ text: "Parse CLI args: input paths, choose the reader by extension (.csv CSV reader, .xlsx ExcelReader)" },
			{ text: "Implement dedupe logic: drop duplicate githuburl, report the dropped count on stderr" },
			{ text: "Implement --format=csv with a header line and plain-byte sizes" },
		] };
		const out = splitPlan(reqs, [t1], (b) => b, (x) => asksForTests(x) || isTestWritingStep(x), isTestWritingStep);
		expect(out.tasks.map((t) => [t.id, t.covers, t.dependsOn])).toEqual([["t1", ["r1"], []], ["t1_r2", ["r2"], ["t1"]], ["t1_r5", ["r5"], ["t1"]], ["t1_r8", ["r8"], []]]);
		expect(out.tasks[3]!.steps[0]!.text).toMatch(/^Write the tests: /);
		expect(out.repairs[0]).toContain("split it into one task per requirement");
	});

	it("the split tests task takes the task's test checks, and finds its file whatever tool the step's signal names (nemotron v10-plan-r18)", () => {
		const reqs = [
			{ id: "r1", text: "main accepts input paths as CLI arguments; .csv uses a CSV reader and .xlsx uses ExcelReader." },
			{ id: "r2", text: "A githuburl that appears again is dropped and the number of dropped duplicates is reported on stderr." },
			{ id: "r8", text: "Add JUnit tests for dedupe, sorting and the malformed-row skip." },
		];
		const test = (name: string) => ({ kind: "test" as const, file: "src/test/java/x/MainTest.java", name });
		const run = { kind: "run" as const, command: "java x.Main a.csv", expect: ["alpha"] };
		const t1: PlanTask = { id: "t1", title: "Do it all", dependsOn: [], covers: ["r1", "r2", "r8"], checks: [run, test("MainTest#dedupe")], steps: [
			{ text: "Add CLI parsing, dedupe and sorting to src/main/java/x/Main.java", signal: { tool: "task_replace", path: "src/main/java/x/Main.java" } },
		] };
		const pred = [(x: string) => asksForTests(x) || isTestWritingStep(x), isTestWritingStep] as const;
		const out = splitPlan(reqs, [t1], (b) => b, ...pred);
		const tests = out.tasks.find((t) => t.covers?.includes("r8"))!;
		expect(tests.checks).toEqual([test("MainTest#dedupe")]);
		expect(tests.steps[0]!.signal).toEqual({ tool: "write_file", path: "src/test/java/x/MainTest.java" });
		expect(out.tasks.find((t) => t.id === "t1")!.checks).toEqual([run]);
		// No test check and no write signal: the file comes from any step's source path, else the main class.
		const bare = splitPlan(reqs, [{ ...t1, checks: [] }], (b) => b, ...pred).tasks.find((t) => t.covers?.includes("r8"))!;
		expect(bare.checks).toEqual([{ kind: "test", file: "src/test/java/x/MainTest.java", name: "*" }]);
		const fallback = splitPlan(reqs, [{ ...t1, checks: [], steps: [{ text: "Add CLI parsing, dedupe and sorting" }] }], (b) => b, ...pred, "src/main/java/x/Main.java").tasks.find((t) => t.covers?.includes("r8"))!;
		expect(fallback.checks).toEqual([{ kind: "test", file: "src/test/java/x/MainTest.java", name: "*" }]);
	});

	it("gap lines of one shape merge into one line", () => {
		const g = (id: string) => `${id} "text ${id}" — t1 covers it with no run or test check, and a passing build does not show it: add a run check (a command and the output it must show) or a test check (test file and test name).`;
		const out = collapseGaps([g("r1"), g("r2"), "t1's test check names X, which does not exist", g("r3")]);
		expect(out).toHaveLength(2);
		expect(out[0]).toBe("r1, r2, r3 — covered by t1 with no run or test check, and a passing build does not show them: for each, add a run check (a command and the output it must show) or a test check (test file and test name).");
	});

	it("a check that is only the baseline (or a compile) proves nothing new; the program's own run does", () => {
		expect(provesNothingNew("mvn -q compile && mvn -q test", "mvn -q test")).toBe(true);
		expect(provesNothingNew("mvn test", "mvn -q test")).toBe(true);
		expect(provesNothingNew("java -cp target/classes x.Main a.csv", "mvn -q test")).toBe(false);
		expect(provesNothingNew("mvn test", undefined)).toBe(false);
	});
});

describe("conditional exit evidence", () => {
	const req = { id: "r3", text: "Exit 0 if at least one row printed, 2 if none did.", checks: [] };
	const judge = (codes: Array<number | undefined>, stale = false) => judgeRequirement(req, [{
		id: "t3", covers: ["r3"], status: "in_progress",
		checks: codes.map((_, i) => ({ kind: "run", command: "node demo.js " + (i ? "empty.csv" : "rows.csv"), expect: [], exitCode: i ? 2 : 0 })),
	}], ctx({ runResult: (_, i) => ({ ok: true, seq: stale ? 1 : 6, detail: "", exitCode: codes[i] }) }));
	it("keeps missing, stale and unobserved branches open", () => {
		expect(judge([0]).reason).toContain("conditional exit 2");
		expect(judge([0, undefined]).status).toBe("open");
		expect(judge([0, 2], true).status).toBe("open");
		expect(judge([0, 2]).status).toBe("met");
	});
});

it("a supplemental observation cannot substitute for a missing task check", () => {
	const result = judgeRequirement({ id: "r1", checks: [] }, [{ id: "t1", covers: ["r1"], status: "in_progress", checks: [] }],
		ctx({ independent: () => [{ status: "met", reason: "one invariant passed" }] }));
	expect(result.status).toBe("open");
});

describe("independent host evidence", () => {
	const judge = (check: CompletionCheck, trusted = false) => judgeRequirement({ id: "r1", checks: [] },
		[{ id: "t1", covers: ["r1"], status: "in_progress", checks: [check] }],
		ctx({ trustedTest: () => trusted, runs: [PASS], readFile: () => "test('rows', () => {})",
			runResult: () => ({ seq: 10, ok: true, detail: "alpha" }) }));
	it("requires a supported assertion even when the program prints the proposed literal", () => {
		for (const source of ["proposal", "request", "derived"] as const) {
			expect(judge({ kind: "run", command: "node demo", expect: ["alpha"], sources: [source] }).status).toBe(source === "derived" ? "met" : "open");
		}
	});
	it("distinguishes trusted tests from self-authored tests", () => {
		const check = { kind: "test", file: "demo.test.js", name: "*" } as const;
		expect(judge(check).status).toBe("open");
		expect(judge(check, true).status).toBe("met");
	});
});
