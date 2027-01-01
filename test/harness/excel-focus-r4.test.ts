/** Fixes from nemotron excel-focus-r4 (paused, 23 of 33): the harness had the facts and left them out. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, SessionEvent } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { wordsLost } from "../../src/harness/planning/planChecks";
import { createFsWorkspaceObserver } from "../../src/harness/tools/workspaceObserver";
import { docUpTo } from "../../src/languages/engine/guide";
import { renderFollowed, type FollowedCall } from "../../src/languages/engine/follow";
import { declarationsIn } from "../../src/languages/node/libraryGuide";
import { testSummary } from "../../src/languages/testSummary";

const SHEET = Array.from({ length: 60 }, (_, i) => `line ${i + 1} of the sheet`).join("\n");
const call = (name: string, line: number, args: Record<string, string>, steps: FollowedCall["steps"], more: Partial<FollowedCall> = {}): FollowedCall => ({ path: "Sheet.java", name, line, from: 9, args, steps, ended: true, ...more });
/** A header row of three cells and `rows` rows of data, as the reader of r4 got them. */
const sheet = (rows: number): FollowedCall[] => [["githuburl", "reponame", "filesize"], ...Array.from({ length: rows }, (_, i) => [`u${i}`, `n${i}`, `${i}`])].flatMap((cells, r) => [
	call("startRow", 10, { rowNum: String(r) }, [{ line: 11, set: { col: "0" } }, { line: 12 }]),
	...cells.map((v, c) => call("cell", 20, { ref: `"${"ABC"[c]}${r + 1}"`, value: `"${v}"` }, [{ line: 21 }, { line: r ? 25 : 22, set: { [r ? "size" : "nameAt"]: String(c) } }])),
	call("endRow", 30, { rowNum: String(r) }, [{ line: 31 }, { line: 32, ...(r === rows ? { threw: "IllegalStateException: no size" } : {}) }], r === rows ? { threw: "IllegalStateException: no size" } : {}),
]);

