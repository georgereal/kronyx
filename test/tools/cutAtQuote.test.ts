import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createFileTools } from "../../src/tools/fileTools";
import { compileFixHints, leftoverTail } from "../../src/languages/java/compileHints";

// nemotron adv-v10-plan-r18: an unescaped `"` ended old_text at `sort.equals(` (strict decoding dropped the rest).
const LINE = '        boolean sortSize = (sort == null || sort.equals("size");';
function edit(content: string, input: unknown) {
	const root = mkdtempSync(path.join(tmpdir(), "kronyx-cut-"));
	writeFileSync(path.join(root, "T.java"), content);
	const tool = createFileTools({ root }).find((t) => t.name === "edit_file")!;
	return {
		run: async () => { try { return String(await tool.execute({ path: "T.java", ...(input as object) } as never, { agentId: "a", iteration: 1 } as never)); } catch (e) { return `ERR ${(e as Error).message}`; } },
		file: () => readFileSync(path.join(root, "T.java"), "utf8"),
	};
}

describe("an old_text cut off at a quote", () => {
	it("replaces the whole line when new_text is that whole line (T8: applying it at the cut doubled the line's tail)", async () => {
		const t = edit(`class T {\n${LINE}\n}\n`, { edits: [{ old_text: "boolean sortSize = (sort == null || sort.equals(", new_text: 'boolean sortSize = (sort == null || sort.equals("size"));' }] });
		const out = await t.run();
		expect(out).toMatch(/the whole line was replaced/);
		expect(t.file()).toBe(`class T {\n${/^\s*/.exec(LINE)![0]}boolean sortSize = (sort == null || sort.equals("size"));\n}\n`);
	});

	it("is applied when new_text goes on past the cut, and the result shows how the line now reads", async () => {
		const t = edit(`class T {\n${LINE}\n}\n`, { edits: [{ old_text: "boolean sortSize = (sort == null || sort.equals(", new_text: 'boolean sortSize = (sort == null || sort.equals("size") || other(' }] });
		const out = await t.run();
		expect(out).toMatch(/old_text stopped at a quote inside line 2; the rest of that line, `"size"\);`, was kept after your new_text/);
		expect(t.file()).toContain('|| other("size");');
	});

	it("applies when both texts stop at the quote, and shows the line as it now reads", async () => {
		const t = edit(`class T {\n${LINE}\n}\n`, { edits: [{ old_text: "boolean sortSize = (sort", new_text: "boolean sortSize = (s" }] });
		expect(await t.run()).not.toMatch(/ended partway/);
		const u = edit(`class T {\n        x = f("a");\n}\n`, { edits: [{ old_text: "x = f(", new_text: "x = g(" }] });
		const out = await u.run();
		expect(out).toMatch(/ended partway through line 2, right before a `"`; line 2 now reads: x = g\("a"\);/);
		expect(u.file()).toContain('x = g("a");');
	});
});

describe("a statement followed by its own leftover tail", () => {
	const broken = '        boolean sortSize = (sort == null || sort.equals("size"));"size");';
	it("is told to delete the leftover, not to drop a bracket", () => {
		expect(leftoverTail(broken)).toEqual({ tail: '"size");', fixed: 'boolean sortSize = (sort == null || sort.equals("size"));' });
		const src = `class T {\n    void m(String sort) {\n${broken}\n    }\n}\n`;
		const out = "[ERROR] /w/src/main/java/T.java:[3,66] not a statement\n";
		const hint = compileFixHints(out, () => src, 6)[0]!;
		expect(hint.fix).toContain('replace the line with `boolean sortSize = (sort == null || sort.equals("size"));`');
		expect(hint.fix).not.toContain('"size"));"size";');
	});
	it("leaves a second real statement alone", () => {
		expect(leftoverTail("    a(); b());")).toBeUndefined();
		expect(leftoverTail("    x = 1; y = 2;")).toBeUndefined();
	});
});
