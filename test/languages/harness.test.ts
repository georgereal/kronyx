/** The harness's own steps in projects that are not Java: the build after an edit, test results, progress and single tests. */
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { failedTests } from "../../src/context/ingest/testFailures";
import type { ModelPort, ModelRequest, ModelResponse, Task, ToolCall, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { betterRank, checkKey, rankCheck } from "../../src/harness/tools/progress";
import { detectProjectCompileCommand } from "../../src/harness/tools/projectTest";
import { filterRuns, testFilter } from "../../src/harness/tools/testScope";
import { isVerificationCommand } from "../../src/harness/tools/verification";
import { testSummary } from "../../src/languages/testSummary";
import { createFileTools } from "../../src/tools/fileTools";

const project = (files: Record<string, string>): string => {
	const root = mkdtempSync(path.join(tmpdir(), "lang-"));
	for (const [f, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
		writeFileSync(path.join(root, f), text);
	}
	return root;
};
const sh = (root: string, command: string) => {
	const r = spawnSync("bash", ["-c", command], { cwd: root, encoding: "utf8" });
	return { ok: r.status === 0, output: `${r.stdout}${r.stderr}` };
};

/** One edit of the model, the project's real build after it, and the request that follows. */
async function afterEdit(root: string, file: string, content: string) {
	const script: Array<{ text: string; toolCalls: ToolCall[] }> = [{ text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: file, content } }] }, { text: "done", toolCalls: [] }];
	const requests: ModelRequest[] = [];
	const model: ModelPort = { complete: async (r) => { requests.push(r); return { ...(script.shift() ?? { text: "done", toolCalls: [] }), usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } } as ModelResponse; } };
	const tools: ToolPort = { specs: () => [{ name: "write_file", description: "", inputSchema: {} }], execute: async (_n, input) => { const i = input as { path: string; content: string }; writeFileSync(path.join(root, i.path), i.content); return { ok: true, output: `wrote ${i.path}` }; } };
	const log = new MemoryEventLog(() => 1);
	const command = detectProjectCompileCommand(root)!;
	await new HarnessLoop({ runId: "r", log, model, tools, workspaceRoot: root, postEditCheck: async () => ({ ...sh(root, command), command }) }).run("add a total to the rows");
	return { events: await log.read(), next: JSON.stringify(requests[1]) };
}

describe("the build after an edit", () => {
	it("reads Python's parser and says what to change", async () => {
		const root = project({ "requirements.txt": "", "rows.py": "x = 1\n" });
		const { events, next } = await afterEdit(root, "rows.py", "def total(rows)\n    return sum(rows)\n");
		expect(events.find((e) => e.type === "harness.check")).toMatchObject({ ok: false });
		expect(events.find((e) => e.type === "compile.hints")).toMatchObject({ hints: [expect.objectContaining({ path: "rows.py", line: 1 })] });
		expect(next).toMatch(/Next: .*rows\.py line 1/);
		expect(next).toMatch(/colon|`:`/);
	});
	it("reads the TypeScript compiler", async () => {
		const root = project({ "package.json": "{}", "tsconfig.json": '{"compilerOptions":{"strict":true,"noEmit":true,"types":[]},"include":["src"]}', "src/rows.ts": "export const x = 1;\n" });
		mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
		symlinkSync(path.resolve("node_modules/typescript/bin/tsc"), path.join(root, "node_modules/.bin/tsc"));
		const { events, next } = await afterEdit(root, "src/rows.ts", "export const total = (rows: number[]): number => rows.lenght;\n");
		expect(events.find((e) => e.type === "compile.hints")).toMatchObject({ hints: [expect.objectContaining({ path: "src/rows.ts", line: 1 })] });
		expect(next).toMatch(/Next: .*rows\.ts line 1/);
		expect(next).toContain("`length`");
	});
	it("is a check the harness recognises, in every language", () => {
		const root = project({ "requirements.txt": "" });
		expect(isVerificationCommand(detectProjectCompileCommand(root)!)).toBe(true);
		for (const c of ["python3 -m unittest discover -s tests", "python3 -m pytest -q", "node --test", "npx vitest run", "npx jest", "npx tsc --noEmit -p .", "npm test", "./gradlew test"]) expect(isVerificationCommand(c), c).toBe(true);
		for (const c of ["python3 app.py in.csv", "node src/cli.js", "pip list"]) expect(isVerificationCommand(c), c).toBe(false);
	});
});

