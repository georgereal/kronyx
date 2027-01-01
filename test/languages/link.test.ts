/** What a library example has and the code lacks, and what the library warns of (nemotron excel-focus-r5). */
import { describe, expect, it } from "vitest";
import { linkNote, missingLink, openedUnread, warnedCalls, warnNote } from "../../src/languages/engine/link";

const JAVA = `class Feed {
  void read() throws Exception {
    try (FileInputStream in = new FileInputStream(path)) {
      Box box = Box.open(in);
      BoxReader reader = new BoxReader(box);
      while (reader.more()) {
        try (InputStream part = reader.next()) {
          PartHandler handler = new PartHandler(reader.names(), new Lines() {
            public void line(String text) { System.out.println(text); }
          });
        }
      }
    }
  }
}
`;
const JAVA_GUIDE = `New to this project: \`BoxReader\`, \`PartHandler\` from box-2.jar. Read from the installed version.
How the parts connect:
- \`Box\` comes from \`Box.open(String path)\` or \`Box.open(InputStream in)\`.
    \`Box.open(String path)\`: Opens a box.
    \`Box.open(InputStream in)\`: Opens a box. Note - uses quite a bit more memory than open(String), which reads as it goes. The stream is closed.
An example of its use (the library's own Extract.java); take the calls and their order from it, not its names:
public void part(Lines lines, InputStream stream) {
    Source source = new Source(stream);
    BoxReader reader = new BoxReader(container);
    text.append(reader.title());
    Parser parser = Parsers.make();
    Handler handler = new PartHandler(
            names, lines);
    parser.setHandler(handler);
    parser.parse(source);
}`;
const NODE = `import { Parser } from "rows";
import fs from "node:fs";
export function load(file, out) {
	const input = fs.createReadStream(file);
	const parser = new Parser({ header: true });
	parser.on("row", (r) => out.push(r));
	return out;
}
`;
const NODE_GUIDE = `New to this project: \`Parser\` from rows 3. Read from the installed version.
An example of its use (the library's readme); take the calls and their order from it, not its names:
const parser = new Parser();
parser.on("row", (row) => console.log(row));
fs.createReadStream("a.csv").pipe(parser);`;
const PY = `from rows import RowParser


def load(path, out):
    with open(path) as source:
        parser = RowParser()
        parser.on_row = out.append
    return out
`;
const PY_GUIDE = `New to this project: \`RowParser\` from rows 3. Read from the installed version.
An example of its use (the library's readme); take the calls and their order from it, not its names:
parser = RowParser()
parser.on_row = print
parser.feed(text)`;

