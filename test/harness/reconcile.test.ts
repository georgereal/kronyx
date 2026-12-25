/**
 * The stop-time reconciliation round: with open work at a stop, the harness asks the model per open step
 * (with its evidence), closes the steps the model claims, and does not repeat the round.
 */
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelRequest, ModelResponse, ToolCall, ToolPort, ToolSpec, VerifierPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";

const readSpec: ToolSpec = { name: "read_file", description: "", inputSchema: {}, parallel: true };
const tools: ToolPort = {
	specs: () => [readSpec],
	execute: async () => ({ ok: true, output: "ok" }),
};
const failing: VerifierPort = { check: async () => ({ ok: false, detail: "AssertionError: still red" }) };

function scripted(steps: Array<Partial<ModelResponse>>) {
	const queue = [...steps];
	const requests: ModelRequest[] = [];
	const model: ModelPort = {
		async complete(req) {
			requests.push(req);
			const next = queue.shift() ?? { text: "done", toolCalls: [] };
			return { text: next.text ?? "", toolCalls: next.toolCalls ?? [], usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	return { model, requests };
}

const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const PLAN_JSON = JSON.stringify({
	tasks: [
		{
			id: "inv1",
			title: "Read and change",
			acceptance: { kind: "command", command: "npm test" },
			steps: [
				{ id: "s1", text: "read the files", signal: { tool: "read_file" } },
				{ id: "s2", text: "review the diff" },
			],
		},
	],
});

describe("stop-time reconciliation round", () => {
	it("closes a step the model claims as done, with a reconciled reason, and asks only once", async () => {
		const log = new MemoryEventLog();
		const m = scripted([
			{ text: PLAN_JSON, toolCalls: [] },
			{ text: "", toolCalls: [call("r", "read_file", { path: "a.ts" })] },
			{ text: "done", toolCalls: [] },
			{ text: JSON.stringify({ steps: [{ task: "inv1", step: "s2", done: true, reason: "diff reviewed" }] }), toolCalls: [] },
			{ text: "still stopping", toolCalls: [] },
			{ text: "still stopping", toolCalls: [] },
			{ text: "still stopping", toolCalls: [] },
		]);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: failing, writable: true });
		await loop.run("change things", undefined, undefined, { plan: true });

		const events = await log.read();
		const statusNotes = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "board.status");
		expect(statusNotes).toHaveLength(1);

		const s2Done = events.find((e) => e.type === "step.updated" && (e as { stepId?: string }).stepId === "s2" && (e as { to?: string }).to === "done") as
			| { reason?: string }
			| undefined;
		expect(s2Done?.reason).toMatch(/^reconciled: model's claim, no passing run since its last change — diff reviewed$/);

		// The status request carries the harness's evidence for each open step.
		const statusText = statusNotes[0] && (statusNotes[0] as { text?: string }).text;
		expect(statusText).toContain("no passing run of the acceptance command since your last change");
		expect(statusText).toContain('"step":"s2"');
	});

	it("a passing acceptance closes only the signaled step; the signal-free step waits for the model's answer", async () => {
		const log = new MemoryEventLog();
		const passing: VerifierPort = { check: async () => ({ ok: true, detail: "passed" }) };
		const m = scripted([
			{ text: PLAN_JSON, toolCalls: [] },
			{ text: "", toolCalls: [call("r", "read_file", { path: "a.ts" })] },
			{ text: "done", toolCalls: [] },
			{ text: JSON.stringify({ steps: [] }), toolCalls: [] },
			{ text: "done", toolCalls: [] },
			{ text: "done", toolCalls: [] },
		]);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: passing, writable: true });
		await loop.run("change things", undefined, undefined, { plan: true });
		const events = await log.read();
		const closed = (stepId: string) => events.find((e) => e.type === "step.updated" && (e as { stepId?: string }).stepId === stepId && (e as { to?: string }).to === "done");
		expect(closed("s1")).toBeDefined();
		expect(closed("s2")).toBeUndefined();
	});
});