const TEST = "import unittest\n\nclass RowsTest(unittest.TestCase):\n    def test_sum(self):\n        self.assertEqual(3, 4)\n\n    def test_ok(self):\n        pass\n";
describe("a test run", () => {
	it("gives its failing tests in the form the harness reads, from the tool and from the harness's own check", async () => {
		const root = project({ "tests/test_rows.py": TEST });
		const command = "python3 -m unittest discover -s tests";
		const run = createFileTools({ root }).find((t) => t.name === "run_command") as unknown as { execute(i: unknown, c: unknown): Promise<string> };
		const said = await run.execute({ command }, {}).catch((e: Error) => e.message);
		const checked = await new CommandVerifier(async (c) => sh(root, c), root).check({ acceptance: { kind: "command", command } } as Task);
		for (const output of [said, checked.detail]) expect(failedTests(String(output))).toMatchObject([{ cls: "RowsTest", name: "test_sum", line: 5, message: ["AssertionError: 3 != 4"] }]);
	});
	it("reads Maven's and Gradle's report files of this run, not of an earlier one", async () => {
		const report = '<testsuite tests="2"><testcase name="sorts()" classname="app.RowsTest"><failure message="expected: &lt;1&gt; but was: &lt;2&gt;" type="org.opentest4j.AssertionFailedError">org.opentest4j.AssertionFailedError: expected: &lt;1&gt; but was: &lt;2&gt;\n\tat app.RowsTest.sorts(RowsTest.java:9)\n</failure></testcase><testcase name="ok()" classname="app.RowsTest"/></testsuite>';
		const root = project({ "build/test-results/test/TEST-app.RowsTest.xml": report });
		const output = "> Task :test FAILED\n\nRowsTest > sorts() FAILED\n    org.opentest4j.AssertionFailedError at RowsTest.java:9\n\n2 tests completed, 1 failed\n";
		expect(failedTests(testSummary(output, { root, since: 0 }))).toMatchObject([{ cls: "RowsTest", name: "sorts", expected: "1", was: "2" }]);
		expect(failedTests(testSummary(output, { root, since: Date.now() + 60_000 }))[0]?.expected).toBeUndefined();
	});
	it("counts as progress when fewer tests fail, whatever the runner", () => {
		const pytest = (n: number) => testSummary(`${Array.from({ length: n }, (_, i) => `FAILED tests/test_a.py::test_${i} - assert 1 == 2`).join("\n")}\n==== ${n} failed, 3 passed in 0.1s ====\n`);
		expect(betterRank(rankCheck(false, pytest(1))!, rankCheck(false, pytest(3)))).toBe(true);
		const tsc = "src/a.ts(1,2): error TS2304: Cannot find name 'x'.\n";
		expect(betterRank(rankCheck(false, pytest(3))!, rankCheck(false, tsc))).toBe(true);
	});
	it("is known to run one test only", () => {
		const cases: Array<[string, string, string?]> = [["python3 -m unittest tests.test_rows.RowsTest.test_sum", "test_sum"], ["python3 -m pytest -q tests/test_rows.py::test_sum", "test_sum", "test_rows"], ["node --test --test-name-pattern='sum'", "sum"], ['npx vitest run src/rows.test.ts -t "sum"', "sum"], ["./gradlew test --tests '*RowsTest.sum'", "sum"], ["mvn test -Dtest='RowsTest#sum'", "sum"]];
		for (const [c, name, cls = "RowsTest"] of cases) {
			const filter = testFilter(c);
			expect(filter, c).toBeTruthy();
			expect(filterRuns(filter!, { cls, name }), c).toBe(true);
			expect(checkKey(c), c).not.toBe(checkKey(c.replace(filter!, "other")));
		}
		for (const c of ["python3 -m unittest discover -s tests", "python3 -m pytest -q", "node --test", "npm test"]) expect(testFilter(c), c).toBeUndefined();
	});
	it.runIf(existsSync("node_modules/vitest"))("of one test names it by its own words", () => {
		expect(filterRuns(testFilter('npx vitest run -t "adds two rows"')!, { cls: "rows.test", name: "adds two rows" })).toBe(true);
	});
});
