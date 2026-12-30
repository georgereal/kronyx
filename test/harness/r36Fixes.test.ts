/** nemotron adv-focus-r36 (34 of 36): three tests with a wrong expectation took 18 turns, because Next showed the first
 *  line of each message; the plan had said a file holds a duplicate that it does not; and tests that were there and green
 *  were asked for again under other names. */
import { describe, expect, it } from "vitest";
import { failedTests, failureFinding, failureKey, likeliest, printedIn } from "../../src/context/ingest/testFailures";
import { failureDigest } from "../../src/context/ingest/failureDigest";
import { testNamed } from "../../src/harness/tools/completionChecks";
import { noRepeats, repeats, wrongClaims } from "../../src/harness/tools/dataClaims";
import { csvData } from "../../src/harness/tools/outputFormat";
import { testAssertion } from "../../src/languages/java/testAssertion";

const SRC = `class MainTest {
  @Test void top() throws Exception {
    Result r = run("repos.csv", "--top=3");
    String[] lines = r.stdout.lines().toArray(String[]::new);
    assertEquals(3, lines.length, "rows: stdout=" + r.stdout);
  }
  @Test void sort() throws Exception {
    Result r = run("repos.csv");
    boolean found = r.stdout.contains("[gamma](https://g/gamma),Gamma Utils");
    assertTrue(found, "gamma: stdout=" + r.stdout);
    assertFalse(r.stdout.contains("eta"), "eta is skipped: stdout=" + r.stdout);
    assertTrue(!r.stderr.contains("bad \\"x\\""));
    assertTrue(r.exitCode == 0, "exit: " + r.stderr);
  }
}`;
const OUT = `[ERROR] Failures:
[ERROR]   MainTest.sort:10 gamma: stdout=[alpha](https://g/alpha),alpha
[Gamma Utils](https://g/gamma),Gamma Utils
 ==> expected: <true> but was: <false>
[ERROR]   MainTest.top:5 rows: stdout=a,1
b,2
c,3
Processed 3 repos
 ==> expected: <3> but was: <4>
[ERROR] Errors:
[ERROR]   MainTest.other:9->run:2 » IllegalThreadState process hasn't exited
[INFO]
[ERROR] Tests run: 3, Failures: 2, Errors: 1, Skipped: 0`;

describe("a failing test's message and assertion, read together", () => {
	const [sort, top, other] = failedTests(OUT) as [ReturnType<typeof failedTests>[0], ReturnType<typeof failedTests>[0], ReturnType<typeof failedTests>[0]];
	const asks = (l: string) => (l.startsWith("Processed") ? "r6" : undefined);
	it("keeps every line of the message, and what was expected", () => {
		expect(top).toMatchObject({ cls: "MainTest", name: "top", line: 5, expected: "3", was: "4" });
		expect(printedIn(top, "rows: stdout=")).toEqual(["a,1", "b,2", "c,3", "Processed 3 repos"]);
		expect(other).toMatchObject({ name: "other", threw: true });
		expect(JSON.stringify(failureDigest(OUT))).toContain("expected: <3> but was: <4>");
	});
	it("reads what the assertion looks for, through a variable too; other forms give no claim", () => {
		expect(testAssertion(SRC, "sort", 10)).toMatchObject({ text: "[gamma](https://g/gamma),Gamma Utils", said: "gamma: stdout=", files: ["repos.csv"] });
		expect(testAssertion(SRC, "sort", 11)).toMatchObject({ text: "eta", not: true });
		expect(testAssertion(SRC, "sort", 12)).toMatchObject({ text: 'bad "x"', not: true });
		expect(testAssertion(SRC, "sort", 13)).not.toHaveProperty("text");
		// The message shows stdout, the text was looked for in stderr.
		expect(testAssertion(SRC.replace("boolean found = r.stdout", "boolean found = r.stderr"), "sort", 10)).not.toHaveProperty("shown");
		expect(testAssertion(SRC, "top", 5)).toMatchObject({ from: 2, to: 6, count: 3 });
		expect(testAssertion(SRC, "top", 10)).toBeUndefined();
	});
	it("names the line that is there instead, and the counted line that is no row", () => {
		const found = failureFinding(sort, testAssertion(SRC, "sort", 10), { right: true, asks })!;
		expect(found).toContain("looks for `[gamma](https://g/gamma),Gamma Utils`, which is not printed. The output has `[Gamma Utils](https://g/gamma),Gamma Utils`");
		expect(found).toContain("correct the test");
		const count = failureFinding(top, testAssertion(SRC, "top", 5), { right: false, asks })!;
		expect(count).toContain("`Processed 3 repos` is not a row: it is the line r6 asks for. Count the rows without it.");
		expect(count).not.toContain("correct the test");
	});
	it("says nothing it cannot show", () => {
		expect(failureFinding(other, testAssertion(SRC, "top", 5), { right: true, asks })).toBeUndefined();
		// The count and the printed lines do not agree: the output is not what was counted.
		expect(failureFinding({ ...top, was: "7" }, testAssertion(SRC, "top", 5), { right: true, asks })).toBeUndefined();
		expect(failureFinding({ ...sort, message: ["gamma"] }, testAssertion(SRC, "sort", 10), { right: true, asks })).toBeUndefined();
		expect(failureFinding({ ...sort, message: ["gamma: stdout=x,1", "...[truncated]"] }, testAssertion(SRC, "sort", 10), { right: true, asks })).toBeUndefined();
		expect(failureFinding(sort, { ...testAssertion(SRC, "sort", 10)!, shown: false }, { right: true, asks })).toBeUndefined();
		expect(failureFinding({ ...top, message: ["rows: stdout="], was: "0" }, testAssertion(SRC, "top", 5), { right: true, asks })).toBeUndefined();
		expect(likeliest("Duplicate dropped", ["x.csv:3: bad filesize"])).toBeUndefined();
	});
	it("the same failure is the same in the next run's temp folder", () => {
		expect(failureKey(sort)).toBe(failureKey({ ...sort, line: 99, message: ["other words"] }));
		expect(failureKey(top)).not.toBe(failureKey({ ...top, was: "5" }));
	});
});

