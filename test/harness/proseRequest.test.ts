/** Requests in plain sentences, and what a run on one says (nemotron tiers-r8-node-settings; the user's Excel task). */
import { describe, expect, it } from "vitest";
import { GREEN, plan, play, STACKS, write, type Said } from "./play";
import { EXCEL_STREAM_TASK } from "../../eval/excelStream";
import { parsePlanText, planTextRequest } from "../../src/harness/planning/planText";
import { notInPlace, sayMissing, statedPlaces } from "../../src/harness/tools/requestNames";
import { extractRequirements } from "../../src/harness/tools/requirements";
import { asksOnlyForBuild } from "../../src/harness/tools/proseRequest";
import { judgeRequirement } from "../../src/harness/tools/completionChecks";
import { buildHintsIn } from "../../src/languages";

const read = (t: string) => extractRequirements(t).map((r) => `${r.id} ${r.text}`);

describe("requirements of a request without a list", () => {
	it.each([
		["Fix the rounding in the invoice total", 1], ["the login page crashes when the name is empty", 1], ["Can you add a --json option to the report?", 1],
		["I get a NullPointerException in OrderService line 42 when the cart is empty", 1], ["Use postgres instead of sqlite.", 1], ["Don't log passwords.", 1],
		["It should also skip empty rows.", 1], ["The output is not what I wanted: sizes must be in MB, not KB.", 1], ["good, but can the summary go to stderr?", 1],
		["Why is the build failing? Fix it.", 1], ["Users report that dates show one day early. This happens for users west of UTC.", 1],
	])("%s", (t, n) => { expect(extractRequirements(t)).toHaveLength(n); });
	it.each(["go", "yes, do it", "continue", "thanks, looks good", "What does ExcelReader do?", "How do I add a new column?", "Explain how the parser works.", "Run the tests and tell me what fails.", "Show me the largest files", "review this code"])("none in: %s", (t) => { expect(extractRequirements(t)).toEqual([]); });
	it("two things are two requirements, and a test is one of its own", () => {
		expect(read("Add a dark mode and fix the footer on mobile.")).toEqual(["r1 Add a dark mode", "r2 fix the footer on mobile."]);
		expect(read("paginate loses the last page, fix it and add a test")).toEqual(["r1 paginate loses the last page, fix it", "r2 add a test"]);
	});
	it("what tells the fault, or limits the change, stays with it", () => {
		expect(read("The export is slow. Make it stream the rows. Don't change the file format.")).toHaveLength(1);
		expect(read("Add a search box. Totals are wrong when a discount applies. Fix that too.")).toEqual(["r1 Add a search box.", "r2 Totals are wrong when a discount applies. Fix that too."]);
	});
	it("no word of the request is left out", () => {
		for (const t of [EXCEL_STREAM_TASK, "Read the config from env.\n\nThe server should log each request.\n\nAlso, users can't log out on Safari."]) {
			const kept = read(t).join(" ");
			for (const w of t.replace("Done means", "").match(/[\w/-]+/g)!) expect(kept).toContain(w);
		}
	});
	it("the user's Excel task has its points, its tests and its end", () => {
		const reqs = extractRequirements(EXCEL_STREAM_TASK);
		expect(reqs.map((r) => r.id)).toEqual(["r1", "r2", "r3", "done"]);
		expect(reqs[0]!.text).toContain("Use Apache POI streaming");
		expect(reqs[3]!.checks).toEqual(["mvn compile", "mvn test"]);
	});
});

describe("a name the request wants in one file", () => {
	const TEXT = "They are thrown as one `SettingsError` (an Error, exported from index.ts) with `problems: string[]`.";
	it("is read from the sentence, and only where the sentence puts it there", () => {
		expect(statedPlaces(TEXT)).toEqual([{ name: "SettingsError", file: "index.ts" }]);
		expect(statedPlaces("Add `top_words(text, n)` to `wordtool.py`.")).toEqual([{ name: "top_words", file: "wordtool.py" }]);
		expect(statedPlaces("Add `slugOf` to `src/Titles.java`.")).toEqual([{ name: "slugOf", file: "src/Titles.java" }]);
		expect(statedPlaces("`loadRules` reads the rules in `rules.json`. `maxRows` is documented in README.md.")).toEqual([]);
	});
	it("is missing when that file lacks it, not when the file passes everything on", () => {
		const places = statedPlaces(TEXT);
		const at = (text: string) => notInPlace(places, [{ path: "src/settings.ts", text: "export class SettingsError {}" }, { path: "src/index.ts", text }]);
		expect(sayMissing({ names: [], examples: [], places: at("export { loadSettings } from \"./settings.js\";") })).toBe("`index.ts` does not have `SettingsError`, which the request wants there");
		expect(at("export { loadSettings, SettingsError } from \"./settings.js\";")).toEqual([]);
		expect(at("export * from \"./settings.js\";")).toEqual([]);
		expect(notInPlace([{ name: "top_words", file: "wordtool.py" }], [{ path: "wordtool.py", text: "from impl import *" }])).toEqual([]);
		expect(notInPlace(places, [{ path: "src/settings.ts", text: "" }])).toEqual([]);
	});
});

