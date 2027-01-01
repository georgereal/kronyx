/** The project's own tests on the code before and after a rework (nemotron excel-focus-r5: `500.00 KB` became `500 B`). */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compareBehaviour } from "../../src/harness/tools/compareBehaviour";
import { languageOf } from "../../src/languages";
import { testSummary } from "../../src/languages/testSummary";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
function project(files: Record<string, string>) {
	const root = mkdtempSync(path.join(tmpdir(), "watch-"));
	roots.push(root);
	for (const [f, t] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); }
	return root;
}
const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } as NodeJS.ProcessEnv;
delete env.NODE_TEST_CONTEXT;
const run = async (command: string) => { const r = spawnSync("sh", ["-c", command], { encoding: "utf8", env }); return { ok: r.status === 0, output: testSummary(`exit ${r.status}\n${r.stdout}${r.stderr}`) }; };

const NODE_TEST = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { size } from "../src/size.js";\ntest("sizes", () => {\n\tconst at = Date.now() + Math.random();\n\tconst text = size(\n\t\t"500 KB",\n\t);\n\tassert.ok(text.startsWith("500"));\n});\n';
const PY_TEST = 'import unittest\nfrom size import size\n\n\nclass SizeTest(unittest.TestCase):\n    def test_size(self):\n        text = size("500 KB")  # as printed\n        self.assertTrue(text.startswith("500"))\n';
const CASES = [
	["Node", "src/size.js", "test/size.test.js", NODE_TEST, 'export const size = (t) => "500.00 KB";\n', 'export const size = (t) => "500 B";\n', "node --test", { "package.json": '{"name":"x","type":"module"}' }],
	["Python", "size.py", "test_size.py", PY_TEST, 'def size(t):\n    return "500.00 KB"\n', 'def size(t):\n    return "500 B"\n', "python3 -m unittest", {}],
] as const;

describe.each(CASES)("%s", (_l, code, test, tests, was, now, command, more) => {
	const work = { changed: [{ path: code, before: was }], tests: [{ path: test, text: tests }] };
	it("shows a value that changed under green tests, and leaves the project alone", async () => {
		const root = project({ ...more, [code]: now, [test]: tests });
		const before = readdirSync(root);
		const said = await compareBehaviour(root, work, command, run);
		expect(said).toMatch(/line \d+, `text`: was "500\.00 KB"; is "500 B"\./);
		// A time and a random number differ from run to run, not from code to code.
		expect(said).not.toContain("`at`");
		expect(readdirSync(root)).toEqual(before);
	}, 60_000);
	it("says nothing when nothing differs", async () => {
		expect(await compareBehaviour(project({ ...more, [code]: `${was}\n`, [test]: tests }), work, command, run)).toBeUndefined();
	}, 60_000);
	it("names a test that passed on the old code and fails on the new", async () => {
		expect(await compareBehaviour(project({ ...more, [code]: now.replace("500 B", "0 B"), [test]: tests }), work, command, run)).toMatch(/passed on the code as it was and fail on yours: /);
	}, 60_000);
	it("says nothing when the old tests do not run on the new code, or a run is refused", async () => {
		expect(await compareBehaviour(project({ ...more, [code]: "", [test]: tests }), work, command, async (c) => (c.includes("/now'") ? { ok: false, output: "cannot load" } : run(c)))).toBeUndefined();
		expect(await compareBehaviour(project({ ...more, [code]: now, [test]: tests }), work, command, async () => ({ ok: false, output: "", refused: true }))).toBeUndefined();
	}, 60_000);
	it("cleans up its copies", async () => {
		let copy = "";
		await compareBehaviour(project({ ...more, [code]: now, [test]: tests }), work, command, async (c) => { copy = /cd '([^']+)'/.exec(c)![1]!; return run(c); });
		expect(copy).not.toBe("");
		expect(existsSync(copy)).toBe(false);
	}, 60_000);
});

