import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { failingAssertionSites, statementAt } from "../../src/harness/tools/assertionSource";

function workspace(files: Record<string, string>): string {
	const root = mkdtempSync(path.join(tmpdir(), "kronyx-assert-"));
	for (const [rel, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		writeFileSync(path.join(root, rel), text);
	}
	return root;
}
const TEST = [
	"class ReportTest {", // 1
	"  void order() {", // 2
	'    assertTrue(run.out.contains("999999 B"),', // 3
	'        "default rows are human-readable: " + run.out);', // 4
	'    assertEquals("2048", plainByteOf(run.out, "acme/beta"));', // 5
	"  }", // 6
	"}",
].join("\n");

describe("failing assertions quoted from the test source", () => {
	it("quotes the whole statement at each surefire-named line, in report order", () => {
		const root = workspace({ "src/test/java/com/x/ReportTest.java": TEST, "target/test-classes/ReportTest.java": "decoy" });
		const output = [
			"[ERROR] Failures: ",
			"[ERROR]   ReportTest.order:3 default rows are human-readable: [a](https://github.com/acme/a),a,1 B",
			"[ERROR]   ReportTest.order:5 expected: <2048> but was: <2.00 KB>",
		].join("\n");
		expect(failingAssertionSites(output, root)).toEqual([
			{ path: "src/test/java/com/x/ReportTest.java", line: 3, test: "ReportTest.order", source: 'assertTrue(run.out.contains("999999 B"), "default rows are human-readable: " + run.out);' },
			{ path: "src/test/java/com/x/ReportTest.java", line: 5, test: "ReportTest.order", source: 'assertEquals("2048", plainByteOf(run.out, "acme/beta"));' },
		]);
	});

	it("reads JVM stack frames and test-file path:line locations", () => {
		const root = workspace({ "src/test/java/ReportTest.java": TEST, "tests/test_x.py": "def test_a():\n    assert f(1) == 2\n" });
		const output = "\tat com.x.ReportTest.order(ReportTest.java:5)\ntests/test_x.py:2: AssertionError";
		expect(failingAssertionSites(output, root).map((s) => `${s.path}:${s.line} ${s.source}`)).toEqual([
			'src/test/java/ReportTest.java:5 assertEquals("2048", plainByteOf(run.out, "acme/beta"));',
			"tests/test_x.py:2 assert f(1) == 2",
		]);
	});

	it("quotes nothing for an ambiguous file name or a line past the end", () => {
		const root = workspace({ "a/ReportTest.java": TEST, "b/ReportTest.java": TEST });
		expect(failingAssertionSites("[ERROR]   ReportTest.order:3 msg", root)).toEqual([]);
		expect(statementAt(TEST, 99)).toBeUndefined();
	});
});
