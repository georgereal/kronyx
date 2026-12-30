import { describe, expect, it } from "vitest";
import { normalizeOutput } from "../../src/context/ingest/normalizeOutput";
import { compileFixHints, renderCompileHints } from "../../src/languages/java/compileHints";
import { certainEdit } from "../../src/harness/tools/certainEdit";
import { nearJdkClass } from "../../src/languages/java/jdkImports";

// Rules written from the hint corpus (eval/hint-corpus): the errors with an approved fix that got no hint, 2026-12-24.
const P = "src/main/java/x/";
const mvn = (file: string, line: number, col: number, msg: string, ...detail: string[]) =>
	[`[ERROR] /tmp/ws/${P}${file}:[${line},${col}] ${msg}`, ...detail.map((d) => `[ERROR]   ${d}`)].join("\n");
const hintsOf = (output: string, files: Record<string, string>, library?: Record<string, string[]>, complete = true) =>
	compileFixHints(output, (p) => files[p.split("/").pop()!], 10, Object.keys(files).map((f) => P + f), library ? { bySimple: new Map(Object.entries(library)), complete } : undefined);

describe("hint corpus rules", () => {
	it("rejects inaccessible and contradicted nested types across the diagnostic batch (Solar r18 T43–46)", () => {
		const missing = mvn("Main.java", 3, 5, "cannot find symbol", "symbol:   class Row", "location: class x.Main");
		const poi = "org.apache.poi.ss.usermodel.Row";
		const files = {
			"Main.java": "package x;\nclass Main { void f(Sheet sheet) {\n    Row headerRow = sheet.createRow(0);\n    Report.Row data = sheet.createRow(1);\n} }",
			"Report.java": "package x; class Report { private static class Row {} }",
		};
		const advice = (extra = "", lib?: Record<string, string[]>) => hintsOf(missing + extra, files, lib).find(h => h.line === 3)?.fix ?? "";
		expect(advice()).not.toContain("Report.Row");
		files["Report.java"] = "package x; class Report { static class Row {} }";
		expect(advice()).not.toContain("Report.Row");
		const conflict = "\n" + mvn("Main.java", 4, 24, "incompatible types: " + poi + " cannot be converted to x.Report.Row");
		expect(advice(conflict, { Row: [poi] })).toContain(poi);
		expect(advice(conflict, { Row: [poi, "other.Row"] })).not.toContain("add `import");
		files["Main.java"] = files["Main.java"].replace("sheet.createRow(0)", "Report.read()");
		files["Report.java"] = "package x; class Report { static class Row {} static Row read() { return null; } }";
		expect(advice()).toContain("Report.Row");
		expect(advice(conflict)).not.toContain("Report.Row");
		files["Report.java"] = files["Report.java"].replace("static Row read", "static String read");
		expect(advice()).not.toContain("Report.Row");
	});

	it("a type nested in another workspace class is qualified with the owner the line names", () => {
		const files = {
			"Main.java": ["package x;", "class Main {", "  void f() {", "    Merged merged = RepoPipeline.read(inputs);", "  }", "}"].join("\n"),
			"RepoPipeline.java": ["package x;", "class RepoPipeline {", "  record Merged(int n) {}", "  static Merged read(Object o) { return null; }", "}"].join("\n"),
			"Repo.java": ["package x;", "class Repo {", "  record Merged(int n) {}", "}"].join("\n"),
		};
		const [h] = hintsOf(mvn("Main.java", 4, 5, "cannot find symbol", "symbol:   class Merged", "location: class x.Main"), files);
		expect(h!.fix).toContain("line 4 becomes `RepoPipeline.Merged merged = RepoPipeline.read(inputs);`");
	});

	it("gives no owner when the line names a class whose source is not at hand", () => {
		const files = {
			"Main.java": ["package x;", "class Main {", "  void f() {", "    Merged merged = RepoPipeline.read(inputs);", "  }", "}"].join("\n"),
			"Repo.java": ["package x;", "class Repo {", "  record Merged(int n) {}", "}"].join("\n"),
		};
		const hints = hintsOf(mvn("Main.java", 4, 5, "cannot find symbol", "symbol:   class Merged", "location: class x.Main"), files);
		expect(hints.map((h) => h.fix).join()).not.toContain("Repo.Merged");
	});

	it("`W.Type` where W has no such nested type names the class that has it", () => {
		const files = {
			"Main.java": ["package x;", "class Main {", "  void f() {", "    List<ExcelReader.Row> parsed = r.read();", "  }", "}"].join("\n"),
			"ExcelReader.java": ["package x;", "class ExcelReader {", "}"].join("\n"),
			"CsvReader.java": ["package x;", "class CsvReader {", "  static class Row {}", "}"].join("\n"),
		};
		const [h] = hintsOf(mvn("Main.java", 4, 22, "cannot find symbol", "symbol:   class Row", "location: class x.ExcelReader"), files);
		expect(h!.fix).toContain("`ExcelReader` has no nested type `Row`; `CsvReader` declares it");
		expect(h!.fix).toContain("becomes `List<CsvReader.Row> parsed = r.read();`");
	});

	it("a static method called on the wrong workspace class names the class declaring it", () => {
		const files = {
			"Main.java": ["package x;", "class Main {", "  void f(long t) {", '    System.out.println("" + ExcelReader.formatBytes(t));', "  }", "}"].join("\n"),
			"ExcelReader.java": ["package x;", "class ExcelReader {", "}"].join("\n"),
			"Config.java": ["package x;", "class Config {", "  static String formatBytes(long b) { return \"\"; }", "}"].join("\n"),
		};
		const [h] = hintsOf(mvn("Main.java", 4, 41, "cannot find symbol", "symbol:   method formatBytes(long)", "location: class x.ExcelReader"), files);
		expect(h!.fix).toContain('becomes `System.out.println("" + Config.formatBytes(t));`');
	});

	it("a method missing in a nested class gets its declaration; one another class of the file has is called there (adv-focus-r25)", () => {
		const file = (extra = "") => ["package x;", "class Main {", "  static class Rows {", "    void add(String s) {", "      double n = parseSize(s);", "    }", "  }", "  static class Sizes {", `    ${extra}`, "  }", "}"].join("\n");
		const err = mvn("Main.java", 5, 18, "cannot find symbol", "symbol:   method parseSize(java.lang.String)", "location: class x.Main.Rows");
		const [missing] = hintsOf(err, { "Main.java": file() });
		expect(missing!.fix).toContain("This file declares no method `parseSize`: declare it as `private static double parseSize(String value) { … }`");
		expect(missing!.fix).toContain("at line 11");
		const [elsewhere] = hintsOf(err, { "Main.java": file("static double parseSize(String s) { return 0; }") });
		expect(elsewhere!.fix).toContain("is declared in class `Sizes` (line 9)");
		expect(elsewhere!.fix).toContain("call it as `Sizes.parseSize(…)`. Do not declare a copy.");
	});

	it("a list method on an array becomes indexing and .length", () => {
		const text = ["package x;", "class Main {", "  void f(String[] fields, int i) {", "    String a = fields.get(i);", "    int n = fields.size();", "  }", "}"].join("\n");
		const hints = hintsOf(
			[mvn("Main.java", 4, 22, "cannot find symbol", "symbol:   method get(int)", "location: variable fields of type java.lang.String[]"), mvn("Main.java", 5, 19, "cannot find symbol", "symbol:   method size()")].join("\n"),
			{ "Main.java": text },
		);
		expect(hints[0]!.fix).toContain("becomes `String a = fields[i];`");
		expect(hints[1]!.fix).toContain("becomes `int n = fields.length;`");
	});

	it("an unused import of a class that does not exist is deleted; one in another package is corrected", () => {
		const text = ["package x;", "import org.apache.poi.ss.formula.eval.TextEval;", "import org.apache.poi.xssf.usermodel.SXSSFWorkbook;", "class Main {", "  SXSSFWorkbook w;", "}"].join("\n");
		const lib = { SXSSFWorkbook: ["org.apache.poi.xssf.streaming.SXSSFWorkbook"] };
		const hints = hintsOf(
			[mvn("Main.java", 2, 39, "cannot find symbol", "symbol:   class TextEval", "location: package org.apache.poi.ss.formula.eval"), mvn("Main.java", 3, 38, "cannot find symbol", "symbol:   class SXSSFWorkbook", "location: package org.apache.poi.xssf.usermodel")].join("\n"),
			{ "Main.java": text },
			lib,
		);
		expect(hints[0]!.fix).toContain("nothing in this file uses it: delete line 2");
		expect(hints[0]!.fix).toContain("no dependency has a class of that name");
		expect(hints[1]!.fix).toContain("line 3 becomes `import org.apache.poi.xssf.streaming.SXSSFWorkbook;`");
	});

	it("never claims a class is in no dependency from a partial index", () => {
		const text = ["package x;", "import org.apache.poi.ss.formula.eval.TextEval;", "class Main {}"].join("\n");
		const [h] = hintsOf(mvn("Main.java", 2, 39, "cannot find symbol", "symbol:   class TextEval", "location: package org.apache.poi.ss.formula.eval"), { "Main.java": text }, {}, false);
		expect(h!.fix).not.toContain("no dependency has");
	});

	it("an unimported library class gets its import", () => {
		const text = ["package x;", "class Main {", "  void f(Row row) {", "    Cell c = row.getCell(0);", "  }", "}"].join("\n");
		const [h] = hintsOf(mvn("Main.java", 4, 5, "cannot find symbol", "symbol:   class Cell", "location: class x.Main"), { "Main.java": text }, { Cell: ["org.apache.poi.ss.usermodel.Cell"] });
		expect(h!.fix).toContain("add `import org.apache.poi.ss.usermodel.Cell;`");
	});

	it("a library class is never offered a near JDK name (POI's Sheet is not java.util.Set)", () => {
		expect(nearJdkClass("Sheet")).toBeUndefined();
		expect(nearJdkClass("Match")).toBe("java.util.regex.Matcher");
		const text = ["package x;", "class Main {", "  void f() {", "    Sheet sheet = wb.getSheetAt(0);", "  }", "}"].join("\n");
		const hints = hintsOf(mvn("Main.java", 4, 5, "cannot find symbol", "symbol:   class Sheet", "location: class x.Main"), { "Main.java": text }, { Sheet: ["org.apache.poi.ss.usermodel.Sheet"] });
		expect(hints[0]!.fix).not.toContain("java.util.Set");
		expect(hints[0]!.fix).toContain("import org.apache.poi.ss.usermodel.Sheet;");
	});

	it("a standard class in the wrong package, and two errors on one line, give one whole corrected line", () => {
		const files = {
			"T.java": ["package x;", "class T {", "  static List<ReportRow> readAll(ExcelReader r, java.io.StringBuilder err) { return null; }", "}"].join("\n"),
			"ExcelReader.java": ["package x;", "class ExcelReader {", "  record ReportRow(String n) {}", "}"].join("\n"),
		};
		const hints = hintsOf(
			[mvn("T.java", 3, 15, "cannot find symbol", "symbol:   class ReportRow", "location: class x.T"), mvn("T.java", 3, 56, "cannot find symbol", "symbol:   class StringBuilder", "location: package java.io")].join("\n"),
			files,
		);
		const whole = "becomes `static List<ExcelReader.ReportRow> readAll(ExcelReader r, StringBuilder err) { return null; }`";
		expect(hints).toHaveLength(2);
		for (const h of hints) expect(h.fix).toContain(whole);
	});

	it("a catch for an exception nothing throws names the clause's lines", () => {
		const text = ["package x;", "class T {", "  void f() {", "    try {", "      int a = 1;", "    } catch (java.io.IOException e) {", "      System.err.println(e);", "    }", "  }", "}"].join("\n");
		const [h] = hintsOf(mvn("T.java", 6, 7, "exception java.io.IOException is never thrown in body of corresponding try statement"), { "T.java": text });
		expect(h!.fix).toContain("Delete the catch clause (lines 6-8");
	});

	it("misremembered standard members get the corrected line", () => {
		const text = ["package x;", "class T {", "  void f() {", "    rows.sort(Comparator.comparing((Row r) -> r.name).ignoringCase());", "    String extension = Paths.get(filePath).getExtension();", "  }", "}"].join("\n");
		const hints = hintsOf(
			[
				mvn("T.java", 4, 55, "cannot find symbol", "symbol:   method ignoringCase()", "location: interface java.util.Comparator<x.Row>"),
				mvn("T.java", 5, 43, "cannot find symbol", "symbol:   method getExtension()", "location: interface java.nio.file.Path"),
			].join("\n"),
			{ "T.java": text },
		);
		expect(hints[0]!.fix).toContain("becomes `rows.sort(Comparator.comparing((Row r) -> r.name, String.CASE_INSENSITIVE_ORDER));`");
		expect(hints[1]!.fix).toContain("becomes `String extension = filePath.substring(filePath.lastIndexOf('.') + 1);`");
	});

	it("a package no dependency provides, on an import line, says what uses it", () => {
		const text = ["package x;", "import com.opencsv.CSVReader;", "class T {", "  CSVReader r;", "}"].join("\n");
		const [h] = hintsOf(mvn("T.java", 2, 19, "package com.opencsv does not exist"), { "T.java": text });
		expect(h!.fix).toContain("No dependency of this build provides `com.opencsv`. Delete line 2, and write the code using `CSVReader` (line 4)");
	});

	it("one missing import used on several lines is one hint naming every line", () => {
		const text = ["package x;", "class T {", "  java.util.List<String> a = new ArrayList<>();", "  java.util.List<String> b = new ArrayList<>();", "}"].join("\n");
		const hints = hintsOf([mvn("T.java", 3, 34, "cannot find symbol", "symbol:   class ArrayList", "location: class x.T"), mvn("T.java", 4, 34, "cannot find symbol", "symbol:   class ArrayList", "location: class x.T")].join("\n"), { "T.java": text });
		expect(hints).toHaveLength(1);
		expect(hints[0]!.also).toEqual([4]);
		expect(renderCompileHints(hints)).toContain("T.java line 3 (and lines 4):");
	});

	it("a bare `cannot find symbol` reads its name from the column; the normalizer keeps javac's symbol lines", () => {
		const text = ["package x;", "class T {", "  java.util.List<String> a = new ArrayList<>();", "}"].join("\n");
		const [h] = hintsOf(`[ERROR] /tmp/ws/${P}T.java:[3,34] cannot find symbol`, { "T.java": text });
		expect(h!.fix).toContain("import java.util.ArrayList;");
		const out = Array.from({ length: 6 }, (_, i) => `[ERROR] /tmp/A.java:[${i + 1},5] cannot find symbol\n[ERROR]   symbol:   class List\n[ERROR]   location: class x.A`).join("\n");
		expect(normalizeOutput(out, { frequentLines: true }).text.match(/symbol: {3}class List/g)).toHaveLength(6);
	});
});

