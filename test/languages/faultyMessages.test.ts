/** What the faulty walks showed to be said wrongly (eval/walk-faulty.json), one general case each. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { failedTests } from "../../src/context/ingest/testFailures";
import { changedInPlace } from "../../src/languages/engine/inPlace";
import { looksFor } from "../../src/languages/engine/looks";
import { LOOKS } from "../../src/languages/looks";
import { followingImports } from "../../src/languages/node/follows";
import { nodeSession } from "../../src/languages/node/overlay";
import { sourceLine } from "../../src/languages/node/project";
import { commandEnv, explainFailure, languageOf } from "../../src/languages";
import { testSummary } from "../../src/languages/testSummary";

const withTestResults = (out: string, root?: string) => testSummary(out, root ? { root, since: 0 } : undefined);

const made: string[] = [];
const project = (files: Record<string, string>) => {
	const root = mkdtempSync(path.join(tmpdir(), "kronyx-faulty-"));
	made.push(root);
	for (const [f, t] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); }
	return root;
};
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

const VITEST = ` RUN  v5.0.5 /work

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 3 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  src/Stars.test.tsx > Stars > rounds
RangeError: Invalid count value: -2
 ❯ Stars src/Stars.tsx:10:55
 ❯ renderWithHooks node_modules/react-dom/cjs/react-dom-client.development.js:8030:22

⎯⎯⎯⎯[1/2]⎯

 FAIL  src/Shop.test.tsx > adds up
 FAIL  src/cart.test.tsx > stops at the stock
Error: Objects are not valid as a React child (found: object with keys {id})
 ❯ createChild node_modules/react-dom/cjs/react-dom-client.development.js:6764:11

⎯⎯⎯⎯[2/2]⎯

      Tests  3 failed | 1 passed (4)
`;

describe("test results", () => {
	const root = () => project({ "src/Stars.test.tsx": 'describe("Stars", () => {\n  it("starts", () => {});\n  it("rounds", () => {\n  });\n});\n' });
	it("takes a line of another file as where the error came up, not as the test's own", () => {
		const t = failedTests(withTestResults(VITEST, root())).find((f) => f.name === "rounds")!;
		expect(t).toMatchObject({ cls: "Stars.test", line: 3, threw: true });
		expect(t.message[0]).toBe("» RangeError: Invalid count value: -2 [raised at Stars.tsx:10]");
	});
	it("gives every test named above one error that error", () => {
		const all = failedTests(withTestResults(VITEST, root())).filter((f) => f.name !== "rounds");
		expect(all.map((f) => f.name)).toEqual(["adds_up", "stops_at_the_stock"]);
		for (const f of all) expect(f.message[0]).toContain("Objects are not valid");
	});
	it("reads a project's own exception in Python", () => {
		const out = `E
======================================================================
ERROR: test_next (test_cal.CalTest.test_next)
----------------------------------------------------------------------
Traceback (most recent call last):
  File "/work/tests/test_cal.py", line 28, in test_next
    cal.add(1)
    ~~~~~~~^^^
  File "/work/rooms/cal.py", line 37, in add
    raise Clash("red is taken")
rooms.cal.Clash: red is taken

----------------------------------------------------------------------
Ran 1 test in 0.003s

FAILED (errors=1)
`;
		expect(failedTests(withTestResults(out))[0]).toMatchObject({ name: "test_next", line: 28, threw: true, message: ["» rooms.cal.Clash: red is taken [raised at cal.py:37]"] });
	});
	it("names no empty values", () => {
		const out = `TAP version 13
# Subtest: tries again
not ok 1 - tries again
  ---
  duration_ms: 2.1
  location: '/work/dist/q.test.js:28:1'
  failureType: 'testCodeFailure'
  error: |-
    The input did not match the regular expression /try 3/. Input:

    'Error: try 2'

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected:
  actual:
  operator: 'rejects'
  ...
1..1
# tests 1
# pass 0
# fail 1
# cancelled 0
# skipped 0
`;
		const [f] = failedTests(withTestResults(out));
		expect(f!.expected).toBeUndefined();
		expect(f!.message[0]).toContain("Input: 'Error: try 2'");
	});
});

describe("messages", () => {
	it("looks a missing Python name up for the file the error came from", () => {
		const out = `  File "/work/sheet.py", line 2, in <module>
    import formula
  File "/work/formula.py", line 3, in <module>
    R = re.compile("a")
        ^^
NameError: name 're' is not defined
[ERROR]   test_a.test_a:3 » NameError: name 're' is not defined [raised at formula.py:3]
`;
		const found = looksFor(LOOKS, out).filter((l) => l.look.use === "pythonHome");
		expect(found.map((l) => l.groups)).toEqual([{ name: "re", from: "/work/formula.py" }]);
	});
	it("says an untyped value follows from the import that does not resolve, and only then", () => {
		const text = 'import { Oops } from "./index.js";\ntry { f(); } catch (e) { if (e instanceof Oops) g(e.all); }\ntry { f(); } catch (e) { g(e.all); }\n';
		const hint = (line: number) => ({ path: "src/a.test.ts", line, error: "TS18046: 'e' is of type 'unknown'.", fix: "Test it first." });
		const broken = { path: "src/index.ts", line: 1, error: "TS2835: Relative import paths need explicit file extensions.", fix: "x", source: 'export { Oops } from "./oops";' };
		const read = (p: string) => (p === "src/a.test.ts" ? text : undefined);
		const [, a, b] = followingImports([broken, hint(2), hint(3)], read);
		expect(a!.fix).toMatch(/^This follows from line 1 of index\.ts/);
		expect(b!.fix).toBe("Test it first.");
		expect(followingImports([hint(2)], read)[0]!.fix).toBe("Test it first.");
	});
	it("says what React printed beside a failure", () => {
		const out = "You provided a `value` prop to a form field without an `onChange` handler.\nAssertionError: expected 3 to be 1";
		expect(explainFailure(out, "beside")).toContain("no `onChange`");
		expect(explainFailure("AssertionError: expected 3 to be 1", "beside")).toBeUndefined();
	});
	it("knows a table's column from a dict's key by the output the message is from", () => {
		expect(explainFailure("KeyError: 'Region'", undefined, 'File "/x/site-packages/pandas/core/frame.py"')).toContain("The table has no column");
		expect(explainFailure("KeyError: 'Region'")).not.toContain("table");
	});
	it("finds calls that change what the code did not make", () => {
		const node = changedInPlace("const a = [...list];\na.sort();\nprops.items.sort(by);\nlist.map(f).sort();\n(rows as Row[]).sort();\n", ["sort"]);
		expect(node).toEqual([{ line: 3, of: "props.items" }, { line: 5, of: "rows" }]);
		expect(changedInPlace("def f(rows):\n    out = []\n    out.append(1)\n    rows.append(2)  # rows.sort()\n", ["append", "sort"])).toEqual([{ line: 4, of: "rows" }]);
	});
});

describe("places", () => {
	it("finds the source line of a condition whose body the compiler put on its own line", () => {
		const root = project({
			"tsconfig.json": '{ "compilerOptions": { "outDir": "dist", "rootDir": "src" } }',
			"src/q.ts": "export function f(n: number) {\n  if (n > 2) stop(n, 1);\n  else go(n);\n}\n",
			"dist/q.js": "export function f(n) {\n    if (n > 2)\n        stop(n, 1);\n    else\n        go(n);\n}\n",
		});
		expect(sourceLine(root, "dist/q.js", 2)).toEqual({ path: "src/q.ts", line: 2 });
		expect(sourceLine(root, "dist/q.js", 3)).toEqual({ path: "src/q.ts", line: 2 });
	});
	it("runs commands with the project's own Python, unless one is active", () => {
		const root = project({ "app.py": "", ".venv/pyvenv.cfg": "home = /usr", ".venv/bin/python": "" });
		const was = process.env.VIRTUAL_ENV;
		delete process.env.VIRTUAL_ENV;
		try {
			expect(commandEnv(root).PATH?.startsWith(path.join(root, ".venv/bin"))).toBe(true);
			expect(commandEnv(project({ "app.py": "" })).PATH).toBe(process.env.PATH);
			process.env.VIRTUAL_ENV = "/other";
			expect(commandEnv(root).PATH).toBe(process.env.PATH);
		} finally { if (was === undefined) delete process.env.VIRTUAL_ENV; else process.env.VIRTUAL_ENV = was; }
	});
});

describe("the second set", () => {
	it("says what a wrong call means in Python", () => {
		const said = (m: string) => explainFailure(`Traceback (most recent call last):\n  File "a.py", line 1, in f\n${m}\n`) ?? "";
		expect(said("TypeError: Sheet._put() takes 2 positional arguments but 3 were given")).toContain("does not start with `self`");
		expect(said("TypeError: expected string or bytes-like object, got 'builtin_function_or_method'")).toContain("the `()` after its name is missing");
		expect(said("TypeError: can only concatenate str (not \"method\") to str")).toContain("`()`");
		expect(said("TypeError: 'method' object is not subscriptable")).not.toContain("`()` after its name");
		expect(said("io.UnsupportedOperation: not writable")).toContain("opened for reading");
		expect(said("ValueError: too many values to unpack (expected 2)")).not.toContain("- 1");
	});
	it("names the import TypeScript means, without the folder of the run", () => {
		const [h] = languageOf("a.ts")!.build!.hints!("src/Shop.tsx(3,8): error TS2613: Module '\"/tmp/ws-1/src/money\"' has no default export. Did you mean to use 'import { formatPrice } from \"/tmp/ws-1/src/money\"' instead?", () => 'import a from "a";\n\nimport formatPrice from "./money";\n') as Array<{ fix: string }>;
		expect(h!.fix).toContain("`import { formatPrice } from …`");
		expect(h!.fix).not.toContain("/tmp/ws-1");
	});
	it("finds the bracket that is missing, and does not call the token the compiler wanted missing", async () => {
		const root = project({ "tsconfig.json": '{ "compilerOptions": { "strict": true, "noEmit": true }, "include": ["src"] }', "src/a.ts": "const g = (n: number) => n;\nexport const a = [g((1 + 2) * 3];\nexport const b = 1;\n" });
		symlinkSync(path.resolve("node_modules"), path.join(root, "node_modules"));
		const s = nodeSession(root, ["src/a.ts"], () => [])!;
		const read = (p: string) => readFileSync(path.join(root, p), "utf8");
		const out = await s.errors(new Map());
		const [h] = await s.hints(out!, read);
		expect(h!.fix).toContain("to `export const a = [g((1 + 2) * 3)];`");
		expect(await s.errors(new Map([["src/a.ts", read("src/a.ts").replace("* 3]", "* 3)]")]]))).toBe("");
	});
});