describe("what a plan says about the input files", () => {
	const data: Record<string, string> = {
		"repos.csv": "githuburl,reponame,filesize\nu/alpha,alpha,512KB\nu/beta,beta,2 GB\n",
		"dupes.csv": "githuburl,reponame,filesize\nu/alpha,alpha,512KB\nu/eta,eta,not-a-size\n",
		"twice.csv": "githuburl,reponame,filesize\nu/a,a,1KB\nu/a,a,1KB\n",
	};
	const o = { rowsOf: (f: string) => (data[f] ? csvData(f, data[f]!) : undefined), files: Object.keys(data), key: "githuburl", size: { column: "filesize", base: 1024 } };
	it("a file that repeats nothing by itself is named, with the file that makes it repeat", () => {
		expect(wrongClaims("(a) dupes.csv drops the duplicate alpha", o)).toEqual([expect.stringContaining("dupes.csv repeats no githuburl by itself, so nothing is dropped there. repos.csv and dupes.csv together do: u/alpha is on repos.csv line 2 and again on dupes.csv line 2.")]);
		expect(wrongClaims("repos.csv has a malformed row", o)).toEqual([expect.stringContaining("dupes.csv line 3 has one")]);
	});
	it("what holds, what is denied and what is not known are left alone", () => {
		for (const text of ["repos.csv and dupes.csv: one duplicate is dropped", "twice.csv has a duplicate", "repos.csv has no duplicates", "a duplicate in mine.csv is dropped", "dupes.csv has a malformed row", "Dedupe by githuburl", "Read repos.csv. Drop duplicates across files"]) expect(wrongClaims(text, o), text).toEqual([]);
		expect(repeats(o.rowsOf, ["gone.csv"], "githuburl")).toBeUndefined();
		expect(noRepeats(o.rowsOf, ["repos.csv"], ["repos.csv"], "githuburl")).toContain("needs an input it writes itself");
	});
});

describe("a test under another name", () => {
	const src = (...names: string[]) => `class MainTest {\n${names.map((n) => `  @Test void ${n}() { }`).join("\n")}\n}`;
	const named = (name: string, ...names: string[]) => testNamed("src/test/java/MainTest.java", src(...names), name);
	it("counts when its name has the words asked for, in order", () => {
		const all = ["dedupeWithDupesCsv", "sortBySizeAcrossCsvs", "sortByNameAcrossCsvs", "topNLimiting"];
		expect(["MainTest#dedupe", "MainTest#sortBySize", "MainTest#sortByName", "MainTest#topN"].map((n) => named(n, ...all))).toEqual(all);
		expect(named("MainTest#dedupe", "dedupeLong", "dedupe")).toBe("dedupe");
	});
	it("not when a word is missing", () => {
		expect(named("MainTest#sortByName", "sortBySizeAcrossCsvs", "nameIsKept")).toBeUndefined();
		expect(named("MainTest#dedupe", "readsRows")).toBeUndefined();
	});
});
