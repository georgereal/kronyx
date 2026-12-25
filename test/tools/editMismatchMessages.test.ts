import { describe, expect, it } from "vitest";
import { noMatchMessage } from "../../src/tools/fileTools";

// The recorded misses of the nemotron ab2 A/B (csv-input): each message used to name the wrong line, because the
// comparison walked old_text against the file at a fixed offset. These are the shapes, on the scenario's own file.
const HEADER = [
	"/*",
	" * Click nbfs://nbhost/SystemFileSystem/Templates/Licenses/license-default.txt to change this license",
	" */",
	"",
	"package com.threadestimator;",
	"",
	"/**",
	" *",
	" * @author jacobgeorge",
	" */",
	"",
	"",
	"import java.io.IOException;",
	"",
	"public class ThreadEstimator {",
	"",
	"    public static void main(String[] args) {",
	"",
	"        ",
	'        System.out.println("Hello World!");',
	"",
	"        // Load excel file ",
	"        String filePath = Config.DEFAULT_INPUT;",
	"    }",
	"}",
].join("\n");

const lead = (m: string) => m.split("Edit 1: old_text was not found")[0]!;

describe("edit_file mismatch messages name the real difference", () => {
	it("old_text that skips a block: names the block, not the package line (ab2-minimal-r2 seq 41/48)", () => {
		const m = lead(noMatchMessage("Edit 1", "T.java", HEADER, "package com.threadestimator;\n\nimport java.io.IOException;\n\npublic class ThreadEstimator {", "x"));
		expect(m).toContain("old_text lines 1-2 match lines 5-6 of the file, then old_text leaves out lines 7-12 of the file");
		expect(m).toContain('" * @author jacobgeorge"');
		expect(m).not.toContain("is not in the file");
	});

	it("old_text that stops partway through a line, with extra blank lines (ab2-full-r3 seq 67)", () => {
		const m = lead(noMatchMessage("Edit 1", "T.java", HEADER, "public class ThreadEstimator {\n\n    public static void main(String[] args) {\n\n\n\n         System.out.println(", "x"));
		expect(m).toContain("old_text ends partway through line 20 of the file");
		expect(m).toContain("copy line 20 whole");
		expect(m).toContain("old_text has 3 blank lines where the file has 2");
		expect(m).not.toContain("leaves out line 20");
	});

	it("one character off: names the column and the characters (ab2-minimal-r2 seq 115)", () => {
		const file = ["class P {", "    }", "", "    double f(String upper) {", '        switch (upper.replaceAll("[0-9.]", "")) {', "        }", "    }", "}"].join("\n");
		const m = lead(noMatchMessage("Edit 1", "P.java", file, '}\n\n    double f(String upper) {\n        switch (upper.replaceAll("[0-9.]" , "")) {', "x"));
		// `}` belongs to line 2, not line 1 (the old walk said old_text "leaves out" line 2).
		expect(m).toContain("old_text lines 1-3 match lines 2-4 of the file");
		expect(m).toContain("old_text line 4 differs from line 5 of the file");
		expect(m).toContain(`(column 42): your old_text has " " that the file does not`);
	});

	it("a quote typed wrong inside a text block (ab2-minimal-r1 seq 205)", () => {
		const file = ['class Q {', '    String s = """', "        a,b", '        """.trim();', "}"].join("\n");
		const m = lead(noMatchMessage("Edit 1", "Q.java", file, "String s = \"\"\"\n        a,b\n        \"\"'.trim();", "x"));
		expect(m).toContain(`old_text line 3 differs from line 4 of the file`);
		expect(m).toContain(`your old_text has "'" where the file has "\\""`);
	});

	it("extra lines in front, then a changed line: compares from the match backwards (ab2-minimal-r1 seq 62)", () => {
		const m = lead(noMatchMessage("Edit 1", "T.java", HEADER, "package com.threadestimator;\n\n/**\n * Click nbfs://nbhost/SystemFileSystem/Templates/Licenses/license-default.txt to change this license\n */\n\npackage com.threadestimator;\n\n/**\n *\n * @author jacobgeorge\n */", "x"));
		expect(m).toContain("old_text lines 1-2 are not in the file above line 1.");
		expect(m).toContain(`old_text line 3 differs from line 1 of the file after "/*" (column 3): your old_text has "*" that the file does not`);
	});

	it("still names a single left-out line the old way", () => {
		const file = "import a.B;\nimport a.C;\nimport a.D;\nclass X {}";
		const m = lead(noMatchMessage("Edit 1", "X.java", file, "import a.B;\nimport a.D;\nclass X {}", "x"));
		expect(m).toContain('old_text leaves out line 2 of the file, "import a.C;", between its lines 1 and 2.');
	});

	it("old_text lines the file does not have", () => {
		const file = "class Y {\n    int a;\n    int b;\n}";
		const m = lead(noMatchMessage("Edit 1", "Y.java", file, "class Y {\n    int a;\n    int zzz;\n    int b;\n}", "x"));
		expect(m).toContain('old_text line 3, "    int zzz;", is not in the file: the file continues with line 3, "    int b;"');
	});
});
