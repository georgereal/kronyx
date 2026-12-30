/** The method a plan shares between its tasks: read from its words, and looked for in the code. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ignoredArguments } from "../../src/languages/java/program";
import { sharedState, signatureIn } from "../../src/languages/java/sharedMethod";
import { parsePlanText, planTextRequest } from "../../src/harness/planning/planText";

it("reports unused input only at an unambiguous entry point", () => {
	const main = (code: string) => `class Main { public static void main(String[] args) { ${code} } }`;
	expect(ignoredArguments(main('System.out.println("args");'))).toBe("args");
	expect(ignoredArguments(main("Helper.run(args);"))).toBeUndefined();
	expect(ignoredArguments(main('Class.forName("Other");'))).toBeUndefined();
	expect(ignoredArguments("class Other {}")).toBeUndefined();
});

describe("a signature in the plan's words", () => {
	it("is found with its types, and without its class", () => {
		expect(signatureIn("`List<Row> readRows(String path)` in Reports, made by task 1.")).toEqual({ text: "List<Row> readRows(String path)", returns: "List<Row>", name: "readRows" });
		expect(signatureIn("public static java.util.Map<String, List<Row>> load(final Path p, Map<String, Integer> sizes)")).toMatchObject({ name: "load", returns: "java.util.Map<String, List<Row>>" });
		expect(signatureIn("made by task 1: Row[] rows()")).toMatchObject({ name: "rows", returns: "Row[]" });
	});
	it("is not made up from prose, from the plans recorded so far", () => {
		for (const s of [
			"Row model with githuburl, reponame, raw bytes, printed size. Merged list of rows passed from main to sort/top/dedup logic.",
			"a Repo(url, reponame, byteSize) list plus a byteSize unit converter (B/KB/MB/GB)",
			"List<RowRecord> (githuburl, reponame, filesizeInBytes, humanReadable) printed by new multi-file report tool",
			"Row objects (githuburl, reponame, filesizeBytes), dedupe set of githuburls",
			"a record `Repo(String githuburl, String reponame, double bytes)` plus a loader",
			"void printRows(List<Row> rows)",
			"New main() method in ThreadEstimator that returns nothing but orchestrates reading CSV",
			"New parse() function",
		]) expect(signatureIn(s), s).toBeUndefined();
	});
	it("the plan form's own example has one", () => {
		const example = planTextRequest(true).split("ids, files and tasks):")[1]!;
		expect(signatureIn(parsePlanText(example, { args: true })!.analysis.shared)).toMatchObject({ name: "readLog", returns: "List<Entry>" });
	});
});

describe("where it stands in the code", () => {
	const M = signatureIn("List<String[]> readRows(String path)")!;
	const main = (body: string) => ({ path: "x/App.java", text: `class App {\n  public static void main(String[] a) {\n    ${body}\n  }\n}` });
	const at = (files: Array<{ path: string; text: string }>) => sharedState(files, M, "x/App.java");
	it("adv-focus-r19: a private reader that only the printing method beside it calls", () => {
		const reader = { path: "x/CsvReader.java", text: readFileSync(path.join(__dirname, "fixtures/shared/CsvReader.r19.java"), "utf8") };
		expect(at([main("CsvReader.readCsv(a[0]);"), reader])).toMatchObject({ status: "private", name: "readAllRows", path: "x/CsvReader.java" });
		const open = { ...reader, text: reader.text.replace("private static List<String[]>", "static List<String[]>") };
		expect(at([main("CsvReader.readCsv(a[0]);"), open]).status).toBe("unused");
		expect(at([main("print(CsvReader.readAllRows(a[0]));"), open]).status).toBe("ok");
	});
	it("private is in reach inside the program's own file, and a comment or a string is no call", () => {
		const own = (call: string) => ({ path: "x/App.java", text: `class App {\n  public static void main(String[] a) { ${call} }\n  private static List<String[]> readRows(String path) throws IOException {\n    return null;\n  }\n}` });
		expect(at([own("print(readRows(a[0]));")])).toMatchObject({ status: "ok", line: 3 });
		expect(at([own('say("readRows(x)"); // readRows(a)')]).status).toBe("unused");
		expect(at([own("each(App::readRows);")]).status).toBe("ok");
	});
	it("missing when nothing has its name or its type", () => {
		expect(at([main("go();")])).toEqual({ status: "missing" });
		const helper = { path: "x/H.java", text: "class H {\n  static String readLine(String p) { return p; }\n}" };
		expect(at([main("H.readLine(a[0]);"), helper]).status).toBe("missing");
	});
});
