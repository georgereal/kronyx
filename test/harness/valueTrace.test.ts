import { describe, expect, it } from "vitest";
import { javaLiteral, methodProbeCommand, parseProbe, staticSignature } from "../../src/languages/java/rowDrop";
import { lostDecimals } from "../../src/languages/java/wholeNumberDivision";
import { inputsOf, printedAsDouble, printPattern, renderMismatch, renderTrace, rowPrinters, sizeScale, soleOperand, statementAt, traceValue, type MethodCheck } from "../../src/harness/tools/valueMismatch";

// A value trace says where a wrong printed value came from. It names a culprit only when it reached where the value is
// made, or when the harness ran the method on the right value. nemotron adv-v10-plan-r30 T14–T27: "It is made by
// `formatSize(row.filesizeBytes)`", where the walk had stopped on a method that was right, for 14 turns.

const ROW = "[alpha](https://x/alpha),alpha,512 B";
const printf = `        System.out.printf("[%s](%s),%s,%s\\n", name, url, name, out);`;

function file(body: string[]): string[] {
	return ["package x;", "public class P {", ...body, "}"];
}

describe("a trace that stops says so", () => {
	it("a parameter: the value comes from the method's callers", () => {
		const lines = file([
			"    static void show(String name, String url, long size) {",
			"        String out = fmt(size);",
			printf,
			"    }",
			"    static String fmt(long b) {",
			"        return b + \" B\";",
			"    }",
		]);
		const t = traceValue(lines, 5, ROW, "512 B")!;
		expect(t.source).toMatchObject({ method: "fmt", line: 4 });
		expect(t.stopped).toMatchObject({ expr: "size", reason: expect.stringContaining("parameter of `show` (line 3)") });
		const text = renderTrace("P.java", t, "512 B", "512.00 KB");
		expect(text).toContain("The trace stops at `size` (line 4)");
		expect(text).toContain("that alone does not show `fmt` is wrong");
		expect(text).not.toContain("It is made by");
		expect(text).not.toContain("gives the wrong value");
	});

	it("a field set at several lines with no branch to pick", () => {
		const lines = file([
			"    static void show(Row r, String name, String url) {",
			"        String out = fmt(r.size);",
			printf,
			"    }",
			"    static String fmt(long b) { return b + \" B\"; }",
			"    static void a(Row r) {",
			"        r.size = 1;",
			"    }",
			"    static void b(Row r) {",
			"        r.size = 2;",
			"    }",
		]);
		const t = traceValue(lines, 5, ROW, "512 B")!;
		expect(t.stopped?.reason).toMatch(/`size` is set at lines 9, 12, and the trace cannot tell which one/);
	});

	it("a field set by a constructor: followed in, it stops at the constructor's parameter", () => {
		const lines = file([
			"    long size;",
			"    P(long size) {",
			"        this.size = size;",
			"    }",
			"    static void show(P r, String name, String url) {",
			"        String out = fmt(r.size);",
			printf,
			"    }",
			"    static String fmt(long b) {",
			"        return b + \" B\";",
			"    }",
		]);
		const t = traceValue(lines, 9, ROW, "512 B")!;
		expect(t.steps.map((s) => s.line)).toEqual([8, 5]);
		expect(t.stopped?.reason).toMatch(/`size` is a parameter of `P` \(line 4\), so its value comes from the callers of `P`/);
	});

	it("an argument that is itself a call", () => {
		const lines = file([
			"    static void show(String raw, String name, String url) {",
			"        String out = fmt(raw.trim());",
			printf,
			"    }",
			"    static String fmt(String b) {",
			"        return b;",
			"    }",
		]);
		const t = traceValue(lines, 5, ROW, "512 B")!;
		expect(t.stopped?.reason).toBe("its argument `raw.trim()` is not followed further");
	});

	it("an input element (`row[2]`) is where the data enters: the trace is complete", () => {
		const lines = file([
			"    static void show(String[] row, String name, String url) {",
			"        long size = parse(row[2]);",
			"        String out = fmt(size);",
			printf,
			"    }",
			"    static long parse(String s) {",
			"        return 0;",
			"    }",
			"    static String fmt(long b) {",
			"        return b + \" B\";",
			"    }",
		]);
		const t = traceValue(lines, 6, ROW, "512 B")!;
		expect(t.stopped).toBeUndefined();
		expect(t.source).toMatchObject({ method: "parse", declared: 8 });
	});

	it("the search stays inside the enclosing method (an assignment in another method is not this one)", () => {
		const lines = file([
			"    static void other() {",
			"        long size = 7;",
			"    }",
			"    static void show(String name, String url) {",
			"        String out = fmt(size);",
			printf,
			"    }",
			"    static String fmt(long b) {",
			"        return b + \" B\";",
			"    }",
		]);
		const t = traceValue(lines, 8, ROW, "512 B")!;
		expect(t.steps.map((s) => s.line)).toEqual([7]);
		expect(t.stopped?.reason).toMatch(/`size` is not assigned in `show` above line 7/);
	});
});

