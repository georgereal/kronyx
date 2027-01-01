import { describe, expect, it } from "vitest";
import { messageShown, runCheckOutcome } from "../../src/harness/tools/completionChecks";
import { lineRangeDamage, rangeFor, type FixTrial } from "../../src/tools/matching";
import { regressionMove, sameFailureMove, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { initialState, reduce } from "../../src/harness/core/projections";
import type { SessionEvent } from "../../src/harness/core/contracts";

// nemotron adv-v10-plan-r31: the program compiled at T2 and most checks passed by T11. Three stretches went to checks
// the harness made with wording or rules the request never states.
describe("r31: the bad row's message in the program's own wording", () => {
	const m = { has: ["not-a-size", "repos_dupes.csv"], number: 3 };

	it("names the file, the value and the line number in any form (T11–T25)", () => {
		expect(messageShown(m, "repos_dupes.csv:3:not-a-size")).toBe(true);
		expect(messageShown(m, "repos_dupes.csv line 3: not-a-size")).toBe(true);
		expect(messageShown(m, "Skipping repos_dupes.csv (line 3): bad size 'not-a-size'")).toBe(true);
		expect(messageShown(m, "repos_dupes.csv line 4: not-a-size")).toBe(false);
		expect(messageShown(m, "repos_dupes.csv: not-a-size\nline 3")).toBe(false);
		expect(messageShown(m, "repos_dupes.csv line 33: not-a-size")).toBe(false);
		expect(messageShown({ has: ["x", "repos3.csv"], number: 3 }, "repos3.csv: x")).toBe(false);
	});

	it("a run check holds it, and says what it lacks", () => {
		const check = { kind: "run" as const, command: "java a.T repos_dupes.csv", expect: ["[alpha](u),alpha,512.00 KB"], message: m };
		expect(runCheckOutcome(check, true, "[alpha](u),alpha,512.00 KB\nrepos_dupes.csv:3:not-a-size").ok).toBe(true);
		const no = runCheckOutcome(check, true, "[alpha](u),alpha,512.00 KB\nrepos_dupes.csv:2:not-a-size");
		expect(no.ok).toBe(false);
		expect(no.reason).toContain('output lacks one line naming "not-a-size" and "repos_dupes.csv" and line number 3');
	});
});

describe("r31: a refused replace_lines suggests only a range that keeps every block whole", () => {
	const file = [
		"class T {", //                                                     1
		"    static void main(String[] a) {", //                             2
		"        int duplicateCount = 0;", //                                3
		"        // Report duplicates on stderr", //                          4
		"        if (duplicateCount > 0) {", //                               5
		"            System.err.println(duplicateCount + \" dropped.\");", // 6
		"        }", //                                                       7
		"", //                                                               8
		"        // Report skipped rows on stderr", //                        9
		"        for (String msg : skip) {", //                               10
		"            System.err.println(msg);", //                            11
		"        }", //                                                       12
		"", //                                                               13
		"        // Exit codes", //                                           14
		"        if (!anyPrinted) {", //                                      15
		"            System.exit(2);", //                                     16
		"        }", //                                                       17
		"    }", //                                                           18
		"", //                                                               19
		"    static int other() {", //                                        20
		"        return 1;", //                                               21
		"    }", //                                                           22
		"}", //                                                              23
	];
	const newText = [
		"// Report duplicates on stderr",
		"        if (duplicateCount > 0) {",
		"            System.err.println(duplicateCount + \" dropped.\");",
		"        }",
		"",
		"        // Report skipped rows on stderr",
		"        for (String msg : skip) {",
		"            System.err.println(msg);",
		"        }",
		"",
		"        // Summary line",
		"        if (!csv && anyPrinted) {",
		"            System.out.printf(\"Processed %d repos%n\", rows.size());",
		"        }",
		"",
		"        // Exit codes",
		"        if (!anyPrinted) {",
		"            System.exit(2);",
		"        }",
		"    }",
	].join("\n");

	it("a new_text ending with the method's own `}` gets the wider range that holds it (T32–T34: 97-103 was offered)", () => {
		expect(rangeFor(file, newText, 4, 12)).toEqual({ s: 4, e: 18 });
		const after = [...file.slice(0, 3), ...newText.split("\n"), ...file.slice(12)].join("\n");
		const trial: FixTrial = {};
		const msg = lineRangeDamage("T.java", file.join("\n"), after, file.slice(3, 12).join("\n"), newText, 4, 12, trial)!;
		expect(msg).toContain("1 `{` is extra");
		expect(trial.range).toEqual({ s: 4, e: 18 });
	});

	it("never a range that keeps `if (…) {` and drops its body", () => {
		// The narrower 6-12 balances the file, but its unmatched `}` (line 7, indent 8) is the if's, not the method's.
		const fit = rangeFor(file, newText, 4, 12);
		expect(fit?.s).not.toBe(6);
	});

	it("a new_text repeating code kept outside the range gets no suggestion (T14)", () => {
		const repeat = ["}", "", "        // Report duplicates on stderr", "        if (duplicateCount > 0) {", "            System.err.println(duplicateCount + \" dropped.\");", "        }", "        // Exit codes", "        if (!anyPrinted) {"].join("\n");
		expect(rangeFor(file, repeat, 13, 15)).toBeUndefined();
	});

	it("a range that would delete another method is never offered", () => {
		const t = newText.replace(/    }$/, "    }\n");
		const fit = rangeFor(file, t, 4, 12);
		expect(fit && fit.e >= 20).toBeFalsy();
	});
});

