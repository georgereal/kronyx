/** Code an edit left in a file twice (solar excel-solar-r7 T11-T20), in the three ways languages write blocks. */
import { describe, expect, it } from "vitest";
import { buildErrors, buildHintsIn, LANGUAGES } from "../../src/languages";
import { copiedLines, doubled, sayDoubled, withLastBrace } from "../../src/languages/engine/doubles";
import { certainEdit } from "../../src/harness/tools/certainEdit";

const how = (id: string) => LANGUAGES.find((l) => l.id === id)!.declares!;
const names = (text: string, id: string) => doubled(text, how(id)).map((d) => [d.name, d.first.from, d.first.to, d.second.from, d.second.to, d.same]);
const cut = (text: string, fix: string) => { const e = certainEdit(fix)!; const l = text.split("\n"); l.splice(e.start - 1, e.end - e.start + 1, ...(e.text ? [e.text] : [])); return l.join("\n"); };

describe("declarations of one name in one place", () => {
	it("Java: the same one twice, with its annotation, over a header of several lines", () => {
		const m = ["  @Override", "  public void read()", "      throws IOException {", "    go(1);", "  }"];
		const text = ["class A {", ...m, "", ...m, "}"].join("\n");
		expect(names(text, "java")).toEqual([["read", 2, 6, 8, 12, true]]);
		const fix = sayDoubled(doubled(text, how("java"))[0]!, text);
		expect(fix).toContain("Both read the same");
		expect(cut(text, fix)).toBe(["class A {", ...m, "", "}"].join("\n"));
	});
	it("Java: overloads, constructors of two classes and calls are not one name twice", () => {
		expect(names("class A {\n  void a(int x) {\n  }\n  void a(final String x) {\n    a(1);\n    if (b) {\n    }\n    if (b) {\n    }\n  }\n  class B {\n    void a(int y) {\n    }\n  }\n}", "java")).toEqual([]);
		expect(names("class A {\n  void a(int x) {\n  }\n  void a(final int y) {\n    b();\n  }\n}", "java")).toEqual([["a", 2, 3, 4, 6, false]]);
	});
	it("TypeScript: functions, classes and methods; not a getter with its setter, nor signatures", () => {
		expect(names("export function a(x: number): number {\n  return x;\n}\nexport function a(y: string) {\n  return y;\n}", "node")).toEqual([["a", 1, 3, 4, 6, false]]);
		expect(names("function a(x: number): number;\nfunction a(x: string): string;\nfunction a(x: unknown) {\n  return x;\n}\nclass B {\n  get v() {\n    return 1;\n  }\n  set v(x) {\n    a(x);\n  }\n}", "node")).toEqual([]);
	});
	it("Python: by indentation; not a property's setter, nor the two arms of an if", () => {
		expect(names("class A:\n    def a(self):\n        return 1\n\n    def b(self):\n        pass\n\n    def a(self):\n        return 2\n", "python")).toEqual([["a", 2, 3, 8, 9, false]]);
		expect(names("class A:\n    @property\n    def v(self):\n        return 1\n\n    @v.setter\n    def v(self, x):\n        self.x = x\n\nif X:\n    def f():\n        return 1\nelse:\n    def f():\n        return 2\n", "python")).toEqual([]);
	});
	it("two that differ: what each has alone, which one was there before, and no edit the harness would make itself", () => {
		const old = "function a() {\n  return first();\n}\n";
		const text = `${old}function a() {\n  return second();\n}\n`;
		const d = doubled(text, how("node"))[0]!;
		const say = sayDoubled(d, text, old);
		expect(say).toContain("Only the first has `return first();`. Only the second has `return second();`.");
		expect(say).toContain("The one on lines 1-3 was there before your last edit");
		expect(certainEdit(say)).toBeUndefined();
		const open = sayDoubled(d, text);
		expect(open).toContain("(start_line 1, end_line 3, new_text \"\") for the first");
		expect(certainEdit(open)).toBeUndefined();
	});
});

