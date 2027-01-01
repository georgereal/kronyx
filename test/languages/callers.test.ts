/** Who still uses what an edit took away or changed, in Java, Node and Python. */
import { describe, expect, it } from "vitest";
import { callersLeft, sayCallersLeft, usersOf } from "../../src/languages/engine/callers";
import { languageOf } from "../../src/languages";

const left = (edited: [path: string, before: string, after: string], others: Record<string, string>) => {
	const how = languageOf(edited[0])!.declares!;
	const project = [{ path: edited[0], text: edited[2] }, ...Object.entries(others).map(([path, text]) => ({ path, text }))];
	return callersLeft([{ path: edited[0], before: edited[1], after: edited[2] }], () => project, how);
};
const at = (c: ReturnType<typeof left>) => c.flatMap((x) => x.calls.map((y) => `${y.path.split("/").pop()}:${y.line}`));

describe("a renamed method", () => {
	it("Java: the callers in source and tests, not another class's method of that name", () => {
		const order = (m: string) => `package a;\npublic class Order {\n\tpublic String ${m}() {\n\t\treturn c;\n\t}\n}\n`;
		const r = left(["src/main/java/a/Order.java", order("getCust"), order("customer")], {
			"src/main/java/a/Csv.java": 'package a;\nclass Csv {\n\tString line(Order o) {\n\t\treturn o.getCust() + "getCust()"; // getCust()\n\t}\n}\n',
			"src/test/java/a/CsvTest.java": "package a;\nclass CsvTest {\n\tvoid t() {\n\t\torders.stream().map(Order::getCust);\n\t\tassertEquals(1, first().getCust());\n\t}\n}\n",
			"src/main/java/a/Other.java": "package a;\nclass Other {\n\tint x() {\n\t\treturn customer;\n\t}\n}\n",
		});
		expect(at(r)).toEqual(["Csv.java:4", "CsvTest.java:4", "CsvTest.java:5"]);
		const shared = left(["src/main/java/a/Order.java", order("getCust"), order("customer")], {
			"src/main/java/a/Invoice.java": "package a;\nclass Invoice {\n\tString getCust() {\n\t\treturn x;\n\t}\n\tString t(Invoice i, Order o) {\n\t\treturn i.getCust() + o.getCust();\n\t}\n\tString u(Invoice i) {\n\t\treturn i.getCust();\n\t}\n}\n",
		});
		expect(at(shared)).toEqual(["Invoice.java:7"]);
	});
	it("Python: a method, and a function that is imported or called through its module", () => {
		const cls = (m: string) => `class Order:\n    def __init__(self, c):\n        self.c = c\n\n    def ${m}(self):\n        return self.c\n`;
		expect(at(left(["order.py", cls("get_cust"), cls("customer")], { "report.py": "def line(o):\n    return o.get_cust()  # get_cust\n" }))).toEqual(["report.py:2"]);
		const fn = (m: string) => `def ${m}(a, b):\n    return a + b\n`;
		const r = left(["shop/pricing.py", fn("total"), fn("sum_up")], {
			"shop/cart.py": "from .pricing import total\n\ndef t():\n    return total(1, 2)\n",
			"shop/bill.py": "from shop import pricing\n\ndef t(total):\n    return pricing.total(1, 2) + total\n",
			"shop/other.py": "def t(total):\n    return total\n",
		});
		expect(at(r)).toEqual(["cart.py:1", "cart.py:4", "bill.py:4"]);
	});
	it("Node: functions, arrow functions and methods, whatever the import looks like", () => {
		const r = left(["src/pricing.ts", "export const total = (a: number, b = 0): number => a + b;\nexport function tax(a: number): number {\n\treturn a;\n}\n", "export const sum = (a: number, b = 0): number => a + b;\nexport function vat(a: number): number {\n\treturn a;\n}\n"], {
			"src/cart.ts": 'import {\n\ttotal,\n\ttax,\n} from "./pricing.js";\nexport const t = total(1) + tax(2);\n',
			"src/bill.ts": 'import * as p from "./pricing.js";\nexport const t = p.total(1);\n',
			"src/lib.ts": 'import { total } from "other";\nexport const t = total(1);\n',
		});
		expect(at(r)).toEqual(["cart.ts:3", "cart.ts:5", "cart.ts:2", "cart.ts:5", "bill.ts:2"]);
	});
});