describe("a method the harness ran on the right value", () => {
	// r30's shape: the .xlsx branch passed `rest.substring(commaIdx + 1)`, which kept `alpha,512.00 KB`, into a
	// formatSizeToBytes that was right.
	const R30 = file([
		"    static void show(Row row, String name, String url) {",
		"        String out = formatSize(row.filesizeBytes);",
		printf,
		"    }",
		"    static void readXlsx(String rest, Row row) {",
		"        // ExcelReader output",
		"        int commaIdx = rest.indexOf(',');",
		"        String filesizePart = rest.substring(commaIdx + 1);",
		"        row.filesizeBytes = formatSizeToBytes(filesizePart);",
		"    }",
		"    static void readCsv(String[] f, Row row) {",
		"        row.filesizeBytes = Long.parseLong(f[2]);",
		"    }",
		"    static long formatSizeToBytes(String s) {",
		"        return 0;",
		"    }",
		"    static String formatSize(long b) {",
		"        return b + \" B\";",
		"    }",
	]);

	it("a right method is cleared, and the wrong value is what reaches it", () => {
		const t = traceValue(R30, 5, ROW, "512 B", /ExcelReader|\.xlsx/i)!;
		expect(t.source).toMatchObject({ method: "formatSizeToBytes", line: 11, declared: 16 });
		const check: MethodCheck = { method: "formatSizeToBytes", input: '"512.00 KB"', returned: "524288", expected: "524288", right: true };
		const later: MethodCheck = { method: "formatSize", input: "524288L", returned: "512.00 KB", expected: "512.00 KB", right: true };
		const text = renderTrace("src/P.java", t, "512 B", "512.00 KB", undefined, [], [later, check]);
		expect(text).toContain("`formatSizeToBytes(\"512.00 KB\")` returned `524288`, the right value");
		expect(text).toContain("the wrong value is what reaches `formatSizeToBytes`: `filesizePart` on line 11.");
		expect(text).toContain("Do not change `formatSize` and `formatSizeToBytes`.");
		// The method after it not measured: it is not cleared by the parser being right (nemotron adv-focus-r31).
		const half = renderTrace("src/P.java", t, "512 B", "512.00 KB", undefined, [], [check]);
		expect(half).toContain("Not measured: `formatSize` (declared at P.java line 19");
		expect(half).not.toContain("the wrong value is what reaches");
		expect(text).toContain("line 10 `String filesizePart = rest.substring(commaIdx + 1);`");
	});

	it("a wrong method is named, measured", () => {
		const t = traceValue(R30, 5, ROW, "512 B", /ExcelReader|\.xlsx/i)!;
		const check: MethodCheck = { method: "formatSizeToBytes", input: '"512.00 KB"', returned: "512", expected: "524288", right: false };
		const text = renderTrace("src/P.java", t, "512 B", "512.00 KB", undefined, [], [check]);
		expect(text).toContain("returned `512` where `524288` belongs: `formatSizeToBytes` (declared at P.java line 16) gives the wrong value. Fix that method.");
	});

	it("the formatter is named when the parser before it is right (nemotron adv-focus-r31)", () => {
		const t = traceValue(R30, 5, ROW, "512 B", /ExcelReader|\.xlsx/i)!;
		const text = renderTrace("src/P.java", t, "1.00 MB", "1.50 MB", { value: "1.5 MB", where: "book.xlsx row 3" }, [], [
			{ method: "formatSize", input: "1572864L", returned: "1.00 MB", expected: "1.50 MB", right: false, why: "Line 20 divides a whole number." },
			{ method: "formatSizeToBytes", input: '"1.5 MB"', returned: "1572864", expected: "1572864", right: true },
		]);
		expect(text).toContain("`formatSize` (declared at P.java line 19) gives the wrong value. Fix that method. Line 20 divides a whole number.");
		expect(text).toContain("returned `1572864`, which is right: leave that method as it is.");
		expect(text).not.toContain("what reaches");
	});

	it("a check of a method the value did not pass does not decide this trace", () => {
		const t = traceValue(R30, 5, ROW, "512 B", /ExcelReader|\.xlsx/i)!;
		const check: MethodCheck = { method: "other", input: "524288L", returned: "512.00 KB", expected: "512.00 KB", right: true };
		const text = renderTrace("src/P.java", t, "512 B", "512.00 KB", undefined, [], [check]);
		expect(text).not.toContain("The harness called");
	});

	it("without prefer the field's two sites stop the trace, and nothing is blamed", () => {
		const t = traceValue(R30, 5, ROW, "512 B")!;
		expect(t.stopped?.reason).toMatch(/set at lines 11, 14/);
		expect(renderTrace("src/P.java", t, "512 B", "512.00 KB")).not.toMatch(/It is made by|gives the wrong value/);
	});
});

