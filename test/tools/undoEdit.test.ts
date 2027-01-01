/** Every edit that can be placed is written. One that breaks its file is corrected by the model or taken back (excel-focus-r3). */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { parserOf } from "../../src/languages";
import { createFileTools } from "../../src/tools/fileTools";
import { editHistory } from "../../src/tools/undoEdits";

function workspace(file: string, src?: string) {
	const root = mkdtempSync(path.join(tmpdir(), "undo-"));
	if (src !== undefined) writeFileSync(path.join(root, file), src);
	const tools = new Map(createFileTools({ root, syntax: parserOf }).map((t) => [t.name, t as unknown as { execute(i: unknown, c: unknown): Promise<unknown> }]));
	const call = async (name: string, input: object = {}) => { try { return { ok: true, out: String(await tools.get(name)!.execute({ path: file, ...input }, {})) }; } catch (e) { return { ok: false, out: (e as Error).message }; } };
	return { root, call, text: () => readFileSync(path.join(root, file), "utf8"), put: (t: string) => writeFileSync(path.join(root, file), t), there: () => existsSync(path.join(root, file)) };
}

const SAMPLES = {
	"Rows.java": { src: "class Rows {\n    int count(String s) {\n        if (s == null) {\n            return 0;\n        }\n        return s.length();\n    }\n}\n", line: 6, open: "        return Math.max(1, s.length();", fixed: "        return Math.max(1, s.length());", broken: "        return s.length() +;", range: [3, 5], block: "        if (s == null || s.isEmpty()) {\n            return 0;" },
	"rows.ts": { src: "export function count(s: string) {\n  if (!s) {\n    return 0;\n  }\n  return s.length;\n}\n", line: 5, open: "  return Math.max(1, s.length;", fixed: "  return Math.max(1, s.length);", broken: "  return s.length +;", range: [2, 4], block: "  if (!s || s === \"-\") {\n    return 0;" },
	"rows.py": { src: "def count(s):\n    if not s:\n        return 0\n    return len(s)\n", line: 4, open: "    return max(1, len(s)", fixed: "    return max(1, len(s))", broken: "    return len(s) +", range: undefined, block: "" },
};

describe.each(Object.entries(SAMPLES))("%s", (file, x) => {
	it("a bracket left open is closed by the harness, and said", async () => {
		const w = workspace(file, x.src);
		const r = await w.call("replace_lines", { start_line: x.line, end_line: x.line, new_text: x.open });
		expect(r.ok).toBe(true);
		expect(r.out).toContain("the harness wrote it as");
		expect(w.text().split("\n")[x.line - 1]).toBe(x.fixed);
	});
	it("an edit that breaks the file is written, and one call takes it back", async () => {
		for (const [tool, input] of [["replace_lines", { start_line: x.line, end_line: x.line, new_text: x.broken }], ["edit_file", { edits: [{ old_text: x.src.split("\n")[x.line - 1]!, new_text: x.broken }] }]] as const) {
			const w = workspace(file, x.src);
			const r = await w.call(tool, input);
			expect(r.ok).toBe(true);
			expect(r.out).toMatch(/The edit is written, and \S+ no longer parses.*undo_edit/);
			expect(w.text()).toContain(x.broken);
			expect((await w.call("undo_edit")).out).toMatch(/^Undone: /);
			expect(w.text()).toBe(x.src);
			expect((await w.call("undo_edit")).out).toContain("There is no edit");
		}
	});
	it("a block whose closing line was left out is closed", async () => {
		if (!x.range) return;
		const w = workspace(file, x.src);
		const r = await w.call("replace_lines", { start_line: x.range[0], end_line: x.range[1], new_text: x.block });
		expect(r.ok).toBe(true);
		expect(w.text()).toBe([...x.src.split("\n").slice(0, x.range[0]! - 1), x.block, x.src.split("\n")[x.range[1]! - 1], ...x.src.split("\n").slice(x.range[1])].join("\n"));
	});
});

describe("undo_edit", () => {
	it("goes one edit further back each time, and removes a file the edit created", async () => {
		const w = workspace("a.txt");
		await w.call("write_file", { content: "one\n" });
		await w.call("edit_file", { edits: [{ old_text: "one", new_text: "two" }] });
		await w.call("undo_edit");
		expect(w.text()).toBe("one\n");
		expect((await w.call("undo_edit")).out).toContain("did not exist before");
		expect(w.there()).toBe(false);
	});
	it("takes a fix the harness made on top of the edit with it, and keeps what something else changed", async () => {
		const src = "a\nb\nc\nd\ne\nf\ng\nh\n";
		const w = workspace("a.txt", src);
		await w.call("replace_lines", { start_line: 2, end_line: 2, new_text: "B" });
		editHistory(w.root).harnessWrote("a.txt", w.text(), w.text().replace("B", "import x\nB"));
		w.put(src.replace("b", "import x\nB").replace("h", "H"));
		const r = await w.call("undo_edit");
		expect(r.out).toContain("What something else changed in the file since is kept");
		expect(w.text()).toBe(src.replace("h", "H"));
	});
	it("an edit that changes nothing says so and is nothing to take back", async () => {
		const w = workspace("a.txt", "one\ntwo\n");
		expect((await w.call("replace_lines", { start_line: 1, end_line: 1, new_text: "one" })).out).toMatch(/^Nothing changed: /);
		expect((await w.call("undo_edit")).out).toContain("There is no edit");
	});
});