describe("a followed test", () => {
	it("lists every call of a header row and shows each line once, with the values of each call", () => {
		const t = renderFollowed(sheet(1), 9, () => SHEET)!.text;
		for (const a of ["A1", "B1", "C1", "A2", "B2", "C2"]) expect(t).toContain(`cell(ref = "${a}"`);
		expect(t).toContain("(10; each ran to its end");
		expect(t.match(/^ {4}21: /gm)).toHaveLength(1);
		expect(t).toContain("→ #2 nameAt = 0; #3 nameAt = 1; #4 nameAt = 2");
		expect(t).toContain("endRow in Sheet.java (2 calls):");
		expect(t).not.toContain("not listed");
	});
	it("counts and names what there is no room for, keeps what threw, and stays within its room", () => {
		const t = renderFollowed(sheet(200), 9, () => SHEET, undefined, undefined, "only the first 400 calls are recorded")!.text;
		expect(t.length).toBeLessThanOrEqual(12_000);
		expect(t).toContain('cell(ref = "A1"');
		expect(t).toContain("threw IllegalStateException: no size");
		expect(t).toMatch(/#\d+-#\d+ not listed: .*cell \d+ times/);
		expect(t).toMatch(/\(\d+ more not listed\)/);
		expect(t).toContain("only the first 400 calls are recorded");
		// Shown and not listed add up to all of them.
		const listed = [...t.matchAll(/^ {2}#(\d+)(?:-#(\d+))? /gm)].reduce((n, m) => n + (m[2] ? Number(m[2]) - Number(m[1]) + 1 : 1), 0);
		expect(listed).toBe(sheet(200).length);
	});
	it("names the methods whose lines do not fit", () => {
		const calls = Array.from({ length: 9 }, (_, k) => call(`step${k}`, k * 6 + 1, {}, Array.from({ length: 5 }, (_, i) => ({ line: k * 6 + 1 + i, set: { v: "x".repeat(120) } }))));
		const t = renderFollowed(calls, 1, () => SHEET, undefined, undefined, undefined, 3000)!.text;
		expect(t).toMatch(/Ran too, lines not shown here: .*step8 in Sheet\.java, lines 49-53\./);
	});
});

describe("a library's own notes", () => {
	it("keeps whole sentences and says how many are left", () => {
		expect(docUpTo("Opens it. Uses more memory than open(String). It closes the stream.", 50)).toBe("Opens it. Uses more memory than open(String). (1 more in its documentation)");
	});
	it("reads those of a type declaration, with its parameters and without its examples", () => {
		const [t] = declarationsIn('/** Reads a sheet. */\nexport interface Handler {\n  /**\n   * Called for each cell; empty cells are left out.\n   * @param ref - the cell\'s place, like "B2"\n   * @example\n   * cell("A1")\n   */\n  cell(ref: string, /* kept */ value?: string): void;\n  /* no doc */ end(): void;\n}\n');
		expect(t).toMatchObject({ doc: "Reads a sheet.", members: [{ name: "cell", doc: 'Called for each cell; empty cells are left out. ref: the cell\'s place, like "B2"', line: "cell(ref: string, value?: string): void" }, { name: "end" }] });
		expect(t!.members[1]!.doc).toBeUndefined();
	});
});

describe("words of the request no test speaks of", () => {
	const ask = "Add tests covering multi-row input and numeric/string formula results.";
	it("are those that went with the edit", () => {
		expect(wordsLost(ask, ["testFormulaStringResult"], ["testStringFileSizeFormats", "testMultipleRows"])).toEqual(["formula"]);
		expect(wordsLost(ask, ["test_formula_string"], ["test_formula_number"])).toEqual(["string"]);
		expect(wordsLost(ask, ["testHeaderOrder"], [])).toEqual([]);
	});
});

const SAY = "I have gone through it.";
type Reply = string | [file: string, content: string];
/** The replies one by one; code runs for real, the test runs too. `next` is what Next said before each reply. */
async function run(files: Record<string, string>, request: string, replies: Reply[]) {
	const root = mkdtempSync(path.join(tmpdir(), "excel-r4-"));
	const put = (f: string, t: string) => { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); };
	for (const [f, t] of Object.entries(files)) put(f, t);
	const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } as NodeJS.ProcessEnv;
	delete env.NODE_TEST_CONTEXT;
	const ran: string[] = [];
	const sh = async (command: string) => { ran.push(command); const since = Date.now(); const r = spawnSync("sh", ["-c", command], { cwd: root, encoding: "utf8", env }); return { ok: r.status === 0, output: testSummary(`exit ${r.status}\n${r.stdout}${r.stderr}`, { root, since }) }; };
	const log = new MemoryEventLog(() => 0);
	const stop = new AbortController();
	const next: string[] = [];
	const model: ModelPort = { complete: async () => {
		const state = project(await log.read() as SessionEvent[]);
		next.push(nextMoveLine(state, toolInputsByCallId(state), "r") ?? "");
		const m = replies.shift();
		if (m === undefined) stop.abort();
		return { text: typeof m === "string" ? m : SAY, toolCalls: Array.isArray(m) ? [{ callId: `c${next.length}`, name: "write_file", input: { path: m[0], content: m[1] } }] : [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
	} };
	try {
		await new HarnessLoop({
			runId: "r", sessionId: "s", log, model, workspaceRoot: root, writable: true, signal: stop.signal, workspaceObserver: createFsWorkspaceObserver(root),
			behavior: { ...defaultBehavior(), planReview: "off", control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l0-supervised", autonomySource: "run" }) },
			tools: { specs: () => ["write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: { type: "object", properties: {} } })), execute: async (_: string, input: unknown) => { const i = input as { path: string; content: string }; put(i.path, i.content); return { ok: true, output: `Overwrote ${i.path} (${i.content.split("\n").length - 1} lines).` }; } },
			verifier: new CommandVerifier(sh),
		} as never).run(request, undefined, undefined, { plan: true });
		return { next, ran, events: await log.read() as SessionEvent[] };
	} finally { rmSync(root, { recursive: true, force: true }); }
}

const js = {
	files: { "package.json": '{"name":"x","type":"module","scripts":{"test":"node --test"}}', "src/cells.js": "export function total() {\n\treturn 0;\n}\n", "test/cells.test.js": 'import { test } from "node:test";\ntest("loads", () => {});\n' },
	code: "src/cells.js", test: "test/cells.test.js", command: "npm test",
	source: (by: string) => `const add = (sum, text) => {\n\tconst n = Number(text);\n\treturn sum + n * ${by};\n};\nexport function total(line) {\n\tlet sum = 0;\n\tfor (const c of line.split(";")) sum = add(sum, c);\n\treturn sum;\n}\n`,
	tests: 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "../src/cells.js";\ntest("total of formula cells", () => {\n\tassert.equal(total("1;2;3"), 6);\n});\n',
	plain: 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "../src/cells.js";\ntest("nothing", () => {\n\tassert.equal(total("0"), 0);\n});\n',
};
const py = {
	files: { "cells.py": "def total(line):\n    return 0\n", "tests/__init__.py": "", "tests/test_cells.py": "import unittest\n\n\nclass CellsTest(unittest.TestCase):\n    def test_loads(self):\n        pass\n" },
	code: "cells.py", test: "tests/test_cells.py", command: "python3 -m unittest",
	source: (by: string) => `def add(sum, text):\n    n = int(text)\n    return sum + n * ${by}\n\n\ndef total(line):\n    sum = 0\n    for c in line.split(";"):\n        sum = add(sum, c)\n    return sum\n`,
	tests: 'import unittest\nfrom cells import total\n\n\nclass CellsTest(unittest.TestCase):\n    def test_total_of_formula_cells(self):\n        self.assertEqual(total("1;2;3"), 6)\n',
	plain: 'import unittest\nfrom cells import total\n\n\nclass CellsTest(unittest.TestCase):\n    def test_nothing(self):\n        self.assertEqual(total("0"), 0)\n',
};
describe.each([["Node", js], ["Python", py]] as const)("red tests in %s", (_l, p) => {
	const ask = `Add up the cells in ${p.code}.\n1. \`total\` gives the total of the formula cells of a line. Add a test.\nDone means: \`${p.command}\` passes.`;
	const plan = `TASK 1: Add up the cells\nCOVERS: r1\nDO: Write \`total\` in ${p.code}.`;
	it("are run again after each edit, stay in Next until they pass, and come with every call", async () => {
		const r = await run(p.files, ask, [plan, [p.code, p.source("2")], [p.test, p.tests], [p.code, p.source("3")], [p.code, p.source("1")]]);
		const [, , , red, stillRed, green] = r.next;
		expect(red).toMatch(/is red: 1 test fails/);
		expect(stillRed).toMatch(/fails the same way in the last 2 runs|is red: 1 test fails/);
		for (const v of ["1", "2", "3"]) expect(stillRed).toMatch(new RegExp(`add\\(sum = \\d+, text = ["']${v}["']\\)`));
		expect(green).not.toMatch(/red|fails/);
		expect(r.next.join("\n")).not.toContain("Write a test that shows it");
	}, 60_000);
	it("that an edit takes out are named with what the request then has no test for", async () => {
		const r = await run(p.files, ask, [plan, [p.code, p.source("2")], [p.test, p.tests], [p.test, p.plain]]);
		const note = r.events.find((e) => e.type === "steer.note" && e.rule === "tests.removed");
		expect(note).toMatchObject({ text: expect.stringMatching(/took out `[\w ]*total[\w ]*formula[\w ]*` \(red in the last test run\)\. No test is left whose name speaks of .*`formula`.*which r1 asks for/) });
	}, 60_000);
});
