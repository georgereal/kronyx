import { describe, expect, it } from "vitest";
import { languageOf } from "../../src/languages";
import { callersLeft } from "../../src/languages/engine/callers";
import { withMeant } from "../../src/languages/engine/meant";
import { hasStated, notAsStated, shapeKey, statedShapes } from "../../src/languages/engine/stated";
import type { BuildHint } from "../../src/languages/types";

const how = (f: string) => languageOf(f)!.declares!;
const said = (text: string, files: Record<string, string>) => notAsStated(statedShapes(text), Object.entries(files).map(([path, t]) => ({ path, text: t })), how(Object.keys(files)[0]!)).map((x) => x.said);

describe("what a request states of the code (nemotron tiers-r9-java-billing: met on old green tests)", () => {
	it("Java: a return type, a type and parameters", () => {
		const text = "`Totals.sum` returns a `List<Money>`. `TaxRule.tax(long net)` becomes `tax(long net, LocalDate date)`. `Invoice.total()` returns a new record `Money(long cents, String currency)`.";
		const old = { "src/Totals.java": "class Totals {\n  static long sum(List<Invoice> l) {\n    return 0;\n  }\n}\n", "src/TaxRule.java": "interface TaxRule {\n  long tax(long net);\n}\n", "src/Invoice.java": "class Invoice {\n  long total() {\n    return 1;\n  }\n}\n" };
		const out = said(text, old).join("\n");
		expect(out).toContain("no file declares `Money` yet");
		expect(out).toContain("`Totals.sum` returns `long` (Totals.java line 2), and the request says `List<Money>`");
		expect(out).toContain("`TaxRule.tax` takes `(long net)`");
		expect(said(text, { "src/Totals.java": "class Totals {\n  static List<Money> sum(List<Invoice> l) {\n    return null;\n  }\n}\n", "src/TaxRule.java": "interface TaxRule {\n  long tax(long net, LocalDate date);\n}\n", "src/Invoice.java": "class Invoice {\n  Money total() {\n    return null;\n  }\n}\n", "src/Money.java": "record Money(long cents, String currency) {\n}\n" })).toEqual([]);
	});
	it("TypeScript and Python", () => {
		const ts = "`parse(text: string)` becomes `parse(text: string, strict: boolean)`, and `load` returns a `Settings`.";
		expect(said(ts, { "src/a.ts": "export function parse(text: string): string {\n\treturn text;\n}\nexport function load(): string {\n\treturn '';\n}\n" })).toHaveLength(2);
		expect(said(ts, { "src/a.ts": "export interface Settings { a: string }\nexport function parse(text: string, strict: boolean): string {\n\treturn text;\n}\nexport function load(): Settings {\n\treturn { a: '' };\n}\n" })).toEqual([]);
		const py = "`total(orders)` becomes `total(orders, currency)`.";
		expect(said(py, { "shop.py": "def total(orders):\n    return 0\n" })).toHaveLength(1);
		expect(said(py, { "shop.py": "def total(orders, currency='EUR'):\n    return 0\n" })).toEqual([]);
	});
	it("says nothing where the code does not show it, and knows a statement again", () => {
		expect(said("`load` returns a `Settings`.", { "a.py": "def load():\n    return 1\n" })).toEqual([]);
		expect(shapeKey(statedShapes("`A.b` returns a `List<C>`")[0]!)).toBe("A.b returns List<C>");
	});
});

