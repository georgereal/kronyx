/** Current-context round (qwen 2m-r2 regressions): tool output whole on first exposure and always
 *  expandable; model narration not retained; a Current state block last; a sketch retired by
 *  implementation so the board stays alive; memory_write aliases. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, SessionEvent, ToolCall, ToolPort, ToolSpec } from "../../src/harness/core/contracts";
import { HarnessLoop } from "../../src/harness/core/loop";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { initialState, reduce, type Message } from "../../src/harness/core/projections";
import { plausibleSignalHits, signalHits } from "../../src/harness/core/taskLedger";
import { normalizeStepSignals } from "../../src/harness/planning/stepSignals";
import { buildHarnessContextProjection, currentStateNote, firstExposure, FULL_TURNS, intentLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { inputBudgetForWindow } from "../../src/context/budget/allocate";
import { failureDigest, renderFailureDigest } from "../../src/context/ingest/failureDigest";
import { withProjectedText } from "../../src/harness/adapters/openai/items";
import { resolveBehaviorProfile } from "../../src/harness/behaviors";
import { builtinRules } from "../../src/harness/defaults/steering";
import { createFileTools } from "../../src/tools/fileTools";

/* ---------------- fixtures: the real r2 shapes ---------------- */

const SUREFIRE = [
	"tool error: exit 1",
	"[INFO] Scanning for projects...",
	...Array.from({ length: 30 }, (_, i) => `[INFO] Downloading dependency ${i}`),
	"[ERROR] Tests run: 11, Failures: 7, Errors: 0, Skipped: 0, Time elapsed: 0.446 s <<< FAILURE! -- in com.x.ExcelReaderTest",
	"[ERROR] com.x.ExcelReaderTest.testNormalOutput_CSVFormat -- Time elapsed: 0.009 s <<< FAILURE!",
	"org.opentest4j.AssertionFailedError: should contain markdown link for repo name ==> expected: <true> but was: <false>",
	...Array.from({ length: 60 }, (_, i) => `\tat org.junit.jupiter.api.Frame${i}.run(Frame.java:${i})`),
	"[INFO] ",
	"[INFO] Results:",
	"[INFO] ",
	"[ERROR] Failures: ",
	"[ERROR]   ExcelReaderTest.testCaseInsensitiveHeaders:224 case-insensitive header matching should work ==> expected: <true> but was: <false>",
	"[ERROR]   ExcelReaderTest.testNormalOutput_CSVFormat:113 should contain markdown link for repo name ==> expected: <true> but was: <false>",
	"[INFO] ",
	"[ERROR] Tests run: 11, Failures: 7, Errors: 0, Skipped: 0",
	"[INFO] BUILD FAILURE",
].join("\n");
const COMPILE_FAIL = [
	"tool error: exit 1",
	"[harness: removed 2 IDE-compiled class file(s) with baked-in compile errors before building]",
	"[INFO] Compiling 6 source files",
	"[ERROR] /private/var/ws/src/main/java/com/x/ExcelReader.java:[203,65] cannot find symbol",
	"  symbol:   class XSSFCellType",
	"[INFO] BUILD FAILURE",
].join("\n");

let seq = 0;
const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
const turn = (callId: string, name: string, input: unknown, output: string, ok = true, text = ""): SessionEvent[] => [
	ev({ type: "model.response", text, toolCalls: [{ callId, name, input }] }),
	ev({ type: "tool.requested", callId, name, input }),
	ev({ type: "tool.finished", callId, name, ok, output }),
];
const stateOf = (events: SessionEvent[]) => events.reduce(reduce, initialState());
const project = (events: SessionEvent[], history?: "task" | "recent") => buildHarnessContextProjection(stateOf(events), [], "", "r", inputBudgetForWindow(256_000), undefined, undefined, history).messages;
const tool = (ms: Message[], callId: string) => ms.find((m) => m.kind === "tool" && m.callId === callId) as Extract<Message, { kind: "tool" }>;

/* ---------------- failure distillation ---------------- */

