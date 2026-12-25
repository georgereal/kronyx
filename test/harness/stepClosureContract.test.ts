/**
 * The step-closure contract (src/harness/core/loop.ts):
 *  1. A signaled step closes only on a call that matches its own signal; a pass counts only for run_command signals.
 *  2. A signal-free step closes only on the model's claim (task_step_update, task_update done, the stop-time round),
 *     recorded with a reconciled reason. Exception: synthesis steps on investigation-only boards.
 *  3. No step closes on another step's evidence.
 */
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelResponse, ToolCall, ToolPort, VerifierPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";

const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
function scripted(steps: Array<Partial<ModelResponse>>): ModelPort {
	const queue = [...steps];
	return {
		async complete() {
			const next = queue.shift() ?? { text: "done", toolCalls: [] };
			return { text: next.text ?? "", toolCalls: next.toolCalls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
		},
	};
}
const tools: ToolPort = {
	specs: () => ["write_file", "read_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })),
	execute: async () => ({ ok: true, output: "ok" }),
};
const pass: VerifierPort = { check: async () => ({ ok: true, detail: "passed" }) };
const done = (events: Array<{ type: string }>, taskId: string, stepId: string) =>
	events.find((e) => e.type === "step.updated" && (e as { taskId?: string }).taskId === taskId && (e as { stepId?: string }).stepId === stepId && (e as { to?: string }).to === "done") as
		| { callIds?: string[]; reason?: string }
		| undefined;

describe("step-closure contract", () => {
	it("a call that matches one step's signal does not close the signal-free step before it", async () => {
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r", log, tools, verifier: pass, writable: true,
			model: scripted([
				{ toolCalls: [call("c", "task_create", { id: "t1", title: "work", acceptance: { kind: "command", command: "npm test" }, steps: [
					{ id: "s1", text: "Review the existing behaviour and note the constraints" },
					{ id: "s2", text: "Write src/a.ts", signal: { tool: "write_file", path: "src/a.ts" } },
				] })] },
				{ toolCalls: [call("w", "write_file", { path: "src/a.ts", content: "x" })] },
			]),
		});
		await loop.run("do it");
		const events = await log.read();
		expect(done(events, "t1", "s2")?.callIds).toEqual(["w"]);
		// s1 never closes on s2's write; it closes only on the model's own claim.
		const s1 = done(events, "t1", "s1");
		expect(s1 === undefined || /^reconciled:/.test(s1.reason ?? "")).toBe(true);
		expect(s1?.callIds ?? []).not.toContain("w");
	});

	it("closing a task on a passing check settles each step on its own evidence and names a step with none", async () => {
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r", log, tools, verifier: pass, writable: true,
			model: scripted([
				{ toolCalls: [call("c", "task_create", { id: "t1", title: "work", acceptance: { kind: "command", command: "npm test" }, steps: [
					{ id: "s1", text: "Note the constraints" },
					{ id: "s2", text: "Write src/b.ts", signal: { tool: "write_file", path: "src/b.ts" } },
				] })] },
				{ toolCalls: [call("u", "task_update", { id: "t1", status: "done" })] },
			]),
		});
		await loop.run("do it");
		const events = await log.read();
		// The signal-free step closes on the model's close of the task, recorded as its claim.
		expect(done(events, "t1", "s1")?.reason).toMatch(/^reconciled: closed with the task by the model/);
		// The write step's file was never written: the pass is not its evidence, so it stays open and is named.
		expect(done(events, "t1", "s2")).toBeUndefined();
		const refusal = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "u") as { ok?: boolean; output?: string } | undefined;
		expect(refusal?.ok).toBe(false);
		expect(refusal?.output).toContain('s2 "Write src/b.ts"');
	});
});

describe("stop with open work", () => {
	it("a text-only stop gets one status question, carrying what each signaled step waits for, and no duplicate open-work notes", async () => {
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r", log, tools, verifier: pass, writable: true,
			model: scripted([
				{ toolCalls: [call("c", "task_create", { id: "t1", title: "work", acceptance: { kind: "command", command: "npm test" }, steps: [
					{ id: "s1", text: "Write src/c.ts", signal: { tool: "write_file", path: "src/c.ts" } },
				] })] },
				{ toolCalls: [call("w", "write_file", { path: "src/other.ts", content: "x" })] },
				{ text: "Writing the tests now." },
				{ text: '{"steps":[{"task":"t1","step":"s1","done":false,"reason":"not written"}]}' },
			]),
		});
		await loop.run("do it");
		const events = await log.read();
		const notes = events.filter((e) => e.type === "steer.note") as Array<{ rule: string; text: string }>;
		const firstStatus = events.findIndex((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "board.status");
		expect(firstStatus).toBeGreaterThan(-1);
		expect((events[firstStatus] as unknown as { text: string }).text).toContain('"waitingFor":"a write_file of src/c.ts');
		// Between the stop and the question, nothing else re-lists the open step.
		const stopTurn = events.findLastIndex((e, i) => i < firstStatus && e.type === "model.response");
		const between = events.slice(stopTurn, firstStatus).filter((e) => e.type === "steer.note") as Array<{ rule: string }>;
		expect(between.map((n) => n.rule)).not.toContain("finish.evidence-unmatched");
		expect(notes.some((n) => n.rule === "board.status")).toBe(true);
		// The run does not complete on the announcement.
		expect(done(events, "t1", "s1")).toBeUndefined();
	});
});

/** l1-scaffolded: board forcing is enforce, so a write step waits for a green build before it can close. */
async function enforcing() {
	const { resolveBehaviorProfile } = await import("../../src/harness/behaviors");
	return resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l1-scaffolded", autonomySource: "run" });
}

describe("the harness's own pass counts as green", () => {
	it("a passing acceptance check proves write steps even when the model's own builds were exit-masked", async () => {
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r", log, tools, verifier: pass, writable: true, behavior: await enforcing(),
			model: scripted([
				{ toolCalls: [call("c", "task_create", { id: "t1", title: "work", acceptance: { kind: "command", command: "mvn test" }, steps: [
					{ id: "s1", text: "Write src/A.java", signal: { tool: "write_file", path: "src/A.java" } },
				] })] },
				{ toolCalls: [call("w", "write_file", { path: "src/A.java", content: "class A {}" })] },
				{ toolCalls: [call("m", "run_command", { command: 'mvn -q compile | head; echo "EXIT:$?"' })] },
				{ toolCalls: [call("u", "task_update", { id: "t1", status: "done" })] },
			]),
		});
		await loop.run("do it");
		const events = await log.read();
		expect(done(events, "t1", "s1")?.callIds).toEqual(["w"]);
	});
});
