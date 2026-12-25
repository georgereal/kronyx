import { describe, expect, it } from "vitest";
import { messageShown, runCheckOutcome } from "../../src/harness/tools/completionChecks";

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
