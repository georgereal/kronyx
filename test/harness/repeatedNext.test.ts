import { describe, expect, it } from "vitest";
import { asksForEdit, nextKey, withRepeat } from "../../src/context/ingest/repeatedNext";

const next = "Next: `mvn test` failed at A.java line 7. Line 7 becomes `x`. Make that edit now.";
const said = (idle: number) => ({ key: nextKey(next), times: idle + 1, idle, seq: 5 });

describe("the same message again", () => {
	it("is as it was the first time, and after another message", () => {
		expect(withRepeat(next, undefined, {})).toBe(next);
		expect(withRepeat(next, { ...said(0), key: "other" }, {})).toBe(next);
	});
	it("says what the last reply did instead, and never the same twice", () => {
		const one = withRepeat(next, said(0), { did: "only read `A.java`" });
		const two = withRepeat(next, said(1), { did: "only read `A.java`" });
		expect(one).toContain("only read `A.java`");
		expect(new Set([next, one, two]).size).toBe(3);
		expect(two).toContain("what is missing");
	});
	it("says when an edit did not settle it", () => {
		expect(withRepeat(next, said(0), { edited: "`A.java`" })).toContain("The edit of `A.java` did not settle this");
	});
	it("a line number does not make it another message", () => expect(nextKey(next)).toBe(nextKey(next.replace(/7/g, "12"))));
	it("one that takes an edit or an answer asks for either, and counts (tiers-r11: five times the same)", () => {
		const ask = "Next: t5, the task that is up now. Add it to the code. If the code already does all of this, reply with `DONE r5` and no tool call.";
		const was = (idle: number) => ({ key: nextKey(ask), times: idle + 1, idle, seq: 5 });
		const all = [0, 1, 2, 3].map((n) => withRepeat(ask, was(n), { did: "only read `A.java`" }));
		expect(new Set([ask, ...all]).size).toBe(4 + (all[0] === all[1] ? 0 : 1));
		expect(all[2]).toContain("said before 3 times");
		expect(all[2]).toContain("only read `A.java`");
		expect(withRepeat(ask, was(1), { edited: "`A.java`" })).not.toContain("said before");
	});
	it("leaves the summary, the plan and a comparison alone", () => {
		for (const t of ["Next: the work is done. Write the summary.", "Next: compare the code with r1.", "Next: send the plan. TASK 1: write it"]) expect(asksForEdit(t)).toBe(false);
	});
});
