import { describe, expect, it } from "vitest";
import { fileSyntaxIssues, structureIssues } from "../../src/harness/tools/structure";

const JAVA_OK = "public class T {\n  void f() {\n    g();\n  }\n}\n";

describe("structureIssues", () => {
	it("flags the r14 edit that dropped the class's closing brace", () => {
		// Regression: eval csv-nemotron r14, seq 73 — new_text ended `    }` where old_text ended `    }\n}`.
		const after = "public class T {\n  void f() {\n    g();\n  }\n";
		const issues = structureIssues("src/T.java", JAVA_OK, after);
		expect(issues.join(" ")).toMatch(/now differ by 1 \(more opening than the file had before\)/);
	});

	it("does not flag an edit that removes a whole block and its braces", () => {
		const after = "public class T {\n  void f() {\n  }\n}\n";
		expect(structureIssues("src/T.java", JAVA_OK, after)).toEqual([]);
	});

	it("ignores brackets inside strings and comments", () => {
		const before = "String s = \"}\"; // {\n";
		const after = "String s = \"}}}\"; // {{{\n";
		expect(structureIssues("src/T.java", before, after)).toEqual([]);
	});

	it("flags an unterminated template string in TypeScript", () => {
		const issues = structureIssues("web/a.ts", "const a = 1;\n", "const a = `open\nconst b = 2;\n");
		expect(issues.join(" ")).toMatch(/string ` open at the end/);
	});

	it("flags a lost Go declaration and a dropped Python import", () => {
		expect(structureIssues("main.go", "func Run() {}\nfunc Keep() {}\n", "func Keep() {}\n").join(" ")).toMatch(/no longer declares Run/);
		expect(structureIssues("a.py", "import os\nimport sys\ndef f():\n    pass\n", "import os\ndef f():\n    pass\n").join(" ")).toMatch(/dropped 1 import/);
	});

	it("ignores Python brackets inside a triple-quoted docstring and Rust lifetimes", () => {
		expect(structureIssues("a.py", 'def f():\n    """doc ( open\n    """\n    return 1\n', 'def f():\n    """doc ( open\n    """\n    return 2\n')).toEqual([]);
		expect(structureIssues("lib.rs", "fn a<'x>(v: &'x str) {}\n", "fn a<'x>(v: &'x str) {\n")).toHaveLength(1);
	});

	it("says nothing for an unknown language or a file the write created", () => {
		expect(structureIssues("notes.md", "a", "{")).toEqual([]);
		expect(structureIssues("src/T.java", undefined, "class T {")).toEqual([]);
	});
});

describe("fileSyntaxIssues", () => {
	it("names the line of a closer with nothing open", () => {
		expect(fileSyntaxIssues("src/T.java", "class T {\n  void f() {\n  }\n  }\n}\n").join(" ")).toMatch(/line 5: `}` has no matching opener/);
	});

	it("names the line of an opener that is never closed, in the whole file", () => {
		expect(fileSyntaxIssues("src/T.java", "class T {\n  void f() {\n    g();\n}\n").join(" ")).toMatch(/line 1: `{` is never closed/);
	});

	it("is clean for a balanced file and ignores brackets in Java text blocks", () => {
		expect(fileSyntaxIssues("src/T.java", JAVA_OK)).toEqual([]);
		expect(fileSyntaxIssues("src/T.java", 'class T {\n  String s = """\n    {\n    """;\n}\n')).toEqual([]);
	});
});
