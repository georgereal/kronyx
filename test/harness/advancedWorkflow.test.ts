import { expect, it } from "vitest";
import type { ModelRequest } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";

it("offers the text edit recommended after a range refusal without a balanced alternative", async () => {
	const requests: ModelRequest[] = [];
	const loop = new HarnessLoop({
		runId: "r", log: new MemoryEventLog(() => 1), writable: true,
		tools: {
			specs: () => ["edit_file", "replace_lines"].map(name => ({ name, description: "", inputSchema: {} })),
			execute: async () => ({ ok: false, output: "The file would no longer balance (it was balanced before), so nothing was written. No range of the file fits this new_text with every block kept whole." }),
		},
		model: { complete: async req => {
			requests.push(req);
			return requests.length === 1 ? { text: "", toolCalls: [{ callId: "c", name: "replace_lines", input: { path: "a.ts", start_line: 1, end_line: 3, new_text: "if (ok) {" } }] } : { text: "done", toolCalls: [] };
		} },
	});
	await loop.run("Change a.ts");
	expect(requests[1]?.tools.map(t => t.name)).toContain("edit_file");
	// Both stay on offer after one refusal: another tool list is another request to the provider's cache.
	expect(requests[1]?.tools).toEqual(requests[0]?.tools);
});
