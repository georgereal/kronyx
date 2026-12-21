import { describe, expect, it } from "vitest";
import type { ModelPort, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { runHarness } from "../../src/harness/core/runner";

// `pace` is an interactive-only pause before each model turn. It must reach the loop through
// runHarness (the runner rebuilds deps field by field), and a run without it must not pause.

const readTool: ToolPort = {
	specs: () => [{ name: "read_file", description: "", inputSchema: {}, parallel: true }],
	execute: async (name, input) => ({ ok: true, output: `${name} ${JSON.stringify(input)}` }),
};

function model(turns: Array<{ text?: string; calls?: Array<{ callId: string; name: string; input: unknown }> }>): ModelPort {
	const queue = [...turns];
	return {
		complete: async () => {
			const next = queue.shift() ?? { text: "done" };
			return { text: next.text ?? "", toolCalls: next.calls ?? [], usage: { inputTokens: 20, outputTokens: 4, cachedTokens: 0 } };
		},
	};
}

describe("pace: interactive pause between turns", () => {
	it("runHarness forwards pace, and it is called once per model turn", async () => {
		let paused = 0;
		await runHarness(
			{
				runId: "pace-1", log: new MemoryEventLog(() => 1), tools: readTool, emit: () => {}, nudgeWrites: false,
				model: model([{ calls: [{ callId: "c1", name: "read_file", input: { path: "a.ts" } }] }, { text: "found it" }]),
				pace: async () => { paused++; },
			},
			"task",
		);
		expect(paused).toBe(2);
	});

	it("without pace, the run does not pause (unattended eval default)", async () => {
		const started = Date.now();
		const outcome = await runHarness(
			{
				runId: "pace-2", log: new MemoryEventLog(() => 1), tools: readTool, emit: () => {}, nudgeWrites: false,
				model: model([{ calls: [{ callId: "c1", name: "read_file", input: { path: "a.ts" } }] }, { text: "found it" }]),
			},
			"task",
		);
		expect(outcome.status).toBe("completed");
		expect(Date.now() - started).toBeLessThan(2000);
	});
});
