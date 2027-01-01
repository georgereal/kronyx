/** Fixes from the node-settings run (nemotron tiers-r7): completed and not solved, 5 of 10 project checks. Each is shared
 *  by all languages, so each is tried in more than one. */
import { describe, expect, it } from "vitest";
import { GREEN, lines, plan, play, STACKS, write, type Said } from "./play";
import { holdsTest } from "../../src/context/adapters/harnessProjection";
import { oneVoice } from "../../src/context/ingest/oneVoice";
import { besidesTests } from "../../src/harness/tools/requirementCheck";
import { hasParts, missingFrom, sayMissing, statedNames } from "../../src/harness/tools/requestNames";
import { blockAround } from "../../src/harness/tools/repeatLadder";
import { declaredAt } from "../../src/languages/engine/compile";
import { buildHintsIn } from "../../src/languages";

describe("names and examples of a request", () => {
	it("are the names in code marks, not parameters, flags, commands or plain words", () => {
		expect(statedNames("`loadSettings(schema, { fileName, env })`: `maxRetries` is `APP_MAX_RETRIES`, `true` or `file`. Run `npm test`.", ["npm test"])).toEqual({ names: ["loadSettings", "maxRetries", "APP_MAX_RETRIES"], examples: [] });
		expect(statedNames("`List<RowValue> read_rows(some_path)` reads `A1:B3`; `--max-rows` is a flag.").names).toEqual(["read_rows"]);
		expect(statedNames("`List<RowValue> read_rows(some_path)` reads `A1:B3`.").examples).toEqual(["A1:B3"]);
	});
	it("are missing when no file has them as a word of their own, in any language", () => {
		const stated = statedNames("thrown as one `SettingsError`");
		for (const src of ["class MySettingsError(Exception): ...", "class MySettingsError extends Error {}", "class MySettingsError extends RuntimeException {}"]) expect(sayMissing(missingFrom(stated, [src]))).toBe("no code or test has `SettingsError`");
		for (const src of ["class SettingsError(Exception): ...", "export class SettingsError extends Error {}", "class SettingsError extends RuntimeException {}"]) expect(sayMissing(missingFrom(stated, [src]))).toBe("");
	});
	it("a requirement of one plain sentence has no parts to compare", () => {
		expect(hasParts("The last page is counted.")).toBe(false);
		expect(hasParts("Values are text. A number must be finite; a boolean is true or false.")).toBe(true);
	});
});

describe("a requirement that also asks for its test", () => {
	it("is still about what its other sentences say", () => {
		expect(besidesTests("The last page is counted. Add a test.")).toBe("The last page is counted.");
		expect(besidesTests("Reads `a.b. c`; version 1.2 too. Add unit tests for it.")).toBe("Reads `a.b. c`; version 1.2 too.");
		expect(besidesTests("Keep what the existing test checks, and add tests for the four points.")).toBe("");
	});
});

describe("the lines to rewrite", () => {
	it("never end on the last statement of a function without its end", () => {
		const ts = ["function load(a) {", "\tconst values = {};", ...Array.from({ length: 70 }, (_, i) => `\tstep${i}();`), "\tif (a) {", "\t\tvalues.a = a;", "\t}", "\treturn values;", "}"].join("\n");
		const n = ts.split("\n").length;
		const b = blockAround(ts, n - 3)!;
		expect(b.to).toBe(n - 2);
		const java = ts.replace("function load(a) {", "Map<String, String> load(String a) {");
		expect(blockAround(java, n - 3)!.to).toBe(n - 2);
	});
	it("are whole where indentation makes the blocks", () => {
		const py = ["def load(a):", "    values = {}", "    if a:", "        values['a'] = a", "", "        values['b'] = 1", "    return values", "", "def other():", "    pass"].join("\n");
		expect(blockAround(py, 4)).toEqual({ from: 1, to: 7 });
		expect(blockAround(py, 4, 5)).toEqual({ from: 3, to: 6 });
		expect(blockAround(py, 10)).toEqual({ from: 9, to: 10 });
	});
});

describe("where a type is declared", () => {
	const files: Record<string, string> = { "src/types.ts": "// types\nexport interface Setting { kind: string }\n", "src/A.java": "public final class Setting {}\n", "a.rs": "pub struct Setting {\n" };
	const read = (p: string) => files[p];
	it("is found by its keyword and name, in any language", () => {
		expect(declaredAt("Setting", read, ["src/types.ts"])).toBe("`Setting` is declared in src/types.ts line 2.");
		expect(declaredAt("Setting", read, ["src/A.java"])).toBe("`Setting` is declared in src/A.java line 1.");
		expect(declaredAt("Setting", read, ["a.rs"])).toBe("`Setting` is declared in a.rs line 1.");
		expect(declaredAt("Setting", read, ["src/types.ts", "a.rs"])).toBeUndefined();
		expect(declaredAt("Setting[]", read, ["src/types.ts"])).toBeUndefined();
		expect(declaredAt("Error", read, ["src/types.ts"])).toMatch(/not declared in this project/);
	});
	it("stands in the hint for a field the type does not have", async () => {
		const out = "src/load.ts(3,9): error TS2339: Property 'secret' does not exist on type 'Setting'.";
		const hints = await buildHintsIn(".", out, (p) => files[p], 6, ["src/types.ts", "src/A.java"]);
		expect(hints[0]!.fix).toBe("The type `Setting` has no `secret`. Correct the name, or add it to the type's declaration. `Setting` is declared in src/types.ts line 2.");
	});
});

