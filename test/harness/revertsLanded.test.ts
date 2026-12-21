import { describe, expect, it } from "vitest";
import type { ModelPort, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";

// A write-back of text a landed edit replaced is a note, never a refusal: the edit still runs.

const OLD = "XSSFSheetXMLHandler sheetHandler = new XSSFSheetXMLHandler(styles, sst, handler, formatter, false);";
const B = "XSSFSheetXMLHandler sheetHandler = new XSSFSheetXMLHandler(null, sst, handler, formatter, false);";
const A = "XSSFSheetXMLHandler sheetHandler = new XSSFSheetXMLHandler(comments, sst, handler, formatter, false);";
const path = "src/main/java/A.java";

function run(calls: Array<{ id: string; old: string; new: string }>) {
	const script = calls.map((c) => ({ text: "", toolCalls: [{ callId: c.id, name: "edit_file", input: { path, edits: [{ old_text: c.old, new_text: c.new }] } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }));
	script.push({ text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } } as never);
	const model: ModelPort = { async complete() { return (script.shift() ?? { text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }) as never; } };
	const executed: string[] = [];
	const tools: ToolPort = {
		specs: () => [{ name: "edit_file", description: "", inputSchema: {} }],
		execute: async (_name, input) => {
			executed.push(JSON.stringify(input));
			return { ok: true, output: "Edited " + path + ": applied 1 of 1 edits." };
		},
	};
	const log = new MemoryEventLog(() => 1);
	return { executed, log, loop: new HarnessLoop({ runId: "rv", log, model, tools, writable: true } as never) };
}

describe("edit.reverts-landed", () => {
	it("notes a write-back of text a landed edit replaced, and still runs the edit", async () => {
		// B lands, A replaces B, then B is written back (the R8 shape).
		const { loop, log, executed } = run([
			{ id: "e1", old: OLD, new: B },
			{ id: "e2", old: B, new: A },
			{ id: "e3", old: A, new: B },
		]);
		await loop.run("fix the constructor").catch(() => undefined);
		const events = await log.read();
		const notes = events.filter((e) => e.type === "steer.note" && e.rule === "edit.reverts-landed");
		expect(notes.length).toBe(1);
		expect(notes[0]?.type === "steer.note" && notes[0].text).toMatch(/writes back text your edit at turn \d+ replaced/);
		expect(events.some((e) => e.type === "tool.finished" && e.name === "edit_file" && e.ok === false)).toBe(false);
		expect(executed.length).toBe(3);
	});

	it("ordinary successive edits to the same file are not flagged", async () => {
		const { loop, log, executed } = run([
			{ id: "e1", old: OLD, new: B },
			{ id: "e2", old: B, new: A },
		]);
		await loop.run("fix the constructor").catch(() => undefined);
		const events = await log.read();
		expect(events.some((e) => e.type === "steer.note" && e.rule === "edit.reverts-landed")).toBe(false);
		expect(executed.length).toBe(2);
	});
});
