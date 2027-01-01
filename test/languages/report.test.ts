import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { failedTests } from "../../src/context/ingest/testFailures";
import { shellExec } from "../../src/harness/tools/exec";
import { REPORT_MARK } from "../../src/languages/engine/results";
import { reportFor, testSummary, type TestResults } from "../../src/languages/testSummary";
import { createFileTools } from "../../src/tools/fileTools";

const FIXTURES = path.join(__dirname, "../fixtures/reports");
const roots: string[] = [];
// The tests here run in a test runner themselves, whose own variables would reach the runners they start.
const saved = { ...process.env };
let temp = "";
beforeEach(() => {
	for (const k of ["NODE_TEST_CONTEXT", "NODE_OPTIONS", "PYTEST_ADDOPTS", "VITEST", "VITEST_WORKER_ID", "VITEST_POOL_ID", "VITEST_MODE"]) delete process.env[k];
	temp = mkdtempSync(path.join(tmpdir(), "report-temp-"));
	roots.push(temp);
	process.env.TMPDIR = temp;
});
afterEach(() => {
	for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
	Object.assign(process.env, saved);
	for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const project = (files: Record<string, string>): string => {
	const root = mkdtempSync(path.join(saved.TMPDIR ?? tmpdir(), "report-"));
	roots.push(root);
	for (const [f, t] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); }
	return root;
};
const left = () => readdirSync(temp).filter((f) => f.startsWith("kronyx-tests-"));
const check = async (root: string, command: string, mode: TestResults) => {
	const since = Date.now();
	const r = await shellExec(root, undefined, mode)(command);
	return { ...r, printed: r.output, output: testSummary(r.output, { root, since, run: r.tests }) };
};
const both = async (root: string, command: string) => ({ text: await check(root, command, "text"), reports: await check(root, command, "reports") });
/** Times and process ids differ from run to run. */
const steady = (t: string) => t.replace(/duration_ms:? [\d.]+|\(?[\d.]+ ?ms\)?|\d\d:\d\d:\d\d|Duration .*/g, "#");

const NODE = {
	"package.json": JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test" } }),
	"rows.test.js": `import test, { describe, it } from "node:test";
import assert from "node:assert";
test('equal "quoted" <x>', () => {
	assert.strictEqual("a\\nb", "a\\nc");
});
test("deep", () => { assert.deepStrictEqual([{ a: { b: { c: { d: 1 } } } }], [{ a: { b: { c: { d: 2 } } } }]); });
describe("group", () => { it("throws", () => { null.x; }); it("fine", () => {}); });
test("said", () => { assert.ok(false, "must be there"); });
test.skip("later", () => {});
`,
};

describe("test results from the runner's own report", () => {
	const versions = path.join(homedir(), ".nvm/versions/node");
	const installed = existsSync(versions) ? readdirSync(versions).filter((v) => /^v(?:18|20|26)\./.test(v)) : [];
	for (const v of ["", ...installed]) {
		it(`Node's test runner ${v || "in use"}: the same tests, and what is printed stays as it is`, async () => {
			if (v) process.env.PATH = `${path.join(versions, v, "bin")}:${process.env.PATH}`;
			const root = project(NODE);
			const { text, reports } = await both(root, "npm test");
			expect(reports.exitCode).toBe(text.exitCode);
			expect(steady(reports.printed)).toBe(steady(text.printed));
			expect(reports.output).toContain(REPORT_MARK);
			expect(text.output).not.toContain(REPORT_MARK);
			const found = failedTests(reports.output);
			expect(found.map((f) => f.name).sort()).toEqual(failedTests(text.output).map((f) => f.name).sort());
			expect(found).toHaveLength(4);
			expect(found.map((f) => f.line).sort()).toEqual([4, 6, 7, 8]);
			expect(reports.output).toMatch(/expected: <.*d: 2.*> but was: <.*d: 1.*>/);
			expect(reports.output).toContain("must be there");
			expect(reports.output).toContain("Cannot read properties of null");
			expect(reports.output).toContain("Skipped: 1");
			expect(left()).toEqual([]);
			expect(readdirSync(root).sort()).toEqual(Object.keys(NODE).sort());
		}, 60_000);
	}

	it("a program and a second runner that a test starts do not disturb the report", async () => {
		const root = project({
			"package.json": '{"type":"module"}',
			"inner/a.check.js": 'import test from "node:test"; test("inner", () => { throw new Error("inner"); });',
			"app.js": "console.log('hello');",
			"a.test.js": `import test from "node:test"; import assert from "node:assert"; import { spawnSync } from "node:child_process";
const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
test("starts", () => { assert.equal(spawnSync("node", ["app.js"], { encoding: "utf8" }).stdout, "hello\\n"); spawnSync("node", ["--test", "inner/a.check.js"], { env }); });
test("red", () => { assert.equal(1, 2); });
`,
		});
		const { text, reports } = await both(root, "node --test a.test.js");
		expect(failedTests(text.output).map((f) => f.name)).toEqual(["red"]);
		expect(failedTests(reports.output).map((f) => f.name)).toEqual(["red"]);
	}, 60_000);

	it("a project that has reporters of its own, or an unfinished report, is read from its text", async () => {
		const own = project({ ...NODE, "package.json": JSON.stringify({ type: "module", scripts: { test: "node --test --test-reporter=spec" } }) });
		expect(await reportFor("npm test", own)).toBeUndefined();
		const root = project({ "package.json": '{"type":"module"}', "a.test.js": 'import test from "node:test"; test("red", () => { throw new Error("no"); });' });
		const plan = (await reportFor("node --test", root))!;
		const file = /destination=(\S+\.report)/.exec(plan.env.NODE_OPTIONS!)![1]!;
		writeFileSync(file, '{"name":"red","failed":true}\n');
		expect(plan.read("out")).toEqual({ output: "out" });
		expect(left()).toEqual([]);
	});

	it("vitest: the same tests, with the arguments out of the output again", async () => {
		const root = project({
			"package.json": JSON.stringify({ name: "x", type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "*" } }),
			"vitest.config.mjs": "export default {};",
			"a.test.js": 'import { describe, expect, it } from "vitest";\ndescribe("g", () => {\n\tit("eq", () => {\n\t\texpect({ a: 1 }).toEqual({ a: 2 });\n\t});\n\tit("throws", () => { null.x; });\n\tit("ok", () => {});\n});\n',
		});
		symlinkSync(path.join(__dirname, "../../node_modules"), path.join(root, "node_modules"));
		const { text, reports } = await both(root, "npm test 2>&1");
		expect(text.output, text.output).toMatch(/Tests run: 3/);
		expect(reports.output).toContain(REPORT_MARK);
		expect(reports.exitCode).toBe(text.exitCode);
		const names = (o: string) => failedTests(o).map((f) => `${f.name}:${f.line}`).sort();
		expect(names(reports.output)).toEqual(names(text.output));
		expect(names(reports.output)).toHaveLength(2);
		expect(reports.printed).not.toMatch(/junit|kronyx-tests/);
		expect(left()).toEqual([]);
	}, 60_000);

	it("pytest and jest: recorded reports of the real runners", async () => {
		// Stand-ins that put the recorded report where the real one was asked to.
		const bin = project({
			pytest: `#!/bin/bash\nf="\${PYTEST_ADDOPTS#--junitxml=}"; cp "${FIXTURES}/pytest.xml" "$f"; echo "- generated xml file: $f -"; echo "5 failed, 1 passed, 1 skipped, 1 error in 0.02s"; exit 1\n`,
			jest: `#!/bin/bash\nfor a in "$@"; do case "$a" in --outputFile=*) cp "${FIXTURES}/jest.json" "\${a#--outputFile=}"; echo "Test results written to: \${a#--outputFile=}";; esac; done; exit 1\n`,
		});
		for (const f of ["pytest", "jest"]) chmodSync(path.join(bin, f), 0o755);
		process.env.PATH = `${bin}:${process.env.PATH}`;
		const py = await check(project({ "pytest.ini": "[pytest]\n", "test_rows.py": "import pytest\n" }), "pytest", "reports");
		expect(py.printed).not.toContain("kronyx-tests");
		expect(py.output).toContain("Tests run: 8, Failures: 5, Errors: 1, Skipped: 1");
		expect(py.output).toMatch(/test_rows\.test_a:3 .*assert 3 == 4/);
		expect(py.output).toMatch(/TestX\.test_m:9 /);
		expect(py.output).toMatch(/test_rows\.test_t:5 » ValueError: bad <x>/);
		const js = await check(project({ "package.json": JSON.stringify({ scripts: { test: "jest" }, devDependencies: { jest: "30" } }), "a.test.js": "" }), "jest --ci | tail -3", "reports");
		expect(js.printed).toBe("");
		expect(js.output).toContain("Tests run: 5, Failures: 2, Errors: 1, Skipped: 1");
		expect(js.output).toMatch(/a\.(?:test\.)?eq:1/);
		expect(js.output).toMatch(/expected: <2> but was: <1>/);
	});

	it("the arguments go to the runner and nowhere else", async () => {
		const root = project({ "package.json": JSON.stringify({ scripts: { test: "vitest run", all: "npm run build && vitest run", odd: "vitest run | tee log", lint: "eslint ." }, devDependencies: { vitest: "*" } }) });
		const asked = async (command: string) => { const r = await reportFor(command, root); r?.read(""); return r?.command.replace(/ --reporter=default --reporter=junit --outputFile\.junit=\S+/, " +"); };
		expect(await asked("npx vitest run a.test.ts 2>&1 | tail -5")).toBe("npx vitest run a.test.ts + 2>&1 | tail -5");
		expect(await asked('npx vitest run -t "a | b" && echo ok')).toBe('npx vitest run -t "a | b" + && echo ok');
		expect(await asked("npm test")).toBe("npm test -- +");
		expect(await asked("npm test -- a.test.ts")).toBe("npm test -- a.test.ts +");
		expect(await asked("npm run all")).toBe("npm run all -- +");
		expect(await asked("CI=1 yarn test")).toBe("CI=1 yarn test +");
		// Node's own runner is asked through a variable, so the command may still get that; its text stays as it is.
		for (const no of ["npm run odd", "npm run lint", "echo vitest", "cat vitest.config.ts", "npx vitest --reporter=dot"]) expect([no, undefined], no).toContain(await asked(no));
		const began = Date.now();
		await asked(`npx vitest ${"a ".repeat(20_000)}"`);
		await asked(`npm ${"\\\\ ".repeat(20_000)}'`);
		expect(Date.now() - began).toBeLessThan(2000);
	});

	it("the model's own command: a filter behind the runner no longer hides which tests fail", async () => {
		const root = project(NODE);
		const run = async (testResults: TestResults, command: string) => {
			const tool = createFileTools({ root, onFileChanged: () => {}, testResults }).find((t) => t.name === "run_command")!;
			return String(await Promise.resolve(tool.execute({ command }, {} as never)).catch((e: Error) => e.message));
		};
		for (const command of ["node --test | grep nothing", "node --test 2>&1 | tail -2"]) {
			const got = await run("reports", command);
			expect(got, command).toMatch(/^exit [1-9]/);
			expect(failedTests(got), command).toHaveLength(4);
			expect(failedTests(await run("text", command)).length, command).toBeLessThan(4);
		}
		// `head` ends the runner itself: there is no finished report, and nothing is claimed.
		expect(await run("reports", "node --test | head -1")).toContain("does NOT tell whether it passed");
		expect(left()).toEqual([]);
	}, 60_000);
});
