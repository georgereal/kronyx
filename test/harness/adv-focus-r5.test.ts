/** nemotron adv-focus-r4 (32 of 36) and r5 (18 of 36): 20 refused edits, seven of them the same new methods sent for the
 *  last two lines of a class, and ten turns on an import that could not help. */
import { describe, expect, it } from "vitest";
import { certainEdit, importsOf } from "../../src/harness/tools/certainEdit";
import { compileFixHints } from "../../src/languages/java/compileHints";
import { unreadProcessOutput } from "../../src/languages/java/testOutput";
import { meantRange, rangeFor, repairContext } from "../../src/tools/matching";

const FILE = `class App {
    static class Row {
        Row(String raw) {
            this.size = parse(raw);
        }

        static int parse(String raw) {
            // sizes such as "1 KB"
            String upper = text.toUpperCase();
            if (upper.endsWith("KB")) {
                return 1;
            }
            return 0;
        }
    }

    public static void main(String[] args) {
        List<Row> rows = new ArrayList<>();
        String format = "human";
        int dropped = 0;
        if (format.equals("csv")) {
            csv(rows);
        } else {
            for (Row row : rows) {
                print(row);
            }
        }
        load(args, rows);
    }
}`.split("\n");
const go = (start: number, end: number, text: string) => {
	const r = meantRange("App.java", FILE, text.split("\n"), start, end);
	return r && { start: r.start, end: r.end, why: r.why, text: [...FILE.slice(0, r.start - 1), ...r.replacement, ...FILE.slice(r.end)].join("\n") };
};
const LOAD = "private static void load(String[] args, List<Row> rows) {\n        if (args.length == 0) {\n            return;\n        }\n    }";
const NAMED = (() => { const at = (t: string) => FILE.findIndex((l) => l.includes(t)) + 1; return { main: at("main("), load: at("load("), last: FILE.length }; })();

describe("new methods sent for lines that are no place for them", () => {
	const want = [...FILE.slice(0, -1), "", `    ${LOAD}`, "}"].join("\n");
	it.each([
		["the class's `}` in new_text, the last method's left out", NAMED.last - 1, NAMED.last, `${LOAD}\n}`],
		["a `}` before them", NAMED.last, NAMED.last, `}\n\n${LOAD}\n}`],
		["the line that calls them", NAMED.load, NAMED.last - 1, LOAD],
		["a `}` inside a method", NAMED.load - 1, NAMED.load - 1, `${LOAD}\n}`],
	])("%s", (_what, start, end, text) => {
		const r = go(start, end, text)!;
		expect(r.text).toBe(want);
		expect(r.why).toMatch(/new method, `load`, so it was added at the end of the class/);
	});
	it("not a method the file has, nor text that is more than methods", () => {
		expect(go(NAMED.last - 1, NAMED.last, "    public static void main(String[] args) {\n        run();\n    }\n}")).toBeUndefined();
		expect(go(NAMED.last - 1, NAMED.last, `run();\n${LOAD}\n}`)?.why ?? "").not.toMatch(/new method/);
	});
	it("not when they replace whole methods, or the text fits as sent", () => {
		expect(go(NAMED.main, NAMED.last - 1, LOAD)).toBeUndefined();
		expect(go(NAMED.last, NAMED.last, `\n${LOAD}\n}`)).toBeUndefined();
	});
});

describe("a range that runs past the lines new_text holds", () => {
	const HEAD = 'static int parse(String raw, String text) {\n            // sizes such as "1 KB"\n            String upper = text.toUpperCase();';
	it.each([[7, 11], [4, 10]])("a changed declaration sent for %i-%i", (start, end) => {
		const r = go(start, end, HEAD)!;
		expect(r).toMatchObject({ start: 7, end: 9 });
		expect(r.text).toBe(FILE.join("\n").replace("static int parse(String raw)", "static int parse(String raw, String text)"));
	});
	it("a range one line early keeps the declaration it began at", () => {
		expect(go(NAMED.main, NAMED.main + 3, 'List<Row> rows = new ArrayList<>();\n        int dropped = 0;\n        String format = "csv";')).toMatchObject({ start: NAMED.main + 1, end: NAMED.main + 3 });
	});
	it("a range one line short at both ends", () => {
		const at = FILE.findIndex((l) => l.includes("} else {")) + 1;
		expect(go(at + 1, at + 3, "} else {\n            for (Row row : rows) {\n                print(row.name);\n            }\n        }")).toMatchObject({ start: at, end: at + 4 });
	});
	it("no suggestion keeps the declaration new_text writes again", () => {
		expect(rangeFor(FILE, `${HEAD}\n            if (upper.isEmpty()) return 0;`, 7, 12)?.s).not.toBe(8);
	});
});

describe("old_text and new_text cut the same way", () => {
	const file = 'class A {\n    void a() {\n        out.println("[" + name + "](" + url + "," + name + ",0 B");\n    }\n}\n';
	it("the file's own line ending is kept", () => {
		const r = repairContext(file, 'out.println("[" + name + "](" + url + "," + name + ",0 B",', 'out.println("[" + name + "](" + url + ")," + name + ",0 B",')!;
		expect(file.replace(r.oldText, r.newText)).toContain('out.println("[" + name + "](" + url + ")," + name + ",0 B");');
	});
	it("not when the ending is what changes", () => {
		expect(repairContext(file, 'out.println("[" + name + "](" + url + "," + name + ",0 B",', 'out.println("[" + name + "](" + url + "," + name + ",0 B")')).toBeUndefined();
	});
});

describe("compile hints", () => {
	it("a class written in full with the wrong package is corrected on its line, not imported", () => {
		const src = "class A {\n    void a() {\n        java.util.Matcher m = p.matcher(text);\n    }\n}";
		const fix = compileFixHints("[ERROR] /A.java:[3,18] cannot find symbol\n  symbol:   class Matcher\n  location: package java.util", () => src)[0]!.fix;
		expect(importsOf(fix)).toEqual([]);
		expect(certainEdit(fix)).toEqual({ start: 3, end: 3, text: "java.util.regex.Matcher m = p.matcher(text);" });
	});
});

describe("tests that never read the program's output", () => {
	const src = 'ProcessBuilder pb = new ProcessBuilder("java");\nSystem.setOut(new PrintStream(buf));\nProcess proc = pb.start();\nproc.getErrorStream();';
	it("are explained", () => expect(unreadProcessOutput(src)).toMatch(/line 3 starts the program as another process.*proc\.getInputStream\(\)/s));
	it("and left alone when they do", () => {
		expect(unreadProcessOutput(`${src}\nproc.getInputStream();`)).toBeUndefined();
		expect(unreadProcessOutput("App.main(args);")).toBeUndefined();
	});
});
