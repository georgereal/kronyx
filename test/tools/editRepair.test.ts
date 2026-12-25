import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileTools } from "../../src/tools/fileTools";

// Recorded shapes from the 2026-12-24 audit of 148 "old_text not found" edits.
let root: string;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "edit-repair-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const run = async (file: string, input: Record<string, unknown>) => {
	writeFileSync(path.join(root, "T.java"), file);
	const tool = createFileTools({ root }).find((t) => t.name === "edit_file")!;
	let out: string;
	try { out = String(await tool.execute({ path: "T.java", ...input } as never, { agentId: "t", iteration: 1 } as never)); } catch (err) { out = (err as Error).message; }
	return { out, after: readFileSync(path.join(root, "T.java"), "utf8") };
};

const HEADER = ["package com.t;", "", "/**", " *", " * @author someone", " */", "", "", "import java.io.IOException;", "", "public class T {", "    public static void main(String[] args) {", '        System.out.println("Hello World!");', "    }", "}", ""].join("\n");

describe("context repair", () => {
	it("old_text that skips a comment block new_text keeps around: applies, comment kept (ab2-minimal-r2 seq 41)", async () => {
		const { out, after } = await run(HEADER, { edits: [{ old_text: "package com.t;\n\nimport java.io.IOException;\n\npublic class T {", new_text: "package com.t;\n\nimport java.io.IOException;\nimport java.util.List;\n\npublic class T {" }] });
		expect(out).toContain("the file's own lines were used there");
		expect(after).toContain(" * @author someone");
		expect(after).toContain("import java.io.IOException;\nimport java.util.List;");
	});

	it("a context line copied with a typo, kept unchanged by new_text: the file's line stays (ab2-minimal-r2 seq 128)", async () => {
		const file = ["class P {", "    double f(String upper) {", '        switch (upper.replaceAll("[0-9.]", "")) {', '            case "KB": return 1024;', "        }", "        return 1;", "    }", "}"].join("\n");
		const { out, after } = await run(file, { edits: [{ old_text: '        switch (upper.replaceAll("[0-9.]" , "")) {\n            case "KB": return 1024;\n        }\n        return 1;', new_text: '        switch (upper.replaceAll("[0-9.]" , "")) {\n            case "KB": return 1024;\n            case "MB": return 1048576;\n        }\n        return 1;' }] });
		expect(out).toContain("only in 1 line this edit keeps unchanged");
		expect(after).toContain('switch (upper.replaceAll("[0-9.]", "")) {');
		expect(after).not.toContain('"[0-9.]" , ""');
		expect(after).toContain('case "MB": return 1048576;');
	});

	it("never guesses a line the edit changes", async () => {
		const file = "class Q {\n    int a = 1;\n    int b = 2;\n    int c = 3;\n}\n";
		const { out, after } = await run(file, { edits: [{ old_text: "    int a = 1;\n    int b = 5;\n    int c = 3;", new_text: "    int a = 1;\n    int b = 6;\n    int c = 3;" }] });
		expect(out).toContain("NOT applied");
		expect(after).toBe(file);
	});

	it("leaves an ambiguous place alone", async () => {
		const file = "class Q {\n    void a() {\n        x();\n        y();\n    }\n    void b() {\n        x();\n        y();\n    }\n}\n";
		const { out, after } = await run(file, { edits: [{ old_text: "        x();\n        z();\n        y();", new_text: "        x();\n        z();\n        y();\n        w();" }] });
		expect(out).toContain("NOT applied");
		expect(after).toBe(file);
	});

	it("an extra line in front that new_text keeps too goes from both sides (ab2-minimal-r1 seq 62)", async () => {
		const { out, after } = await run(HEADER, { edits: [{ old_text: "package com.t;\npackage com.t;\n\n/**\n *\n * @author someone", new_text: "package com.t;\npackage com.t;\n\n/**\n *\n * @author someone else" }] });
		expect(out).toContain("the file's own lines were used there");
		expect(after.match(/package com\.t;/g)).toHaveLength(1);
		expect(after).toContain(" * @author someone else");
	});
});

describe("an edit with no new_text", () => {
	it("is refused, not applied as a deletion (an unescaped quote ended old_text: ab2-full-r2 seq 31)", async () => {
		const { out, after } = await run(HEADER, { edits: [{ old_text: "public class T {\n    public static void main(String[] args) {\n        System.out.println(" }] });
		expect(out).toContain("this edit has no new_text, so nothing was changed");
		expect(out).toContain('write a quote inside old_text or new_text as `\\"`');
		expect(after).toBe(HEADER);
	});

	it("an explicit empty new_text still deletes", async () => {
		const file = "class Q {\n    int a = 1;\n    int b = 2;\n}\n";
		const { after } = await run(file, { edits: [{ old_text: "    int b = 2;\n", new_text: "" }] });
		expect(after).toBe("class Q {\n    int a = 1;\n}\n");
	});
});

describe("backslash escaping in new_text follows old_text", () => {
	it("a needle found with its backslashes doubled writes new_text doubled the same way", async () => {
		const file = 'class R {\n    double v = Double.parseDouble(t.replaceAll("[A-Za-z\\\\s]", ""));\n}\n';
		const { out, after } = await run(file, { edits: [{ old_text: 'double v = Double.parseDouble(t.replaceAll("[A-Za-z\\s]", ""));', new_text: 'double v = Double.parseDouble(t.replaceAll("[A-Za-z\\s,]", ""));' }] });
		expect(out).toContain("escaped-backslashes");
		expect(after).toContain('t.replaceAll("[A-Za-z\\\\s,]", "")');
	});

	it("context lines one level short: the lines the edit changes are corrected too (adv-nemotron-v9-r1 seq 56)", async () => {
		const file = ['class S {', '    double p(String text) {', '        double value = Double.parseDouble(text.replaceAll("[A-Za-z\\\\s]", ""));', '        String unit = text.replaceAll("[0-9.\\\\s]", "");', "        return value;", "    }", "}", ""].join("\n");
		const { out, after } = await run(file, { edits: [{ old_text: '    double p(String text) {\n        double value = Double.parseDouble(text.replaceAll("[A-Za-z\\s]", ""));\n        String unit = text.replaceAll("[0-9.\\s]", "");\n        return value;', new_text: '    double p(String text) {\n        double value = Double.parseDouble(text.replaceAll("[A-Za-z\\s]", ""));\n        String unit = text.replaceAll("[0-9.\\s]", "");\n        String digits = text.replaceAll("[^\\d]", "");\n        return value;' }] });
		expect(out).toMatch(/escaped-backslashes|doubled the same way/);
		expect(after).toContain('String digits = text.replaceAll("[^\\\\d]", "");');
		expect(after).toContain('text.replaceAll("[A-Za-z\\\\s]", "")');
	});
});
