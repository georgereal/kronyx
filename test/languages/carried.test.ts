import { describe, expect, it } from "vitest";
import { languageOf } from "../../src/languages";
import { carried, sayCarried } from "../../src/languages/engine/carried";
import { implementedNote } from "../../src/languages/engine/link";

const java = `class Rows implements SheetContentsHandler {
  private String name;
  private String size;
  public void startRow(int n) {
  }
  public void cell(String ref, String value, XSSFComment c) {
    if (ref.startsWith("A")) {
      name = value;
    } else if (ref.startsWith("B")) {
      size = value;
    }
  }
  public void endRow(int n) {
    print(name, size);
  }
}
`;
const js = "export class H extends Base {\n\tname = \"\";\n\tsize = 0;\n\tcell(c, v) {\n\t\tif (c === 0) this.name = v;\n\t\telse if (c === 1) {\n\t\t\tthis.size = v;\n\t\t}\n\t}\n\tendRow() {\n\t\tout(this.name, this.size);\n\t}\n}\n";
const py = "class H(ContentHandler):\n    def __init__(self):\n        self.name = ''\n        self.size = 0\n\n    def cell(self, c, v):\n        if c == 0:\n            self.name = v\n        elif c == 1:\n            self.size = v\n\n    def end_row(self):\n        print(self.name, self.size)\n";
const find = (p: string, t: string) => carried(t, languageOf(p)!.declares!);

describe("values kept from one record to the next (qwen excel-qwen-kimi-r1: a row without a name got the name above it)", () => {
	it.each([
		["Rows.java", java, java.replace("startRow(int n) {\n", "startRow(int n) {\n    name = null;\n    size = null;\n")],
		["a.js", js, js.replace("out(this.name, this.size);", "out(this.name, this.size);\n\t\tthis.name = \"\";\n\t\tthis.size = 0;")],
		["a.py", py, `${py}        self.name = ''\n        self.size = 0\n`],
	])("%s: found, and silent once they are set back", (p, bad, good) => {
		expect(find(p, bad)).toHaveLength(1);
		expect(sayCarried(p, find(p, bad))).toMatch(/name.*size.*Nothing sets them back/s);
		expect(find(p, good)).toEqual([]);
	});
	it("says nothing of a class nobody calls back, or of values set together", () => {
		expect(find("A.java", java.replace(" implements SheetContentsHandler", ""))).toEqual([]);
		expect(find("A.java", java.replace("name = value;", "name = value;\n      size = value;").replace(/ else if[^}]*\}/, ""))).toEqual([]);
	});
});

describe("the library's note on a method the code implements", () => {
	const guide = "`XSSFSheetXMLHandler.SheetContentsHandler` is an interface that you implement:\n    About it.\n  `void startRow(int rowNum)`\n      A row has started.\n  `void cell(String cellReference, String formattedValue, XSSFComment comment)`\n      A cell was encountered. Sheets that have missing or empty cells may result in sparse calls to cell. See the code in X.\n";
	it("stands beside the line that implements it", () => {
		const said = implementedNote([{ path: "src/Rows.java", text: java }], [guide]);
		expect(said).toContain("Your `cell` in Rows.java (line 6)");
		expect(said).toContain("may result in sparse calls");
		expect(said).not.toContain("startRow");
	});
	it("nothing when no class implements it", () => expect(implementedNote([{ path: "A.java", text: "class A { void cell(int a) { } }" }], [guide])).toBe(""));
});
