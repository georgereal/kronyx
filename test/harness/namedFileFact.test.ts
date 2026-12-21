/**
 * r37: the task named repos.csv, a root listing showed it, and the listing aged out of the request, so the
 * model ran a whole-disk find for it. A listing that shows a file the task names must leave a fact.
 */
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelResponse, ToolPort, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";

const listSpec: ToolSpec = { name: "list_files", description: "", inputSchema: {} };

describe("named-file fact", () => {
	it("a listing that shows a file the task names records where the file is", async () => {
		const turns: Array<Partial<ModelResponse>> = [
			{ text: "", toolCalls: [{ callId: "l1", name: "list_files", input: {} }] },
			{ text: "done", toolCalls: [] },
		];
		const queue = [...turns];
		const model: ModelPort = {
			async complete() {
				const next = queue.shift() ?? { text: "done", toolCalls: [] };
				return { text: next.text ?? "", toolCalls: next.toolCalls ?? [], usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
			},
		};
		const tools: ToolPort = {
			specs: () => [listSpec],
			execute: async () => ({ ok: true, output: ".DS_Store\nREADME.md\nrepos.csv\nsrc/\n(3 entries)" }),
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools, verifier: { check: async () => ({ ok: true, detail: "ok" }) } });
		await loop.run("Run the program on the provided repos.csv and print the rows.");
		const notes = (await log.read()).flatMap((e) => (e.type === "steer.note" && e.rule === "workspace.path-fact" ? [e.text] : []));
		expect(notes.join("\n")).toMatch(/repos\.csv is at repos\.csv in the workspace\./);
	});
});
