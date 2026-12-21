/**
 * step-replay (eval/stepReplay.ts) and the harness bugs it found on recorded runs (2026-12-17).
 *
 * The self-check is the tool's own invariant: a run recorded by TODAY's harness, replayed through
 * today's harness, must decide identically on every turn. Any divergence there is a replay bug or
 * kernel nondeterminism — either way the tool's findings on old logs could not be trusted.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, SessionEvent, ToolCall, ToolPort, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { resolveBehaviorProfile } from "../../src/harness/behaviors";
import { replayRun } from "../../eval/stepReplay";

const spec = (name: string): ToolSpec => ({ name, description: "", inputSchema: {} });
const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });

function fixture(): string {
	const root = mkdtempSync(path.join(tmpdir(), "kronyx-replay-fixture-"));
	writeFileSync(path.join(root, "calculator.js"), "function add(a, b) { return a + b; }\nmodule.exports = { add };\n");
	writeFileSync(path.join(root, "calculator.test.js"), "const { add } = require('./calculator');\n");
	return root;
}

async function record(autonomy: "l1-scaffolded" | "l3-autonomous", script: Array<{ text: string; calls: ToolCall[] }>, root: string, task: string): Promise<SessionEvent[]> {
	const model: ModelPort = { async complete() { const n = script.shift() ?? { text: "Done.", calls: [] }; return { text: n.text, toolCalls: n.calls, usage: { inputTokens: 10, outputTokens: 1, cachedTokens: 0 } }; } };
	const tools: ToolPort = {
		specs: () => ["read_file", "write_file", "edit_file", "run_command"].map(spec),
		execute: async (name) => (name === "run_command" ? { ok: true, output: "exit 0\n# pass 2\n# fail 0" } : { ok: true, output: "ok" }),
	};
	const log = new MemoryEventLog(() => 1);
	const behavior = resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy, autonomySource: "run" });
	await new HarnessLoop({ runId: "rec", log, model, tools, behavior, writable: true, workspaceRoot: root, system: `Workspace root: ${root}` } as never).run(task);
	return log.read();
}

describe("step-replay", () => {
	it("self-check: a run recorded by today's harness replays with zero divergences", async () => {
		const root = fixture();
		const events = await record("l1-scaffolded", [
			{ text: "", calls: [call("r1", "read_file", { path: "calculator.js" })] },
			{ text: "", calls: [call("w1", "write_file", { path: "calculator.js", content: "function add(a, b) { return a + b; }\nfunction multiply(a, b) { return a * b; }\nmodule.exports = { add, multiply };\n" })] },
			{ text: "", calls: [call("v1", "run_command", { command: "npm test" })] },
			{ text: "Added multiply and the tests pass.", calls: [] },
		], root, "Add a multiply function to calculator.js and run npm test.");
		const out = await replayRun(events as never, { fixture: root });
		rmSync(root, { recursive: true, force: true });
		if (out.workspace) rmSync(out.workspace, { recursive: true, force: true });
		expect(out.recordedTurns).toBeGreaterThanOrEqual(4);
		expect(out.divergences).toEqual([]);
		expect(out.rows.filter((r) => r.differs)).toEqual([]);
	});

	it("resync mode judges each decisive divergence in the recorded context and keeps going", async () => {
		// A recording whose second write was refused by a rule that no longer exists is simulated by
		// rewriting a recorded success into a refusal: today's harness lets it run → one decisive row,
		// then the replay resyncs and the rest of the run matches.
		const root = fixture();
		const events = await record("l1-scaffolded", [
			{ text: "", calls: [call("w1", "write_file", { path: "calculator.js", content: "module.exports = {};\n" })] },
			{ text: "", calls: [call("w2", "write_file", { path: "calculator.js", content: "module.exports = { x: 1 };\n" })] },
			{ text: "", calls: [call("v1", "run_command", { command: "npm test" })] },
			{ text: "Done.", calls: [] },
		], root, "Rewrite calculator.js and run npm test.");
		const doctored = events.map((e) => e.type === "tool.finished" && e.callId === "w2" ? { ...e, ok: false, output: "Refused by retired.rule: no." } : e);
		const out = await replayRun(doctored as never, { fixture: root });
		rmSync(root, { recursive: true, force: true });
		if (out.workspace) rmSync(out.workspace, { recursive: true, force: true });
		const decisive = out.rows.filter((r) => r.decisive);
		expect(decisive.map((r) => r.calls.original[0]?.kind)).toEqual(["refused(retired.rule)"]);
		expect(decisive[0]!.calls.replay[0]?.kind).toBe("ok");
		expect(out.summary.newlyAllowed.some((x) => x.startsWith("write_file"))).toBe(true);
		expect(out.segments).toBe(2);
	});
});

describe("harness bugs found by step-replay (2026-12-17)", () => {
	it("an l3 log re-projects after a restart: the board authority is durable (gpt-6.2-sol-pro l3)", async () => {
		const root = fixture();
		const events = await record("l3-autonomous", [
			{ text: "", calls: [call("p1", "task_replace", { tasks: [{ id: "t1", title: "Multiply", acceptance: { kind: "command", command: "npm test" }, steps: [{ id: "s1", text: "Implement multiply in `calculator.js`" }, { id: "s2", text: "Run the test suite" }] }] })] },
			{ text: "", calls: [call("w1", "write_file", { path: "calculator.js", content: "module.exports = { multiply: (a, b) => a * b };\n" })] },
			{ text: "", calls: [call("u1", "task_step_update", { taskId: "t1", stepId: "s1", status: "done" })] },
			{ text: "Done.", calls: [] },
		], root, "Add multiply.");
		rmSync(root, { recursive: true, force: true });
		expect(events.some((e) => e.type === "step.updated" && e.to === "done")).toBe(true);
		// The live loop relaxed the ledger in memory; a fresh projection must reach the same verdict from the log.
		expect(() => project(events)).not.toThrow();
		expect(project(events).ledger.relaxed).toBe(true);
	});

	it("a pathless run step in a task with a command acceptance closes on that command (code-multiply l3)", async () => {
		const root = fixture();
		mkdirSync(path.join(root, "x"), { recursive: true });
		const events = await record("l3-autonomous", [
			{ text: "", calls: [call("p1", "task_replace", { tasks: [{ id: "t1", title: "Multiply", acceptance: { kind: "command", command: "npm test" }, steps: [{ id: "s1", text: "Run the test suite", signal: { tool: "run_command" } }] }] })] },
			{ text: "Done.", calls: [] },
		], root, "Add multiply.");
		rmSync(root, { recursive: true, force: true });
		const created = events.find((e) => e.type === "task.created") as { task: { steps: { signal?: { tool: string; path?: string } }[] } } | undefined;
		expect(created?.task.steps[0]?.signal).toEqual({ tool: "run_command", path: "npm test" });
	});
});