const BODY = ["    private int currentRow;", "    private final List<String> parsed = new ArrayList<>();", "    public void startRow(int rowNum) {", "        currentRow = rowNum;", "        parsed.clear();", "        System.out.println(currentRow);", "    }"];
describe("the body of a class whose first line is gone", () => {
	const text = ["class Reader {", ...BODY, "    static class Scanner extends Handler {", ...BODY.map((l) => `    ${l}`), "    }", "}"].join("\n");
	it("is the copy in the enclosing block", () => {
		expect(copiedLines(text, [{ line: 5, message: "cannot find symbol" }])).toEqual({ copy: { from: 2, to: 8 }, of: { from: 10, to: 16 } });
	});
	it("not when the error is in the class itself, or in both", () => {
		expect(copiedLines(text, [{ line: 13, message: "cannot find symbol" }])).toBeUndefined();
		expect(copiedLines(text, [{ line: 5, message: "x" }, { line: 13, message: "x" }])).toBeUndefined();
	});
	it("two tests that begin alike are no leftover (adv-solar-v20-r1, csv-solar-v6-r1)", () => {
		const t = BODY.slice(3, 6).concat("        String output = readAndCapture(new Reader(file.toString()));", "        assertEquals(expected, output.trim());", "        assertTrue(output.contains(name));", "        assertFalse(output.isEmpty());");
		const two = ["class T {", "    void a() {", ...t, "    }", "    void b() {", ...t, "    }", "}"].join("\n");
		expect(copiedLines(two, [{ line: 12, message: "unreported exception java.io.IOException" }])).toBeUndefined();
		const js = ["test('a', () => {", ...t, "});", "test('b', () => {", ...t, "});"].join("\n");
		expect(copiedLines(js, [{ line: 12, message: "';' expected" }])).toBeUndefined();
	});
	it("outside every block it takes a parser's word, since statements may stand there", () => {
		const js = [...BODY, "class A {", ...BODY, "}"].join("\n");
		expect(copiedLines(js, [{ line: 3, message: "Expected 2 arguments, but got 1." }])).toBeUndefined();
		expect(copiedLines(js, [{ line: 3, message: "';' expected." }])).toMatchObject({ copy: { from: 1, to: 7 } });
	});
});

describe("the `}` a file's end lacks", () => {
	it("is added when only the outermost block is open", () => {
		expect(withLastBrace("class A\n    implements B {\n  void a() {\n  }\n")).toBe("class A\n    implements B {\n  void a() {\n  }\n}\n");
	});
	it("not when an inner block may be the one", () => {
		expect(withLastBrace("class A {\n  void a() {\n    if (x) {\n    }\n\n  void b() {\n  }\n}\n")).toBeUndefined();
		expect(withLastBrace("class A {\n  void a() {\n    if (x) {\n  }\n}\n")).toBeUndefined();
		expect(withLastBrace("class A {\n}\n")).toBeUndefined();
	});
});

describe("the hints of a build", () => {
	it("Java: the copy leads, and its other errors are not listed beside it", async () => {
		const m = (b: string) => ["  int size() {", `    return ${b};`, "  }"];
		const text = ["class A {", ...m("one"), ...m("one"), "}"].join("\n");
		const out = "[ERROR] /src/A.java:[5,7] method size() is already defined in class A\n[ERROR] /src/A.java:[6,12] cannot find symbol\n  symbol:   variable one\n  location: class A";
		const hints = await buildHintsIn("/nowhere", out, () => text, 6, []);
		expect(hints[0]!.fix).toContain("Delete lines 5-7");
		expect(hints.filter((h) => h.line === 6)).toEqual([]);
		expect(hints[0]!.also).toEqual([6]);
	});
	it("TypeScript: a name both places are reported for is said once", async () => {
		const text = "function a() {\n  return 1;\n}\nfunction a() {\n  return 2;\n}\n";
		const out = "src/a.ts(1,10): error TS2393: Duplicate function implementation.\nsrc/a.ts(4,10): error TS2393: Duplicate function implementation.";
		expect(buildErrors(out)).toHaveLength(2);
		const hints = await buildHintsIn("/nowhere", out, () => text, 6, []);
		expect(hints).toHaveLength(1);
		expect(hints[0]!.fix).toContain("on lines 1-3 and on lines 4-6");
	});
	it("TypeScript: `const` that gets a new value becomes `let`, unless the name is declared elsewhere too", async () => {
		const out = "src/a.ts(2,1): error TS2588: Cannot assign to 'n' because it is a constant.";
		const fix = async (t: string) => (await buildHintsIn("/nowhere", out, () => t, 6, []))[0]?.fix ?? "";
		expect(certainEdit(await fix("const n = 1;\nn = 2;"))).toEqual({ start: 1, end: 1, text: "let n = 1;" });
		expect(certainEdit(await fix("const n = 1;\nn = 2;\nfunction f(n: number) {}"))).toBeUndefined();
	});
});