describe("r31: an edit that took away a met requirement is named", () => {
	it("quotes what the edit removed, the requirement's own words first (T29: the summary's print)", () => {
		let seq = 0;
		const ev = (e: Record<string, unknown>) => ({ ...e, seq: ++seq, at: "t", runId: "run" }) as unknown as SessionEvent;
		const old = "        if (!csv) {\n            System.out.printf(\"Processed %d repos, total size %s%n\", n, t);\n        }\n        if (dups > 0) {";
		const neu = "        if (dups > 0) {";
		const events = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "requirements.set", requirements: [{ id: "r6", text: 'A trailing summary line "Processed <N> repos, total size <human-readable>" counts only the printed rows' }], keyed: true }),
			ev({ type: "requirement.status", id: "r6", status: "met", reason: "ok" }),
			ev({ type: "model.response", text: "", toolCalls: [{ callId: "e1", name: "edit_file", input: { path: "src/main/java/a/T.java", edits: [{ old_text: old, new_text: neu }] } }] }),
			ev({ type: "tool.requested", callId: "e1", name: "edit_file", input: { path: "src/main/java/a/T.java", edits: [{ old_text: old, new_text: neu }] } }),
			ev({ type: "tool.finished", callId: "e1", name: "edit_file", ok: true, output: "Edited src/main/java/a/T.java" }),
			ev({ type: "requirement.status", id: "r6", status: "unmet", reason: '`java a.T x.csv`: output lacks "Processed 7 repos, total size 2.01 GB"' }),
		];
		const st = events.reduce(reduce, initialState());
		const out = regressionMove(st, toolInputsByCallId(st))!;
		expect(out).toContain("Next: your edit of T.java at seq 6 took away r6: it was met before (seq 3) and is not met after it");
		expect(out).toContain('It removed `System.out.printf("Processed %d repos, total size %s%n", n, t);`.');
		expect(out).toContain("write what r6 needs into the code as it is now");
		expect(out).not.toContain("Put back");
	});

	it("says nothing when no edit came between", () => {
		let seq = 0;
		const ev = (e: Record<string, unknown>) => ({ ...e, seq: ++seq, at: "t", runId: "run" }) as unknown as SessionEvent;
		const st = [
			ev({ type: "requirements.set", requirements: [{ id: "r6", text: "x" }], keyed: true }),
			ev({ type: "requirement.status", id: "r6", status: "met", reason: "ok" }),
			ev({ type: "requirement.status", id: "r6", status: "unmet", reason: "flaky" }),
		].reduce(reduce, initialState());
		expect(regressionMove(st, toolInputsByCallId(st))).toBeUndefined();
	});
});

describe("r32: the same failure after several edits is named by its output, not its file changes", () => {
	it("two or more source writes between identical failures of one check get a Next that quotes the value", () => {
		let seq = 0;
		const ev = (e: Record<string, unknown>) => ({ ...e, seq: ++seq, at: "t", runId: "run" }) as unknown as SessionEvent;
		const cmd = "java a.T input.txt";
		const write = (c: string) => [
			ev({ type: "model.response", text: "", toolCalls: [{ callId: c, name: "edit_file", input: { path: "src/main/java/a/T.java", edits: [{ old_text: "x", new_text: `y${c}` }] } }] }),
			ev({ type: "tool.requested", callId: c, name: "edit_file", input: { path: "src/main/java/a/T.java", edits: [{ old_text: "x", new_text: `y${c}` }] } }),
			ev({ type: "tool.finished", callId: c, name: "edit_file", ok: true, output: "Edited src/main/java/a/T.java" }),
		];
		const check = () => ev({ type: "check.result", taskId: "t1", check: 0, command: cmd, ok: false, detail: 'output lacks ".txt"\nError: unknown file extension: txt' });
		const events = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "requirements.set", requirements: [{ id: "r1", text: "x" }], keyed: true }),
			check(),
			...write("e1"), ...write("e2"),
			check(),
			...write("e3"),
			check(),
		];
		const st = events.reduce(reduce, initialState());
		const out = sameFailureMove(st, toolInputsByCallId(st))!;
		expect(out).toContain('the same check failed the same way after your last 3 edits');
		expect(out).toContain('output lacks ".txt"');
	});

	it("a change in the output resets the streak", () => {
		let seq = 0;
		const ev = (e: Record<string, unknown>) => ({ ...e, seq: ++seq, at: "t", runId: "run" }) as unknown as SessionEvent;
		const cmd = "java a.T input.txt";
		const st = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "requirements.set", requirements: [{ id: "r1", text: "x" }], keyed: true }),
			ev({ type: "check.result", taskId: "t1", check: 0, command: cmd, ok: false, detail: 'output lacks ".txt"' }),
			ev({ type: "check.result", taskId: "t1", check: 0, command: cmd, ok: false, detail: 'output lacks "txt"' }),
			ev({ type: "check.result", taskId: "t1", check: 0, command: cmd, ok: false, detail: 'output lacks "txt"' }),
		].reduce(reduce, initialState());
		expect(sameFailureMove(st, toolInputsByCallId(st))).toBeUndefined();
	});
});

describe("r33: a failed assertion is not a compile error", () => {
	it("says the test and the code disagree, not that javac's message is unhinted", async () => {
		const { isAssertionFailure } = await import("../../src/context/adapters/harnessProjection");
		expect(isAssertionFailure("ThreadEstimatorTest.testDedupeDuplicatesDropped:124 should report duplicate\n==> expected: <true> but was: <false>")).toBe(true);
		expect(isAssertionFailure("ThreadEstimator.java:[12,5] cannot find symbol")).toBe(false);
		expect(isAssertionFailure("java.lang.AssertionError: boom")).toBe(true);
	});
});
