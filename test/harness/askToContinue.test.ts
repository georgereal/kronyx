/** Harness decision points that belong to the user (token budget, no progress, a stuck loop, the turn limit)
 *  ask a question that says how close the work is, instead of a bare limit stop. */
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelResponse, ToolCall, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";

const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
function scripted(steps: Array<Partial<ModelResponse>>, inputTokens = 1): ModelPort {
	const queue = [...steps];
	return {
		async complete() {
			const next = queue.shift() ?? { text: "done", toolCalls: [] };
			return { text: next.text ?? "", toolCalls: next.toolCalls ?? [], usage: { inputTokens, outputTokens: 1, cachedTokens: 0 } };
		},
	};
}
const tools: ToolPort = {
	specs: () => ["write_file", "read_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })),
	execute: async () => ({ ok: true, output: "ok" }),
};
const script = (): Array<Partial<ModelResponse>> => [
	{ toolCalls: [call("c", "task_create", { id: "t1", title: "work", acceptance: { kind: "none" }, steps: [
		{ id: "s1", text: "Write src/a.ts", signal: { tool: "write_file", path: "src/a.ts" } },
		{ id: "s2", text: "Write src/b.ts", signal: { tool: "write_file", path: "src/b.ts" } },
	] })] },
	{ toolCalls: [call("w1", "write_file", { path: "src/a.ts", content: "x" })] },
	{ toolCalls: [call("w2", "write_file", { path: "src/b.ts", content: "y" })] },
];

describe("asking the user to continue", () => {
	it("the token ceiling pauses on a question that says where the work stands, keeping the precise reason", async () => {
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, tools, writable: true, model: scripted(script(), 600), behavior: { ...defaultBehavior(), inputTokenCeiling: 1000 } });
		await loop.run("do it");
		const events = await log.read();
		const q = events.filter((e) => e.type === "user.question").at(-1) as { questions: Array<{ question: string; options?: string[] }> } | undefined;
		expect(q?.questions[0]?.question).toMatch(/^This run has used 1k input tokens, the budget set for this model\. Progress: 1 of 2 plan steps done — still open: "Write src\/b\.ts"\. 1 file changed\./);
		expect(q?.questions[0]?.options).toEqual(["Continue"]);
		const status = events.filter((e) => e.type === "run.status").at(-1) as { status: string; reason?: string };
		expect(status).toMatchObject({ status: "paused", reason: "budget: 1k input tokens" });
	});

	it("a host that answers Continue keeps the same run going with a fresh allowance", async () => {
		const log = new MemoryEventLog(() => 1);
		const asked: string[] = [];
		const loop = new HarnessLoop({
			runId: "r", log, tools, writable: true, model: scripted(script(), 600), behavior: { ...defaultBehavior(), inputTokenCeiling: 1000 },
			onContinue: async (q) => { asked.push(q); return true; },
		});
		await loop.run("do it");
		const events = await log.read();
		expect(asked.length).toBeGreaterThan(0);
		expect(events.some((e) => e.type === "user.input" && (e as { text?: string }).text === "Continue")).toBe(true);
		// The work finished: both writes ran in this one run.
		expect(events.filter((e) => e.type === "tool.finished" && /^w\d$/.test((e as { callId?: string }).callId ?? ""))).toHaveLength(2);
		expect(events.some((e) => e.type === "user.question")).toBe(false);
	});

	it("the turn limit, with no host card, asks instead of stopping silently", async () => {
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, tools, writable: true, model: scripted(script()), limits: { maxTurns: 2 } as never });
		await loop.run("do it");
		const events = await log.read();
		const q = events.filter((e) => e.type === "user.question").at(-1) as { questions: Array<{ question: string }> } | undefined;
		expect(q?.questions[0]?.question).toMatch(/^This run reached its limit of 2 turns\..*Continue for another 2 turns\?/);
		expect(events.filter((e) => e.type === "run.status").at(-1)).toMatchObject({ status: "paused", reason: "max_turns" });
	});
});