describe("which file a failing test is in", () => {
	it("is told by the file's name, or by the class in it", () => {
		const t = { cls: "SpanTest", name: "test_a" };
		expect(holdsTest("tests/test_span.py", "class SpanTest(unittest.TestCase):\n    def test_a(self):\n        pass\n", t)).toBe(true);
		expect(holdsTest("tests/test_other.py", "class SpanTest(unittest.TestCase):\n    def test_b(self):\n        pass\n", t)).toBe(false);
		expect(holdsTest("src/test/java/x/SpanTest.java", "", { cls: "SpanTest", name: "a" })).toBe(true);
		expect(holdsTest("test/span.test.js", "", { cls: "span.test", name: "a" })).toBe(true);
	});
});

describe("the last turn", () => {
	it("is not also told to make a call", () => {
		const note = { kind: "system", rule: "call.not-made", text: "No call was made in your last reply. Make the call that Next names." };
		const said = (next: string) => oneVoice([{ kind: "assistant", text: "" }, note], next).next;
		expect(said("Next: read the file.")).toContain("How to send it");
		expect(said("Next: the work is done. Reply with a short summary, as text and with no tool call: the run ends with it.")).not.toContain("How to send it");
	});
});


describe.each(STACKS)("in $name", (s) => {
	const THREE = `Write span.\n1. \`span\` gives the distance from a to b. It is zero for equal values; it is never negative.\n2. When a is larger, it throws. The message names the order; nothing else is printed.\n3. Whole numbers and fractions both work. Zero works too; so do large values.\nAdd tests.\nDone means: \`${s.command}\` passes.`;
	const steps = (): Said[] => [
		{ text: `REUSE: none\nSHARED: none\nRISK: none\n${[1, 2, 3].map((n) => `TASK ${n}: Part ${n} of span\nCOVERS: r${n}\nDO: Write part ${n} in \`${s.code}\`.`).join("\n")}\nTASK 4: Test span\nCOVERS: r4\nDO: Add the tests to \`${s.test}\`.` },
		write(s.code, s.good), write(s.test, s.tests),
	];
	it("requirements that wait for the same comparison are asked in one turn, and one answer is for all of them", async () => {
		const r = await play(s, [...steps(), ...Array.from({ length: 6 }, () => ({ text: "Done." }))], () => GREEN, 12, THREE);
		expect(r.status.status).toBe("completed");
		expect(r.next.filter((n) => /part by part|point by point/.test(n)).length).toBeLessThanOrEqual(2);
	});
	it("a class the request names and nobody wrote is named before the requirement closes", async () => {
		const r = await play(s, [plan(s), write(s.code, s.bad), write(s.test, s.tests), write(s.code, s.good), { text: "DONE r1" }], () => GREEN);
		const asked = r.next.find((n) => /no code or test has `RangeFault`/.test(n));
		expect(asked).toBeDefined();
		expect(r.next.at(-1)).not.toContain("no code or test has");
		expect(r.status.status).toBe("completed");
	});
	it("a name the project had and the request takes out is not called missing", async () => {
		const files = { ...s.files, [s.code]: s.files[s.code]!.replaceAll("span", "oldSpan") };
		const task = `Rename it.\n1. Rename \`oldSpan\` to \`span\` everywhere. The old name goes; nothing else changes.\nAdd a test.\nDone means: \`${s.command}\` passes.`;
		const r = await play({ ...s, files }, [plan(s), write(s.code, s.good), write(s.test, s.tests)], () => GREEN, 10, task);
		expect(r.status.status).toBe("completed");
		expect(r.next.join("\n")).not.toContain("no code or test has");
	});
	it("the model's word closes it: it is never held for good", async () => {
		const r = await play(s, [plan(s), write(s.code, s.bad), write(s.test, s.tests)], () => GREEN);
		expect(r.status.status).toBe("completed");
		expect(r.next.filter((n) => /part by part|point by point/.test(n)).length).toBeLessThanOrEqual(3);
	});
	it("a red test says who wrote it and what the request says on it", async () => {
		const r = await play(s, [plan(s), write(s.code, s.good), write(s.test, s.tests), { text: "Looking." }], (n) => (n < 1 ? GREEN : { ok: false, detail: s.red }), 5);
		const red = r.next.find((n) => /You wrote this test in this run/.test(n));
		expect(red).toBeDefined();
		expect(red).toContain("distance from a to b");
	});
	it("a line an edit took out stays in Next until it is back", async () => {
		const [file, from, to, text] = s.lost;
		const gone = s.good.split("\n").slice(from - 1, to).find((l) => /return/.test(l))!.trim();
		const back = s.good;
		const r = await play(s, [plan(s), write(s.code, s.good), write(s.test, s.tests), lines(file, from, to, text), { text: "Looking." }, write(s.test, `${s.tests}\n`), write(s.code, back), { text: "Looking." }], () => ({ ok: false, detail: s.red }), 9);
		const at = r.next.findIndex((n) => n.includes(`took \`${gone}\` out of`));
		expect(at).toBeGreaterThan(0);
		expect(r.next[at + 1]).toContain(`took \`${gone}\` out of`);
		// The seventh reply puts it back.
		expect(r.next[6]).toContain("Your earlier edits took");
		expect(r.next.slice(7).some((n) => n.includes("Your earlier edits took"))).toBe(false);
	});
});
