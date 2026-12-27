import { describe, expect, it } from "vitest";
import { detect } from "../../src/harness/defaults/loopControl";
import { DEFAULT_LOOP_DETECTOR } from "../../src/harness/core/contracts";
import type { CallRecord } from "../../src/harness/core/policies/loopControl";

const edit = (i: number, refreshed: boolean): CallRecord => ({
	fingerprint: `edit_file:${JSON.stringify({ path: "src/test/ExcelReaderTest.java", edits: [{ old_text: `attempt ${i}` }] })}`,
	resultHash: `h${i}`,
	failSig: "sig-not-applied",
	...(refreshed ? { refreshed: true } : {}),
} as CallRecord);

describe("failed edits that hand back the file are not a loop", () => {
	const next = `edit_file:${JSON.stringify({ path: "src/test/ExcelReaderTest.java", edits: [{ old_text: "attempt 9" }] })}`;
	it("four different edits, each refused with the current file, are not stuck", () => {
		const history = [0, 1, 2, 3].map((i) => edit(i, true));
		expect(detect(history, next, DEFAULT_LOOP_DETECTOR)).toBeUndefined();
	});
	it("the same failure without fresh content still is stuck", () => {
		// Each is a new attempt, so it takes a longer run of them than of one repeated call (adv-focus-r1 T25: the right fix was blocked).
		expect(detect([0, 1, 2, 3].map((i) => edit(i, false)), next, DEFAULT_LOOP_DETECTOR)).toBeUndefined();
		const history = Array.from({ length: 3 * DEFAULT_LOOP_DETECTOR.resultThreshold }, (_, i) => edit(i, false));
		expect(detect(history, next, DEFAULT_LOOP_DETECTOR)).toBe("stuck");
	});
});
