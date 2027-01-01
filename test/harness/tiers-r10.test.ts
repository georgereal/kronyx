/** What tiers-r10-java-billing-1 showed about messages that led away from the fix. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lookedUp } from "../../src/languages/looks";
import { withMeant } from "../../src/languages/engine/meant";
import { droppedStatements } from "../../src/tools/fileTools";

describe("a function taken out on purpose", () => {
	const helper = ["    private static Map<Invoice, Long> groupingBy(Invoice invoice, Long aLong) {", "        return Map.of(invoice, 1L);", "    }"];
	it("is named, and its lines are not asked for again", () => {
		const said = droppedStatements([...helper, "}"], ["}"]);
		expect(said).toBe(" The lines also held all of `groupingBy`, which the file no longer has.");
		expect(droppedStatements(["def half(x):", "    return x / 2", "", "print(half(2))"], ["print(1)"])).toContain("all of `half`");
		expect(droppedStatements(["export function half(x) {", "  return x / 2;", "}"], [""])).not.toContain("put it back");
	});
	it("a line lost from a function that stays is still a slip", () => {
		const sum = ["    static long sum(List<Long> all) {", "        long s = 0;", "        for (long a : all) s += a;", "        return s;", "    }"];
		expect(droppedStatements(sum, [sum[0]!, sum[1]!, sum[2]!, sum[4]!])).toContain("`return s;`. If you did not mean to remove it, put it back.");
		// Another header: the function was written anew, and what it lost is a loss.
		expect(droppedStatements(sum, [sum[0]!.replace("sum(", "total("), sum[1]!, sum[2]!, sum[4]!])).toContain("`return s;`");
	});
});

it("a line that calls two changed functions is told about the one the compiler names", () => {
	const edited = [
		{ path: "TaxRule.java", before: "interface TaxRule {\n    long tax(long net);\n}", after: "interface TaxRule {\n    long tax(long net, LocalDate date);\n}" },
		{ path: "Cents.java", before: "class Cents {\n    static String format(long cents) {\n    }\n}", after: "class Cents {\n    static String format(long cents, String currency) {\n    }\n}" },
	];
	const [h] = withMeant([{ path: "A.java", line: 3, error: "method format in class com.example.Cents cannot be applied to given types;", source: "out.append(Cents.format(i.tax()));", fix: "Make the two agree." }], edited, [], () => undefined, { overloads: true }, () => true);
	expect(h!.fix).toContain("`Cents.format(long cents)` is now `Cents.format(long cents, String currency)`");
});

describe("a name nothing declares", () => {
	let root: string;
	beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "home-")); });
	afterEach(() => rmSync(root, { recursive: true, force: true }));
	const put = (f: string, t: string) => { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); };
	const ask = async (output: string) => (await lookedUp(root, output.replaceAll("/work", root), new Set())).map((f) => f.text).join("\n");

	it("Python: a module's function, a method of the class, the project's own, and nothing when it is nowhere", async () => {
		put("app.py", "import time\nclass Bag:\n    def total(self):\n        return 1\n    def show(self):\n        return total()\n");
		put("rows.py", "def size(x):\n    return x\nraise SystemExit('must not run')\n");
		const err = (name: string) => `  File "/work/app.py", line 6, in show\n    return ${name}()\nNameError: name '${name}' is not defined`;
		expect(await ask(err("sleep"))).toContain("write `time.sleep`");
		expect(await ask(err("total"))).toContain("called as `self.total`");
		expect(await ask(err("size"))).toContain("Add `from rows import size`");
		expect(await ask(err("frobnicate"))).toBe("");
	});
	it("Node: the same, in a module and in a file with require, for a compiler's and a test runner's message", async () => {
		put("src/bag.js", "export class Bag {\n  total() {\n    return 1;\n  }\n  show() {\n    return total();\n  }\n}\n");
		put("src/rows.js", "export function size(x) {\n  return x;\n}\n");
		put("old.cjs", "const fs = require(\"fs\");\njoin(\"a\");\n");
		const err = (name: string, file = "src/bag.js") => `ReferenceError: ${name} is not defined\n    at Bag.show (file:///work/${file}:6:5)`.replace("file:///work", "file:///work".replace("///", "//"));
		expect(await ask(err("total"))).toContain("called as `this.total(…)`");
		expect(await ask(err("size"))).toContain("Add `import { size } from \"./rows.js\";`");
		expect(await ask(err("join", "old.cjs"))).toContain("const { join } = require(\"node:path\");");
		expect(await ask(err("frobnicate"))).toBe("");
		expect(await ask("src/bag.js(6,12): error TS2304: Cannot find name 'readFileSync'.")).toContain("import { readFileSync } from \"node:fs\";");
	});
});