describe("build hints after a wanted change of a signature", () => {
	const before = "interface TaxRule {\n  long tax(long net);\n}\n";
	const after = "interface TaxRule {\n  long tax(long net, LocalDate date);\n}\n";
	const files: Record<string, string> = {
		"src/TaxRule.java": after,
		"src/NoTax.java": "class NoTax implements TaxRule {\n  @Override\n  public long tax(long net) {\n    return 0;\n  }\n}\n",
		"src/Invoice.java": "class Invoice {\n  TaxRule r;\n  long t() {\n    return r.tax(5);\n  }\n}\n",
	};
	const edited = [{ path: "src/TaxRule.java", before, after }];
	const left = callersLeft(edited, () => Object.entries(files).map(([path, text]) => ({ path, text })), how("a.java"));
	const run = (hints: BuildHint[], asked = true) => withMeant(hints, edited, left, (p) => files[p], how("a.java"), () => asked);

	it("one hint for a type that has to follow, and no advice to delete its annotation", () => {
		const out = run([
			{ path: "src/NoTax.java", line: 1, error: "NoTax is not abstract and does not override abstract method tax(long,LocalDate) in TaxRule", fix: "add it" },
			{ path: "src/NoTax.java", line: 2, error: "method does not override or implement a method from a supertype", fix: "Delete line 2 (`@Override`). The harness compiled it this way: this error goes away." },
		]);
		expect(out).toHaveLength(1);
		expect(out[0]!.fix).toContain("Change line 3 to `public long tax(long net, LocalDate date) {`");
		expect(out[0]!.also).toEqual([2]);
	});
	it("never offers the old declaration back", () => {
		const out = run([{ path: "src/Invoice.java", line: 4, error: "method tax cannot be applied", fix: "Change TaxRule.java line 2 to `long tax(long net);`. The harness compiled it this way: this error goes away.", source: "return r.tax(5);" }]);
		expect(out[0]!.fix).not.toMatch(/Change TaxRule|compiled it this way/);
		expect(out[0]!.fix).toContain("The request asks for the new form");
	});
	it("a line that is ahead of a declaration still to be changed keeps its form, in Java, TypeScript and Python", () => {
		const cases = [
			["src/Invoice.java", "`TaxRule.tax(long net)` becomes `tax(long net, LocalDate date)`.", "src/TaxRule.java", before, "return r.tax(5, date);", "return r.tax(5);", "method tax in interface TaxRule cannot be applied to given types"],
			["src/use.ts", "`parse(text: string)` becomes `parse(text: string, strict: boolean)`.", "src/a.ts", "export function parse(text: string): string {\n\treturn text;\n}\n", "parse(x, true);", "parse(x);", "Expected 1 arguments, but got 2 for parse"],
			["use.py", "`total(orders)` becomes `total(orders, currency)`.", "shop.py", "def total(orders):\n    return 0\n", "total(o, 'EUR')", "total(o)", "total() takes 1 positional argument but 2 were given"],
		] as const;
		for (const [path, text, decl, src, source, old, error] of cases) {
			const due = notAsStated(statedShapes(text), [{ path: decl, text: src }], how(decl));
			const [h] = withMeant([{ path, line: 4, error, fix: `Change line 4 to \`${old}\`.`, source, parts: [{ path, line: 4, now: old }] as never }], [], [], () => undefined, how(decl), () => true, due);
			expect(h!.fix).toContain("Change that declaration: a call in the form the request asks for stays as it is.");
			expect(h!.fix).not.toContain(`\`${old}\``);
			expect(h!.parts).toBeUndefined();
		}
	});
	it("never offers a renamed method's old name back", () => {
		const due = notAsStated(statedShapes("Rename `Order.getCust()` to `Order.customer()` everywhere."), [{ path: "src/Order.java", text: "class Order {\n  String getCust() {\n    return c;\n  }\n}\n" }], how("a.java"));
		expect(due[0]!.said).toBe("`Order` still has `getCust` (Order.java line 2), and the request renames it to `customer`");
		const [h] = withMeant([{ path: "src/A.java", line: 1, error: "cannot find symbol customer", fix: "Change line 1 to `o.getCust();`.", source: "o.customer();" }], [], [], () => undefined, how("a.java"), () => true, due);
		expect(h!.fix).toContain("a line that uses `customer` stays as it is");
		expect(notAsStated(statedShapes("Rename `Order.getCust()` to `Order.customer()`."), [{ path: "src/Order.java", text: "class Order {\n  String customer() {\n    return c;\n  }\n}\n" }], how("a.java"))).toEqual([]);
	});
	it("knows a file that holds what the request states", () => {
		const shapes = statedShapes("`TaxRule.tax(long net)` becomes `tax(long net, LocalDate date)`.");
		expect(hasStated(shapes, { path: "src/TaxRule.java", text: after }, how("a.java"))).toBe(true);
		expect(hasStated(shapes, { path: "src/TaxRule.java", text: before }, how("a.java"))).toBe(false);
	});
	it("keeps the correction of the calling line, and every hint when no form changed", () => {
		const call: BuildHint = { path: "src/Invoice.java", line: 4, error: "x", fix: "The call leaves out an argument: `date`. Change line 4 to `return r.tax(5, date);`.", source: "return r.tax(5);" };
		expect(run([call])).toEqual([call]);
		expect(withMeant([call], [], [], () => undefined, how("a.java"), () => true)).toEqual([call]);
	});
});
