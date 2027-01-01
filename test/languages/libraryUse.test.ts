/** From nemotron excel-focus-r3: an example that stopped where the work began, a value that could not become the type
 *  needed and nobody said where it goes, a web result about writing for a task that reads, and a public method whose
 *  declaration the harness changed. None of this is about one library. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { wrongDirection } from "../../src/harness/core/policies/research";
import { useOf, type GuideType } from "../../src/languages/engine/guide";
import type { ClasspathIndex } from "../../src/languages/java/classpathFacts";
import { compileErrors, compileFixHints } from "../../src/languages/java/compileHints";
import { javaGuide } from "../../src/languages/java/libraryGuide";
import { withUse } from "../../src/languages/java/libraryNames";
import { repairOf } from "../../src/languages/java/repairs";
import { node } from "../../src/languages/node";
import { nodeGuide } from "../../src/languages/node/libraryGuide";
import { pythonGuide } from "../../src/languages/python/libraryGuide";

let root = "";
let index: ClasspathIndex;
const put = (f: string, t: string) => { const at = path.join(root, f); mkdirSync(path.dirname(at), { recursive: true }); writeFileSync(at, t); return at; };
const none = new Set<string>();

beforeAll(() => {
	root = mkdtempSync(path.join(tmpdir(), "library-use-"));
	const src = [
		put("src/org/tape/TapeReader.java", "package org.tape; public class TapeReader { public TapeReader(String f) {} public java.io.Reader track(int n) { return null; } }"),
		put("src/org/tape/TapeTrack.java", "package org.tape; public class TapeTrack { public int length() { return 0; } }"),
		put("src/org/tape/TapeMark.java", "package org.tape; public interface TapeMark { }"),
		put("src/org/tape/TapeReel.java", "package org.tape; public class TapeReel { public TapeReel(java.io.Reader r) {} }"),
		put("src/org/tape/TrackParser.java", "package org.tape; public class TrackParser { public TrackParser(Listener l) {} public void parse(java.io.Reader r) {} public interface Listener { void note(int pitch); void rest(); } }"),
		put("src/org/tape/TapePrinter.java", `package org.tape;
import java.io.Reader;
public class TapePrinter {
	public String text() {
		TapeReader tape = new TapeReader("a");
		Reader track = tape.track(1);
		log("start");
		play(new Notes(), track);
		return "";
	}
	void log(String s) { }
	void play(TrackParser.Listener listener, Reader track) {
		TrackParser parser = new TrackParser(listener);
		parser.parse(track);
	}
	static class Notes implements TrackParser.Listener { public void note(int p) {} public void rest() {} }
}`),
	];
	execFileSync("javac", ["-d", path.join(root, "out"), ...src]);
	const jar = path.join(root, "tape-1.0.jar");
	execFileSync("jar", ["cf", jar, "-C", path.join(root, "out"), "."]);
	execFileSync("jar", ["cf", path.join(root, "tape-1.0-sources.jar"), "-C", path.join(root, "src"), "."]);
	const names = { "org.tape.TapeReader": "", "org.tape.TapeTrack": "", "org.tape.TapeMark": "", "org.tape.TapeReel": "", "org.tape.TapePrinter": "", "org.tape.TrackParser": "", "org.tape.TrackParser.Listener": "org.tape.TrackParser$Listener" };
	index = { classes: new Map(Object.keys(names).map((k) => [k, jar])), binaryNames: new Map(Object.entries(names).map(([k, v]) => [k, v || k])), bySimple: new Map(Object.keys(names).map((k) => [k.split(".").pop()!, [k]])), classpath: jar, complete: true } as unknown as ClasspathIndex;
	put("node/package.json", '{"dependencies":{"ledgerly":"^3.0.0"}}');
	put("node/node_modules/ledgerly/package.json", '{"name":"ledgerly","version":"3.2.0","types":"index.d.ts"}');
	put("node/node_modules/ledgerly/index.d.ts", "export interface Store { get(key: string): string; }\nexport declare function openStore(path: string): Store;\nexport declare class LedgerBook { constructor(store: Store); append(n: number): void; }\nexport declare class RowCursor { next(): string; }\n");
	const site = "py/.venv/lib/python3.12/site-packages/plotkit";
	put(`${site}/__init__.py`, "from .bars import BarChart, TableReader\n");
	put(`${site}/bars.py`, "class BarChart:\n    def __init__(self, top: int): ...\n    def save(self, to: str) -> None: ...\n\nclass TableReader:\n    def __init__(self, path: str): ...\n    def rows(self) -> list: ...\n");
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("a guide", () => {
	it("follows its example into the method that does the work, and names what is beside it", async () => {
		const g = (await javaGuide("Read it with TapeReader.", index, ["class App { }"], none))!;
		expect(g.text).toContain("play(new Notes(), track);");
		expect(g.text).toContain("What it calls there:\nvoid play(TrackParser.Listener listener, Reader track) {\n\tTrackParser parser = new TrackParser(listener);");
		expect(g.text).toMatch(/`org\.tape` also has .*`TrackParser`/);
		expect(g.text).toContain("`TrackParser.Listener` is an interface that you implement:\n  `void note(int pitch)`\n  `void rest()`");
	});
	it("gives no place to a class without members", async () => {
		expect((await javaGuide("Use TapeMark and TapeReader.", index, ["class App { }"], none))!.names).toEqual(["TapeReader"]);
	});
	it("finds what the libraries in use have for a text that names nothing new", async () => {
		const app = "import org.tape.TapeReader;\nclass App { TapeReader r; }";
		expect(await javaGuide("Parse each track", index, [app], none)).toBeUndefined();
		expect((await javaGuide("Parse each track", index, [app], none, true))!.names).toEqual(["TrackParser"]);
		// The text names it: known already, or what it wants gone.
		expect(await javaGuide("Parse each track without TrackParser", index, ["import org.tape.TapeReader;\nclass App { TrackParser r; }"], none, true)).toBeUndefined();
		const js = ['import { openStore } from "ledgerly";'];
		expect(nodeGuide(path.join(root, "node"), "Read each row with a cursor", js, none)).toBeUndefined();
		const g = nodeGuide(path.join(root, "node"), "Read each row with a cursor", js, none, true)!;
		expect(g.names).toEqual(["RowCursor"]);
		expect(g.text).toMatch(/`ledgerly` also has .*`LedgerBook`/);
		expect((await pythonGuide(path.join(root, "py"), "Read each table", ["from plotkit import BarChart"], ["plotkit"], none, true))!.names).toEqual(["TableReader"]);
		expect(await pythonGuide(path.join(root, "py"), "Read each table", ["import os"], ["plotkit"], none, true)).toBeUndefined();
	});
});

describe("a value of the wrong type", () => {
	it("is followed to where the library itself hands it", async () => {
		const src = "import org.tape.TapeReader;\nimport org.tape.TapeTrack;\nclass A { void a(TapeReader r) {\n\tTapeTrack t = r.track(1);\n} }";
		const error = "incompatible types: Reader cannot be converted to TapeTrack";
		const hint = { path: "A.java", line: 4, error, fix: "line 4 gives a `Reader` where `TapeTrack` is needed. The line as it is now fails: `x`. Change the value it passes, or the type it is stored in." };
		const [h] = await withUse([{ ...hint }], [{ path: "A.java", line: 4, message: error, detail: {} } as never], index, () => src);
		expect(h!.fix).toContain("No constructor of `TapeTrack` takes one");
		expect(h!.fix).toContain("play(new Notes(), track);");
		expect(h!.fix).toContain("parser.parse(track);");
		expect(h!.fix).not.toContain('log("start")');
		// A reel is made of a reader, so nothing of the kind is said there.
		const e2 = "incompatible types: Reader cannot be converted to TapeReader";
		const [other] = await withUse([{ ...hint, error: e2, fix: hint.fix.replace("TapeTrack", "TapeReel") }], [{ path: "A.java", line: 4, message: e2, detail: {} } as never], index, () => src);
		expect(other!.fix).toContain("What the library itself does with such a `Reader`");
		expect(other!.fix).not.toContain("No constructor");
	});
	it("is told what takes it, in TypeScript", async () => {
		put("node/src/a.ts", 'import { openStore, LedgerBook } from "ledgerly";\nconst b: LedgerBook = openStore("x");\n');
		const out = "src/a.ts(2,7): error TS2739: Type 'Store' is missing the following properties from type 'LedgerBook': append\nsrc/a.ts(2,7): error TS2322: Type 'Store' is not assignable to type 'LedgerBook'.\n";
		const hints = await node.build!.hintsIn(path.join(root, "node"), out, () => 'import { openStore, LedgerBook } from "ledgerly";\nconst b: LedgerBook = openStore("x");\n', 6, ["src/a.ts"]);
		expect(hints.map((h) => h.fix).join("\n")).toContain("A `LedgerBook` is made of a `Store` by `new LedgerBook(store)`.");
	});
	it("is told that nothing makes one, when nothing does", () => {
		const t = (name: string, members: GuideType["members"]): [string, GuideType] => [name, { name, short: name, supers: [], members }];
		const types = new Map([t("Page", []), t("Book", []), t("Press", [{ name: "print", params: ["Page"], returns: "void", line: "", call: "print(page)" }])]);
		expect(useOf("Page", "Book", types)).toBe("Nothing in the library makes a `Book` of a `Page`. What takes a `Page`: `Press.print(page)`.");
	});
});

describe("a web result", () => {
	it("about writing is no answer to a task that reads, and the other way round", () => {
		const writing = "Use SXSSFWorkbook: createRow, then wb.write(out) to save the file while writing large files.";
		const reading = "Use a reader: reader.read(row) parses each row while reading.";
		expect(wrongDirection("Read the workbook row by row", writing)).toBe(true);
		expect(wrongDirection("Read the workbook row by row", reading)).toBe(false);
		expect(wrongDirection("Export the rows as csv", reading)).toBe(true);
		expect(wrongDirection("Read the csv and write a report", writing)).toBe(false);
		expect(wrongDirection("Make the total right", writing)).toBe(false);
	});
});

describe("an exception in a method that other code calls", () => {
	const reader = `import java.io.IOException;
import java.util.concurrent.TimeoutException;
public class Book {
	public String read(String p) throws IOException {
		String text = open(p);
		return text.trim();
	}
	private static String open(String p) throws IOException, TimeoutException, InterruptedException {
		if (p.isEmpty()) throw new TimeoutException("late");
		throw new IOException("none");
	}
}
`;
	const main = 'public class Main {\n\tpublic static void main(String[] a) throws java.io.IOException {\n\t\tSystem.out.println(new Book().read("x"));\n\t}\n}\n';
	const compile = (files: Record<string, string>) => {
		const at = mkdtempSync(path.join(root, "c-"));
		for (const [f, t] of Object.entries(files)) writeFileSync(path.join(at, f), t);
		try { execFileSync("javac", ["-d", "out", ...Object.keys(files)], { cwd: at, stdio: "pipe" }); return ""; } catch (e) { return String((e as { stderr: Buffer }).stderr); }
	};
	it("is handled inside: its declaration stays, every exception is covered, and it compiles", () => {
		const files: Record<string, string> = { "Book.java": reader, "Main.java": main };
		const out = compile(files);
		expect(compileErrors(out).length).toBeGreaterThan(0);
		const [hint] = compileFixHints(out, (p) => files[p], 6, Object.keys(files));
		expect(hint!.fix).toContain("`read` (line 4), which Main.java calls on line 3. Its declaration stays as it is");
		expect(hint!.fix).not.toMatch(/becomes/);
		const fixed = repairOf(hint!, (p) => files[p], ["Book.java"])!;
		expect(fixed.text).toContain("public String read(String p) throws IOException {\n\t\ttry {\n\t\t\tString text = open(p);\n\t\t\treturn text.trim();\n\t\t} catch (RuntimeException e) { throw e; } catch (Exception e) { throw e instanceof IOException ? (IOException) e : new IOException(e); }\n\t}");
		expect(compile({ ...files, "Book.java": fixed.text })).toBe("");
	}, 30_000);
	it("goes into the declaration when nobody else calls it", () => {
		const files: Record<string, string> = { "Book.java": reader };
		const [hint] = compileFixHints(compile(files), (p) => files[p], 6, Object.keys(files));
		expect(hint!.fix).toMatch(/[Ll]ine 4 becomes `public String read\(String p\) throws IOException, /);
	}, 30_000);
	it("goes into the declaration when a class of that name is only called something alike", () => {
		const files: Record<string, string> = { "Book.java": reader, "Other.java": "class Other { void a(java.io.Reader r) throws java.io.IOException { r.read(); } }" };
		const [hint] = compileFixHints(compile(files), (p) => files[p], 6, Object.keys(files));
		expect(hint!.fix).toMatch(/becomes/);
	}, 30_000);
});
