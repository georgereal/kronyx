import { describe, expect, it } from "vitest";
import { syntaxFactsFor, unclosedStringLines } from "../../src/harness/tools/syntaxFacts";

describe("unclosed string facts", () => {
	it("flags the r31 line: a Java string left open at end of line", () => {
		const text = 'class A {\n    String csvContent = "githuburl,reponame,filesize\\n\n    String[] headers = {"githuburl"};\n}';
		expect(unclosedStringLines(text)).toEqual([2]);
		expect(syntaxFactsFor("src/test/ExcelReaderTest.java", text)[0]).toContain("ExcelReaderTest.java:2 has an unclosed string literal");
	});
	it("accepts closed literals, escaped quotes, comments, char literals and text blocks", () => {
		const text = [
			'String a = "x \\" y";',
			"char q = '\"';",
			'// a "comment with an open quote',
			"/* block \" open */ int z = 1;",
			'String block = """',
			'  line with " quote',
			'  """;',
			'String re = "[A-Za-z\\\\s]";',
		].join("\n");
		expect(unclosedStringLines(text)).toEqual([]);
	});
	it("does not judge non-C-family files", () => {
		expect(syntaxFactsFor("notes.md", 'a "open')).toEqual([]);
	});
});