describe("changed parameters", () => {
	it("names only calls that fitted before and do not now", () => {
		const py = left(["a/pricing.py", "def total(items, tax):\n    return 1\n", "def total(items, tax, currency, *, precise=False):\n    return 1\n"], { "a/cart.py": "from a.pricing import total\n\nx = total([1, 2], 3)\ny = total([1], 3, 'EUR')\nz = total(*args)\n" });
		expect(at(py)).toEqual(["cart.py:3"]);
		expect(left(["a/p.py", "def total(items):\n    return 1\n", "def total(items, tax=0):\n    return 1\n"], { "a/c.py": "from a.p import total\nx = total([1])\n" })).toEqual([]);
		const java = left(["a/Box.java", "class Box {\n\tBox(int a) {\n\t}\n\tvoid put(String s) {\n\t}\n}\n", "class Box {\n\tBox(int a, Map<String, Integer> b) {\n\t}\n\tvoid put(String s, int n) {\n\t}\n}\n"], { "a/Use.java": "class Use {\n\tvoid t(Box b, Map m) {\n\t\tnew Box(1);\n\t\tnew Box(1, Map.of(1, 2));\n\t\tb.put(f(1, 2));\n\t\tm.put(1, 2);\n\t}\n}\n" });
		expect(at(java)).toEqual(["Use.java:3", "Use.java:5"]);
		const ts = left(["a/box.ts", "export class Box {\n\tconstructor(a: number) {\n\t}\n}\n", "export class Box {\n\tconstructor(a: number, b: Map<string, number>, c?: string) {\n\t}\n}\n"], { "a/use.ts": 'import { Box } from "./box";\nnew Box(1);\nnew Box(1, m);\n' });
		expect(at(ts)).toEqual(["use.ts:2"]);
	});
	it("says nothing for a name every collection has, unless the value is shown to be of the class", () => {
		const code = (p: string) => `class Shelf:\n    def append(self, ${p}):\n        pass\n`;
		expect(at(left(["a/shelf.py", code("a"), code("a, b")], { "a/u.py": "from a.shelf import Shelf\nx = []\nx.append(1)\ns = Shelf()\ns.append(1)\n" }))).toEqual(["u.py:5"]);
	});
});

it("a type that went is said once, and one that moved to another file is not", () => {
	const r = left(["a/Row.java", "class Row {\n\tint size() {\n\t\treturn 1;\n\t}\n}\n", "class Line {\n}\n"], { "a/U.java": "class U {\n\tRow r;\n}\n", "a/V.java": "import org.poi.Row;\nclass V {\n\tRow r;\n}\n" });
	expect(r.map((c) => c.was)).toEqual(["Row"]);
	expect(at(r)).toEqual(["U.java:2"]);
	expect(left(["a/Row.java", "class Row {\n}\n", ""], { "a/b/Row.java": "class Row {\n}\n", "a/U.java": "class U {\n\tRow r;\n}\n" })).toEqual([]);
});

it("offers both ways, and finds the users of what a request names before anything is changed", () => {
	const r = left(["a/o.py", "def old():\n    return 1\n", "def new():\n    return 1\n"], { "a/u.py": "from a.o import old\n" });
	expect(sayCallersLeft(r)).toBe("`old()` is no longer in o.py, and this line still uses it:\n  a/u.py:1: from a.o import old\nIf the request asks for the new form, change that line in one reply. If it does not, give the code its old form back.");
	const project = [{ path: "a/Order.java", text: "class Order {\n\tString getCust() {\n\t\treturn c;\n\t}\n}\n" }, { path: "a/Csv.java", text: "class Csv {\n\tvoid t(Order o) {\n\t\to.getCust();\n\t}\n}\n" }];
	expect(usersOf("Rename `Order.getCust()` to `Order.customer()` in `Csv`.", project, languageOf("a/Order.java")!.declares!).map((c) => [c.was, c.calls.length])).toEqual([["Order.getCust()", 1]]);
});