describe("a missing brace cascades into parse errors", () => {
	it("the parse errors after a missing `}` point back to it instead of each asking for a rewrite", () => {
		const text = [
			"package x;",
			"class T {",
			"  void a(String s) {",
			"    int n = 1;",
			"  void b(String s) {", // the `}` closing a is missing: b is declared inside a
			"    n = 2;",
			"    if (n > 1 && s.length() > 0 {",
			"      n = 3;",
			"    }",
			"  }",
			"}",
		].join("\n");
		const output = [
			`[ERROR] /tmp/ws/${P}T.java:[5,3] illegal start of expression`,
			`[ERROR] /tmp/ws/${P}T.java:[7,30] ')' expected`,
			`[ERROR] /tmp/ws/${P}T.java:[7,31] not a statement`,
		].join("\n");
		const hints = hintsOf(output, { "T.java": text });
		const parseHints = hints.filter((h) => /parse|rewrite the line|stopped/.test(h.fix));
		expect(hints.length).toBeGreaterThan(0);
		// Every cascade after the first names the first.
		for (const h of hints.slice(1)) expect(h.fix.startsWith("This follows from line 5") || !/rewrite the line/.test(h.fix)).toBe(true);
		expect(parseHints.length).toBeLessThanOrEqual(2);
	});
});

