/** Progress measured from check results (adv-solar-v18-r3: 3.3M input tokens after the last improvement, editing
 *  all the while — edits are not progress). The stall stop built on it was removed 2026-12-23. */
import { describe, expect, it } from "vitest";
import { parseSessionEvent } from "../../src/harness/core/contracts/events";
import { betterRank, checkKey, describeRank, rankCheck } from "../../src/harness/tools/progress";

const COMPILE = (n: number) => `exit 1\n${Array.from({ length: n }, (_, i) => `[ERROR] /ws/src/main/java/A.java:[${i + 3},5] cannot find symbol`).join("\n")}\n[INFO] BUILD FAILURE`;
const TESTS = (failing: number) => `exit ${failing ? 1 : 0}\n[ERROR] Tests run: 12, Failures: ${failing}, Errors: 0, Skipped: 0\n${failing ? "[INFO] BUILD FAILURE" : "[INFO] BUILD SUCCESS"}`;

describe("rankCheck", () => {
	it("orders compile errors < compiles < tests with failures < all pass, fewer problems better", () => {
		const ranks = [rankCheck(false, COMPILE(3)), rankCheck(false, COMPILE(1)), rankCheck(true, "[INFO] BUILD SUCCESS"), rankCheck(false, TESTS(4)), rankCheck(false, TESTS(1)), rankCheck(true, TESTS(0))];
		for (let i = 1; i < ranks.length; i++) expect(betterRank(ranks[i]!, ranks[i - 1])).toBe(true);
		expect(ranks.map((r) => describeRank(r!))).toEqual(["does not compile (3 errors)", "does not compile (1 error)", "compiles", "tests run, 4 failing", "tests run, 1 failing", "all tests pass"]);
	});
	it("an outcome the output does not show has no rank", () => {
		expect(rankCheck(false, "exit 1\nsomething went wrong")).toBeUndefined();
	});
	it("keys a filtered test run apart from the suite", () => {
		expect(checkKey("cd /ws && mvn test 2>&1 | tail -40")).toBe("mvn test");
		expect(checkKey("mvn -q test -Dtest=ExcelReaderTest")).toBe("mvn test:ExcelReaderTest");
		// A compound run is keyed by the check whose result its output reports (solar v20-r1: the compile key
		// was credited with a test pass).
		expect(checkKey("cd /ws && mvn -q compile && mvn test 2>&1 | tail -30; echo \"EXIT:$?\"")).toBe("mvn test");
		expect(checkKey("mvn -q compile; echo \"MVN_EXIT=$?\"")).toBe("mvn compile");
	});
	it("progress.checked round-trips the event contract", () => {
		const e = { type: "progress.checked", callId: "c", key: "mvn test", rank: [2, -1], improved: false, inputTokens: 5, seq: 1, at: 1, runId: "r" };
		expect(parseSessionEvent(e)).toMatchObject({ rank: [2, -1], improved: false });
	});
});

