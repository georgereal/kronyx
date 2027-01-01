import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileErrors } from "../../src/languages/java/compileHints";
import type { ClasspathIndex } from "../../src/languages/java/classpathFacts";
import { followsFromMissing, nearClasses, plannedNames, withLibrary } from "../../src/languages/java/libraryNames";
import { sayFixes, tryFixes } from "../../src/languages/java/tryFixes";
import { nodeNames, nodePlannedNames } from "../../src/languages/node/names";
import { pythonNames, pythonPlannedNames } from "../../src/languages/python/names";

// nemotron excel-focus-r1: the plan named two classes no library has, eleven builds failed on a third, and no message ever
// said what the library does have. The same with an invented library, so nothing here is about Excel.
let root = "";
let index: ClasspathIndex;
const put = (f: string, t: string) => { const at = path.join(root, f); mkdirSync(path.dirname(at), { recursive: true }); writeFileSync(at, t); return at; };

beforeAll(() => {
	root = mkdtempSync(path.join(tmpdir(), "library-names-"));
	const files = [
		put("lib/org/feed/event/FeedReader.java", "package org.feed.event; public class FeedReader { public FeedReader(org.feed.Source s) {} public void parse(FeedItemHandler h) {} }"),
		put("lib/org/feed/event/FeedItemHandler.java", "package org.feed.event; public class FeedItemHandler { public FeedItemHandler(ItemSink s) {} public interface ItemSink { void startItem(int n); void field(String name, String value); } }"),
		put("lib/org/feed/Source.java", "package org.feed; public class Source { private Source() {} public static Source open(String path) { return null; } }"),
	];
	execFileSync("javac", ["-d", path.join(root, "out"), ...files]);
	const names = { "org.feed.event.FeedReader": "org.feed.event.FeedReader", "org.feed.event.FeedItemHandler": "org.feed.event.FeedItemHandler", "org.feed.event.FeedItemHandler.ItemSink": "org.feed.event.FeedItemHandler$ItemSink", "org.feed.Source": "org.feed.Source" };
	const bySimple = new Map<string, string[]>();
	for (const fq of Object.keys(names)) bySimple.set(fq.split(".").pop()!, [fq]);
	index = { classes: new Map(Object.keys(names).map((k) => [k, "feed.jar"])), binaryNames: new Map(Object.entries(names)), bySimple, classpath: path.join(root, "out"), complete: true } as unknown as ClasspathIndex;
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const APP = `import org.feed.event.FeedReader;
import org.feed.event.FeedRowHandler;
public class App {
    void read(String file) {
        FeedRowHandler h = new FeedRowHandler() {
            @Override
            public void row(int n) { }
        };
    }
}
`;
const BUILD = `[ERROR] /w/App.java:[2,22] cannot find symbol
[ERROR]   symbol:   class FeedRowHandler
[ERROR]   location: package org.feed.event
[ERROR] /w/App.java:[5,9] cannot find symbol
[ERROR]   symbol:   class FeedRowHandler
[ERROR]   location: class App
[ERROR] /w/App.java:[6,13] method does not override or implement a method from a supertype
`;

describe("a class that does not exist (Java)", () => {
	const hints = () => compileErrors(BUILD).map((e) => ({ path: e.path, line: e.line, error: e.message, fix: e.detail.symbol ? "No dependency of this build and no file of this project declares a class `FeedRowHandler`. If it is a JDK class, import it; otherwise line 5 needs a type that exists." : "Delete line 6 (`@Override`)." }));
	it("says what the library has in its place, once, with its members", async () => {
		const out = await withLibrary(hints(), compileErrors(BUILD), index, () => APP);
		expect(out[0]!.fix).toContain("There is no class `FeedRowHandler`");
		expect(out[0]!.fix).toContain("The nearest the libraries have is `org.feed.event.FeedItemHandler`");
		expect(out[0]!.fix).toContain("`org.feed.event` has `FeedReader`, `FeedItemHandler`");
		expect(out[0]!.fix).toContain("void startItem(int);");
		expect(out[1]!.fix).toBe("`FeedRowHandler` does not exist: see line 2 for what the libraries have in its place.");
	});
	it("says nothing from an index that is not complete", async () => {
		const before = hints();
		expect(await withLibrary(hints(), compileErrors(BUILD), { ...index, complete: false }, () => APP)).toEqual(before);
	});
	it("an @Override under it only follows from it", () => {
		const out = followsFromMissing(hints(), compileErrors(BUILD), () => APP);
		expect(out[2]!.fix).toMatch(/^This follows from line 5: `FeedRowHandler` does not exist/);
	});
	it("an @Override elsewhere keeps its own hint", () => {
		const other = APP.replace("new FeedRowHandler()", "new Object()");
		expect(followsFromMissing(hints(), compileErrors(BUILD), () => other)[2]!.fix).toBe("Delete line 6 (`@Override`).");
	});
	it("a class inside another counts the words of both", () => {
		expect(nearClasses("FeedItemSink", index)[0]!.fq).toBe("org.feed.event.FeedItemHandler.ItemSink");
	});
	it("ranks by words, not letters", () => {
		expect(nearClasses("FeedStreamReader", index)[0]!.fq).toBe("org.feed.event.FeedReader");
	});
});

describe("fixes rest on types that exist (Java)", () => {
	it("offers neither a variable of an unknown type nor the removal of @Override under one, but the method that makes the type", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "library-fix-"));
		writeFileSync(path.join(dir, "App.java"), `import org.feed.event.*;
public class App {
    void read(String file) {
        FeedMagic magic = null;
        FeedReader r = new FeedReader(file);
        FeedRowHandler h = new FeedRowHandler() {
            @Override
            public void row(int n) { }
        };
    }
}
`);
		try {
			const fixes = await tryFixes(dir, ["App.java"], index.classpath);
			const five = sayFixes(fixes.filter((f) => f.line === 5)) ?? "";
			expect(five).toContain("Source.open(file)");
			expect(five).not.toContain("magic");
			expect(sayFixes(fixes.filter((f) => f.line === 7)) ?? "").not.toContain("Delete line 7");
		} finally { rmSync(dir, { recursive: true, force: true }); }
	}, 60_000);
});

