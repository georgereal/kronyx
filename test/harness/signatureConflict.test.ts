/** adv-solar-v4: `read()` went from printing to returning rows, and the pinned test kept calling it expecting
 *  the printed shape. The harness names that decision once; these tests pin the detection. */
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { javaMethodSignatures, paramCount, rememberSignatures, signatureChanges, signatureConflictText, testCallsOf } from "../../src/languages/java/signatureConflict";

const BEFORE = `public class ExcelReader {
    public ExcelReader(String filePath) { this.filePath = filePath; }
    public void read() throws IOException {
        System.out.println(row);
    }
    private String getCellString(Cell cell) { return ""; }
}`;
const AFTER = `public class ExcelReader {
    public ExcelReader(String filePath) { this.filePath = filePath; }
    public List<String> read() throws IOException {
        return rows;
    }
    private String getCellString(Cell cell) { return ""; }
}`;

describe("javaMethodSignatures", () => {
	it("keys declared methods by name, skipping constructors and calls", () => {
		const sigs = javaMethodSignatures(BEFORE);
		expect([...sigs.keys()].sort()).toEqual(["getCellString", "read"]);
		expect(sigs.get("read")).toEqual(["public void read()"]);
	});
});

describe("signatureChanges", () => {
	it("reports a method whose name survives but whose shape changed", () => {
		expect(signatureChanges(javaMethodSignatures(BEFORE), AFTER)).toEqual([
			{ name: "read", before: "public void read()", after: "public List<String> read()" },
		]);
	});
	it("does not report a body-only edit, or a method that disappeared", () => {
		expect(signatureChanges(javaMethodSignatures(BEFORE), BEFORE.replace("System.out.println(row);", "log(row);"))).toEqual([]);
		expect(signatureChanges(javaMethodSignatures(BEFORE), "public class ExcelReader { }")).toEqual([]);
	});
	it("does not report an overload that is still there", () => {
		const two = "public void read() {}\npublic void read(int n) {}";
		expect(signatureChanges(javaMethodSignatures(two), "public void read(int n) {}\npublic void read() {}")).toEqual([]);
	});
	it("compares with the last shape seen, even after a rewrite dropped the method for a step", () => {
		const known = new Map<string, string[]>();
		const listRows = "public List<RepoRow> read() throws IOException {\n}";
		const listStrings = "public List<String> read() throws IOException {\n}";
		rememberSignatures(known, listRows);
		rememberSignatures(known, "class ExcelReader { }"); // T24: read() absent from this copy
		expect(signatureChanges(known, listStrings)).toEqual([
			{ name: "read", before: "public List<RepoRow> read()", after: "public List<String> read()" },
		]);
	});
});

describe("testCallsOf and the decision note", () => {
	it("finds the pinned test calls and names both shapes and the two options", () => {
		const root = mkdtempSync(path.join(tmpdir(), "sigconflict-"));
		mkdirSync(path.join(root, "src/test/java/com/x"), { recursive: true });
		writeFileSync(path.join(root, "src/test/java/com/x/ExcelReaderTest.java"), "class T {\n  void a() { String out = readAndCapture(); reader.read(); }\n}\n");
		const calls = testCallsOf(root, "read", 4);
		expect(calls).toEqual([{ path: "src/test/java/com/x/ExcelReaderTest.java", line: 2, text: "void a() { String out = readAndCapture(); reader.read(); }" }]);
		const text = signatureConflictText("src/main/java/com/x/ExcelReader.java", { name: "read", before: "public void read()", after: "public List<String> read()", calls });
		expect(text).toContain("read changed from `public void read()` to `public List<String> read()`");
		expect(text).toContain("keep the old signature and add the new behavior as a new method");
		expect(text).toContain("update those test calls in the same batch");
		// It sits in the Facts block every turn: a fact with its fix, never a question to answer.
		expect(text).not.toMatch(/Decision needed|say which|Choose one/);
	});

	// adv-solar-v17 T34/T52: `runnable.run()` was listed as a caller of RepoProcessor.run, and after the model rewrote
	// run back to `run(List<String> args)` the note still named `RepoProcessor.run(args)` as using the old shape.
	const V17_TEST = [
		"class RepoProcessorTest {",
		"  static String readAndCapture(Runnable runnable) { runnable.run(); return \"\"; }",
		"  String a(List<String> args) { return readAndCapture(() -> RepoProcessor.run(args)); }",
		"  void b() { RepoProcessor p = new RepoProcessor(); p.run(List.of()); new RepoProcessor().run(x, y); }",
		"}",
	].join("\n");
	const v17Root = () => {
		const root = mkdtempSync(path.join(tmpdir(), "sigconflict-"));
		mkdirSync(path.join(root, "src/test/java/com/x"), { recursive: true });
		writeFileSync(path.join(root, "src/test/java/com/x/RepoProcessorTest.java"), V17_TEST);
		return root;
	};

	it("counts only calls whose receiver is the class: the name alone also matched Runnable.run()", () => {
		const lines = testCallsOf(v17Root(), "run", 4, "RepoProcessor").map((c) => c.line);
		expect(lines).toEqual([3, 4]);
	});

	it("drops calls whose argument count already fits the new shape", () => {
		expect(paramCount("public static int run(List<Path> inputs, String sort, Integer top, String format)")).toBe(4);
		expect(paramCount("public static int run(Map<String, Integer> m)")).toBe(1);
		expect(paramCount("public void read()")).toBe(0);
		// run went to one parameter: `RepoProcessor.run(args)` and `p.run(List.of())` fit it; `run(x, y)` does not.
		expect(testCallsOf(v17Root(), "run", 4, "RepoProcessor", 1).map((c) => c.text)).toEqual([
			"void b() { RepoProcessor p = new RepoProcessor(); p.run(List.of()); new RepoProcessor().run(x, y); }",
		]);
		// run went to four: every one-argument call still uses the old shape.
		expect(testCallsOf(v17Root(), "run", 4, "RepoProcessor", 4).map((c) => c.line)).toEqual([3, 4]);
	});
});
