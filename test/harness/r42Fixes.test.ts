/**
 * nemotron adv-pkg-r42 audit: the same-failure note for a check whose printed number is off (the bad row printed as
 * line 2, the check wants line 3) named the streak but not the cause. It now states the corrected line too.
 */
import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce } from "../../src/harness/core/projections";
import { rowGapFacts, sameFailureMove, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";

describe("r42: the same-failure note states the printed number that is off", () => {
	it("names the line the program printed and the corrected line the check wants", () => {
		let seq = 0;
		const ev = (e: Record<string, unknown>) => ({ ...e, seq: ++seq, at: "t", runId: "run" }) as unknown as SessionEvent;
		const cmd = "java com.threadestimator.ThreadEstimator repos_dupes.csv";
		const write = (c: string) => [
			ev({ type: "model.response", text: "", toolCalls: [{ callId: c, name: "edit_file", input: { path: "src/main/java/com/threadestimator/ThreadEstimator.java", edits: [{ old_text: "x", new_text: `y${c}` }] } }] }),
			ev({ type: "tool.requested", callId: c, name: "edit_file", input: { path: "src/main/java/com/threadestimator/ThreadEstimator.java", edits: [{ old_text: "x", new_text: `y${c}` }] } }),
			ev({ type: "tool.finished", callId: c, name: "edit_file", ok: true, output: "Edited src/main/java/com/threadestimator/ThreadEstimator.java" }),
		];
		const detail = 'output lacks one line naming "not-a-size" and "repos_dupes.csv" and line number 3\nrepos_dupes.csv:2 bad file size: not-a-size';
		const check = () => ev({ type: "check.result", taskId: "t1", check: 0, command: cmd, ok: false, detail });
		const events = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "requirements.set", requirements: [{ id: "r1", text: "a bad row reports its line number" }], keyed: true }),
			check(),
			...write("e1"), ...write("e2"),
			check(),
			...write("e3"),
			check(),
		];
		const st = events.reduce(reduce, initialState());
		const out = sameFailureMove(st, toolInputsByCallId(st))!;
		expect(out).toContain("the same check failed the same way after your last 3 edits");
		expect(out).toMatch(/repos_dupes\.csv:3 bad file size: not-a-size/);
	});
});

describe("r42: each row the output lacks is a fact: the line printed where it belongs, or none", () => {
	it("a row printed with an extra bracket is named with the line the program printed", () => {
		const out = rowGapFacts(["[alpha](https://github.com/acme/alpha),alpha,512.00 KB"], ["[alpha](https://github.com/acme/alpha)),alpha,512.00 KB"]);
		expect(out).toContain("It prints `[alpha](https://github.com/acme/alpha)),alpha,512.00 KB` where `[alpha](https://github.com/acme/alpha),alpha,512.00 KB` belongs.");
	});
	it("a row the program never printed is said so", () => {
		const out = rowGapFacts(["[beta](https://github.com/acme/beta),beta,1.50 MB"], ["Processed 3 repos"]);
		expect(out).toContain("No printed line matches `[beta](https://github.com/acme/beta),beta,1.50 MB`.");
	});
	it("up to three rows are named", () => {
		const out = rowGapFacts(["a1", "b2", "c3", "d4"], []);
		expect((out.match(/No printed line matches/g) ?? []).length).toBe(3);
	});
});

describe("r42: the output-lacks first line is read after its exit prefix", () => {
	it("a check that also failed on its exit code still gets the row facts", () => {
		let seq = 0;
		const ev = (e: Record<string, unknown>) => ({ ...e, seq: ++seq, at: "t", runId: "run" }) as unknown as SessionEvent;
		const cmd = "java com.threadestimator.ThreadEstimator repos.csv";
		const write = (c: string) => [
			ev({ type: "model.response", text: "", toolCalls: [{ callId: c, name: "edit_file", input: { path: "src/main/java/com/threadestimator/ThreadEstimator.java", edits: [{ old_text: "x", new_text: `y${c}` }] } }] }),
			ev({ type: "tool.requested", callId: c, name: "edit_file", input: { path: "src/main/java/com/threadestimator/ThreadEstimator.java", edits: [{ old_text: "x", new_text: `y${c}` }] } }),
			ev({ type: "tool.finished", callId: c, name: "edit_file", ok: true, output: "Edited src/main/java/com/threadestimator/ThreadEstimator.java" }),
		];
		const detail = 'it failed (non-zero exit); output lacks "[alpha](https://github.com/acme/alpha),alpha,512.00 KB"\n[alpha](https://github.com/acme/alpha)),alpha,512.00 KB';
		const check = () => ev({ type: "check.result", taskId: "t1", check: 0, command: cmd, ok: false, detail });
		const events = [ev({ type: "user.input", text: "go" }), ev({ type: "requirements.set", requirements: [{ id: "r1", text: "x" }], keyed: true }), check(), ...write("e1"), ...write("e2"), check(), ...write("e3"), check()];
		const st = events.reduce(reduce, initialState());
		const out = sameFailureMove(st, toolInputsByCallId(st))!;
		expect(out).toContain("It prints `[alpha](https://github.com/acme/alpha)),alpha,512.00 KB` where");
	});
});

it("reports a missing value only once across overlapping message and literal checks", () => {
	expect(rowGapFacts(["duplicate", "duplicate"], [])).toBe(" No printed line matches `duplicate`.");
	expect(rowGapFacts(["duplicate"], ["duplicate"])).toBe("");
	// A word that is in a printed line is not missing from the output (nemotron adv-focus-r25).
	expect(rowGapFacts(["not-a-size"], ["Skipping file repos_dupes.csv, line 4: bad value 'not-a-size'"])).toBe("");
});
