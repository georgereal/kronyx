import { describe, expect, it } from "vitest";
import { checkedExceptionRule, uncaughtCheckedNote, uncaughtCheckedSites } from "../../src/harness/defaults/checkedExceptions";

const OUT = [
	"[ERROR] COMPILATION ERROR :",
	"[ERROR] /private/var/x/src/test/java/com/threadestimator/CSVReaderTest.java:[41,22] unreported exception java.lang.Exception; must be caught or declared to be thrown",
	"[ERROR] /private/var/x/src/test/java/com/threadestimator/CSVReaderTest.java:[62,9] unreported exception java.io.IOException; must be caught or declared to be thrown",
	"[ERROR] /private/var/x/src/test/java/com/threadestimator/CSVReaderTest.java:[62,9] unreported exception java.io.IOException; must be caught or declared to be thrown",
].join("\n");

describe("checked-exception compile note", () => {
	it("lists each unreported site once, with a repo-relative path", () => {
		expect(uncaughtCheckedSites(OUT)).toEqual([
			{ file: "src/test/java/com/threadestimator/CSVReaderTest.java", line: 41, exception: "java.lang.Exception" },
			{ file: "src/test/java/com/threadestimator/CSVReaderTest.java", line: 62, exception: "java.io.IOException" },
		]);
		const note = uncaughtCheckedNote(OUT)!;
		expect(note).toContain("2 call site(s)");
		expect(note).toContain("CSVReaderTest.java:41 (java.lang.Exception)");
	});

	it("says nothing for a build without these errors", () => {
		expect(uncaughtCheckedNote("[ERROR] cannot find symbol")).toBeUndefined();
	});

	it("the rule notes a failed verification, and only for verification shells", async () => {
		const rule = checkedExceptionRule();
		const call = { name: "run_command", input: { command: "mvn -q test" } };
		expect((await rule.decide({ call, ok: false, output: OUT })).kind).toBe("note");
		expect((await rule.decide({ call: { name: "run_command", input: { command: "ls" } }, ok: false, output: OUT })).kind).toBe("allow");
		expect((await rule.decide({ call, ok: true, output: OUT })).kind).toBe("allow");
	});
});

import { fixtureMapping, failingTestMethods } from "../../src/harness/defaults/fixtureMapping";

describe("fixture mapping on failure", () => {
	const SRC = `class CSVReaderTest {
    @Test
    void testHeadersCaseInsensitiveAndOrderAgnostic() throws IOException {
        String csv = String.join("\\n",
                "REPONAME,FileSize,GitHubUrl",
                "https://github.com/acme/zeta,zeta,1536") + "\\n";
        assertEquals(1, 1);
    }
    @Test
    void testOther() {}
}`;
	it("maps the header to the first row, so a shifted fixture is visible", () => {
		const note = fixtureMapping(SRC, "testHeadersCaseInsensitiveAndOrderAgnostic")!;
		expect(note).toContain("REPONAME=`https://github.com/acme/zeta`");
		expect(note).toContain("GitHubUrl=`1536`");
		expect(note).toContain("the fixture is wrong, not the code");
	});

	it("names the failing test methods in both surefire output forms", () => {
		const out = "[ERROR]   CSVReaderTest.testA:95 expected\ncom.threadestimator.CSVReaderTest.testB -- Time elapsed";
		expect(failingTestMethods(out)).toEqual([{ cls: "CSVReaderTest", method: "testA" }, { cls: "CSVReaderTest", method: "testB" }]);
	});

	it("says nothing when the fixture has no header and row", () => {
		expect(fixtureMapping("void testX() { assertEquals(1, f(\"a\")); }", "testX")).toBeUndefined();
	});
});
