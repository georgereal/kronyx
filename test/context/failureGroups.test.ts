/** Failure digests group failing tests by cause and never cut a message (solar v20-r1, seq 353: seven tests failed;
 *  five had blank assertion values, and the cause `Input file not found: g.csv` sat in one test's output).
 *  The Current state block dropped its tail mid-line, hiding the clue ("ThreadEstimatorTest.malfo…"). */
import { describe, expect, it } from "vitest";
import { failureDigest, renderFailureDigest } from "../../src/context/ingest/failureDigest";

const T = "com.threadestimator.ThreadEstimatorTest";
const frame = (m: string) => `\tat org.junit.jupiter.api.AssertionFailureBuilder.build(AssertionFailureBuilder.java:151)  [× 7 occurrences in output]\n\tat ${T}.${m}(ThreadEstimatorTest.java:117)`;
const assertion = (name: string, msg: string) => `[ERROR] ${T}.${name} -- Time elapsed: 0.2 s <<< FAILURE!\norg.opentest4j.AssertionFailedError: ${msg}\n${frame(name)}`;
const OUTPUT = [
	"tool error: exit 1",
	"[ERROR] Tests run: 7, Failures: 7, Errors: 0, Skipped: 0, Time elapsed: 0.394 s <<< FAILURE! -- in " + T,
	assertion("sortNameCaseInsensitive", "name sort should be case-insensitive alphabetical:  ==> expected: <true> but was: <false>"),
	assertion("topKeepsFirstAfterSort", "top=2 should keep the two largest ==> expected: <true> but was: <false>"),
	assertion("defaultKeepsInputOrderAndPrintsSummary", "default order should be input order:  ==> expected: <true> but was: <false>"),
	assertion("sortSizeDesc", "size sort should put bigger first:  ==> expected: <true> but was: <false>"),
	assertion("dedupeKeepsFirstAndReportsDropCount", "dedupe should report the count ==> expected: <true> but was: <false>"),
	`[ERROR] ${T}.malformedRowIsSkippedWithLocation -- Time elapsed: 0.032 s <<< FAILURE!`,
	"org.opentest4j.AssertionFailedError: stderr should name the bad value: Input file not found: g.csv ==> expected: <true> but was: <false>",
	frame("malformedRowIsSkippedWithLocation"),
	`[ERROR] ${T}.neverWritten -- Time elapsed: 0.001 s <<< FAILURE!`,
	"org.opentest4j.AssertionFailedError: expected: <0> but was: <1>",
	frame("neverWritten"),
].join("\n");

describe("failure digests group by cause and keep every message whole", () => {
	it("one line per failing test, with the shared assertion shape and the named cause grouped first", () => {
		const d = failureDigest(OUTPUT);
		expect(d.lines[0]).toBe("1 test: stderr should name the bad value: Input file not found: g.csv ==> expected: <true> but was: <false> — malformedRowIsSkippedWithLocation");
		expect(d.lines.find((l) => l.startsWith("5 tests: expected: <true> but was: <false>"))).toContain("sortNameCaseInsensitive, topKeepsFirstAfterSort, defaultKeepsInputOrderAndPrintsSummary");
		expect(d.lines.find((l) => l.startsWith("sortSizeDesc: size sort should put bigger first:  ==> expected: <true> but was: <false>"))).toBeDefined();
		expect(d.lines.some((l) => l.startsWith("malformedRowIsSkippedWithLocation: stderr should name the bad value: Input file not found: g.csv"))).toBe(true);
		expect(d.lines.some((l) => l.startsWith("neverWritten: expected: <0> but was: <1>"))).toBe(true);
		expect(d.totals).toContain("Tests run: 7, Failures: 7");
	});

	it("never names JUnit's own frames as the failure location", () => {
		expect(renderFailureDigest(OUTPUT)).not.toContain("AssertionFailureBuilder.java");
	});
});