describe("failureDigest", () => {
	it("distills surefire output to its totals and failure list — no banner, no [INFO], no frames", () => {
		const d = failureDigest(SUREFIRE);
		expect(d.totals).toBe("Tests run: 11, Failures: 7, Errors: 0, Skipped: 0");
		expect(d.lines).toEqual([
			"2 tests: expected: <true> but was: <false> — testCaseInsensitiveHeaders, testNormalOutput_CSVFormat",
			"ExcelReaderTest.testCaseInsensitiveHeaders:224 case-insensitive header matching should work ==> expected: <true> but was: <false>",
			"ExcelReaderTest.testNormalOutput_CSVFormat:113 should contain markdown link for repo name ==> expected: <true> but was: <false>",
		]);
	});
	it("distills compiler output to path:[line,col] message with javac's symbol line", () => {
		expect(renderFailureDigest(COMPILE_FAIL)).toBe("src/main/java/com/x/ExcelReader.java:[203,65] cannot find symbol — symbol:   class XSSFCellType");
	});
});

/* ---------------- first exposure + expansion ---------------- */

describe("tool output: whole on first exposure, reduced after, always expandable", () => {
	const big = `${SUREFIRE}\n${"[INFO] trailing noise line\n".repeat(400)}`; // ~17k chars

	it("a failing run is sent whole and stays so until that check runs again; only the tool's own lines are left out", () => {
		seq = 0;
		const first = [ev({ type: "user.input", text: "go" }), ...turn("t1", "run_command", { command: "mvn test" }, big, false)];
		const sent = tool(project(first), "t1").output;
		for (const l of SUREFIRE.split("\n").filter((x) => /ExcelReaderTest|AssertionFailedError|Tests run|BUILD FAILURE/.test(x))) expect(sent).toContain(l);
		expect(sent).not.toMatch(/Scanning for projects|Frame9\.run/);
		const later = [...first, ...turn("e1", "edit_file", { path: "src/A.java", edits: [] }, "Edited"), ...turn("t2", "run_command", { command: "ls" }, "a")];
		expect(tool(project(later), "t1").output).toContain(sent);
		const passed = tool(project([...later, ...turn("t3", "run_command", { command: "mvn test" }, "[INFO] BUILD SUCCESS")], "recent"), "t1").output;
		expect(passed.length).toBeLessThan(big.length / 10);
	});
	it("what the harness's own check printed is kept the same way (nemotron adv-focus-r36 T46-T53)", () => {
		seq = 0;
		const check = (ok: boolean) => ev({ type: "verifier.result", taskId: "t1", ok, detail: ok ? "all tests pass" : `failed: mvn test\n${SUREFIRE}`, command: "mvn test" });
		const notes = (events: SessionEvent[]) => project(events).filter((m) => m.kind === "system" && /check for t1/.test(m.text)).map((m) => (m as { text: string }).text);
		const read = (id: string) => turn(id, "read_file", { path: "a.txt" }, "a");
		const red = [ev({ type: "user.input", text: "go" }), ev({ type: "task.created", task: { id: "t1", title: "T", acceptance: { kind: "command", command: "mvn test" }, dependsOn: [], status: "pending", evidence: [], steps: [{ id: "s1", text: "x", status: "pending", callIds: [] }] } }), ...read("r1"), check(false)];
		const three = [...red, ...read("r2"), ...read("r3"), ...read("r4")];
		expect(notes(three)).toEqual([expect.stringContaining("testNormalOutput_CSVFormat:113 should contain markdown link")]);
		const again = notes([...three, check(false)]);
		expect(again[0]).toMatch(/^\[earlier harness note/);
		expect(again[1]).toContain("testNormalOutput_CSVFormat:113");
	});

	it("under budget pressure a first-exposure failure leads with its diagnosis, never cut", () => {
		const m = { kind: "tool", callId: "c", name: "run_command", ok: false, output: big, seq: 9 } as Extract<Message, { kind: "tool" }>;
		const out = (firstExposure(m, { recentCapChars: 1200 }) as typeof m).output;
		expect(out.startsWith("[diagnosis")).toBe(true);
		expect(out).toContain("testNormalOutput_CSVFormat:113 should contain markdown link");
	});

	it("verify-before-reconstruction never refuses expansion (log_slice / recall by id)", async () => {
		const rules = builtinRules({ writable: true });
		const before = rules.find((r) => r.rule.id === "implementation.verify-before-reconstruction")!.rule as { decide: (c: unknown) => Promise<{ kind: string }> | { kind: string } };
		const after = rules.find((r) => r.rule.id === "implementation.verify-before-reconstruction.state")!.rule as { decide: (c: unknown) => unknown };
		const ledger = { order: [], tasks: {}, verified: [] };
		// A write, then a failed verification: re-reads are now budgeted, reruns refused.
		await after.decide({ call: { callId: "w", name: "write_file", input: { path: "src/A.java", content: "class A {}" } }, ok: true, output: "Created", ledger, turn: 1 });
		await after.decide({ call: { callId: "v", name: "run_command", input: { command: "mvn test" } }, ok: false, output: SUREFIRE, ledger, turn: 2 });
		for (let t = 3; t < 10; t++) await after.decide({ call: { callId: `r${t}`, name: "read_file", input: { path: "src/A.java" } }, ok: true, output: "x", ledger, turn: t });
		const slice = await before.decide({ call: { callId: "s", name: "log_slice", input: { from: 5, to: 5 } }, ledger, turn: 11, outcomes: {} });
		const recall = await before.decide({ call: { callId: "q", name: "recall_context", input: { toolCallId: "v" } }, ledger, turn: 11, outcomes: {} });
		expect(slice.kind).toBe("allow");
		expect(recall.kind).toBe("allow");
	});

	it("log_slice returns a 20k result whole", async () => {
		const huge = `${"x".repeat(19_000)}\nTHE-END`;
		const log = new MemoryEventLog(() => 1);
		const script = [[call("r1", "run_command", { command: "mvn test" })], [call("s1", "log_slice", { from: 1, to: 99 })]];
		const model: ModelPort = { async complete() { const c = script.shift(); return { text: c ? "" : "done", toolCalls: c ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools: ToolPort = { specs: () => [spec("run_command")], execute: async () => ({ ok: true, output: huge }) };
		await new HarnessLoop({ runId: "r", log, model, tools, writable: true } as never).run("check").catch(() => undefined);
		const slice = (await log.read()).find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "s1") as { output: string };
		expect(slice.output).toContain("THE-END");
		expect(slice.output).not.toMatch(/truncated|omitted/);
	});

	it("run_command output over the old 7k clamp is logged whole", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "kronyx-cmd-"));
		try {
			const runCommand = createFileTools({ root }).find((t) => t.name === "run_command")!;
			const out = String(await runCommand.execute({ command: "for i in $(seq 1 1500); do echo line-$i-padding-padding; done" }, {} as never));
			expect(out).toContain("line-750-padding");
			expect(out).not.toContain("chars elided");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

/* ---------------- narration ---------------- */

describe("assistant narration is not retained", () => {
	const monologue = `I can see the implementation now. ${"Looking at the code again, the issue might be in endRow or in cell. ".repeat(400)}`; // ~29k

	it("without a task boundary, at least the last FULL_TURNS model turns stay whole; older turns compact FULL_TURNS at a time", () => {
		seq = 0;
		const turns = (n: number, from: number) => {
			for (let i = from; i < from + n; i++) events.push(...turn(`t${i}`, "read_file", { path: `F${i}.java` }, "x", true, monologue));
		};
		const events: SessionEvent[] = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "model.response", text: "Here is the summary you asked for: the reader parses rows lazily.", toolCalls: [] }),
			ev({ type: "user.input", text: "now fix it" }),
		];
		turns(FULL_TURNS - 1 + FULL_TURNS - 1, 0);
		// 1 + 18 = 19 model turns: fewer than FULL_TURNS beyond the window, so none compacts yet.
		let assistants = project(events, "recent").filter((m): m is Extract<Message, { kind: "assistant" }> => m.kind === "assistant");
		// Inside the window a long reply keeps its conclusion once a later turn exists (r26); the latest stays whole.
		const concluded = (a: { text: string }) => /^\[\d+ chars of reasoning at seq \d+ left out/.test(a.text);
		expect(assistants.filter((a) => a.text === monologue)).toHaveLength(1);
		expect(assistants.filter(concluded)).toHaveLength(17);
		// The 20th turn completes a step: the oldest FULL_TURNS compact at once, the rest stay whole.
		turns(1, 100);
		assistants = project(events, "recent").filter((m): m is Extract<Message, { kind: "assistant" }> => m.kind === "assistant");
		expect(assistants[0]!.text).toBe("Here is the summary you asked for: the reader parses rows lazily.");
		for (const a of assistants.slice(1, FULL_TURNS)) expect(a.text).toBe("I can see the implementation now.");
		const whole = assistants.slice(FULL_TURNS);
		expect(whole).toHaveLength(FULL_TURNS);
		for (const a of whole.slice(0, -1)) expect(concluded(a)).toBe(true);
		expect(whole.at(-1)!.text).toBe(monologue);
	});

	it("intentLine skips code fences and caps at 120 chars", () => {
		expect(intentLine("```java\nint x;\n```\nFix the header parsing in endRow. Then rerun.")).toBe("Fix the header parsing in endRow.");
		expect(intentLine("a".repeat(300)).length).toBe(120);
	});

	it("verbatim provider items carry the projected text, not the stored monologue", () => {
		const items = [
			{ type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: monologue }] },
			{ type: "function_call", call_id: "c1", name: "read_file", arguments: "{}" },
		];
		const out = withProjectedText(items, "I can see the implementation now.");
		expect(out).toHaveLength(2);
		expect((out[0] as { content: Array<{ text: string }> }).content[0]!.text).toBe("I can see the implementation now.");
		expect(out[1]).toBe(items[1]);
		expect(withProjectedText(items, "")).toEqual([items[1]]);
	});
});

/* ---------------- current state ---------------- */

describe("Current state block", () => {
	const note = (events: SessionEvent[]) => {
		const st = stateOf(events);
		return currentStateNote(st, toolInputsByCallId(st));
	};

	it("is the last state message (only the next move follows it), lists the failure set, and says when it predates later edits", () => {
		seq = 0;
		const failed = [ev({ type: "user.input", text: "go" }), ...turn("v1", "run_command", { command: "mvn test" }, SUREFIRE, false)];
		const ms = project(failed);
		expect((ms.at(-1) as Extract<Message, { kind: "system" }>).text).toMatch(/^Next: `mvn test` failed/);
		const last = ms.at(-2) as Extract<Message, { kind: "system" }>;
		expect(last.text).toMatch(/^Current state/);
		expect(last.text).toContain("`mvn test` (seq");
		expect(last.text).toContain("FAILED — after your latest change");
		expect(last.text).toContain("testCaseInsensitiveHeaders:224");

		const edited = [...failed, ...turn("e1", "edit_file", { path: "src/A.java", edits: [] }, "Edited")];
		const text = note(edited)!;
		expect(text).toContain("Changed since the last build/test: src/A.java");
		expect(text).toContain("Not verified since these changes");
		expect(text).toContain("FAILED — ran before your later edits");
		// The history copy of a failure that still shows content says so too.
		seq = 0;
		const compile = [ev({ type: "user.input", text: "go" }), ...turn("c1", "run_command", { command: "mvn compile" }, COMPILE_FAIL, false), ...turn("e2", "edit_file", { path: "src/A.java", edits: [] }, "Edited")];
		expect(tool(project(compile), "c1").output).toMatch(/^\[ran before your edit at seq \d+/);
	});

	it("over the cap it drops whole lines, never the middle of a failure message", () => {
		seq = 0;
		const many = [
			"[ERROR] Tests run: 30, Failures: 30, Errors: 0, Skipped: 0 <<< FAILURE!",
			...Array.from({ length: 30 }, (_, i) => [
				`[ERROR] com.x.Suite.case${i} -- Time elapsed: 0.01 s <<< FAILURE!`,
				`org.opentest4j.AssertionFailedError: case ${i} should report the offending row number and the full bad value here ==> expected: <true> but was: <false>`,
			].join("\n")),
		].join("\n");
		const text = note([ev({ type: "user.input", text: "go" }), ...turn("t1", "run_command", { command: "mvn test" }, many, false)])!;
		const shown = text.split("\n").filter((l) => l.startsWith("    "));
		expect(text).toMatch(/more line\(s\) not shown/);
		for (const l of shown.filter((x) => /^    case\d+:/.test(x))) expect(l.endsWith("but was: <false>")).toBe(true);
		expect(text.length).toBeLessThanOrEqual(1800);
	});

	it("a later passing run resolves an earlier compile-only failure; a green compile does not clear test failures", () => {
		seq = 0;
		const events = [
			ev({ type: "user.input", text: "go" }),
			...turn("c1", "run_command", { command: "mvn compile" }, COMPILE_FAIL, false),
			...turn("t1", "run_command", { command: "mvn test" }, SUREFIRE, false),
			...turn("c2", "run_command", { command: "mvn compile" }, "exit 0\nBUILD SUCCESS"),
		];
		const text = note(events)!;
		expect(text).not.toContain("XSSFCellType");
		expect(text).toContain("`mvn test`");
		expect(text).toContain("testNormalOutput_CSVFormat:113");
		expect(text).toMatch(/`mvn compile` \(seq \d+\): PASSED/);
	});

	it("is omitted before anything was written or checked", () => {
		seq = 0;
		expect(note([ev({ type: "user.input", text: "go" }), ...turn("r", "read_file", { path: "A.java" }, "x")])).toBeUndefined();
	});
});

/* ---------------- a board that stays alive ---------------- */

const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const spec = (name: string) => ({ name, description: "", inputSchema: {} }) as ToolSpec;

describe("board liveness", () => {
	it("research closes a pathless documentation/research step; never a path-qualified or test-reading one", () => {
		const research = call("w", "web_search", { query: "POI FormulaEvaluator cached values" });
		expect(signalHits({ tool: "search_files" }, research)).toBe(true);
		expect(plausibleSignalHits({ tool: "search_files" }, "Check POI documentation on FormulaEvaluator and cached formula values", research)).toBe(true);
		expect(plausibleSignalHits({ tool: "read_file", path: "src/A.java" }, "Read A.java", research)).toBe(false);
		expect(plausibleSignalHits({ tool: "read_file" }, "Read the existing tests to capture contracts", research)).toBe(false);
		expect(signalHits({ tool: "search_files" }, call("u", "use_tool", { name: "web_search", input: {} }))).toBe(true);
	});

	const SKETCH = JSON.stringify({
		tasks: [
			{ id: "i1", title: "Investigate the reader", acceptance: { kind: "none" }, dependsOn: [], steps: [{ id: "s1", text: "Examine how the reader handles formulas", signal: { tool: "read_file" } }] },
			{ id: "i2", title: "Research the streaming API", acceptance: { kind: "none" }, dependsOn: [], steps: [{ id: "s1", text: "Check POI documentation on streaming", signal: { tool: "search_files" } }] },
		],
	});
	const runSketch = async (autonomy: "l1-scaffolded" | "l2-guided" | "l3-autonomous", sketch = SKETCH) => {
		const root = mkdtempSync(path.join(tmpdir(), "kronyx-sketch-"));
		writeFileSync(path.join(root, "A.java"), "class A {}");
		const script: Array<{ text: string; calls: ToolCall[] }> = [
			...(autonomy === "l3-autonomous" ? [] : [{ text: sketch, calls: [] as ToolCall[] }]),
			{ text: "", calls: [call("w1", "write_file", { path: "src/main/java/A.java", content: "class A { int a; }" })] },
			{ text: "", calls: [call("w2", "write_file", { path: "src/main/java/A.java", content: "class A { int b; }" })] },
			{ text: "", calls: [call("w3", "write_file", { path: "src/main/java/A.java", content: "class A { int c; }" })] },
			{ text: "", calls: [call("w4", "write_file", { path: "src/main/java/A.java", content: "class A { int d; }" })] },
			{ text: "done", calls: [] },
		];
		const model: ModelPort = { async complete() { const n = script.shift() ?? { text: "done", calls: [] }; return { text: n.text, toolCalls: n.calls, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools: ToolPort = { specs: () => ["read_file", "write_file", "run_command"].map(spec), execute: async () => ({ ok: true, output: "Wrote" }) };
		const log = new MemoryEventLog(() => 1);
		const behavior = resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy, autonomySource: "run" });
		// The planner-sketch start (hosts with no local facts); facts-first has its own tests (factsFirst.test.ts).
		await new HarnessLoop({ runId: "r", log, model, tools, behavior, writable: true, workspaceRoot: root, initialFacts: async () => undefined } as never).run("Make the reader stream rows instead of loading the workbook", undefined, undefined, { plan: true }).catch(() => undefined);
		rmSync(root, { recursive: true, force: true });
		return log.read();
	};

	it("l1: the first production write retires the sketch and asks the model for its own plan (plan.owed), never a harness-derived one", async () => {
		const events = await runSketch("l1-scaffolded");
		const staled = events.filter((e) => e.type === "task.updated" && (e as { to?: string }).to === "stale").map((e) => (e as { id: string }).id);
		expect(staled.sort()).toEqual(["inv1", "inv2"]);
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "plan.derived")).toBe(false);
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "plan.owed")).toBe(true);
		const outcome = (id: string) => events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === id) as { ok: boolean; output: string } | undefined;
		expect(outcome("w1")?.ok).toBe(true);
		expect(outcome("w2")?.ok).toBe(true);
		expect(outcome("w2")?.output ?? "").not.toMatch(/^Refused by plan\.owed/);
		expect(events.some((e) => e.type === "task.created" && (e as { task: { origin?: string } }).task.origin === "divergence")).toBe(false);
	});

	// The planner's real 2m-r5 sketch (audit E16/F6): read-only command acceptances and glob signal paths.
	const R5_SKETCH = JSON.stringify({
		tasks: [
			{ id: "i1", title: "Investigate current Excel reader implementation", acceptance: { kind: "command", command: String.raw`find . -name '*.java' -path '*/src/main/*' -exec grep -l -i 'xlsx\|excel' {} \; | head -5` }, dependsOn: [], steps: [
				{ id: "s1", text: "Locate Excel reader classes and related utilities", signal: { tool: "search_files" } },
				{ id: "s2", text: "Examine current workbook loading logic (e.g., XSSFWorkbook usage)", signal: { tool: "read_file", path: "src/main/java/com/threadestimator/*XlsxReader*.java" } },
			] },
			{ id: "i2", title: "Review Apache POI streaming/XSSF event model requirements", acceptance: { kind: "command", command: "mvn dependency:tree | grep poi-" }, dependsOn: [], steps: [
				{ id: "s1", text: "Research POI XSSF event API (XSSFReader) and FormulaEvaluator", signal: { tool: "search_files", path: "src/test/java/**/*XSSF*Event*.java" } },
			] },
		],
	});

	it("2m-r5: a sketch with read-only command acceptances still retires on the first production write", async () => {
		const events = await runSketch("l1-scaffolded", R5_SKETCH);
		const created = events.filter((e) => e.type === "task.created").map((e) => (e as { task: { id: string; steps: { signal?: { path?: string } }[] } }).task);
		// Glob signal paths can never be hit — they are dropped at intake.
		expect(created.flatMap((t) => t.steps.map((st) => st.signal?.path)).filter((p) => p?.includes("*"))).toEqual([]);
		const staled = events.filter((e) => e.type === "task.updated" && (e as { to?: string }).to === "stale").map((e) => (e as { id: string }).id);
		expect(staled.sort()).toEqual(["inv1", "inv2"]);
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "plan.derived")).toBe(false);
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "plan.owed")).toBe(true);
		expect(events.some((e) => e.type === "task.created" && (e as { task: { origin?: string } }).task.origin === "divergence")).toBe(false);
	});

	it("a stop while the plan is owed is refused, then paused — never completed (step-replay of 2m-r5 T24–T28)", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "kronyx-sketch-"));
		writeFileSync(path.join(root, "A.java"), "class A {}");
		const script: Array<{ text: string; calls: ToolCall[] }> = [
			{ text: SKETCH, calls: [] },
			{ text: "", calls: [call("w1", "write_file", { path: "src/main/java/A.java", content: "class A { int a; }" })] },
			{ text: "", calls: [call("r1", "read_file", { path: "src/main/java/A.java" })] },
			{ text: "The reader now streams rows.", calls: [] },
			{ text: "Done.", calls: [] },
			{ text: "Done.", calls: [] },
			{ text: "Done.", calls: [] },
		];
		const model: ModelPort = { async complete() { const n = script.shift() ?? { text: "Done.", calls: [] }; return { text: n.text, toolCalls: n.calls, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools: ToolPort = { specs: () => ["read_file", "write_file", "run_command"].map(spec), execute: async () => ({ ok: true, output: "ok" }) };
		const log = new MemoryEventLog(() => 1);
		const behavior = resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l1-scaffolded", autonomySource: "run" });
		const outcome = await new HarnessLoop({ runId: "r", log, model, tools, behavior, writable: true, workspaceRoot: root, initialFacts: async () => undefined } as never).run("Make the reader stream rows instead of loading the workbook", undefined, undefined, { plan: true });
		rmSync(root, { recursive: true, force: true });
		await log.read();
		expect(outcome.status).not.toBe("completed");
	});

	it("a sketch whose acceptance runs the tests is a real plan and is not retired", async () => {
		const events = await runSketch("l1-scaffolded", R5_SKETCH.replace("mvn dependency:tree | grep poi-", "mvn test"));
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "plan.owed")).toBe(false);
	});

	it("l3: model-led tiers are never gated on the plan", async () => {
		const events = await runSketch("l3-autonomous");
		expect(events.some((e) => e.type === "tool.finished" && /^Refused by plan\.owed/.test((e as { output?: string }).output ?? ""))).toBe(false);
		const w2 = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "w2") as { ok: boolean };
		expect(w2.ok).toBe(true);
	});
});

