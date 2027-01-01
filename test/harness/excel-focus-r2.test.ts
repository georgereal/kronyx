import { describe, expect, it } from "vitest";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { announcedCall } from "../../src/harness/tools/announced";

describe("a reply that ends by announcing a call", () => {
	it.each([
		"I need to change line 225 from:\n`a`\nto:\n`b`\n\nLet me apply this edit:",
		"Let me add the field to the class:\n\n\n\n\nI'll add `private int col = 0;` to the class fields in `Sheet`:",
		"The handler has no field.\n\nNow I'll apply the fix to `rows.py`:",
		"The import is missing. I'll add it to `src/rates.ts`.",
		"I'll change it to:\n```java\nint n = 0;\n```",
		"So the next step is clear. Now let me run the tests",
	])("%#", (text) => expect(announcedCall(text)).toBeTruthy());
	it.each([
		"I added the field and the tests pass.",
		"Everything is in place. Let me know if you want another format.",
		"Should I also change the header?",
		"I'll add a header if you want one.",
		"First I'll read the file.\n\nThe file is right: r1 is met by `read`.",
		"All three requirements are met: DONE r1 r2 r3",
		"The reader lets the caller update rows.",
	])("not: %s", (text) => expect(announcedCall(text)).toBeUndefined());
});

describe("such a reply is asked for its call", () => {
	const run = async (texts: string[], thinking = true) => {
		let n = 0;
		const asked: Array<string | undefined> = [];
		const model = { async complete(req: { toolChoice?: unknown }) {
			asked.push(req.toolChoice as string | undefined);
			const i = n++;
			const write = { callId: `c${i}`, name: "write_file", input: { path: `src/a${i}.ts`, content: `export const a${i} = ${i};\n` } };
			return i === 0 || texts[i - 1] === undefined ? { text: i ? "Added both files." : "", toolCalls: i ? [] : [write], usage: { inputTokens: 1, outputTokens: 1 } } : { text: texts[i - 1]!, toolCalls: texts[i - 1] === "" ? [write] : [], usage: { inputTokens: 1, outputTokens: 1 } };
		} };
		const tools = { specs: () => ["write_file", "read_file"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async (name: string) => ({ ok: true, output: `${name} ok ${n}` }) };
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools, writable: true, behavior: { ...defaultBehavior(), ...(thinking ? { thinking: { plan: "low", firstWrite: "low", afterEmpty: "none" } } : {}) }, limits: { maxTurns: 12 } } as never);
		await loop.run("Add src/a0.ts and src/a2.ts.");
		const events = await log.read();
		return { asked, notes: events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "call.not-made").map((e) => (e as { text: string }).text), refused: events.filter((e) => e.type === "stop.refused").length };
	};
	it("says that nothing changed, requires a call, and counts no stop", async () => {
		const r = await run(["The second file is missing.\n\nLet me write it:", ""]);
		expect(r.notes).toHaveLength(1);
		expect(r.notes[0]).toContain('ends with "Let me write it:" and holds no tool call, so nothing was done and no file changed');
		expect(r.asked[1]).not.toBe("required");
		expect(r.asked[2]).toBe("required");
		expect(r.asked[3]).not.toBe("required");
		expect(r.refused).toBe(0);
	});
	it("three times in a row at most", async () => {
		const said = ["Let me write src/a2.ts now:", "I'll create the second file, src/a2.ts:", "Now I'll add the missing constant:", "Next, let me edit the index:", "Let me open the other module first:"];
		const r = await run(said);
		expect(r.notes).toHaveLength(3);
	});
});
