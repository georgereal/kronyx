/**
 * Completion from verified evidence (csv-solar-v21): once a command acceptance passes and nothing changes,
 * the run completes; a replan is refused; a signaled step whose file was never written stays open.
 */
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelRequest, ModelResponse, ToolCall, ToolPort, ToolSpec, VerifierPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";

const specs: ToolSpec[] = [
	{ name: "write_file", description: "", inputSchema: {} },
	{ name: "run_command", description: "", inputSchema: {} },
];
const tools: ToolPort = { specs: () => specs, execute: async () => ({ ok: true, output: "ok" }) };
const pass: VerifierPort = { check: async () => ({ ok: true, detail: "passed" }) };

function scripted(steps: Array<Partial<ModelResponse>>): ModelPort {
	const queue = [...steps];
	return {
		async complete(_req: ModelRequest) {
			const next = queue.shift();
			if (!next) throw new Error("model called more times than scripted");
			return { text: next.text ?? "", toolCalls: next.toolCalls ?? [], usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
}

const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const acting = (...toolCalls: ToolCall[]): Partial<ModelResponse> => ({ toolCalls });
const finish = (): Partial<ModelResponse> => ({ text: "Done.", toolCalls: [] });

const PLAN = JSON.stringify({
	tasks: [{ id: "t1", title: "Add the module", acceptance: { kind: "command", command: "npm test" }, steps: [{ id: "s1", text: "Write `src/a.ts`", signal: { tool: "write_file", path: "src/a.ts" } }] }],
});

describe("completion from verified evidence", () => {
	it("a passing acceptance with no change since closes the task, refuses a replan, and completes the run", async () => {
		const log = new MemoryEventLog(() => 1);
		const model = scripted([
			{ text: PLAN, toolCalls: [] },
			acting(call("w", "write_file", { path: "src/a.ts", content: "export const a = 1;" })),
			acting(call("c", "run_command", { command: "npm test" })),
			acting(call("r", "task_replace", { tasks: [{ id: "t2", title: "More", acceptance: { kind: "command", command: "npm test" }, steps: [] }] })),
			finish(),
		]);
		const loop = new HarnessLoop({ runId: "r", log, model, tools, verifier: pass, writable: true, workspaceRoot: "/ws" } as never);
		await loop.run("add the module", undefined, undefined, { plan: true });
		const events = await log.read();
		expect(events.some((e) => e.type === "task.updated" && (e as { to?: string }).to === "done")).toBe(true);
		const replan = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "r") as { ok?: boolean; output?: string } | undefined;
		expect(replan?.ok).toBe(false);
		expect(replan?.output).toContain("already passed");
		expect(events.some((e) => e.type === "run.status" && (e as { status?: string }).status === "completed")).toBe(true);
	});

	it("a signaled step whose file was never written is not closed by a pass", async () => {
		const log = new MemoryEventLog(() => 1);
		const model = scripted([
			{ text: PLAN, toolCalls: [] },
			acting(call("c", "run_command", { command: "npm test" })),
			finish(), finish(), finish(), finish(),
		]);
		const loop = new HarnessLoop({ runId: "r", log, model, tools, verifier: pass, writable: true, workspaceRoot: "/ws" } as never);
		const outcome = await loop.run("add the module", undefined, undefined, { plan: true });
		expect(loop.projection.ledger.tasks.t1?.steps[0]?.status).not.toBe("done");
		expect(outcome.status).not.toBe("completed");
	});
});