describe("names in a plan", () => {
	it("Java: names a class of the library's kind that no library has, and leaves the project's own alone", async () => {
		const src = ["import org.feed.event.FeedReader;\npublic class ShopReader { }"];
		const out = await plannedNames("Use FeedEventReader to read. Add ShopReaderTest, RowCollector and a FeedReader.", index, src);
		expect(out).toHaveLength(1);
		expect(out[0]).toContain("`FeedEventReader` is in no library of this project. The nearest the libraries have is `org.feed.event.FeedReader`");
		expect(await plannedNames("Use FeedEventReader.", undefined, src)).toEqual([]);
		expect(await plannedNames("Write FeedEventReader in src/main/java/a/FeedEventReader.java.", index, src)).toEqual([]);
	});
	it("Node: a package's missing export, with what it has and how it is declared", async () => {
		put("node/package.json", '{"dependencies":{"sheets":"1.0.0"}}');
		put("node/node_modules/sheets/package.json", '{"name":"sheets","version":"1.2.0","types":"index.d.ts"}');
		put("node/node_modules/sheets/index.d.ts", "export declare function openRowStream(path: string): void;\nexport interface CellValue { text: string }\n");
		const at = path.join(root, "node");
		const out = await nodePlannedNames(at, "Use `sheets.StreamRowReader`, sheets.openRowStream and `import { CellValue } from 'sheets'`. Write it in sheets.ts and { x } from './mine'.");
		expect(out).toHaveLength(1);
		expect(out[0]).toContain("`StreamRowReader` is not in it: `sheets` 1.2.0");
		expect(out[0]).toContain("export declare function openRowStream(path: string): void;");
		expect(await nodeNames(at, { module: "sheets", name: "RowStreamReader" })).toContain("exports `openRowStream`, `CellValue`");
	});
	it("Python: a module's missing name, and nothing about the project's own modules or names that exist", async () => {
		put("py/app.py", "import json\nimport textwrap\n");
		const at = path.join(root, "py");
		const out = await pythonPlannedNames(at, "Use json.load_stream and json.loads, add app.read_rows in app.py, then textwrap.dedent.", ["import json\nimport textwrap\nimport app\n"]);
		expect(out).toHaveLength(1);
		expect(out[0]).toMatch(/^`json` has no `load_stream`\. The names in it: `load`/);
		expect(out[0]).toContain("def load(fp");
		expect(await pythonNames(at, { module: "json", name: "load_stream" })).toContain("def load(fp");
	});
});
