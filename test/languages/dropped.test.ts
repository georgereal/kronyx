/** What a rework leaves out, and files it writes to (excel-solar-r8, excel-qwen-kimi-r1: three green rewrites, each with losses nobody named). */
import { describe, expect, it } from "vitest";
import { dropped, droppedNote } from "../../src/languages/engine/dropped";
import { warnNote } from "../../src/languages/engine/link";

const CASES = {
	Java: {
		old: 'class R {\n\tvoid read(Book book) {\n\t\tSheet sheet = book.sheetAt(0);\n\t\tfor (Row row : sheet) {\n\t\t\tif (urlCell == null || sizeCell == null) continue;\n\t\t\tif (bad) {\n\t\t\t\tSystem.err.println("Header columns not found here");\n\t\t\t\tbreak;\n\t\t\t}\n\t\t\tdouble n = sizeCell.numericValue();\n\t\t}\n\t}\n}\n',
		now: 'class R {\n\tvoid read(Book book) {\n\t\tif (url == null) return;\n\t\tString n = format(size);\n\t}\n}\n',
		kept: 'class R {\n\tvoid all(Book book) {\n\t\tvar s = book.sheetAt(0);\n\t\tif (url == null || size == null) return;\n\t\tif (none) { System.err.println("Header columns not found here"); return; }\n\t\tdouble n = size.numericValue();\n\t}\n}\n',
	},
	Node: {
		old: 'export function read(book) {\n\tconst sheet = book.sheetAt(0);\n\tfor (const row of sheet) {\n\t\tif (urlCell === null || sizeCell === null) continue;\n\t\tif (bad) {\n\t\t\tconsole.error("Header columns not found here");\n\t\t\tbreak;\n\t\t}\n\t\tconst n = sizeCell.numericValue();\n\t}\n}\n',
		now: 'export function read(book) {\n\tif (url === null) return;\n\tconst n = format(size);\n}\n',
		kept: 'export const all = (book) => {\n\tconst s = book.sheetAt(0);\n\tif (url === null || size === null) return;\n\tif (none) { console.error("Header columns not found here"); return; }\n\tconst n = size.numericValue();\n};\n',
	},
	Python: {
		old: 'def read(book):\n    sheet = book.sheet_at(0)\n    for row in sheet:\n        if url_cell is None or size_cell is None:\n            continue\n        if bad:\n            print("Header columns not found here", file=sys.stderr)\n            break\n        n = size_cell.numeric_value()\n',
		now: 'def read(book):\n    if url is None:\n        return\n    n = convert(size)\n',
		kept: 'def rows(book):\n    s = book.sheet_at(0)\n    if url is None or size is None:\n        return\n    if none:\n        print("Header columns not found here", file=sys.stderr)\n    n = size.numeric_value()\n',
	},
};

describe.each(Object.entries(CASES))("%s", (_l, c) => {
	it("names the message, the condition and the calls that are gone", () => {
		const lost = dropped(c.old, [c.now]);
		expect(lost.map((d) => d.what).sort()).toEqual(["call", "call", "condition", "message"]);
		expect(lost.find((d) => d.what === "condition")!.text).toMatch(/size_?cell/i);
		const note = droppedNote([{ path: "src/r", before: c.old }], [c.now])!;
		expect(note.text).toContain("has no counterpart in yours");
		// What was said twice is left to the model.
		expect(droppedNote([{ path: "src/r", before: c.old }], [c.now], new Set(note.keys))).toBeUndefined();
	});
	it("says nothing when it moved to another file under other names", () => {
		expect(dropped(c.old, ["", c.kept])).toEqual([]);
	});
	it("says nothing for a small edit", () => {
		expect(droppedNote([{ path: "src/r", before: c.old }], [c.old.replace(/\n.*(?:numericValue|numeric_value).*\n/, "\n")])).toBeUndefined();
	});
});

describe("a library call with a side effect", () => {
	const guide = "- `Pack` comes from `Pack.open(String path)` or `Pack.open(InputStream in)`.\n    `Pack.open(String path)`: Open a package with read/write permission. Parameters: path: The path.\n    `Pack.open(InputStream in)`: Open a package. Note - uses quite a bit more memory than open(String).\nPack (a Closeable):\n    A container.\n  static Pack open(String path, Access access)\n      Open a package. Parameters: path: The path; access: how.\n";
	it("is told with the other forms, whichever form the code uses", () => {
		const said = (code: string) => warnNote([{ path: "a/R.java", text: code }], [guide]);
		expect(said("void r(String p) { Pack k = Pack.open(p); }")).toMatch(/read\/write permission.*Its other forms: `Pack\.open\(String path, Access access\)`/);
		// The advice that led to the file being written: the recommended form's own effect stands beside it.
		expect(said("void r(InputStream in) { Pack k = Pack.open(in); }")).toMatch(/more memory.*`Pack\.open\(String path\)`: "Open a package with read\/write permission/);
		expect(said("void r(String p) { Pack k = Pack.open(p, Access.READ); }")).toBe("");
	});
});
