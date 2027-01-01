/** Fixes from nemotron excel-focus-r5 (completed, 28 of 33): links that were missing, results nobody was told, a comparison without an answer. */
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
import { testFilter } from "../../src/harness/tools/testScope";
import { FILTER_HID_OUTCOME_NOTE } from "../../src/harness/tools/verification";
import { createFsWorkspaceObserver } from "../../src/harness/tools/workspaceObserver";
import { testSummary } from "../../src/languages/testSummary";

type Reply = string | { write: [file: string, content: string] } | { run: string };
async function run(files: Record<string, string>, request: string, given: Reply[]) {
	const replies = [...given];
	const root = mkdtempSync(path.join(tmpdir(), "excel-r5-"));
	const put = (f: string, t: string) => { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); };
	for (const [f, t] of Object.entries(files)) put(f, t);
	const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } as NodeJS.ProcessEnv;
	delete env.NODE_TEST_CONTEXT;
	const sh = async (command: string) => { const since = Date.now(); const r = spawnSync("sh", ["-c", command], { cwd: root, encoding: "utf8", env }); return { ok: r.status === 0, output: testSummary(`exit ${r.status}\n${r.stdout}${r.stderr}`, { root, since }) }; };
	const log = new MemoryEventLog(() => 0);
	const stop = new AbortController();
	const next: string[] = [];
	const model: ModelPort = { complete: async () => {
		const state = project(await log.read() as SessionEvent[]);
		next.push(nextMoveLine(state, toolInputsByCallId(state), "r") ?? "");
		const m = replies.shift();
		if (m === undefined) stop.abort();
		const calls = m === undefined || typeof m === "string" ? [] : "write" in m ? [{ callId: `c${next.length}`, name: "write_file", input: { path: m.write[0], content: m.write[1] } }] : [{ callId: `c${next.length}`, name: "run_command", input: { command: m.run } }];
		return { text: typeof m === "string" ? m : "", toolCalls: calls, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
	} };
	try {
		await new HarnessLoop({
			runId: "r", sessionId: "s", log, model, workspaceRoot: root, writable: true, signal: stop.signal, workspaceObserver: createFsWorkspaceObserver(root),
			behavior: { ...defaultBehavior(), planReview: "off", control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l0-supervised", autonomySource: "run" }) },
			tools: { specs: () => ["write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: { type: "object", properties: {} } })), execute: async (name: string, input: unknown) => { const i = input as { path: string; content: string; command: string }; if (name === "run_command") { const r = await sh(i.command); return /\| grep/.test(i.command) && r.output.trim() === "exit 1" ? { ok: false, output: `exit 1\n(${FILTER_HID_OUTCOME_NOTE})` } : r; } put(i.path, i.content); return { ok: true, output: `Overwrote ${i.path} (${i.content.split("\n").length - 1} lines).` }; } },
			verifier: new CommandVerifier(sh),
		} as never).run(request, undefined, undefined, { plan: true });
		const events = await log.read() as SessionEvent[];
		return { next, events, state: project(events) };
	} finally { rmSync(root, { recursive: true, force: true }); }
}

const js = {
	files: { "package.json": '{"name":"x","type":"module","scripts":{"test":"node --test"}}', "src/size.js": "export function size(kb) {\n\treturn `${kb.toFixed(2)} KB`;\n}\n", "test/size.test.js": 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { size } from "../src/size.js";\ntest("prints", () => {\n\tconst text = size(500);\n\tassert.ok(text.startsWith("500"));\n});\n' },
	code: "src/size.js", test: "test/size.test.js", command: "npm test",
	source: (end: string) => `export function size(kb) {\n\tif (kb < 0) throw new RangeError("negative");\n\treturn \`\${${end === "KB" ? "kb.toFixed(2)" : "kb"}} ${end}\`;\n}\n`,
	tests: (name: string) => `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { size } from "../src/size.js";\ntest("prints", () => {\n\tconst text = size(500);\n\tassert.ok(text.startsWith("500"));\n});\ntest("${name}", () => {\n\tassert.throws(() => size(-1), RangeError);\n});\n`,
	name: (n: string) => n,
};
const py = {
	files: { "size.py": 'def size(kb):\n    return f"{kb:.2f} KB"\n', "tests/__init__.py": "", "tests/test_size.py": 'import unittest\nfrom size import size\n\n\nclass SizeTest(unittest.TestCase):\n    def test_prints(self):\n        text = size(500)\n        self.assertTrue(text.startswith("500"))\n' },
	code: "size.py", test: "tests/test_size.py", command: "python3 -m unittest",
	source: (end: string) => `def size(kb):\n    if kb < 0:\n        raise ValueError("negative")\n    return f"{kb${end === "KB" ? ":.2f" : ""}} ${end}"\n`,
	tests: (name: string) => `import unittest\nfrom size import size\n\n\nclass SizeTest(unittest.TestCase):\n    def test_prints(self):\n        text = size(500)\n        self.assertTrue(text.startswith("500"))\n\n    def test_${name}(self):\n        self.assertRaises(ValueError, size, -1)\n`,
	name: (n: string) => `test_${n}`,
};

describe.each([["Node", js], ["Python", py]] as const)("%s", (_l, p) => {
	const ask = `Rework how sizes are printed in ${p.code}.\n1. \`size\` refuses a negative number with an error, and prints the others as before, with two digits and the unit. Add a test.\nDone means: \`${p.command}\` passes.`;
	const plan = `TASK 1: Refuse negative sizes\nCOVERS: r1\nDO: Check the number in ${p.code}.`;
	const start: Reply[] = [plan, { write: [p.code, p.source("B")] }, { write: [p.test, p.tests("negative_size")] }];

	it("shows what the project's tests saw before and see now, beside the comparison", async () => {
		const r = await run(p.files, ask, start);
		expect(r.next.at(-1)).toMatch(/go through it part by part/);
		expect(r.next.at(-1)).toMatch(/`text`: was "500\.00 KB"; is "500 B"\.\nHold each difference against the request/);
	}, 60_000);
	it("a word given before an edit does not answer for the code after it", async () => {
		const r = await run(p.files, ask, [...start, "Every part is there.\nDONE r1", { write: [p.code, p.source("KB")] }]);
		// The first answer closed it: the run went on to its summary. Edited after the question, it is asked for again.
		const again = await run(p.files, ask, [...start, { write: [p.code, p.source("KB")] }]);
		expect(r.state.requirements?.status.r1?.reason).not.toContain("the model did not confirm");
		expect(again.next.at(-1)).toMatch(/^Next: the tests pass on your last edit too\..*still missing/s);
		expect(again.next.at(-1)).not.toContain("Hold each difference");
	}, 60_000);
	it("without an answer it closes, and the user is told", async () => {
		const looks = Array.from({ length: 6 }, (_, i): Reply => ({ run: `cat ${p.code}; echo ${i}` }));
		const r = await run(p.files, ask, [...start, ...looks]);
		expect(r.state.requirements?.status.r1).toMatchObject({ status: "unconfirmed", reason: expect.stringContaining("the model did not confirm it part by part") });
	}, 60_000);
	it("a test run whose output was filtered away says that the tests pass, and how many there are", async () => {
		const r = await run(p.files, ask, [...start, { run: `${p.command} 2>&1 | grep nothing-has-this` }, { run: `${p.command} > /dev/null 2>&1; echo "EXIT: $?"` }]);
		const said = r.state.messages.flatMap((m) => (m.kind === "tool" && m.name === "run_command" ? [m.output] : []));
		expect(said).toHaveLength(2);
		expect(said[0]).toMatch(/^The tests pass on this code: .*\(2 tests in the project's files\)/);
		expect(said[1]).toMatch(/^(?:The tests pass on this code|Every test passes)\b.*\(2 tests in the project's files\)/);
	}, 60_000);
	it("a summary that names a test which went is asked for once more", async () => {
		const gone = p.name("below_zero");
		const r = await run(p.files, ask, [plan, { write: [p.code, p.source("KB")] }, { write: [p.test, p.tests("below_zero")] }, { write: [p.test, p.tests("negative_size")] }, `DONE r1\nSizes are checked. \`${gone}\` shows it.`, `Sizes are checked. \`${p.name("negative_size")}\` shows it.`]);
		const asked = r.state.messages.filter((m) => m.kind === "system" && m.text.startsWith("Your summary names"));
		expect(asked).toHaveLength(1);
		expect(asked[0]).toMatchObject({ text: expect.stringContaining(gone) });
		expect(r.events.filter((e) => e.type === "run.status").at(-1)).toMatchObject({ status: "completed" });
		const fine = await run(p.files, ask, [plan, { write: [p.code, p.source("KB")] }, { write: [p.test, p.tests("below_zero")] }, { write: [p.test, p.tests("negative_size")] }, `DONE r1\nSizes are checked. I removed \`${gone}\`.`]);
		expect(fine.state.messages.some((m) => m.kind === "system" && m.text.startsWith("Your summary names"))).toBe(false);
	}, 60_000);

	it("asks for the missing tests of all that is written in one edit, and does not go from task to task", async () => {
		const three = `Improve ${p.code}.\n1. \`size\` refuses a negative number with an error.\n2. \`size\` prints two digits.\n3. Add tests for both.\nDone means: \`${p.command}\` passes.`;
		const plans = `TASK 1: Refuse negative sizes\nCOVERS: r1\nDO: Check the number in ${p.code}.\n\nTASK 2: Print two digits\nCOVERS: r2\nDO: Format it in ${p.code}.\n\nTASK 3: Tests\nCOVERS: r3\nNEEDS: 1, 2\nDO: Write them in ${p.test}.`;
		const looks = Array.from({ length: 12 }, (_, i): Reply => ({ run: `cat ${p.code}; echo ${i}` }));
		const r = await run(p.files, three, [plans, { write: [p.code, p.source("KB")] }, { run: p.command }, ...looks]);
		const asks = r.next.filter((n) => /^Next: write the missing test/.test(n));
		expect(asks.length).toBeGreaterThan(3);
		expect(asks[0]).toContain(p.test);
		expect(asks[0]).toContain("no run is needed first");
		const aside = r.events.filter((e) => e.type === "task.updated" && String(e.reason ?? "").startsWith("set aside"));
		expect(aside.length).toBeLessThanOrEqual(1);
	}, 60_000);
});

describe("which tests a command runs", () => {
	it("a redirect is no test name", () => {
		for (const c of ["python3 -m unittest 2>&1", "pytest -q 2>&1 | tail -5", "npm test 2>&1", "mvn -q test 2>&1"]) expect(testFilter(c)).toBeUndefined();
		expect(testFilter("python3 -m unittest tests.test_size 2>&1")).toBe("tests.test_size");
	});
});

describe("a test that went", () => {
	it("is missed by a short stem too", () => {
		expect(wordsLost("Add tests covering multi-row input and numeric/string formula results.", ["testStringFormulaCell"], ["testNumericFormulaCell", "testMultipleRows"])).toEqual(["string"]);
	});
});
