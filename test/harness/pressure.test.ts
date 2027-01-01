/** The model does its task; turns, rounds and tokens are counted by the harness for itself and the user (excel-focus-r4). */
import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { withoutPressure } from "../../src/harness/core/pressure";
import { initialState, reduce } from "../../src/harness/core/projections";

describe("what the model reads of a run's counts", () => {
	it("is what is wrong, not how long it took or when the run ends", () => {
		expect(withoutPressure("Task t1 set aside: 5 rounds of edits and 10 turns did not move it. Its check still fails: x.")).toBe("Task t1 set aside: Its check still fails: x.");
		expect(withoutPressure('no progress on "Read rows" in 13 rounds of edits and 25 turns, and no other task can go on from here. The run is paused.')).toBe('no progress on "Read rows", and no other task can go on from here.');
		expect(withoutPressure("Make the edit now. The run pauses after 3 more turns without progress.")).toBe("Make the edit now.");
		expect(withoutPressure("The run is paused, not complete: `a.ts` is used nowhere.")).toBe("`a.ts` is used nowhere.");
	});
	it("leaves counts that are facts about a failure, and everything a tool printed", () => {
		for (const t of ["fails the same way in the last 5 runs of `npm test`", "Edit 1 of 3 did not apply.", "2 tests fail"]) expect(withoutPressure(t)).toBe(t);
		const out = { type: "tool.finished", callId: "c", name: "run_command", ok: true, output: "The run is paused.", runId: "r", seq: 1, at: 0 } as never as SessionEvent;
		expect(JSON.stringify(reduce(initialState(), out).messages)).toContain("The run is paused.");
	});
	it("is taken out of the request; the event keeps it", () => {
		const e = { type: "steer.note", rule: "task.stuck", text: "stuck on one build error for 6 turns: A.java line 3, x. The run is paused.", runId: "r", seq: 1, at: 0 } as never as SessionEvent;
		expect(reduce(initialState(), e).messages).toMatchObject([{ text: "stuck on one build error: A.java line 3, x." }]);
		expect((e as { text: string }).text).toContain("The run is paused.");
	});
});