it("says nothing about a declaration it cannot read, and reads synchronized methods", () => {
	const was = "class S {\n\tpublic synchronized Row place(long id) {\n\t\treturn r;\n\t}\n}\n";
	const use = { "a/U.java": "class U {\n\tvoid t(S s) {\n\t\ts.place(1);\n\t}\n}\n" };
	expect(at(left(["a/S.java", was, was.replace("long id", "long id, int n")], use))).toEqual(["U.java:3"]);
	expect(left(["a/S.java", was, was.replace("return r;\n\t}", "return r;")], use)).toEqual([]);
});

describe("types that belong together", () => {
	it("Java: an interface's method, its other implementations and its callers", () => {
		const rule = (p: string) => `interface Rule {\n\tlong tax(${p});\n}\n`;
		const r = left(["a/Rule.java", rule("long net"), rule("long net, LocalDate day")], {
			"a/Flat.java": "class Flat implements Rule {\n\tpublic long tax(long net) {\n\t\treturn 1;\n\t}\n}\n",
			"a/Free.java": "class Free implements Rule {\n\tpublic long tax(long net, LocalDate day) {\n\t\treturn 0;\n\t}\n}\n",
			"a/Use.java": "class Use {\n\tlong t(Rule r) {\n\t\treturn r.tax(5) + r.tax(5, d);\n\t}\n}\n",
		});
		expect(at(r)).toEqual(["Use.java:3", "Flat.java:2"]);
	});
	it("Python and Node: a subclass that still has the old parameters", () => {
		const py = (p: string) => `class Rule:\n    def tax(self, ${p}):\n        return 1\n`;
		expect(at(left(["a/rule.py", py("net"), py("net, day")], { "a/flat.py": "from a.rule import Rule\n\n\nclass Flat(Rule):\n    def tax(self, net):\n        return 2\n" }))).toEqual(["flat.py:5"]);
		const js = (p: string) => `export class Rule {\n\ttax(${p}) {\n\t\treturn 1;\n\t}\n}\n`;
		expect(at(left(["a/rule.js", js("net"), js("net, day")], { "a/flat.js": 'import { Rule } from "./rule.js";\nexport class Flat extends Rule {\n\ttax(net) {\n\t\treturn 2;\n\t}\n}\n' }))).toEqual(["flat.js:3"]);
	});
});

it("another return type: lines from before that use the value, in the three languages", () => {
	const java = (t: string) => `class Bill {\n\tpublic ${t} total() {\n\t\treturn x;\n\t}\n}\n`;
	const r = left(["a/Bill.java", java("long"), java("Money")], { "a/Csv.java": "class Csv {\n\tvoid t(Bill b) {\n\t\tout.append(b.total());\n\t}\n}\n" });
	expect(r.map((c) => [c.what, c.was, c.now])).toEqual([["returns", "Bill.total(): long", "Money"]]);
	expect(sayCallersLeft(r)).toContain("`Bill.total(): long` in Bill.java now returns `Money`, and this line was written for the old type (code that puts it into a text still builds):\n  a/Csv.java:3: out.append(b.total());");
	const ts = (t: string) => `export function total(a: number): ${t} {\n\treturn x;\n}\n`;
	expect(at(left(["a/bill.ts", ts("number"), ts("Money")], { "a/csv.ts": 'import { total } from "./bill";\nconst s = `${total(1)}`;\nconst t = total(2);\n' }))).toEqual(["csv.ts:2", "csv.ts:3"]);
	const py = (t: string) => `def total(a: int) -> ${t}:\n    return x\n`;
	expect(at(left(["a/bill.py", py("int"), py("Money")], { "a/csv.py": "from a.bill import total\nprint(f\"{{total}} {total(1):,}\")\n" }))).toEqual(["csv.py:2"]);
	expect(left(["a/bill.py", "def total(a):\n    return 1\n", "def total(a):\n    return (1, 2)\n"], { "a/csv.py": "from a.bill import total\nprint(total(1))\n" })).toEqual([]);
});
