import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BASELINE, changedLines, loadCases, loadKnown, scoreCase, summarize, type TraceCase, type TraceSummary } from "../../eval/traceCorpus";

// The trace corpus (eval/trace-corpus, built by `npm run trace-corpus -- harvest` from recorded runs): every wrong
// printed value a run's checks hit, with the file then and the change that later fixed it. A change to the value trace
// may not lose a hit or add a case where Next points at a method the fix never touched. Improvements are recorded with
// `npm run trace-corpus -- score --update-baseline`.
describe("trace corpus", () => {
	const cases = loadCases();
	it.skipIf(!cases.length || !existsSync(BASELINE))("the trace is no worse than the baseline", () => {
		const base = JSON.parse(readFileSync(BASELINE, "utf8")) as TraceSummary;
		const known = loadKnown();
		const now = summarize(cases.map((c) => scoreCase(c, known)));
		expect(now.hit, "traces naming a line the fix changed").toBeGreaterThanOrEqual(base.hit);
		expect(now.misled, "traces pointing at a method the fix never touched").toBeLessThanOrEqual(base.misled);
		expect(now.noTrace, "fixed cases with no trace").toBeLessThanOrEqual(base.noTrace);
	});

	const printf = `        System.out.printf("[%s](%s),%s,%s\\n", name, url, name, out);`;
	const base: Omit<TraceCase, "lines" | "fixed"> = { id: "t@1", run: "t", seq: 1, command: "java P x.xlsx", path: "P.java", printLine: 6, row: "[a](u),a,512 B", got: "512 B", want: "512.00 KB", right: [] };
	const lines = [
		"public class P {",
		"    static void show(String rest, String name, String url) {",
		"        int c = rest.indexOf(',');",
		"        String part = rest.substring(c + 1);",
		"        String out = fmt(part);",
		printf,
		"    }",
		"    static String fmt(String s) {",
		"        return s;",
		"    }",
		"}",
	];

	it("a fix on a line the trace names is a hit", () => {
		const fixed = lines.map((l, i) => (i === 3 ? "        String part = rest.substring(rest.lastIndexOf(',') + 1);" : l));
		expect(changedLines(lines, fixed)).toEqual([4]);
		expect(scoreCase({ ...base, lines, fixed: { seq: 2, lines: fixed } }).outcome).toBe("hit");
	});

	it("a fix far from a method the text says makes the value is misled", () => {
		const made = [
			"public class P {",
			"    static void show(String name, String url) {",
			"        String out = fmt(5);",
			"        System.out.printf(\"[%s](%s),%s,%s\\n\", name, url, name, out);",
			"    }",
			"    static String fmt(long b) {",
			"        return b + \" B\";",
			"    }",
			"    static int other() {",
			"        return 1;",
			"    }",
			"}",
		];
		const fixed = made.map((l, i) => (i === 9 ? "        return 2;" : l));
		const s = scoreCase({ ...base, row: "[a](u),a,5 B", got: "5 B", printLine: 4, lines: made, fixed: { seq: 2, lines: fixed } });
		expect(s.text).toContain("It is made by `fmt(5)`");
		expect(s.outcome).toBe("misled");
	});

	it("an unfixed case is not scored", () => {
		expect(scoreCase({ ...base, lines }).outcome).toBe("unfixed");
	});
});