it("a cast between a class and a shape is not answered with Number(x)", async () => {
	const said = async (from: string, to: string) => JSON.stringify(await buildHintsIn("/nowhere", `main.ts(1,11): error TS2352: Conversion of type '${from}' to type '${to}' may be a mistake because neither type sufficiently overlaps with the other.`, () => "const p = (e as X).problems;", 4, ["main.ts"]));
	expect(await said("Error", "{ problems: string[]; }")).toContain("instanceof");
	expect(await said("Error", "{ problems: string[]; }")).not.toContain("Number(x)");
	expect(await said("string", "number")).toContain("Number(x)");
});

describe("what the plan says a request comes down to", () => {
	it("is asked for only where the request has no list, and read from the plan", () => {
		expect(planTextRequest(false)).not.toContain("MEANS");
		expect(planTextRequest(false, "r1")).toContain("MEANS r1:");
		const read = parsePlanText("REUSE: none\nSHARED: none\nRISK: none\nMEANS r1: 1 to 4 is 3\nMEANS r1: a larger start\n  is refused\nMEANS: equal values give 0\n\nTASK 1: Write span\nCOVERS: r1\nDO: Write it.", { args: false })!;
		expect(read.means).toEqual([{ id: "r1", text: "1 to 4 is 3" }, { id: "r1", text: "a larger start is refused" }, { text: "equal values give 0" }]);
		expect(read.tasks).toHaveLength(1);
	});
});

describe.each(STACKS)("in $name", (s) => {
	const planned = (): Said => ({ ...plan(s), text: plan(s).text.replace("TASK 1", "MEANS r1: 1 to 4 is 3\nMEANS r1: a larger start is refused\nTASK 1") });
	it("one sentence is worked on as a requirement, and compared with what the plan said it means", async () => {
		const r = await play(s, [planned(), write(s.code, s.good), write(s.test, s.tests), { text: "DONE r1" }], () => GREEN, 10, "span should give the distance from a to b, please fix it and add a test");
		expect(r.events.some((e) => e.type === "requirements.points")).toBe(true);
		expect(r.next.find((n) => /part by part/.test(n))).toContain("1 to 4 is 3; a larger start is refused");
		expect(r.status.status).toBe("completed");
	});
	it("a message after the run is finished is a requirement of the next one", async () => {
		const r = await play(s, [plan(s), write(s.code, s.good), write(s.test, s.tests), { text: "DONE r1" }, { text: "Summary." }, plan(s), write(s.code, `${s.good}\n`), { text: "DONE r1" }, { text: "Summary." }], () => GREEN, 10, "span should give the distance from a to b. Add a test.", ["It should also take the values the other way round."]);
		const sets = r.events.filter((e) => e.type === "requirements.set") as never as { requirements: { text: string }[] }[];
		expect(sets.map((x) => x.requirements[0]!.text)).toEqual(["span should give the distance from a to b.", "It should also take the values the other way round."]);
		expect(r.status.status).toBe("completed");
	});
	it("a rule with one example is asked for with another value", async () => {
		const r = await play(s, [plan(s), write(s.code, s.good), write(s.test, s.tests)], () => GREEN, 10, `Write span.\n1. \`span\` names a key in capitals: \`maxRows\` is \`MAX_ROWS\`. It gives the distance too.\nAdd a test.\nDone means: \`${s.command}\` passes.`);
		expect(r.next.find((n) => /part by part/.test(n))).toContain("as an example only");
	});
});

describe("a request that is only about the build", () => {
	it("is told from one that asks for a change", () => {
		for (const t of ["Make the build pass.", "Fix the failing tests", "please get the tests green again", "Fix the build."]) expect(asksOnlyForBuild(t), t).toBe(true);
		for (const t of ["Fix the build script so it copies assets.", "Make the parser faster.", "Fix the tests for the cart and add a total.", "Fix the project page."]) expect(asksOnlyForBuild(t), t).toBe(false);
	});
	const judge = (text: string, runs: { seq: number; command: string; ok: boolean; output: string }[], lastEditSeq = 0) =>
		judgeRequirement({ id: "r1", text, checks: [] }, [], { runs, lastEditSeq, readFile: () => undefined, runResult: () => undefined } as never).status;
	it.each([["mvn compile", "mvn test"], ["npm run build", "npm test"], ["python -m compileall .", "pytest"]])("is met by the build on the current code (%s)", (build, test) => {
		const run = (seq: number, command: string, ok: boolean) => ({ seq, command, ok, output: ok ? "exit 0" : "exit 1\n1 failed" });
		expect(judge("Make the build pass.", [])).toBe("open");
		expect(judge("Make the build pass.", [run(1, test, true)])).toBe("met");
		expect(judge("Make the build pass.", [run(1, test, true)], 2)).toBe("open");
		expect(judge("Make the build pass.", [run(1, test, false), run(2, build, true)])).toBe("unmet");
		expect(judge("Fix the failing tests", [run(1, build, true)])).toBe("open");
	});
});