describe("why a formatter loses its decimals", () => {
	const src = (type: string, div: string) => ["class P {", "    static String fmt(long bytes) {", `        ${type} size = bytes;`, "        int u = 0;", `        while (size >= 1024) { ${div} u++; }`, '        return String.format("%.2f %s", (double) size, UNITS[u]);', "    }", "}"];
	it("a whole number divided by a whole number, when the answer is the right one without its decimals", () => {
		expect(lostDecimals(src("long", "size /= 1024;"), 2, "1.00 MB", "1.50 MB")).toContain("divides a whole number (`size` is a `long`)");
		expect(lostDecimals(src("long", "size = size / 1024;"), 2, "1.00 MB", "1.50 MB")).toContain("Line 5");
	});
	it("silent for a decimal division, another unit, or another wrong number", () => {
		expect(lostDecimals(src("double", "size /= 1024;"), 2, "1.00 MB", "1.50 MB")).toBeUndefined();
		expect(lostDecimals(src("long", "size /= 1024;"), 2, "1.00 KB", "1.50 MB")).toBeUndefined();
		expect(lostDecimals(src("long", "size /= 1024;"), 2, "3.00 MB", "1.50 MB")).toBeUndefined();
	});
});

describe("method probe helpers", () => {
	const lines = [
		"    static long parseSize(String raw) {",
		"    private static String formatSize(final double bytes) throws IOException {",
		"    static long twoArgs(String a, int b) {",
		"    long instance(String a) {",
	];

	it("reads one-parameter static signatures only", () => {
		expect(staticSignature(lines, 1)).toEqual({ returns: "long", param: "String" });
		expect(staticSignature(lines, 2)).toEqual({ returns: "String", param: "double" });
		expect(staticSignature(lines, 3)).toBeUndefined();
		expect(staticSignature(lines, 4)).toBeUndefined();
	});

	it("writes Java literals for the parameter type", () => {
		expect(javaLiteral("String", 'a "b" \\c')).toBe('"a \\"b\\" \\\\c"');
		expect(javaLiteral("String", 5)).toBeUndefined();
		expect(javaLiteral("long", 524288)).toBe("524288L");
		expect(javaLiteral("double", "1.5")).toMatch(/^1\.5d?$/);
		expect(javaLiteral("long", "x")).toBeUndefined();
	});

	it("builds a reflective call on the check's classpath", () => {
		const cmd = methodProbeCommand("x.P", "parseSize", "String", ['"512KB"'], '"target/classes:$(cat target/cp.txt)"')!;
		expect(cmd).toContain("target/classes");
		expect(cmd).toContain("parseSize");
		expect(cmd).toContain("String.class");
		expect(methodProbeCommand("x.P", "m", "Row", ["r"], "cp")).toBeUndefined();
	});

	it("reads a thrown exception as the answer", () => {
		const [a] = parseProbe("KRONYX_PROBE 0 threw java.lang.NumberFormatException: For input string: \"alpha\"\n", 1);
		expect(a).toMatch(/^threw /);
	});
});

