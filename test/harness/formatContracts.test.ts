import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { existingTestContracts, unitPrecisionConflicts, unitQuantityConflicts, writtenFacts, statesLiteral } from "../../src/harness/tools/formatContracts";

const workspace = (files: Record<string, string>): string => {
	const root = mkdtempSync(path.join(tmpdir(), "fmt-contracts-"));
	for (const [rel, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		writeFileSync(path.join(root, rel), text);
	}
	return root;
};

describe("writtenFacts", () => {
	it("takes declared methods and types from production code, but not from tests", () => {
		const prod = writtenFacts("private String formatFilesize(double bytes) {\n  return x;\n}\npublic class CSVReader {", "src/main/java/CSVReader.java");
		expect(prod.symbols).toEqual(["formatFilesize", "CSVReader"]);
		const test = writtenFacts("void testSuffix() {\n}", "src/test/java/ReaderTest.java");
		expect(test.symbols).toEqual([]);
	});

	it("compares size values numerically and skips format placeholders", () => {
		const f = writtenFacts('assertTrue(out.contains("1.00 KB")); String p = "%.2f %s";', "src/test/A.java");
		expect(f.sizes).toEqual([{ value: 1, unit: "KB" }]);
		expect(f.quoted).not.toContain("%.2f %s");
	});
});

describe("existingTestContracts", () => {
	it("shows the test lines that call a written function", () => {
		const root = workspace({
			"src/test/java/ReaderTest.java": "void t() {\n  assertEquals(\"x\", reader.formatFilesize(1024));\n}\n",
			"src/main/java/Reader.java": "String formatFilesize(double b) {\n}\n",
		});
		const found = existingTestContracts(root, { symbols: ["formatFilesize"], quoted: [], sizes: [] }, 4);
		expect(found).toEqual([{ path: "src/test/java/ReaderTest.java", line: 2, text: 'assertEquals("x", reader.formatFilesize(1024));', why: "calls formatFilesize" }]);
	});

	it("shows the test line that states a size value, matched by value, and ignores production comments", () => {
		// Regression: eval csv-nemotron r12 — "1.0 KB" in the repo's test flipped the formatter back and forth.
		const root = workspace({
			"src/test/java/ExcelReaderTest.java": "// Expected: repo1,1.0 KB\n",
			"src/main/java/Reader.java": "// 1.0 KB in production code is not a contract\n",
		});
		const found = existingTestContracts(root, { symbols: [], quoted: [], sizes: [{ value: 1, unit: "KB" }] }, 4);
		expect(found.map((f) => f.path)).toEqual(["src/test/java/ExcelReaderTest.java"]);
	});

	it("caps the number of lines shown", () => {
		const root = workspace({ "src/test/A.java": Array.from({ length: 10 }, (_, i) => `assertEquals("v", a${i});`).join("\n") });
		const found = existingTestContracts(root, { symbols: [], quoted: ["v"], sizes: [] }, 3);
		expect(found).toHaveLength(3);
	});
});

describe("unitPrecisionConflicts", () => {
	it("names a unit the tests expect at two precisions", () => {
		// Regression: eval csv-nemotron r16 — "1.00 KB" (line 1) and "512.0 KB" (line 2) in one suite.
		const root = workspace({
			"src/test/java/ExcelReaderTest.java": 'assertTrue(out.contains("1.00 KB"));\nassertTrue(out.contains("512.0 KB"));\n',
		});
		const found = unitPrecisionConflicts(root);
		expect(found).toHaveLength(1);
		expect(found[0]!.unit).toBe("KB");
		expect(found[0]!.variants.map((v) => v.decimals).sort()).toEqual([1, 2]);
	});

	it("lists every line that disagrees with the rule, not just the first at each precision", () => {
		// Regression: qwen 2m-r2 (adv) — the 0-decimal lines at CSVReaderTest.java:43 and :109 were one variant, so line 109
		// never reached the model and its wrong expectation stayed in place for the rest of the run.
		const csv = ["", "", 'assertTrue(out.contains("512 KB"));', "", "", "", "", "", "", "", "", 'assertTrue(out.contains("256 KB"));', ""].join("\n");
		const root = workspace({
			"src/test/java/ExcelReaderTest.java": 'assertTrue(out.contains("1.00 KB"));\n',
			"src/test/java/CSVReaderTest.java": csv,
		});
		const found = unitPrecisionConflicts(root);
		expect(found).toHaveLength(1);
		const lines = found[0]!.variants.map((v) => `${v.path}:${v.line}`);
		expect(lines).toContain("src/test/java/CSVReaderTest.java:3");
		expect(lines).toContain("src/test/java/CSVReaderTest.java:12");
		// Which precision is the rule is decided by the caller (the test that was not just written); the detector lists both sides.
		expect(new Set(found[0]!.variants.map((v) => v.decimals))).toEqual(new Set([0, 2]));
	});

	it("does not flag one precision, or data rows that are not assertions", () => {
		const root = workspace({
			"src/test/A.java": 'assertTrue(out.contains("1.00 KB"));\nassertTrue(out.contains("2.00 KB"));\n',
			"src/test/Data.java": 'String[] row = {"https://x", "r", "1.5 MB"};\nString[] row2 = {"y", "z", "512.0 KB"};\n',
		});
		expect(unitPrecisionConflicts(root)).toEqual([]);
	});
});

describe("unitQuantityConflicts", () => {
	it("names one byte count spelled in two units", () => {
		const root = workspace({
			"src/test/SizeFormatterTest.java": 'assertTrue(out.contains("item,1024 B"));\nassertTrue(out.contains("item,1.00 KB"));\n',
		});
		const found = unitQuantityConflicts(root);
		expect(found).toHaveLength(1);
		expect(found[0]!.bytes).toBe(1024);
		expect(found[0]!.variants.map((v) => v.unit).sort()).toEqual(["B", "KB"]);
	});

	it("does not flag different byte counts, or one unit", () => {
		const root = workspace({
			"src/test/SizeFormatterTest.java": 'assertTrue(out.contains("a,1.00 KB"));\nassertTrue(out.contains("b,1.00 MB"));\nassertTrue(out.contains("c,2000 B"));\nassertTrue(out.contains("d,2.00 KB"));\n',
		});
		expect(unitQuantityConflicts(root)).toEqual([]);
	});
});

describe("assertion messages are not expectations", () => {
	it("reads only compared values, never a failure message", async () => {
		const { isAssertionMessage } = await import("../../src/harness/tools/formatContracts");
		const at = (line: string, lit: string) => line.indexOf(`"${lit}`);
		const msg = 'assertTrue(alpha > beta, "512KB should come before 2KB");';
		expect(isAssertionMessage(msg, at(msg, "512KB"))).toBe(true);
		const contains = 'assertTrue(stdout().contains("1.00 KB"), "first occurrence size should be kept");';
		expect(isAssertionMessage(contains, at(contains, "1.00 KB"))).toBe(false);
		expect(isAssertionMessage(contains, at(contains, "first occurrence"))).toBe(true);
		const eq3 = 'assertEquals("2.00 KB", fmt(2048), "two kilobytes");';
		expect(isAssertionMessage(eq3, at(eq3, "2.00 KB"))).toBe(false);
		expect(isAssertionMessage(eq3, at(eq3, "two kilobytes"))).toBe(true);
		const eq2 = 'assertEquals("512 KB", fmt(x));';
		expect(isAssertionMessage(eq2, at(eq2, "512 KB"))).toBe(false);
	});
});

describe("statesLiteral", () => {
	it("a short plain word is stated only as a whole literal; a distinctive one also as a token", () => {
		expect(statesLiteral('String[] headers = {"githuburl", "reponame", "filesize"};', "size")).toBe(false);
		expect(statesLiteral('assertTrue(output.contains("[repo1]("), "should contain markdown link for repo name");', "name")).toBe(false);
		expect(statesLiteral('assertEquals("size", x);', "size")).toBe(true);
		expect(statesLiteral('assertTrue(out.contains("[repo5]("));', "[repo5](")).toBe(true);
		expect(statesLiteral('assertTrue(err.contains("Skipping malformed row"));', "Skipping malformed")).toBe(true);
		expect(statesLiteral('x("a.b")', ".b")).toBe(false);
	});
});
