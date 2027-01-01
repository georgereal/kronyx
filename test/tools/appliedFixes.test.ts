/** The tool makes the edit, looks at the file it leaves, and mends what has one answer (recorded edits of 300 runs). */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { optionLoop } from "../../src/languages/java/program";
import { parserOf } from "../../src/languages";
import { optionVariants, printedText, reordered } from "../../src/harness/tools/optionOrder";
import { createFileTools } from "../../src/tools/fileTools";
import { guessPath } from "../../src/tools/missingPath";

const SRC = `import java.util.ArrayList;
import java.util.List;

class T {
    static List<String> read(String path) {
        List<String> rows = new ArrayList<>();
        // the header comes first
        rows.add(path + " with a header");
        return rows;
    }

    static int size(String text) {
        return text.length();
    }
}
`;
function workspace(src = SRC) {
	const root = mkdtempSync(path.join(tmpdir(), "applied-"));
	writeFileSync(path.join(root, "T.java"), src);
	const tools = new Map(createFileTools({ root, syntax: parserOf }).map((t) => [t.name, t as unknown as { execute(i: unknown, c: unknown): Promise<unknown> }]));
	const call = async (name: string, input: object) => { try { return { ok: true, out: String(await tools.get(name)!.execute({ path: "T.java", ...input }, {})) }; } catch (e) { return { ok: false, out: (e as Error).message }; } };
	return { call, edit: (old_text: string, new_text: string) => call("edit_file", { edits: [{ old_text, new_text }] }), text: () => readFileSync(path.join(root, "T.java"), "utf8") };
}

describe("brackets", () => {
	it("one `}` too many at the end is left out, and said", async () => {
		const w = workspace();
		const r = await w.edit("        return text.length();", "        if (text == null) {\n            return 0;\n        }\n        return text.length();\n    }");
		expect(r).toMatchObject({ ok: true });
		expect(r.out).toContain("had one `}` too many");
		expect(r.out).toMatch(/^Edited T\.java: applied 1 of 1 edits\./);
		expect(w.text()).toBe(SRC.replace("        return text.length();", "        if (text == null) {\n            return 0;\n        }\n        return text.length();"));
	});
	it("a new method left open is closed before the next one", async () => {
		const w = workspace();
		const r = await w.edit("    static int size(String text) {", "    static int twice(int n) {\n        return n * 2;\n\n    static int size(String text) {");
		expect(r.out).toContain("the harness added it");
		expect(w.text()).toContain("        return n * 2;\n    }\n\n    static int size(String text) {");
	});
	it("a block inside a method it did not add is written, and the model says where it ends: that is not certain (l1-se-qwen-or-r7)", async () => {
		const w = workspace();
		const r = await w.edit("    static int size(String text) {\n        return text.length();", "    static int size(String text) {\n        try {\n            return text.length();");
		expect(r.ok).toBe(true);
		expect(r.out).toMatch(/The edit is written, and T\.java no longer parses.*undo_edit \(path "T\.java"\)/);
		expect(w.text()).toContain("        try {\n            return text.length();");
		expect((await w.call("undo_edit", {})).out).toContain("reads as it did before your last edit");
		expect(w.text()).toBe(SRC);
	});
});

describe("what the edit changed", () => {
	it("a comment only: the program is the same", async () => {
		const w = workspace();
		expect((await w.edit("        // the header comes first", "        // header first, then rows")).out).toContain("Only comments or blank lines changed");
		expect((await w.edit('" with a header"', '" // with a header"')).out).not.toContain("Only comments");
	});
	it("a slip in one line of old_text is applied where the parser agrees; another name is not", async () => {
		const w = workspace();
		const old = '        List<String> rows = new ArrayArrayList<>();\n        // the header comes first\n        rows.add(path + " with a header");\n        return rows;';
		const r = await w.edit(old, old.replace("ArrayArrayList", "ArrayList").replace("return rows;", "return List.copyOf(rows);"));
		expect(r).toMatchObject({ ok: true });
		expect(w.text()).toContain("return List.copyOf(rows);");
		expect((await w.edit("    static int run(String text) {", "    static long run(String text) {")).ok).toBe(false);
	});
	it("a line that already stands just outside the range is not written twice", async () => {
		const w = workspace();
		await w.call("read_file", {});
		const r = await w.call("replace_lines", { start_line: 9, end_line: 9, new_text: '        rows.add(path + " with a header");\n        return List.copyOf(rows);' });
		expect(r).toMatchObject({ ok: true });
		expect(w.text().match(/with a header/g)).toHaveLength(1);
	});
});

describe("an edit without a path", () => {
	const files: Record<string, string> = { "A.java": "class A { int one; }", "B.java": "class B { int one; int two; }" };
	const guess = (input: object) => guessPath("edit_file", input, Object.keys(files), (f) => files[f]);
	it("goes to the one file that holds the text", () => {
		expect(guess({ edits: [{ old_text: "int two;", new_text: "long two;" }] })).toMatchObject({ path: "B.java" });
	});
	it("is asked about when several hold it, or none", () => {
		const both = guess({ edits: [{ old_text: "int one;", new_text: "long one;" }] })!;
		expect(both.path).toBeUndefined();
		expect(both.note).toContain("A.java and in B.java");
		expect(guess({ edits: [{ old_text: "int three;", new_text: "" }] })!.path).toBeUndefined();
	});
	it("is left alone when it has one", () => expect(guess({ path: "A.java", edits: [{ old_text: "int two;" }] })).toBeUndefined());
});

describe("the options of a run", () => {
	const RUN = 'java -cp "target/classes" x.Main';
	it("without them, and in front of the inputs", () => {
		expect(optionVariants(`${RUN} a.csv --sort=size --top 3 2>&1`)).toEqual({ options: ["--sort=size", "--top"], without: `${RUN} a.csv 2>&1`, first: `${RUN} --sort=size --top 3 a.csv 2>&1` });
		expect(optionVariants(`${RUN} --sort=size a.csv`)?.first).toBeUndefined();
		for (const c of [`${RUN} a.csv`, `${RUN} a.csv --top=1 | head -1`, "mvn -q test"]) expect(optionVariants(c)).toBeUndefined();
	});
	it("the same arguments in another order", () => {
		expect(reordered(`${RUN} a.csv --top=1`, `${RUN} --top=1 a.csv`)).toBe(true);
		expect(reordered(`${RUN} a.csv --top=1`, `${RUN} a.csv --top=2`)).toBe(false);
		expect(printedText("b\na\nexit 0")).toBe(printedText("a\nb"));
	});
	it("the loop that reads them, and the line that ends it", () => {
		const src = (end: string) => `class Main {\n  static void main(String[] a) {\n    for (int i = 0; i < a.length; i++) {\n      if (a[i].startsWith("--sort=")) { sort(a[i]); }\n      else { ${end} }\n    }\n  }\n}`;
		expect(optionLoop(src("break;"), ["--sort=size"])).toEqual({ from: 3, to: 6, stop: 5 });
		expect(optionLoop(src("files.add(a[i]);"), ["--sort=size"])).toEqual({ from: 3, to: 6 });
		expect(optionLoop(src("break;"), ["--other"])).toBeUndefined();
	});
});
