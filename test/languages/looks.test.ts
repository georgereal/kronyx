/** What the harness looks up by itself after a failed command: only commands that read, and the facts they give. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commandOf, isAllowed, looksFor, type Look } from "../../src/languages/engine/looks";
import { everywhere } from "../../src/languages/engine/messages";
import { LOOKS, LOOK_UPS, lookedUp } from "../../src/languages/looks";
import { exportsOf } from "../../src/languages/node/names";

let root: string;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "looks-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
const put = (file: string, text: string) => { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), text); };
const ask = async (output: string) => (await lookedUp(root, output.replaceAll("/work", root), new Set())).map((f) => f.text).join("\n");
const python = (file: string) => { const r = spawnSync("python3", [file], { cwd: root, encoding: "utf8" }); return r.stderr; };
const node = (file: string) => { const r = spawnSync(process.execPath, [file], { cwd: root, encoding: "utf8" }); return r.stderr; };

describe("the rules", () => {
	it.each(LOOKS.map((l) => [l.example.split("\n").at(-1)!, l] as const))("%s", (_, look) => {
		const found = looksFor([look], look.example);
		expect(found).toHaveLength(1);
		const groups = found[0]!.groups;
		for (const word of [...(look.run ?? []), look.say]) for (const m of word.matchAll(/\{(\w+)/g)) expect(Object.keys(groups)).toContain(m[1]);
		if (look.use) expect(LOOK_UPS[look.use]).toBeTypeOf("function");
		else expect(commandOf(look, groups)).toBeDefined();
	});
	it("start nothing that writes, stops, installs or downloads", () => {
		for (const run of [["rm", "-rf", "."], ["sh", "-c", "ls"], ["python3", "-c", "1"], ["npm", "install"], ["mvn", "dependency:tree"], ["mvn", "-o", "install"], ["find", ".", "-delete"], ["find", ".", "-exec", "rm"], ["ls", "-1", "~/../x"], ["lsof", "-t"], ["constructor", "x"], []]) expect([run, isAllowed(run)]).toEqual([run, false]);
	});
	it("never use a value that is more than a name or a path", () => {
		const look: Look = { when: "file '(?<file>[^']*)'", run: ["find", ".", "-name", "{file}"], say: "x", example: "" };
		for (const bad of ["-delete", "a b", "*", "$(id)", "a;b", "../../x", "~/x", "`id`", ""]) expect([bad, looksFor([look], `file '${bad}'`)]).toEqual([bad, []]);
		expect(looksFor([look], "file '-delete' file 'a.csv'")[0]!.groups.file).toBe("a.csv");
	});
	it("read a long output at once", () => {
		const long = `file:///a/b.js:1\n${"The requested module x '".repeat(20_000)}`;
		const began = Date.now();
		for (const l of LOOKS) Array.from(long.matchAll(everywhere(l.when)));
		expect(Date.now() - began).toBeLessThan(3000);
	});
});

describe("Python", () => {
	it("a name a file does not define: the names it has, and the nearest", async () => {
		put("rows.py", "import os\nLIMIT = 3\ndef size(x):\n    return x\nraise SystemExit('must not run')\n");
		const said = await ask("ImportError: cannot import name 'sise' from 'rows' (/work/rows.py)");
		expect(said).toBe("`rows` is `rows.py`. The names in it: `os`, `LIMIT`, `size`. The nearest to `sise` is `size`. It declares:\n  def size(x)");
		expect(readdirSync(root)).toEqual(["rows.py"]);
	});
	it("a real failure: a file called like a module of Python's", async () => {
		put("random.py", "x = 1\n");
		put("app.py", "import random\nprint(random.randint(1, 2))\n");
		expect(await ask(python("app.py"))).toContain("The project's own `random.py` hides Python's module `random`");
	});
	it("a real failure: two files that import each other", async () => {
		put("a.py", "from b import two\ndef one(): pass\n");
		put("b.py", "from a import one\ndef two(): pass\n");
		expect(await ask(python("a.py"))).toContain("two files that import each other");
	});
	it("a module that is not where it was looked for", async () => {
		put("app/__init__.py", ""); put("app/main.py", ""); put("lib/deep/rows.py", "");
		expect(await ask("ModuleNotFoundError: No module named 'app.mian'")).toBe("`app` (`app`) has no module `mian`. It has `main`. The nearest name is `main`.");
		expect(await ask("ModuleNotFoundError: No module named 'rows'")).toContain("`rows` is in the project at `lib/deep/rows.py`");
		expect(await ask("ModuleNotFoundError: No module named 'requestz'")).toContain("no file of the project, not a part of Python and not installed");
		put("requirements.txt", "requestz>=2\n");
		expect(await ask("ModuleNotFoundError: No module named 'requestz'")).toContain("among the project's requirements and is not installed");
	});
	it("a package that only the virtual environment has", async () => {
		put(".venv/lib/python3.13/site-packages/shapes/__init__.py", "");
		expect(await ask("ModuleNotFoundError: No module named 'shapes'")).toContain("`.venv/bin/python`");
	});
	it("says no more than where it is when the names cannot be known", async () => {
		put("rows.py", "from os.path import *\n");
		expect(await ask("ImportError: cannot import name 'sise' from 'rows' (/work/rows.py)")).toBe("`rows` is `rows.py`.");
	});
});

describe("Node and TypeScript", () => {
	it("a real failure: a name a file does not export", async () => {
		put("package.json", '{"type":"module"}');
		put("rows.js", "export const size = 1;\nfunction total() {}\nexport default size;\n");
		put("app.js", "import { sise } from './rows.js';\n");
		expect(await ask(node("app.js"))).toBe("`rows.js` exports a default and `size`. The nearest to `sise` is `size`.");
		put("app.js", "import { total } from './rows.js';\n");
		expect(await ask(node("app.js"))).toContain("It has `total` without `export` in front.");
	});
	it("a real failure: a file that is not there", async () => {
		put("package.json", '{"type":"module"}');
		put("src/rows.js", "");
		put("src/app.js", "import './rwos.js';\n");
		expect(await ask(node("src/app.js"))).toBe("There is no `src/rwos.js`. The folder has `app.js`, `rows.js`. The nearest name is `rows.js`.");
		put("src/app.js", "import './rows';\n");
		expect(await ask(node("src/app.js"))).toBe("There is `src/rows.js`: the import has to name it with that ending.");
	});
	it("a real failure: a package that is asked for and not installed, and one that is not asked for", async () => {
		put("package.json", '{"dependencies":{"shapes":"1"}}');
		put("app.js", "require('shapes');\n");
		expect(await ask(node("app.js"))).toContain("the project's packages are not installed");
		put("app.js", "require('shapez');\n");
		expect(await ask(node("app.js"))).toBe("`shapez` is not in `package.json` and not installed. The project has `shapes`.");
	});
	it("a real failure: a part of a package it does not give out", async () => {
		put("package.json", "{}");
		put("node_modules/shapes/package.json", '{"name":"shapes","version":"1.2.0","exports":{".":"./i.js","./round":"./r.js"}}');
		put("app.js", "require('shapes/lib/x');\n");
		expect(await ask(node("app.js"))).toBe("`shapes` 1.2.0 is installed and does not give out `lib/x`. It gives out `shapes`, `shapes/round`.");
	});
	it("TypeScript's words for the same", async () => {
		put("rows.ts", "export interface Row { a: string }\nexport function size() {}\n");
		expect(await ask("app.ts(1,10): error TS2305: Module '\"./rows\"' has no exported member 'sise'.")).toContain("The nearest to `sise` is `size`.");
		expect(await ask("app.ts(1,22): error TS2307: Cannot find module './rwos' or its corresponding type declarations.")).toContain("The nearest name is `rows.ts`.");
	});
	it("reads exports in each form, and says when it cannot tell", () => {
		expect(exportsOf("exports.a = 1;\nmodule.exports.b = 2;")).toMatchObject({ names: ["a", "b"], all: true });
		expect(exportsOf("module.exports = { a, b: 2 };")).toMatchObject({ names: ["a", "b"], all: true });
		expect(exportsOf("export { a as b, c as default };\n// export const no = 1;")).toMatchObject({ names: ["b"], hasDefault: true, all: true });
		expect(exportsOf("export * from './x';").all).toBe(false);
		expect(exportsOf("module.exports = make();").all).toBe(false);
	});
});

describe("the machine", () => {
	it("who listens on a port", async () => {
		const server = createServer();
		const port = await new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as { port: number }).port)));
		try {
			expect(await ask(`Error: listen EADDRINUSE: address already in use 127.0.0.1:${port}`)).toMatch(new RegExp(`node\\s+${process.pid}\\b`));
		} finally { server.close(); }
	});
	it("a file that is somewhere else in the project, and nothing when it is nowhere", async () => {
		put("data/repos.csv", ""); put("node_modules/x/repos.csv", "");
		expect(await ask("Error: ENOENT: no such file or directory, open 'repos.csv'")).toBe("Files called `repos.csv` in the project, from its top folder:\n./data/repos.csv");
		expect(await ask("Error: ENOENT: no such file or directory, open 'gone.csv'")).toBe("");
	});
	it("asks for the same thing once, and for two things at most", async () => {
		const done = new Set<string>();
		put("rows.py", "def size(): pass\n");
		const out = "ImportError: cannot import name 'sise' from 'rows' (/x)";
		expect(await lookedUp(root, out, done)).toHaveLength(1);
		expect(await lookedUp(root, out, done)).toHaveLength(0);
	});
});