describe("a class with no order of its own (nemotron adv-focus-r27 T5-T29)", () => {
	const file = (line: string, label = "NONE {") => ["package x;", "import java.util.*;", "class T {", "  enum Kind {", `    ${label}`, "      Comparator<Row> get() {", `        ${line}`, "      }", "    };", "    abstract Comparator<Row> get();", "  }", "  static class Row {", "    final String name;", "    Row(String name) { this.name = name; }", "  }", "}"].join("\n");
	const forms: Array<[string, string, string[]]> = [
		["return Comparator.naturalOrder();", "incompatible types: inference variable T has incompatible bounds", ["equality constraints: x.T.Row", "lower bounds: java.lang.Comparable<? super T>"]],
		["return Comparator.naturalOrder(); // won't really be used", "incompatible types: inference variable T has incompatible bounds", ["equality constraints: x.T.Row", "lower bounds: java.lang.Comparable<? super T>"]],
		["return Comparator.<Row>naturalOrder();", "method naturalOrder in interface java.util.Comparator<T> cannot be applied to given types;", ["reason: explicit type argument x.T.Row does not conform to declared bound(s) java.lang.Comparable<? super x.T.Row>"]],
		["return Comparator.super.naturalOrder();", "not an enclosing class: java.util.Comparator", []],
		["return (Comparator<Row>) Comparator.naturalOrder();", "incompatible types: java.util.Comparator<T> cannot be converted to java.util.Comparator<x.T.Row>", []],
	];
	it("every spelling gets the same line, which the harness can make itself", () => {
		for (const [line, msg, detail] of forms) {
			const [h] = hintsOf(mvn("T.java", 7, 20, msg, ...detail), { "T.java": file(line) });
			expect(h!.fix).toContain("`Row` has no order of its own");
			expect(certainEdit(h!.fix)).toEqual({ start: 7, end: 7, text: "return (left, right) -> 0;" });
		}
	});
	it("where the code does not say the rows keep their order, both choices and no line to apply", () => {
		const [h] = hintsOf(mvn("T.java", 7, 20, forms[0]![1], ...forms[0]![2]), { "T.java": file(forms[0]![0], "BY_NAME {") });
		expect(h!.fix).toContain("Comparator.comparing((Row r) -> r.name)");
		expect(certainEdit(h!.fix)).toBeUndefined();
	});
	it("a class that has an order, or is not the project's, gets nothing from this rule", () => {
		const [h] = hintsOf(mvn("T.java", 7, 20, "incompatible types: inference variable T has incompatible bounds", "equality constraints: java.lang.Object"), { "T.java": file("return Comparator.naturalOrder();").replaceAll("<Row>", "<Object>") });
		expect(h?.fix ?? "").not.toContain("no order of its own");
	});
});

describe("a variable main cannot see (nemotron adv-focus-r27 T43)", () => {
	const src = (own: string) => ["package x;", "class T {", "  public static void main(String[] args) {", `    ${own}`, "    parse(args[0], new int[1]);", "    System.out.println(dropped);", "  }", "  static void parse(String path, int[] dropped) {", "    dropped[0]++;", "  }", "}"].join("\n");
	const hint = (own: string) => hintsOf(mvn("T.java", 6, 24, "cannot find symbol", "symbol:   variable dropped", "location: class x.T"), { "T.java": src(own) })[0]!.fix;
	it("names main's own variable of that name, and never a new parameter of main", () => {
		expect(hint("int[] droppedArray = new int[1];")).toContain("`main` has `int[] droppedArray` (line 4): use that on line 6 (its number is `droppedArray[0]`)");
		expect(hint("int n = 1;")).toContain("Declare `dropped` in `main` before line 6");
		for (const own of ["int[] droppedArray = new int[1];", "int n = 1;"]) expect(hint(own)).not.toMatch(/add a parameter/);
	});
});
