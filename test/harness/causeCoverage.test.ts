/** The cause-coverage classifier: a Next line that names a computed cause, one that gives only advice, or none. */
import { describe, expect, it } from "vitest";
import { classifyNext, signatureOf } from "../../eval/causeCoverage";

describe("cause coverage: classifyNext", () => {
	it("a corrected value, line or symbol is a cause", () => {
		expect(classifyNext("Next: the check failed. It prints `0 B` where `512.00 KB` belongs.")).toBe("cause");
		expect(classifyNext("Next: repos_dupes.csv:2 should be repos_dupes.csv:3 bad file size: not-a-size")).toBe("cause");
		expect(classifyNext("Next: `ThreadEstimater` is not declared; the class is `ThreadEstimator`.")).toBe("cause");
		expect(classifyNext("Next: It prints `[alpha](x)),alpha` where `[alpha](x),alpha` belongs. No printed line matches `[beta](y)`.")).toBe("cause");
	});
	it("advice with no computed fact is generic", () => {
		expect(classifyNext("Next: the same check failed the same way after your last 9 edits: output lacks one line. Change the line that prints it, or say what you think the value comes from.")).toBe("generic");
		expect(classifyNext("Next: the change is not reaching the line that makes this output.")).toBe("generic");
	});
	it("no Next line is absent, and a Next about something else is other", () => {
		expect(classifyNext(undefined)).toBe("absent");
		expect(classifyNext("some text with no next move")).toBe("absent");
		expect(classifyNext("Next step: run `mvn -q test` again.")).toBe("other");
	});
	it("the signature drops digits so the same shape groups", () => {
		expect(signatureOf("java T repos.csv 2>&1", "output lacks line 3\nrepos.csv:2 bad")).toBe(signatureOf("java T repos.csv 2>&1", "output lacks line 4\nrepos.csv:7 bad"));
	});
});
