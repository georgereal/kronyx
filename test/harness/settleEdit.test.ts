/** Edits the recorded runs sent that left a file broken or with a block twice (replay-score, 66 of 2189 edits). */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { failedEditMove } from "../../src/context/adapters/harnessProjection";
import { createFileTools } from "../../src/tools/fileTools";
import { parserOf } from "../../src/languages";
import { javaSyntax } from "../../src/languages/java/javaSyntax";
import { copiedBlock, settleEdit } from "../../src/tools/settleEdit";

const SRC = `class T {
    void run(java.util.List<String> args) {
        for (String arg : args) {
            if (arg.startsWith("--")) {
                System.err.println("Unknown option: " + arg);
                continue;
            }
            System.out.println("file " + arg);
        }
    }
}
`;
function workspace(src = SRC) {
	const root = mkdtempSync(path.join(tmpdir(), "settle-"));
	writeFileSync(path.join(root, "T.java"), src);
	const tools = new Map(createFileTools({ root, syntax: parserOf }).map((t) => [t.name, t as unknown as { execute(i: unknown, c: unknown): Promise<unknown> }]));
	const call = async (name: string, input: object) => {
		try { return { ok: true, out: String(await tools.get(name)!.execute({ path: "T.java", ...input }, {})) }; } catch (e) { return { ok: false, out: (e as Error).message }; }
	};
	return { root, call, text: () => readFileSync(path.join(root, "T.java"), "utf8") };
}
const edit = (old_text: string, new_text: string) => ({ edits: [{ old_text, new_text }] });

describe("the parser", () => {
	it("counts errors per text and names the first", async () => {
		const [good, bad] = (await javaSyntax([SRC, SRC.replace("continue;", "continue")]))!;
		expect(good).toEqual({ count: 0 });
		expect(bad).toMatchObject({ count: 1, line: 6, error: "';' expected" });
	});
});

describe("a copy of the neighbouring lines is dropped", () => {
	it("several lines written again just above themselves", async () => {
		const w = workspace();
		const block = SRC.split("\n").slice(3, 7).join("\n");
		const r = await w.call("edit_file", edit("        for (String arg : args) {\n", `        for (String arg : args) {\n            String name = arg.trim();\n${block}\n`));
		expect(r.out).toContain("the harness kept one copy");
		expect(w.text().split("Unknown option").length).toBe(2);
		expect(w.text()).toContain("String name = arg.trim();");
	});
	it("every copy one edit script leaves (adv-nemotron-v10-plan-r32 left two)", async () => {
		const w = workspace();
		const twice = (l: string) => ({ old_text: l, new_text: `${l}\n            ${l}` });
		const r = await w.call("edit_file", { edits: [twice('System.out.println("file " + arg);'), twice('System.err.println("Unknown option: " + arg);'), { old_text: "class T {", new_text: "final class T {" }] });
		expect(r.out.split("the harness kept one copy").length).toBe(3);
		expect(w.text()).toBe(SRC.replace("class T", "final class T"));
	});
	it("two equal statements that are both the model's own words stay", () => {
		expect(copiedBlock(["class T {", "}"], ["class T {", "    int first = next();", "    builder.append(x);", "    builder.append(x);", "    int last = next();", "}"])).toBeUndefined();
	});
	it("an edit that only repeats what is there writes nothing, and says so", async () => {
		const w = workspace();
		const r = await w.call("insert_lines", { line: 9, content: '            System.out.println("file " + arg);' });
		expect(r).toMatchObject({ ok: false });
		expect(r.out).toContain("already in T.java");
		expect(w.text()).toBe(SRC);
	});
});

describe("a regex escape Java does not have is corrected", () => {
	it("in a regex call", async () => {
		const w = workspace();
		const r = await w.call("edit_file", edit('System.out.println("file " + arg);', 'System.out.println(arg.replaceAll("\\[x\\]", ""));'));
		expect(r).toMatchObject({ ok: true });
		expect(w.text()).toContain('replaceAll("\\\\[x\\\\]", "")');
		expect(r.out).toContain("the harness wrote it as");
	});
	it("elsewhere the edit is held back: two readings are possible", async () => {
		const w = workspace();
		const r = await w.call("edit_file", edit('"file " + arg', '"\\[file\\] " + arg'));
		expect(r.out).toContain("illegal escape character");
		expect(w.text()).toBe(SRC);
	});
});

describe("an edit that stops the file from parsing is held back", () => {
	const BAD = edit("continue;", "continue 5 now;");
	it("names the line, and the third try goes through", async () => {
		const w = workspace();
		const first = await w.call("edit_file", BAD);
		expect(first.ok).toBe(false);
		expect(first.out).toMatch(/T\.java would no longer parse, and it does now\. Line 6 would be `continue 5 now;`/);
		expect(w.text()).toBe(SRC);
		expect((await w.call("edit_file", BAD)).ok).toBe(false);
		expect((await w.call("edit_file", BAD)).ok).toBe(true);
	});
	it("a file that is already broken takes any edit", async () => {
		const w = workspace(SRC.replace("continue;", "continue 5 now;"));
		expect((await w.call("edit_file", edit('"file " + arg', '"file " arg +'))).ok).toBe(true);
	});
	it("without a JDK, and for other languages, the edit is written as sent", async () => {
		const after = SRC.replace("continue;", "continue");
		expect(await settleEdit("T.java", SRC, after, async () => undefined)).toEqual({ text: after, notes: [] });
		expect(await settleEdit("t.py", "a = 1", "a = = 1", javaSyntax)).toEqual({ text: "a = = 1", notes: [] });
	});
	it("Next names that line and not a wrong old_text", async () => {
		const w = workspace();
		const output = `tool error: ${(await w.call("edit_file", BAD)).out}`;
		const state = { messages: [{ kind: "assistant", seq: 1, text: "", toolCalls: [] }, { kind: "tool", seq: 2, callId: "e", name: "edit_file", ok: false, output }], ledger: { tasks: {}, order: [] } } as never;
		const next = failedEditMove(state, new Map<string, unknown>([["e", { path: "T.java", ...BAD }]])) ?? "";
		expect(next).toContain("your edit to T.java was not written, and the file is unchanged");
		expect(next).toContain("Line 6 would be `continue 5 now;`");
		expect(next).not.toContain("old_text");
	});
});
