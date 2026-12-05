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

describe("stripping removes writes, never reads", () => {
	it("after a non-read loop strips, the next turn still offers read_file and withholds write_file and lookup", async () => {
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
		expect(verdicts).toContain("strip");
		const afterStrip = offered.at(-1) ?? [];
		expect(afterStrip).toContain("read_file");
		expect(afterStrip).not.toContain("write_file");
		expect(afterStrip).not.toContain("lookup");
	});
});