describe("print statements read as the row they print", () => {
	it("printf continued on the next line, String.format inside println, and concatenation", () => {
		const lines = [
			`        System.out.printf("[%s](%s),%s,%.2f %s\\n", row.reponame, row.githuburl, row.reponame,`,
			`                (double) row.filesizeBytes / 1024.0, "KB");  // simplified`,
		];
		expect(statementAt(lines, 1)).toContain(`"KB");`);
		const p = printPattern(statementAt(lines, 1))!;
		expect(p.args).toEqual(["row.reponame", "row.githuburl", "row.reponame", "(double) row.filesizeBytes / 1024.0", '"KB"']);
		expect(p.pattern.test("[alpha](u),alpha,0.50 KB")).toBe(true);
		const f = printPattern(`System.out.println(String.format("%s,%d", name, size));`)!;
		expect(f.args).toEqual(["name", "size"]);
		const c = printPattern(`System.out.println(row.githuburl + "," + row.reponame + "," + row.filesizeBytes);`)!;
		expect(c.args).toEqual(["row.githuburl", "row.reponame", "row.filesizeBytes"]);
		expect(c.pattern.exec("https://x,alpha,524288.0")?.slice(1)).toEqual(["https://x", "alpha", "524288.0"]);
		expect(printPattern(`log.info("x" + y);`)).toBeUndefined();
	});

	it("a size printed through `%.2f %s` is traced through its number, and arithmetic through its one variable", () => {
		const lines = file([
			"    static void show(Row row) {",
			"        row.filesizeBytes = parse(row.raw);",
			`        System.out.printf("[%s](%s),%s,%.2f %s\\n", row.reponame, row.githuburl, row.reponame,`,
			`                (double) row.filesizeBytes / 1024.0, "KB");`,
			"    }",
			"    static long parse(String s) {",
			"        return 0;",
			"    }",
		]);
		const t = traceValue(lines, 5, "[alpha](u),alpha,0.50 KB", "0.50 KB")!;
		expect(t.steps.map((s) => s.line)).toEqual([4]);
		expect(t.source).toMatchObject({ method: "parse", declared: 8 });
		expect(soleOperand("(double) row.filesizeBytes / 1024.0")).toBe("row.filesizeBytes");
		expect(soleOperand("a + b")).toBeUndefined();
		expect(soleOperand("Math.round(x)")).toBeUndefined();
	});

	it("a loose concatenation printer counts only where no literal names the row's shape", () => {
		const own = { path: "T.java", own: true, lines: [
			`        System.out.println(row.githuburl + "," + row.reponame + "," + row.filesizeBytes);`,
			`        System.out.printf("[%s](%s),%s,%s\\n", a, b, a, c);`,
		] };
		expect(rowPrinters("[alpha](u),alpha,512 B", [own]).map((p) => p.line)).toEqual([2]);
		expect(rowPrinters("https://x,alpha,524288", [own]).map((p) => p.line)).toEqual([1]);
	});

	it("a whole number printed as a double is named as the right value in the wrong form (r27)", () => {
		expect(printedAsDouble("2.147483648E9", "2147483648")).toBe(true);
		expect(printedAsDouble("524288.0", "524288")).toBe(true);
		expect(printedAsDouble("524287.0", "524288")).toBe(false);
		expect(printedAsDouble("1.50 MB", "1572864")).toBe(false);
		const text = renderMismatch({ want: "https://x,g,2147483648", got: "https://x,g,2.147483648E9", diffs: [{ got: "2.147483648E9", want: "2147483648" }] }, [], [{ file: "T.java", line: 120, text: "System.out.println(...)", own: true }]);
		expect(text).toContain("the same number printed as a Java double: the value is right; print it as a whole number");
		expect(text).toContain("that line picks the form");
	});

	it("a method fed by a further step is not singled out without a measurement (r30)", () => {
		const t = traceValue(file([
			"    static void show(String rest, String name, String url) {",
			"        String part = rest.substring(rest.indexOf(',') + 1);",
			"        String out = fmt(part);",
			printf,
			"    }",
			"    static String fmt(String s) {",
			"        return s;",
			"    }",
		]), 6, ROW, "512 B")!;
		const text = renderTrace("P.java", t, "512 B", "512.00 KB");
		expect(text).toContain("Either `fmt` (declared at P.java line 8) or what line 4 passes it gives the wrong value");
		expect(text).not.toContain("It is made by");
	});
});