describe("a library that was never started", () => {
	it("Java: the stream nobody reads, and the example's calls that are missing", () => {
		expect(openedUnread(JAVA)).toEqual([{ name: "part", line: 7 }]);
		expect(missingLink(JAVA, [JAVA_GUIDE])).toEqual(["Source source = new Source(stream);", "Parser parser = Parsers.make();", "parser.setHandler(handler);", "parser.parse(source);"]);
		expect(linkNote([{ path: "src/Feed.java", text: JAVA }], [JAVA_GUIDE])).toMatch(/Feed\.java line 7 opens `part`, and nothing reads it[^]*Feed\.java does not have:/);
	});
	it("Node", () => {
		expect(openedUnread(NODE)).toEqual([{ name: "input", line: 4 }]);
		expect(missingLink(NODE, [NODE_GUIDE])).toEqual(['fs.createReadStream("a.csv").pipe(parser);']);
	});
	it("Python", () => {
		expect(openedUnread(PY)).toEqual([{ name: "source", line: 5 }]);
		expect(missingLink(PY, [PY_GUIDE])).toEqual(["parser.feed(text)"]);
	});
	it("says nothing once the code reads it", () => {
		const java = JAVA.replace("          });\n", "          });\n          Parser p = Parsers.make();\n          p.setHandler(handler);\n          p.parse(new Source(part));\n");
		expect(linkNote([{ path: "Feed.java", text: java }], [JAVA_GUIDE])).toBe("");
		// Everything is called, but on a parser of the code's own making.
		expect(linkNote([{ path: "Feed.java", text: java.replace("Parsers.make()", "new PlainParser()") }], [JAVA_GUIDE])).toBe("One step is not as in the library's example, which has here:\n    Parser parser = Parsers.make();");
		expect(linkNote([{ path: "a.js", text: NODE.replace("return out", "input.pipe(parser);\n\treturn out") }], [NODE_GUIDE])).toBe("");
		expect(linkNote([{ path: "a.py", text: PY.replace("    return out", "        parser.feed(source.read())\n    return out") }], [PY_GUIDE])).toBe("");
	});
	it("what the code hands on goes its own way: another class's example says nothing about it", () => {
		const head = "An example of its use (the library's readme); take the calls and their order from it, not its names:\n";
		const java = "class A {\n  void read(String path) {\n    Box box = Box.open(path);\n    BoxReader reader = new BoxReader(box);\n    reader.each(this::print);\n  }\n}\n";
		const whole = `New to this project: \`Box\` from box-2.jar.\n- \`Box\` comes from \`Box.open(String path)\`.\n${head}Box box = Box.open(path);\nWholeBox all = new WholeBox(box);`;
		expect(missingLink(java, [whole])).toBeUndefined();
		expect(missingLink(java.replace("new BoxReader(box)", "new BoxReader()"), [whole])).toEqual(["WholeBox all = new WholeBox(box);"]);
		const node = `New to this project: \`openBox\` from box 2.\n${head}const box = openBox(path);\nconst all = loadWhole(box);`;
		expect(missingLink("const b = openBox(p);\nfor (const r of rows(b)) print(r);\n", [node])).toBeUndefined();
		expect(missingLink("const b = openBox(p);\n", [node])).toEqual(["const all = loadWhole(box);"]);
		const py = `New to this project: \`open_box\` from box 2.\n${head}box = open_box(path)\neverything = load_whole(box)`;
		expect(missingLink("b = open_box(p)\nfor r in rows(b):\n    print(r)\n", [py])).toBeUndefined();
		expect(missingLink("b = open_box(p)\n", [py])).toEqual(["everything = load_whole(box)"]);
	});
	it("a stream that is only closed is not read, one that is handed on is", () => {
		expect(openedUnread("const s = fs.createReadStream(f);\ns.destroy();\n")).toHaveLength(1);
		expect(openedUnread("for (;;) {\n  Scanner in = new Scanner(f);\n  use(in);\n}\n")).toEqual([]);
		expect(openedUnread("OutputStream out = open();\n")).toEqual([]);
	});
});

describe("what the library warns of", () => {
	it("Java: only the form the code calls", () => {
		expect(warnedCalls(JAVA, [JAVA_GUIDE])).toMatchObject([{ line: 4, call: "Box.open(InputStream in)" }]);
		expect(warnedCalls(JAVA.replace("Box.open(in)", "Box.open(path)").replace("void read()", "void read(String path)"), [JAVA_GUIDE])).toEqual([]);
		// What `path` is, this file does not say.
		expect(warnedCalls(JAVA.replace("Box.open(in)", "Box.open(path)"), [JAVA_GUIDE])).toEqual([]);
		expect(warnNote([{ path: "Feed.java", text: JAVA }], [JAVA_GUIDE])).toContain("uses quite a bit more memory than open(String)");
		expect(warnNote([{ path: "Feed.java", text: JAVA }], [JAVA_GUIDE])).not.toContain("The stream is closed");
	});
	it("Node and Python: a function with one form, by its name", () => {
		const guide = "How the parts connect:\n- `Rows` comes from `loadAll(file)`.\n    `loadAll(file)`: Loads every row. Slower than stream(file) and not recommended for large files.\n";
		expect(warnedCalls("const rows = loadAll(name);\n", [guide])).toHaveLength(1);
		expect(warnedCalls("rows = loadAll(name)\n", [guide])).toHaveLength(1);
		expect(warnedCalls("rows = stream(name)\n", [guide])).toEqual([]);
	});
});