/* ---------------- memory_write ---------------- */

describe("memory_write", () => {
	it("accepts key/value, and returns an error instead of crashing when there is no text", async () => {
		const facts: string[] = [];
		const mw = createFileTools({ root: tmpdir(), onMemoryFact: async (f: string) => void facts.push(f) } as never).find((t) => t.name === "memory_write")!;
		expect(await mw.execute({ key: "poi_formulas", value: "Use getCachedFormulaResultType for formula cells" } as never, {} as never)).toBe("Fact recorded.");
		expect(facts).toEqual(["poi_formulas: Use getCachedFormulaResultType for formula cells"]);
		await expect(Promise.resolve().then(() => mw.execute({ key: "x" } as never, {} as never))).rejects.toThrow(/memory_write needs/);
	});
});

/* ---------------- 2m-r3 regressions ---------------- */

describe("2m-r3 regressions", () => {
	it("a language-server signal on an implementation step becomes a write signal (the step could never close)", () => {
		const [step] = normalizeStepSignals([{ text: "Rework `ExcelReader.java` to stream rows", signal: { tool: "get_completions", path: "src/main/java/com/x/ExcelReader.java" } }]).steps;
		expect(step!.signal?.tool).not.toBe("get_completions");
	});

	it("a build piped into grep that exits 1 is not a 'no matches' success", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "kronyx-grep-"));
		try {
			const runCommand = createFileTools({ root }).find((t) => t.name === "run_command")!;
			// `mvn` is absent here, so the build fails and grep matches nothing — exactly the r3 shape.
			await expect(Promise.resolve().then(() => runCommand.execute({ command: "mvn compile 2>&1 | grep -E 'error:|cannot find symbol'" }, {} as never))).rejects.toThrow(/does NOT tell whether the build\/test passed/);
			// A plain search keeps its honest negative result.
			expect(String(await runCommand.execute({ command: "echo hello | grep nomatch" }, {} as never))).toContain("no matches");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("a sketch whose step text says 'test' (a noun) is still retired by the first write", async () => {
		const SKETCH_NOUN = JSON.stringify({
			tasks: [{ id: "i1", title: "Investigate", acceptance: { kind: "none" }, dependsOn: [], steps: [{ id: "s1", text: "Review current test Excel files for structure", signal: { tool: "read_file", path: "README.md" } }] }],
		});
		const root = mkdtempSync(path.join(tmpdir(), "kronyx-sketch2-"));
		const script = [{ text: SKETCH_NOUN, calls: [] as ToolCall[] }, { text: "", calls: [call("w1", "write_file", { path: "src/main/java/A.java", content: "class A {}" })] }, { text: "done", calls: [] as ToolCall[] }];
		const model: ModelPort = { async complete() { const n = script.shift() ?? { text: "done", calls: [] }; return { text: n.text, toolCalls: n.calls, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools: ToolPort = { specs: () => ["read_file", "write_file"].map(spec), execute: async () => ({ ok: true, output: "Wrote" }) };
		const log = new MemoryEventLog(() => 1);
		const behavior = resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l1-scaffolded", autonomySource: "run" });
		await new HarnessLoop({ runId: "r", log, model, tools, behavior, writable: true, workspaceRoot: root } as never).run("Make the reader stream rows instead of loading the workbook", undefined, undefined, { plan: true }).catch(() => undefined);
		rmSync(root, { recursive: true, force: true });
		expect((await log.read()).some((e) => e.type === "task.updated" && (e as { id?: string; to?: string }).id === "inv1" && (e as { to?: string }).to === "stale")).toBe(true);
	});
});
