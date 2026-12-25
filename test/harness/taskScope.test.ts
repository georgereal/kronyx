/** Task-scoped context: one task at a time. The request is the active task behind a handoff of
 *  facts, older in-task turns as ledger lines, and one "Next step" line last. */
import { beforeEach, describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce, type Message } from "../../src/harness/core/projections";
import { activeScopeTask, buildHarnessContextProjection, nextStepLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { inputBudgetForWindow } from "../../src/context/budget/allocate";
import { resolveBehaviorProfile } from "../../src/harness/behaviors";
import { inferStepSignal } from "../../src/harness/planning/stepSignals";

let seq = 0;
const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
const turn = (callId: string, name: string, input: unknown, output: string, ok = true, text = ""): SessionEvent[] => [
	ev({ type: "model.response", text, toolCalls: [{ callId, name, input }] }),
	ev({ type: "tool.requested", callId, name, input }),
	ev({ type: "tool.finished", callId, name, ok, output }),
];
const task = (id: string, title: string, acceptance: object, steps: Array<{ id: string; text: string; signal?: { tool: string; path?: string } }>) =>
	ev({ type: "task.created", task: { id, title, acceptance, dependsOn: [], status: "pending", steps: steps.map((s) => ({ ...s, status: "pending", callIds: [] })), evidence: [], runId: "r", planId: id.startsWith("inv") ? "p1" : "p2" } });

const TEST_FAIL = [
	"tool error: exit 1",
	"[ERROR] Tests run: 3, Failures: 1, Errors: 0, Skipped: 0",
	"[ERROR] Failures: ",
	"[ERROR]   CSVReaderTest.formatsSizes:89 expected: <512 KB> but was: <512.00 KB>",
	"[INFO] BUILD FAILURE",
].join("\n");

function scenario(): SessionEvent[] {
	seq = 0;
	return [
		ev({ type: "user.input", text: "Add CSV input support." }),
		task("inv1", "Explore", { kind: "none" }, [{ id: "s1", text: "Survey the repo" }]),
		ev({ type: "task.updated", id: "inv1", to: "in_progress" }),
		...turn("r1", "read_file", { path: "src/Main.java" }, "PRE-TASK-READ-CONTENT", true, "Surveying."),
		...turn("r2", "read_file", { path: "README.md" }, "readme", true, "More survey."),
		ev({ type: "step.updated", taskId: "inv1", stepId: "s1", to: "in_progress", callIds: [] }),
		ev({ type: "step.updated", taskId: "inv1", stepId: "s1", to: "done", callIds: ["r1"] }),
		ev({ type: "task.updated", id: "inv1", to: "done" }),
		task("t1", "Implement CSVReader", { kind: "command", command: "mvn -q test" }, [{ id: "s1", text: "Write CSVReader" }, { id: "s2", text: "Make the tests pass" }]),
		ev({ type: "task.updated", id: "t1", to: "in_progress" }),
		...turn("w1", "write_file", { path: "src/CSVReader.java", content: "class CSVReader {}" }, "Created src/CSVReader.java", true, "Writing the reader."),
		...turn("b1", "run_command", { command: "mvn -q test" }, TEST_FAIL, false, "Building."),
		...turn("e1", "edit_file", { path: "src/CSVReader.java", edits: [{ old_text: "a", new_text: "b" }] }, "Edited src/CSVReader.java", true, "Fixing size format."),
		...turn("b2", "run_command", { command: "mvn -q test" }, TEST_FAIL, false, "Rebuilding."),
		...turn("e2", "edit_file", { path: "src/CSVReader.java", edits: [{ old_text: "b", new_text: "c" }] }, "Edited src/CSVReader.java", true, "Second fix."),
		...turn("b3", "run_command", { command: "mvn -q test" }, TEST_FAIL, false, "Rebuilding again."),
	];
}
const stateOf = (events: SessionEvent[]) => events.reduce(reduce, initialState());
const project = (events: SessionEvent[], scoped: boolean) =>
	buildHarnessContextProjection(stateOf(events), [], "", "r", inputBudgetForWindow(256_000), undefined, scoped ? { mode: "task" } : undefined).messages;
const texts = (ms: Message[]) => ms.map((m) => (m.kind === "tool" ? m.output : m.text)).join("\n");

describe("task-scoped context", () => {
	it("drops the history before the active task and leads with a handoff of facts", () => {
		const ms = project(scenario(), true);
		const all = texts(ms);
		expect(all).not.toContain("PRE-TASK-READ-CONTENT");
		expect(all).toContain('Task handoff — you are working on ONE task now: "Implement CSVReader"');
		expect(all).toContain("Files read earlier");
		expect(all).toContain("src/Main.java");
		// The user's request always survives.
		expect(ms.some((m) => m.kind === "user" && m.text.includes("Add CSV input support."))).toBe(true);
	});

	it("without the scope, the full history is still there (frontier models unchanged)", () => {
		const has = (ms: Message[]) => ms.some((m) => m.kind === "tool" && m.callId === "r1");
		expect(has(project(scenario(), false))).toBe(true);
		expect(has(project(scenario(), true))).toBe(false);
	});

	it("older turns of the task become ledger lines; recent turns stay; calls stay paired with results", () => {
		const ms = project(scenario(), true);
		const ledger = ms.find((m) => m.kind === "system" && m.text.startsWith("Earlier in this task"));
		expect(ledger?.kind === "system" && ledger.text).toMatch(/write_file src\/CSVReader\.java → ok/);
		expect(ledger?.kind === "system" && ledger.text).toMatch(/run_command `mvn -q test` → FAILED: .*CSVReaderTest\.formatsSizes:89/);
		const callIds = new Set(ms.flatMap((m) => (m.kind === "assistant" ? m.toolCalls.map((c) => c.callId) : [])));
		const resultIds = new Set(ms.flatMap((m) => (m.kind === "tool" ? [m.callId] : [])));
		expect([...callIds].sort()).toEqual([...resultIds].sort());
		expect(callIds.has("b3")).toBe(true);
		expect(callIds.has("w1")).toBe(false);
	});

	it("ends with one next-step instruction naming the first failing test and the command", () => {
		const ms = project(scenario(), true);
		const last = ms.at(-1)!;
		expect(last.kind === "system" && last.text).toMatch(/^Next step: fix the first error from `mvn -q test`: CSVReaderTest\.formatsSizes:89 expected: <512 KB> but was: <512\.00 KB>/);
	});

	it("after an unbuilt edit the next step is the build", () => {
		const events = [...scenario(), ...turn("e3", "edit_file", { path: "src/CSVReader.java", edits: [{ old_text: "c", new_text: "d" }] }, "Edited", true)];
		const state = stateOf(events);
		expect(nextStepLine(state, toolInputsByCallId(state), "r")).toMatch(/^Next step: run `mvn -q test` — your change to src\/CSVReader\.java has not been built yet/);
	});

	it("the investigation sketch is never a scope boundary", () => {
		seq = 0;
		const events = [ev({ type: "user.input", text: "x" }), task("inv1", "Explore", { kind: "none" }, [{ id: "s1", text: "Survey" }]), ev({ type: "task.updated", id: "inv1", to: "in_progress" })];
		expect(activeScopeTask(stateOf(events), "r")).toBeUndefined();
	});

	it("drops a result whose call was issued before the boundary, so no result is unpaired", () => {
		seq = 0;
		const events = [
			ev({ type: "user.input", text: "x" }),
			task("t1", "Implement", { kind: "none" }, [{ id: "s1", text: "Write it" }]),
			// The call is issued, then the task starts before its result lands (adv-solar-v1 seq 107).
			ev({ type: "model.response", text: "", toolCalls: [{ callId: "g1", name: "get_type_api", input: { type: "X" } }] }),
			ev({ type: "tool.requested", callId: "g1", name: "get_type_api", input: { type: "X" } }),
			ev({ type: "task.updated", id: "t1", to: "in_progress" }),
			ev({ type: "tool.finished", callId: "g1", name: "get_type_api", ok: true, output: "ORPHAN-RESULT" }),
			...turn("w1", "write_file", { path: "src/A.java", content: "class A {}" }, "Created", true),
		];
		const ms = project(events, true);
		expect(texts(ms)).not.toContain("ORPHAN-RESULT");
		const callIds = new Set(ms.flatMap((m) => (m.kind === "assistant" ? m.toolCalls.map((c) => c.callId) : [])));
		for (const m of ms) if (m.kind === "tool") expect(callIds.has(m.callId)).toBe(true);
	});

	it("turns past the ledger cap are summarized as what was tried, not just counted", () => {
		const events = scenario();
		for (let i = 0; i < 16; i++) {
			events.push(...turn(`f${i}`, "edit_file", { path: "src/CSVReader.java", edits: [{ old_text: `${i}`, new_text: `${i + 1}` }] }, "Edited", true));
			events.push(...turn(`v${i}`, "run_command", { command: "mvn -q test" }, TEST_FAIL, false));
		}
		const ledger = project(events, true).find((m) => m.kind === "system" && m.text.startsWith("Earlier in this task"));
		expect(ledger?.kind === "system" && ledger.text).toMatch(/Earlier in this step: \d+ turns — edits: src\/CSVReader\.java ×\d+; builds\/tests: 0 passed, \d+ failed/);
	});

	it("no shipped profile turns task scope on (disabled 2026-12-21 after adv-solar-v3)", () => {
		expect(resolveBehaviorProfile({ providerId: "openrouter", modelId: "upstage/solar-mini-4-5" }).contextScope).toBeUndefined();
		expect(resolveBehaviorProfile({ providerId: "openrouter", modelId: "qwen/qwen3-coder-next" }).contextScope).toBeUndefined();
		expect(resolveBehaviorProfile({ providerId: "anthropic", modelId: "claude-opus-5-5" }).contextScope).toBeUndefined();
	});
});

describe("per-run context-scope override (eval jobs)", () => {
	it("turns task scope on for a profile without it, and builds the context policy with it", () => {
		const off = resolveBehaviorProfile({ providerId: "openrouter", modelId: "nvidia/nemotron-3.5-lightning" });
		const on = resolveBehaviorProfile({ providerId: "openrouter", modelId: "nvidia/nemotron-3.5-lightning", contextScope: "task" });
		expect(off.contextScope).toBeUndefined();
		expect(on.contextScope).toBe("task");
		expect(on.context).toBeDefined();
	});
});

describe("adv-solar-v2 fixes", () => {
	beforeEach(() => {
		seq = 0;
	});
	it("a command mention followed by prose verbs ends at the command", () => {
		const sig = (text: string) => inferStepSignal(text);
		expect(sig("Check build setup (pom.xml) and how `mvn test` is run, confirm baseline compiles")?.path).toBe("mvn test");
	});
	it("a file the run deleted after writing it leaves the written list", () => {
		const events = [
			ev({ type: "user.input", text: "x" }),
			task("t1", "Implement", { kind: "none" }, [{ id: "s1", text: "Write it" }]),
			ev({ type: "task.updated", id: "t1", to: "in_progress" }),
			...turn("w1", "write_file", { path: "src/RowParser.java", content: "class R {}" }, "Created"),
			ev({ type: "workspace.changed", callId: "x1", changes: [{ path: "src/RowParser.java", kind: "deleted" }] }),
		];
		const text = texts(project(events, false));
		expect(text).toMatch(/Files deleted this session \(no longer on disk\): src\/RowParser\.java/);
		expect(text).not.toMatch(/Files written this session[^\n]*RowParser/);
	});
});
