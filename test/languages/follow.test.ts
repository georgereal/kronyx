import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { failedTests } from "../../src/context/ingest/testFailures";
import { languageOf } from "../../src/languages";
import { compact } from "../../src/languages/engine/results";
import { testSummary } from "../../src/languages/testSummary";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const project = (files: Record<string, string>): string => {
	const root = mkdtempSync(path.join(tmpdir(), "follow-"));
	roots.push(root);
	for (const [f, t] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); }
	return root;
};
const sh = (root: string, command: string) => {
	const env = { ...process.env };
	delete env.NODE_TEST_CONTEXT;
	delete env.NODE_OPTIONS;
	const r = spawnSync("bash", ["-c", command], { cwd: root, encoding: "utf8", env });
	return { code: r.status, output: testSummary(`${r.stdout}${r.stderr}`, { root, since: Date.now() - 5000 }) };
};
async function follow(root: string, command: string, file: string) {
	const red = sh(root, command);
	const f = failedTests(red.output)[0]!;
	const plan = await languageOf(file)!.tests!.follow!(root, command, { path: file, name: f.name, line: f.line });
	const again = sh(root, plan!.command);
	return { failure: f, followed: plan!.read(), again, red };
}

describe("a failing test followed through the project's code", () => {
	const PYTEST = process.env.PYTEST ?? "/Volumes/Kronyx/python/bin/pytest";
	it.skipIf(!existsSync(PYTEST))("pytest: what the fixtures made, those of conftest.py too, for the failing test only", async () => {
		const files = {
			"stock.py": "class Stock:\n    def __init__(self, rows):\n        self.left = {}\n        for name, n in rows:\n            self.left[name] = n\n\n    def take(self, name, n):\n        self.left[name] -= n\n        return self.left[name]\n\n\ndef read(text):\n    return [(l.split(',')[0], int(l.split(',')[1])) for l in text.splitlines()]\n",
			"conftest.py": "import pytest\nfrom stock import read\n\n\n@pytest.fixture\ndef rows():\n    text = 'pen,3\\npen,4'\n    return read(text)\n",
			"test_stock.py": "import pytest\nfrom stock import Stock\n\n\n@pytest.fixture\ndef stock(rows):\n    return Stock(rows)\n\n\ndef test_empty():\n    assert Stock([]).left == {}\n\n\n@pytest.mark.parametrize('n', [4, 1])\ndef test_take(stock, n):\n    assert stock.take('pen', n) == 7 - n if n == 1 else True\n",
		};
		const r = await follow(project(files), PYTEST, "test_stock.py");
		expect(r.again.code).toBe(r.red.code);
		expect(r.followed!.text).toMatch(/rows\(\) returned \[\('pen', 3\), \('pen', 4\)\]/);
		expect(r.followed!.text).toMatch(/take\(self = Stock\(left=\{'pen': 4\}\), name = 'pen', n = 1\) returned 3/);
		expect(r.followed!.text).not.toContain("returned 0");
		const broken = await follow(project({ ...files, "conftest.py": files["conftest.py"].replace("pen,4", "pen,x") }), PYTEST, "test_stock.py");
		expect(broken.followed!.text).toContain("invalid literal for int()");
		expect(broken.followed!.text).toMatch(/text = 'pen,3\\npen,x'/);
	}, 60_000);

	it("Python: values, branches, what was raised, and the result of the run stays the same", async () => {
		const root = project({
			"rates.py": "FACTOR = 2\n\n\nclass Rate:\n    def __init__(self, n):\n        self.n = n\n\n    def up(self, by):\n        if by > 10:\n            raise ValueError('too much')\n        self.n += by * FACTOR\n        return self.n\n\n\ndef total(xs):\n    r = Rate(0)\n    for x in xs:\n        r.up(x)\n    return r.n\n",
			"tests/__init__.py": "",
			"tests/test_rates.py": "import unittest\nfrom rates import total\n\n\nclass RatesTest(unittest.TestCase):\n    def test_other(self):\n        self.assertEqual(total([]), 0)\n\n    def test_total(self):\n        self.assertEqual(total([1, 2]), 3)\n",
		});
		const r = await follow(root, "python3 -m unittest discover -s tests -t .", "tests/test_rates.py");
		expect(r.failure).toMatchObject({ name: "test_total", line: 10 });
		expect(r.followed!.text).toContain("#1 total(xs = [1, 2]) returned 6");
		expect(r.followed!.text).toMatch(/11: +self\.n \+= by \* FACTOR {3}→ #3 self = Rate\(n=2\); #4 self = Rate\(n=6\)/);
		expect(r.followed!.text).toContain("1: FACTOR = 2");
		expect(r.followed!.lines["rates.py"]).not.toContain(10);
		expect(r.again.code).toBe(r.red.code);
		expect(r.again.output).toContain("Ran 2 tests");
	});
	it("Python: an async test, and PYTHONPATH of the command's own", async () => {
		const root = project({
			"src/feed.py": "import asyncio\n\n\nasync def read(n):\n    await asyncio.sleep(0.001)\n    got = n + 1\n    return got\n",
			"tests/test_feed.py": "import unittest\nfrom feed import read\n\n\nclass FeedTest(unittest.IsolatedAsyncioTestCase):\n    async def test_read(self):\n        self.assertEqual(await read(1), 1)\n",
		});
		const r = await follow(root, "PYTHONPATH=src python3 -m unittest discover -s tests", "tests/test_feed.py");
		expect(r.followed!.text).toContain("#1 read(n = 1) returned 2");
		expect(r.followed!.text).toContain("got = 2");
	});
	it("Node: a promise nobody waited for, and an argument the test got wrong", async () => {
		const root = project({
			"package.json": '{"name":"x","type":"module","scripts":{"test":"node --test"}}',
			"src/pages.js": "export function page(items, n) {\n\tconst part = items.slice(0, n);\n\treturn part;\n}\nexport async function load(id) {\n\tconst got = fetchIt(id);\n\treturn got.name;\n}\nconst fetchIt = async (id) => ({ name: id });\n",
			"src/pages.test.js": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { page, load } from "./pages.js";\n\ntest("loads", async () => {\n\tassert.equal(await load("a"), "a");\n});\n',
		});
		const r = await follow(root, "npm test", "src/pages.test.js");
		expect(r.failure).toMatchObject({ cls: "pages.test", name: "loads", line: 6 });
		expect(r.failure.message.join()).toContain("undefined !== 'a'");
		expect(r.followed!.text).toContain("got = Promise {");
		writeFileSync(path.join(root, "src/pages.test.js"), 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { page } from "./pages.js";\n\ntest("first ones", () => {\n\tconst all = Array(5).keys();\n\tassert.deepEqual(page(all, 2), [0, 1]);\n});\n');
		const second = await follow(root, "npm test", "src/pages.test.js");
		expect(second.followed!.text).toContain("items = Object [Array Iterator] {}");
	});
	it("TypeScript: the lines are those of the source, not of the compiled file", async () => {
		const tsc = path.resolve("node_modules/.bin/tsc");
		const types = path.resolve("node_modules/@types");
		if (!existsSync(tsc)) return;
		const root = project({
			"package.json": `{"name":"x","type":"module","scripts":{"test":"${tsc} -p . && node --test \\"dist/**/*.test.js\\""}}`,
			"tsconfig.json": `{"compilerOptions":{"target":"ES2022","module":"NodeNext","moduleResolution":"NodeNext","strict":true,"rootDir":"src","outDir":"dist","types":["node"],"typeRoots":["${types}"]},"include":["src"]}`,
			"src/queue.ts": "export interface Job {\n\tid: string;\n\tcost: number;\n}\n\nexport function cost(jobs: readonly Job[], from: number = 0): number {\n\tlet sum: number = from;\n\n\tfor (const j of jobs) sum = j.cost;\n\treturn sum;\n}\n",
			"src/queue.test.ts": 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { cost, type Job } from "./queue.js";\n\ntype Few = Job[];\n\ntest("adds up", () => {\n\tconst jobs: Few = [{ id: "a", cost: 1 }, { id: "b", cost: 2 }];\n\n\tassert.equal(cost(jobs), 3);\n});\n',
		});
		const r = await follow(root, "npm test", "src/queue.test.ts");
		expect(r.failure).toMatchObject({ cls: "queue.test", name: "adds_up", line: 10, expected: "3", was: "2" });
		expect(r.followed!.text).toMatch(/cost(.*) returned 2[^]*cost in src\/queue\.ts:/);
		expect(r.followed!.text).toMatch(/7: +let sum: number = from; {3}→ sum = 0/);
	}, 30_000);
	it("a program that does not end by itself is not held up by the follower", async () => {
		const root = project({
			"package.json": '{"name":"x","type":"module","scripts":{"test":"node --test"}}',
			"spin.js": "export const spin = (n) => {\n\tlet s = 0;\n\tfor (let i = 0; i < n; i++) {\n\t\ts += i;\n\t}\n\treturn s;\n};\n",
			"spin.test.js": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { spin } from "./spin.js";\n\ntest("spins", () => {\n\tassert.equal(spin(3000000), 1);\n});\n',
		});
		const at = Date.now();
		const r = await follow(root, "npm test", "spin.test.js");
		expect(Date.now() - at).toBeLessThan(15_000);
		expect(r.followed!.text).toContain("spin(n = 3000000)");
	}, 30_000);
});

it("a value printed as a block is told on one line", () => {
	expect(compact("\n    items:\n      0: 1\n      1: 2\n    next: ~")).toBe("{items: [1, 2], next: ~}");
	expect(compact("1024")).toBe("1024");
	expect(compact("|-\n  a\n  b")).toBe("a\\nb");
});

it("the samples of every runner still show their differing values", () => {
	const said = (set: string, name: string) => failedTests(testSummary((JSON.parse(readFileSync(`eval/faults/samples/${set}.json`, "utf8")) as { samples: Record<string, { output: string }> }).samples[name]!.output))[0]!;
	expect(said("node-test", "deep")).toMatchObject({ expected: "['a', 'b']", was: "['b', 'a']", line: 7 });
	expect(said("pytest", "equal").message[0]).toContain("where 1 = size('1KB')");
	expect(said("jest", "deep").message[0]).toContain('+   "a",');
});