/** A reader that saves its input again on closing. The test creates the file, so its own write does not count. */
const TOUCH = {
	Node: ["src/read.js", "test/read.test.js", 'import { test } from "node:test";\nimport fs from "node:fs";\nimport os from "node:os";\nimport path from "node:path";\nimport { read } from "../src/read.js";\nconst make = () => { const at = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "t-")), "in.txt"); fs.writeFileSync(at, "x"); return at; };\ntest("reads", () => {\n\tconst file = make();\n\tconst text = read(file);\n});\n', 'import fs from "node:fs";\nexport const read = (p) => fs.readFileSync(p, "utf8");\n', 'import fs from "node:fs";\nexport const read = (p) => { const t = fs.readFileSync(p, "utf8"); fs.writeFileSync(p, t); return t; };\n', "node --test", { "package.json": '{"name":"x","type":"module"}' }],
	Python: ["read.py", "test_read.py", 'import os, tempfile, unittest\nfrom read import read\n\n\ndef make():\n    at = os.path.join(tempfile.mkdtemp(), "in.txt")\n    with open(at, "w") as f:\n        f.write("x")\n    return at\n\n\nclass ReadTest(unittest.TestCase):\n    def test_read(self):\n        file = make()\n        text = read(file)\n        self.assertEqual("x", text)\n', 'def read(p):\n    with open(p) as f:\n        return f.read()\n', 'def read(p):\n    with open(p, "r+") as f:\n        text = f.read()\n        f.seek(0)\n        f.write(text)\n    return text\n', "python3 -m unittest", {}],
} as const;
describe.each(Object.entries(TOUCH))("%s: a file the tests hand over", (_l, [code, test, tests, was, now, command, more]) => {
	const work = { changed: [{ path: code, before: was as string }], tests: [{ path: test as string, text: tests as string }] };
	it("is reported when only the new code writes to it", async () => {
		expect(await compareBehaviour(project({ ...more, [code]: now, [test]: tests }), work, command, run)).toMatch(/Your code writes to a file that the code as it was only read: the one in `file`/);
	}, 60_000);
	it("is not when the old code did so too", async () => {
		expect(await compareBehaviour(project({ ...more, [code]: `${now}\n`, [test]: tests }), { ...work, changed: [{ path: code, before: now }] }, command, run)).toBeUndefined();
	}, 60_000);
});

describe("Java", () => {
	it("notices that a file a test named was written to, and not the test's own write before that", async () => {
		if (spawnSync("javac", ["-version"]).status !== 0) return;
		const root = project({});
		const out = path.join(root, "seen");
		const src = 'import java.nio.file.*;\nclass Main {\n\tstatic String make() throws Exception {\n\t\tPath at = Files.createTempFile("a", "b");\n\t\tFiles.writeString(at, "x");\n\t\treturn at.toString();\n\t}\n\tstatic String read(String p) throws Exception { String t = Files.readString(Path.of(p)); Files.writeString(Path.of(p), t); return t; }\n\tstatic void go() throws Exception {\n\t\tString file = make();\n\t\tString text = read(file);\n\t}\n\tpublic static void main(String[] a) throws Exception { go(); }\n}\n';
		const w = languageOf("Main.java")!.tests!.watch!(src, "Main.java", out)!;
		writeFileSync(path.join(root, "Main.java"), w.source);
		expect(spawnSync("sh", ["-c", `cd '${root}' && javac *.java && java Main`], { encoding: "utf8" }).stderr).toBe("");
		const { readTouched } = await import("../../src/languages/engine/watch");
		const { readFileSync } = await import("node:fs");
		expect([...readTouched(readFileSync(out, "utf8")).keys()].map((n) => w.places[n]!.name).sort()).toEqual(["at", "file"]);
	}, 60_000);
	const T = 'package a;\nimport org.junit.jupiter.api.Test;\nclass SizeTest {\n\tprivate final Size kept = new Size();\n\tprivate String capture(Size s) { return s.text(); }\n\t@Test\n\tvoid size() throws Exception {\n\t\tString[] row = { "a" };\n\t\tSize s = new Size();\n\t\tString out = capture(\n\t\t\ts);\n\t\tRunnable r = () -> s.text();\n\t\tfor (int i = Math.max(0, 1); i < 2; i++) { }\n\t\tassertTrue(out.length() > 1);\n\t}\n}\n';
	it("writes down variables a test gets from calls, not fields, inputs or functions", () => {
		const w = languageOf("SizeTest.java")!.tests!.watch!(T, "src/test/java/a/SizeTest.java", "/tmp/x")!;
		expect(w.places).toEqual([{ line: 9, name: "s" }, { line: 10, name: "out" }]);
		expect(w.source).toMatch(/s\); KronyxSeen\d+\.keep\(1, out\);\n/);
	});
	it("compiles and writes the values", async () => {
		if (spawnSync("javac", ["-version"]).status !== 0) return;
		const root = project({ "Size.java": 'class Size { String text() { return "500.00 KB"; } }' });
		const out = path.join(root, "seen");
		const src = "class Main {\n\tstatic void go() {\n\t\tString text = new Size().text();\n\t\tint[] all = java.util.stream.IntStream.range(0, 3).toArray();\n\t}\n\tpublic static void main(String[] a) { go(); }\n}\n";
		const w = languageOf("Main.java")!.tests!.watch!(src, "Main.java", out)!;
		writeFileSync(path.join(root, "Main.java"), w.source);
		const r = spawnSync("sh", ["-c", `cd '${root}' && javac *.java && java Main`], { encoding: "utf8" });
		expect(r.stderr).toBe("");
		const { readWatched } = await import("../../src/languages/engine/watch");
		const { readFileSync } = await import("node:fs");
		expect([...readWatched(readFileSync(out, "utf8")).values()]).toEqual([["500.00 KB"], ["[0, 1, 2]"]]);
	}, 60_000);
});
