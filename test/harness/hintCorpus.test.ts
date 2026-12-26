import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BASELINE, fixAt, loadCases, loadFixes, scoreCorpus, summarize, type CorpusSummary } from "../../eval/hintCorpusScore";

// The hint corpus (eval/hint-corpus, built by `npm run hint-corpus -- harvest` from recorded runs): every javac error
// the runs hit, with the file as it was. Hints are judged against it offline; a change to compileHints.ts may not
// lose a hint, turn an exact fix into a different one, or add a corrected line that differs from an approved fix.
// Improvements are recorded with `npm run hint-corpus -- score --update-baseline`.
describe("hint corpus", () => {
	const cases = loadCases();
	it.skipIf(!cases.length || !existsSync(BASELINE))("hints are no worse than the baseline", () => {
		const base = JSON.parse(readFileSync(BASELINE, "utf8")) as CorpusSummary;
		const now = summarize(scoreCorpus(cases, loadFixes()));
		expect(now.none, "errors with no hint").toBeLessThanOrEqual(base.none);
		expect(now.corrected, "errors with a corrected line").toBeGreaterThanOrEqual(base.corrected);
		expect(now.exact, "corrected lines equal to the approved fix").toBeGreaterThanOrEqual(base.exact);
		expect(now.different, "corrected lines that differ from the approved fix").toBeLessThanOrEqual(base.different);
		expect(now.fixNone, "errors with an approved fix and no hint").toBeLessThanOrEqual(base.fixNone ?? Infinity);
	}, 120_000);

	it("the fix finder takes the hunk at the error line, or the only small one elsewhere", () => {
		const a = ["class A {", "  int x = ;", "  int y = 2;", "}"];
		expect(fixAt(a, ["class A {", "  int x = 1;", "  int y = 2;", "}"], 2)).toEqual({ at: 2, before: ["  int x = ;"], after: ["  int x = 1;"], where: "here" });
		expect(fixAt(["import a.B;", "class A {", "  B b;", "}"], ["import a.B;", "import a.C;", "class A {", "  B b;", "}"], 3)?.where).toBe("elsewhere");
		expect(fixAt(a, a, 2)).toBeUndefined();
	});
});
