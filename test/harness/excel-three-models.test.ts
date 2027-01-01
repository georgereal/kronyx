/** Fixes from one run each of solar, qwen and kimi on the Excel task (excel-solar-r8, excel-qwen-kimi-r1): what a rewrite
 *  drops is named, the project's tests run on the first edit that works, and a plan check for the build tool is not run as the program. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { CompletionCheck, ModelPort, SessionEvent } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { checksForBuildTool } from "../../src/harness/planning/planChecks";
import { parsePlanText } from "../../src/harness/planning/planText";
import { runCheckOutcome } from "../../src/harness/tools/completionChecks";
import { FILTER_HID_OUTCOME_NOTE } from "../../src/harness/tools/verification";
import { createFsWorkspaceObserver } from "../../src/harness/tools/workspaceObserver";
import { argumentGuess } from "../../src/harness/verification/integrity";
import { testSummary } from "../../src/languages/testSummary";

type Reply = string | { write: [file: string, content: string] } | { run: string };
async function run(files: Record<string, string>, request: string, given: Reply[]) {
	const replies = [...given];
	const root = mkdtempSync(path.join(tmpdir(), "excel-3-"));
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
	files: { "package.json": '{"name":"x","type":"module","scripts":{"test":"node --test"}}', "src/rows.js": 'export function rows(lines) {\n\tconst out = [];\n\tfor (const l of lines) {\n\t\tconst [name, size] = l.split(",");\n\t\tif (size === undefined) continue;\n\t\tif (name.startsWith("#")) {\n\t\t\tconsole.error("A comment is not a row");\n\t\t\tcontinue;\n\t\t}\n\t\tout.push(name.trimEnd());\n\t}\n\treturn out;\n}\n', "test/rows.test.js": 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { rows } from "../src/rows.js";\ntest("names", () => {\n\tassert.deepEqual(rows(["a,1", "b,2"]), ["a", "b"]);\n});\n' },
	code: "src/rows.js", test: "test/rows.test.js", command: "npm test",
	good: 'export function* stream(lines) {\n\tfor (const l of lines) yield l.slice(0, l.indexOf(","));\n}\nexport function rows(lines) {\n\treturn [...stream(lines)];\n}\n',
	bad: 'export function* stream(lines) {\n\tfor (const l of lines) yield l;\n}\nexport function rows(lines) {\n\treturn [...stream(lines)];\n}\n',
	tests: 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { rows, stream } from "../src/rows.js";\ntest("names", () => {\n\tassert.deepEqual(rows(["a,1", "b,2"]), ["a", "b"]);\n});\ntest("streams", () => {\n\tassert.equal(stream(["a,1"]).next().value, "a");\n});\n',
};
const py = {
	files: { "rows.py": 'import sys\n\n\ndef rows(lines):\n    out = []\n    for l in lines:\n        name, _, size = l.partition(",")\n        if size is None:\n            continue\n        if name.startswith("#"):\n            print("A comment is not a row", file=sys.stderr)\n            continue\n        out.append(name.rstrip())\n    return out\n', "tests/__init__.py": "", "tests/test_rows.py": 'import unittest\nfrom rows import rows\n\n\nclass RowsTest(unittest.TestCase):\n    def test_names(self):\n        self.assertEqual(["a", "b"], rows(["a,1", "b,2"]))\n' },
	code: "rows.py", test: "tests/test_rows.py", command: "python3 -m unittest",
	good: 'def stream(lines):\n    for l in lines:\n        yield l[:l.index(",")]\n\n\ndef rows(lines):\n    return list(stream(lines))\n',
	bad: 'def stream(lines):\n    for l in lines:\n        yield l\n\n\ndef rows(lines):\n    return list(stream(lines))\n',
	tests: 'import unittest\nfrom rows import rows, stream\n\n\nclass RowsTest(unittest.TestCase):\n    def test_names(self):\n        self.assertEqual(["a", "b"], rows(["a,1", "b,2"]))\n\n    def test_streams(self):\n        self.assertEqual("a", next(stream(["a,1"])))\n',
};

describe.each([["Node", js], ["Python", py]] as const)("%s", (_l, p) => {
	const ask = `Rework ${p.code}.\n1. \`rows\` streams its lines one at a time, through a function \`stream\`, and gives the names as before. Add a test.\nDone means: \`${p.command}\` passes.`;
	const plan = `TASK 1: Stream the lines\nCOVERS: r1\nDO: Add stream to ${p.code} and use it in rows.`;

	it("names what the rewrite left out, in place of the general question", async () => {
		const r = await run(p.files, ask, [plan, { write: [p.code, p.good] }, { write: [p.test, p.tests] }]);
		const next = r.next.at(-1)!;
		expect(next).toMatch(/look at what your change left out\. This is in the code as it was before your edits and has no counterpart in yours/);
		expect(next).toContain("A comment is not a row");
		expect(next).toMatch(/startswith\("#"\)/i);
		expect(next).not.toContain("part by part");
		expect(next).toContain("DONE r1");
	}, 60_000);
	it("lets the run end once the model has answered for it", async () => {
		const r = await run(p.files, ask, [plan, { write: [p.code, p.good] }, { write: [p.test, p.tests] }, `r1: ${p.code} line 1 streams, and no line is a comment in what the request describes.\nDONE r1`, "Done: rows are streamed."]);
		expect(r.state.requirements?.status.r1?.status).toBe("met");
		expect(r.events.some((e) => e.type === "run.status" && e.status === "completed")).toBe(true);
	}, 60_000);
	it("runs the tests the project had on the first edit, before any is written", async () => {
		const r = await run(p.files, ask, [plan, { write: [p.code, p.bad] }]);
		expect(r.events.filter((e) => e.type === "verifier.result")).toHaveLength(1);
		expect(r.next.at(-1)).toMatch(/names/);
		expect(r.next.at(-1)).not.toMatch(/write the tests?\b/i);
	}, 60_000);
});

describe("a check that is for the build tool", () => {
	const t = (command: string, ...expect: string[]) => [{ id: "t1", title: "x", dependsOn: [], steps: [], checks: [{ kind: "run", command, expect } as CompletionCheck] }];
	const files = ["src/main/java/a/Main.java", "src/test/java/a/ReaderTest.java", "tests/test_rows.py", "test/rows.test.js"];
	const of = (launcher: string, tests: string, args: string, ...expect: string[]) => checksForBuildTool(t(`${launcher} ${args}`, ...expect), { launcher, tests, files, request: "Stream the rows of a.csv" }).tasks[0]!.checks;
	it("becomes the test it names, all tests, or nothing where it only builds", () => {
		expect(of("java a.Main", "mvn test", "-q test -Dtest=ReaderTest#rows", "BUILD SUCCESS")).toEqual([{ kind: "test", file: "src/test/java/a/ReaderTest.java", name: "ReaderTest#rows" }]);
		expect(of("java a.Main", "mvn test", "-q test", "BUILD SUCCESS")).toEqual([{ kind: "test", file: "*", name: "*" }]);
		expect(of("java a.Main", "mvn test", "-q compile", "BUILD SUCCESS")).toEqual([]);
		expect(of("node src/cli.js", "npm test", "test", "3 passing")).toEqual([{ kind: "test", file: "*", name: "*" }]);
		expect(of("python3 cli.py", "python3 -m unittest", "-m unittest", "OK")).toEqual([{ kind: "test", file: "*", name: "*" }]);
	});
	it("leaves the program's own arguments alone", () => {
		for (const [args, out] of [["a.csv --top=3", "alpha"], ["test", "alpha,1"], ["check a.csv", "ok"]] as const) expect(of("java a.Main", "mvn test", args, out)![0]).toMatchObject({ kind: "run" });
	});
	it("is read as one when the plan writes the whole command", () => {
		const plan = (check: string) => parsePlanText(`TASK 1: Stream\nCOVERS: r1\nDO: Rewrite Reader.\nCHECK: ${check}`, { args: true, program: "Main", testFile: (n) => `src/test/java/a/${n}.java` })!.tasks[0]!.checks;
		expect(plan('`mvn -q test -Dtest=ReaderTest#rows` -> "BUILD SUCCESS"')).toEqual([{ kind: "test", file: "src/test/java/a/ReaderTest.java", name: "ReaderTest#rows" }]);
		expect(plan('npm test -> "pass"')).toEqual([{ kind: "test", file: "*", name: "*" }]);
		expect(plan('a.csv --top=3 -> "alpha"')).toEqual([{ kind: "run", args: "a.csv --top=3", expect: ["alpha"] }]);
	});
	it("is a question and not a failure when only the plan knows its arguments", () => {
		const check = { kind: "run", command: "java a.Main -v rows", expect: ["alpha"], sources: ["proposal"] } as Extract<CompletionCheck, { kind: "run" }>;
		expect(argumentGuess(check, ["-v", "rows"], "Stream the data", files)).toBe(true);
		for (const args of [["a.csv"], ["--top=3"], ["rows"]]) expect(argumentGuess(check, args, "Print rows", files)).toBe(false);
		expect(runCheckOutcome({ ...check, argsGuess: true }, false, "No such file: -v", 1)).toMatchObject({ ok: false, guess: true, reason: expect.stringContaining("a clean exit with these arguments, which the request does not state") });
		expect(runCheckOutcome(check, false, "No such file: -v", 1).guess).toBeUndefined();
	});
});