describe("what several wrong sizes have in common", () => {
	const want = ["a,512.00 KB", "b,1.50 MB", "c,2.00 GB", "d,1.00 KB"];
	it("one factor for all of them", () => {
		expect(sizeScale(want, ["a,0.50 KB", "b,1.50 KB", "c,2.00 MB"])).toBe(" All 3 of these sizes are 1,024 times too small: one conversion is missing or done twice, for every row.");
		expect(sizeScale(want, ["a,512.00 MB", "b,1.50 GB"])).toContain("All 2 of these sizes are 1,024 times too large");
	});
	it("a number in one unit beside a unit that varies (nemotron adv-focus-r25)", () => {
		expect(sizeScale(want, ["a,0.50 B", "b,1.50 KB", "c,2048.00 MB", "d,0.00 B"])).toContain("In all 3 of these rows the number is the size in MB, while the unit printed after it says B, KB, MB");
	});
	it("says nothing from one row, from rows with nothing in common, or from the same size in another unit", () => {
		expect(sizeScale(want, ["a,0.50 KB"])).toBe("");
		expect(sizeScale(want, ["a,3.00 KB", "b,9.00 GB"])).toBe("");
		expect(sizeScale(want, ["a,0.50 MB", "b,1536.00 KB"])).toBe("");
		expect(sizeScale(want, ["x,0.50 KB", "y,1.50 KB"])).toBe("");
	});
});

describe("a value is followed to the caller that passes it (nemotron adv-focus-r27 T30-T36)", () => {
	const rows = (kind: string, call: string[]) => file([
		"    static void show(List<Row> rows) {",
		"        for (Row row : rows) {",
		`            System.out.printf("[%s](%s),%s,%s\\n", row.name, row.url, row.name, row.size);`,
		"        }",
		"    }",
		...call,
		"    static String parseSize(String s) { return s; }",
		...(kind === "record" ? ["    record Row(String name, String url, String size) { }"] : [
			"    static class Row {", "        final String name; final String url; final String size;",
			"        Row(String name, String url, String size) {", "            this.name = name;", "            this.url = url;", "            this.size = size;", "        }", "    }"]),
	]);
	const csv = ["    static void parseCSV(String line, List<Row> rows) {", "        String[] parts = line.split(\",\");", "        String text = parts[2].trim();", "        rows.add(new Row(parts[1], parts[0],", "            parseSize(text)));", "    }"];
	const excel = ["    static void parseExcel(Matcher m, List<Row> rows) {", "        rows.add(new Row(m.group(1), m.group(2), m.group(3)));", "    }"];
	it("through a constructor or a record, to the method that made it", () => {
		for (const kind of ["class", "record"]) {
			const t = traceValue(rows(kind, csv), 5, ROW, "512 B")!;
			expect(t.source).toMatchObject({ method: "parseSize", call: "parseSize(text)", line: 11 });
			expect(t.stopped).toBeUndefined();
			expect(t.steps.at(-1)).toMatchObject({ line: 10 });
		}
	});
	it("with two callers, the one that reads the failing kind of input; none when nothing tells them apart", () => {
		const lines = rows("class", [...csv, ...excel]);
		expect(traceValue(lines, 5, ROW, "512 B", /\.csv\b/i)?.source?.method).toBe("parseSize");
		expect(traceValue(lines, 5, ROW, "512 B", /\.xlsx|Excel/i)?.steps.at(-1)?.text).toContain("m.group(3)");
		expect(traceValue(lines, 5, ROW, "512 B")?.stopped?.reason).toMatch(/parameter of `Row`/);
	});
});

it("a run's inputs are read whatever package its program is in", () => {
	expect(inputsOf("mvn -q compile && java -cp target/classes org.acme.Report a.csv --top=1 b.csv")).toEqual(["a.csv", "b.csv"]);
	expect(inputsOf("java -cp target/classes Report book.xlsx")).toEqual(["book.xlsx"]);
	expect(inputsOf('java -cp "target/classes:$(cat target/cp.txt)" com.x.Report repos.csv')).toEqual(["repos.csv"]);
	expect(inputsOf("java -jar app.jar in.csv")).toEqual(["in.csv"]);
	expect(inputsOf("java -cp target/classes org.acme.Report", "default.xlsx")).toEqual(["default.xlsx"]);
});
