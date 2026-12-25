/** Placeholders and working-out left in code (nemotron adv-v10-plan-r5: 24 deliberation comments and a
 *  `return emptyList(); // placeholder` in a 371-line write that compiled). */
import { describe, expect, it } from "vitest";
import { leftoversIn } from "../../src/harness/tools/leftovers";

describe("leftovers", () => {
	it("finds placeholders and first-person working-out, not ordinary comments", () => {
		const text = [
			"// Parses the size column.",
			"// We need the header row to find the columns.",
			"// Actually, looking at the requirement again:",
			"// Hmm, ExcelReader.read() prints directly.",
			"return java.util.Collections.emptyList(); // placeholder",
			"// TODO handle xlsx",
			"int x = 1; // count of rows",
		].join("\n");
		const found = leftoversIn("A.java", text);
		expect(found.map((f) => [f.line, f.kind])).toEqual([[3, "deliberation"], [4, "deliberation"], [5, "placeholder"], [6, "placeholder"]]);
	});
	it("markers the file already had before the run are not the run's", () => {
		expect(leftoversIn("A.java", "// TODO old\nint a;\n", "// TODO old\n")).toEqual([]);
	});
	it("only source files", () => {
		expect(leftoversIn("notes.md", "TODO: placeholder")).toEqual([]);
	});
});
