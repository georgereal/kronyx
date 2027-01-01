import { describe, expect, it } from "vitest";
import type { ModelPort, ToolPort, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";

const specs: ToolSpec[] = [
	{ name: "read_file", description: "", inputSchema: { type: "object" } },
	{ name: "write_file", description: "", inputSchema: { type: "object" } },
	{ name: "lookup", description: "", inputSchema: { type: "object" } },
];
const tools: ToolPort = { specs: () => specs, execute: async () => ({ ok: true, output: "same content" }) };

describe("a repeated call takes no tool away", () => {
	it("the next turn offers every tool", async () => {
		const offered: string[][] = [];
		let turn = 0;
		const model: ModelPort = {
			complete: async (req) => {
				turn++;
				offered.push((req.tools ?? []).map((t) => t.name));
				if (turn <= 5) return { text: "", toolCalls: [{ callId: `l${turn}`, name: "lookup", input: { q: "same" } }] };
				return { text: "done", toolCalls: [] };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools });
		await loop.run("look it up");
		const verdicts = (await log.read()).filter((e) => e.type === "loop.verdict").map((e) => (e as { level: string }).level);
		expect(verdicts).toContain("block");
		const afterStrip = offered.at(-1) ?? [];
		for (const name of ["read_file", "write_file", "lookup"]) expect(afterStrip).toContain(name);
	});
});
