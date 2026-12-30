/** Plain-words fixes for compile errors (tools/compileHints.ts), over real javac 25 output for 24 broken files
 *  (fixtures/javacErrors.json: each file's source and what javac printed for it), Maven's `path:[l,c]` form, and
 *  the loop: a failed post-edit build logs compile.hints and the next move states the fix. */
import { certainEdit } from "../../src/harness/tools/certainEdit";
import { quotedAsText } from "../../src/languages/java/compileHints";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import fixtures from "./fixtures/javacErrors.json";
import { compileErrors, compileFixHints } from "../../src/languages/java/compileHints";
import type { ModelPort, ModelRequest, ModelResponse, SessionEvent, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";

const cases = fixtures as Record<string, { source: string; output: string }>;
const hintsOf = (name: string) => {
	const c = cases[name]!;
	return compileFixHints(c.output, () => c.source);
};
const first = (name: string) => hintsOf(name)[0]?.fix ?? "";

describe("javac errors in plain words", () => {
	it("parses javac's own form with the caret column", () => {
		const [e] = compileErrors(cases.ElseCond!.output);
		expect(e).toMatchObject({ path: "src/x/ElseCond.java", line: 6, message: "';' expected" });
		expect(e!.column).toBeGreaterThan(20);
		expect(compileErrors(cases.Applied!.output)[0]!.detail).toMatchObject({ required: "String", found: "int,int" });
	});

	it("every captured shape gets a fix", () => {
		for (const name of Object.keys(cases)) expect(hintsOf(name).length, name).toBeGreaterThan(0);
	});

	it("parse errors say what the line needs, with the corrected line where it is certain", () => {
		expect(first("ElseCond")).toContain('line 6 becomes `} else if (".xlsx".equals(e)) {`');
		expect(hintsOf("ElseCond")[1]!.fix).toBe("This follows from the error on line 6; fixing that line removes it.");
		expect(first("BareIf")).toContain("`if (a > 1) {`");
		expect(hintsOf("BareIf")).toHaveLength(1);
		expect(first("Semi")).toContain("line 4 ends without a `;`");
		expect(first("Nested")).toContain("declares method `g` inside another method (`f`, line 3)");
		expect(first("Extra")).toContain("the class already closed at line 5");
		expect(first("Eof")).toContain("the last unclosed one is at line 3");
		expect(first("ElseNoIf")).toContain("line 4 ends its `if (…)` with `;`");
		expect(first("Unclosed")).toContain("opens a quote it never closes");
	});

	it("type, value and name errors name the change", () => {
		expect(first("Lossy")).toContain("Change line 4 to `double x = d * 2;`");
		expect(first("NoRet")).toContain("Add a `return …;`");
		expect(first("Unrep")).toContain("Line 4 becomes `void f() throws FileNotFoundException {`");
		expect(first("Lambda")).toContain("catch it inside the lambda");
		expect(first("Uninit")).toContain("`x` has no value on every path");
		expect(first("Twice")).toContain("`a` is declared twice");
		expect(first("Static")).toContain("declare it `static`");
		expect(first("Unreach")).toContain("can never run");
		expect(first("Applied")).toContain("line 5 passes (int,int) to `g`, which line 3 declares with (String)");
		expect(first("NoMethod")).toContain("`parseRow(String s)` at line 3 takes the same arguments. line 5 becomes `parseRow(\"a\");`");
		expect(first("NoVar")).toContain("the file has `total`");
		expect(first("NoImport")).toContain("`import java.io.BufferedReader;`");
		expect(first("VoidRet")).toContain("declared `void`");
	});

	it("Maven's form, with absolute paths, reads the same", () => {
		const src = cases.ElseCond!.source;
		const out = "[ERROR] COMPILATION ERROR : \n[ERROR] /private/var/T/ws/src/x/ElseCond.java:[6,29] ';' expected\n[ERROR] /private/var/T/ws/src/x/ElseCond.java:[8,7] 'else' without 'if'";
		const hints = compileFixHints(out, (p) => (p === "src/x/ElseCond.java" ? src : undefined));
		expect(hints[0]).toMatchObject({ path: "src/x/ElseCond.java", line: 6 });
		expect(hints[0]!.fix).toContain("`} else if (\".xlsx\".equals(e)) {`");
	});

	it("errors about the file's own types name its members (nemotron adv-v10-plan-r12)", () => {
		const src = [
			"package x;",
			"public class Main {",
			"  void f(RowData row, String s, java.io.PrintStream ps) {",
			"    System.err.println(row.badValue);",
			"    double size = parseSizeStr(s);",
			"    rows.add(new RowData(\"a\", 1, s));",
			"    java.io.PrintStream old = System.setOut(ps);",
			"  }",
			"  private static double sizeFromFormatted(String formatted) { return 0; }",
			"  private static class RowData {",
			"    final String name;",
			"    final int line;",
			"    final double size;",
			"    RowData(String name, int line, double size) { this.name = name; this.line = line; this.size = size; }",
			"  }",
			"}",
		].join("\n");
		const out = [
			"[ERROR] /w/src/x/Main.java:[4,27] cannot find symbol",
			"[ERROR]   symbol:   variable badValue",
			"[ERROR]   location: variable row of type x.Main.RowData",
			"[ERROR] /w/src/x/Main.java:[5,19] cannot find symbol",
			"[ERROR]   symbol:   method parseSizeStr(java.lang.String)",
			"[ERROR]   location: class x.Main",
			"[ERROR] /w/src/x/Main.java:[6,34] incompatible types: java.lang.String cannot be converted to double",
			"[ERROR] /w/src/x/Main.java:[7,44] incompatible types: void cannot be converted to java.io.PrintStream",
		].join("\n");
		const hints = compileFixHints(out, () => src, 5);
		expect(hints[0]!.fix).toBe("`RowData` (lines 10-15) has no field `badValue`; its fields are `name`, `line`, `size`. Use those, or add `badValue` to RowData. It is constructed at line 6: a field set in the constructor is a new constructor parameter, so update that call in the same edit.");
		expect(hints[0]!.source).toBe("System.err.println(row.badValue);");
		expect(hints[1]!.fix).toContain("`sizeFromFormatted(String formatted)` (line 9)");
		expect(hints[2]!.fix).toContain("Argument 3 of `new RowData(…)` on line 6 is `s`, a `java.lang.String`; RowData's parameter 3 is `double size` (in order: String name, int line, double size).");
		expect(hints[3]!.fix).toContain("`java.io.PrintStream old = System.out;`");
	});

	it("an error no rule explains adds nothing", () => {
		expect(compileFixHints("[ERROR] /w/src/x/A.java:[3,1] some new javac message", () => "class A {}\n")).toEqual([]);
	});
});

describe("the loop states the fix", () => {
	async function afterBuild(bad: string, diagnostics: string[], report?: string) {
		const root = mkdtempSync(path.join(tmpdir(), "hints-"));
		mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
		writeFileSync(path.join(root, "pom.xml"), "<project></project>");
		const MAIN = "src/main/java/x/Main.java";
		writeFileSync(path.join(root, MAIN), "package x;\npublic class Main {}\n");
		if (report) writeFileSync(path.join(root, "src/main/java/x/Report.java"), report);
		const script: ToolCall[][] = [[{ callId: "w1", name: "write_file", input: { path: MAIN, content: bad } }], [{ callId: "r1", name: "read_file", input: { path: MAIN } }]];
		const requests: ModelRequest[] = [];
		const model: ModelPort = { async complete(r): Promise<ModelResponse> { requests.push(r); const calls = script.shift(); return { text: calls ? "" : "Done.", toolCalls: calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools: ToolPort = {
			specs: () => ["write_file", "read_file"].map((name) => ({ name, description: "", inputSchema: {} })),
			execute: async (name, input): Promise<ToolResult> => {
				const i = input as { path: string; content?: string };
				if (name === "write_file") { writeFileSync(path.join(root, i.path), i.content!); return { ok: true, output: `Wrote ${i.path}` }; }
				return { ok: true, output: `${i.path} (lines 1-1 of 1)\n1| x` };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools, workspaceRoot: root, writable: true,
			postEditCheck: async () => ({ ok: false, command: "mvn -q test-compile", output: diagnostics.map(d => `[ERROR] ${root}/${MAIN}:${d}`).join("\n") }),
			behavior: { ...defaultBehavior(), planner: { plan: async () => ({ tasks: [], continueIds: [] }) } } });
		await loop.run("Fix Main.");
		return { events: await log.read(), requests };
	}

	it("keeps a conflicting nested type out of Next and leaves unrelated diagnostics visible", async () => {
		const bad = "package x;\nclass Main { void f(Sheet sheet) {\nRow header = sheet.createRow(0);\nReport.Row data = sheet.createRow(1);\nString s = 1;\n} }";
		const { requests } = await afterBuild(bad, [
			"[3,1] cannot find symbol\n[ERROR]   symbol:   class Row\n[ERROR]   location: class x.Main",
			"[4,30] incompatible types: org.apache.poi.ss.usermodel.Row cannot be converted to x.Report.Row",
			"[5,12] incompatible types: int cannot be converted to java.lang.String",
		], "package x; class Report { static class Row {} }");
		const next = JSON.stringify(requests[1]!.messages.at(-1));
		expect(next).not.toContain("Report.Row header");
		expect(next).toContain("org.apache.poi.ss.usermodel.Row");
		expect(next).toContain("int cannot be converted to java.lang.String");
	});

	it("a failed post-edit build logs compile.hints; the build note and the next move carry the fix", async () => {
		const bad = 'package x;\npublic class Main {\n  void f(String e) {\n    if (e.isEmpty()) {\n    } else ".x".equals(e) {\n    }\n  }\n}\n';
		const { events, requests } = await afterBuild(bad, ["[5,25] ';' expected"]);
		const hints = events.find((e): e is Extract<SessionEvent, { type: "compile.hints" }> => e.type === "compile.hints");
		expect(hints?.hints[0]?.fix).toContain('`} else if (".x".equals(e)) {`');
		const check = events.find((e) => e.type === "harness.check" && (e as { ok?: boolean }).ok === false)!;
		expect(hints!.forSeq).toBe(check.seq);
		const note = events.find((e): e is Extract<SessionEvent, { type: "steer.note" }> => e.type === "steer.note" && e.rule === "implementation.build");
		// The note lists the error once; the fix is stated only in Next (r22: both carried it, worded differently).
		expect(note?.text).toContain("Main.java line 5: ';' expected\nNext, at the end of this request, gives the fix for it.");
		expect(note?.text).not.toContain("What it means");
		const last = requests[1]!.messages.at(-1) as { text?: string; content?: string };
		expect(String(last.text ?? last.content)).toContain('Next: `mvn -q test-compile` failed at Main.java line 5 (\';\' expected). Line 5 is `} else ".x".equals(e) {`. `else` is followed by a condition');
	});
});

describe("text in single quotes (nemotron adv-focus-r9 T4-T8)", () => {
	it("becomes a string, and the hint is an edit the harness can make", () => {
		expect(quotedAsText("    int end = line.indexOf('](');")).toBe('int end = line.indexOf("](");');
		expect(quotedAsText("x = a.replace('\"\"', ',') + 'it\\'s';")).toBe('x = a.replace("\\"\\"", \',\') + "it\'s";');
		const src = "class A {\n    int a(String line) {\n        return line.indexOf('](');\n    }\n}";
		const { fix } = compileFixHints("[ERROR] /A.java:[3,29] unclosed character literal", () => src)[0]!;
		expect(certainEdit(fix)).toEqual({ start: 3, end: 3, text: 'return line.indexOf("](");' });
		expect(fix).toContain('line 3 becomes `return line.indexOf("](");`');
	});
	it("not a character, nor a quote that is open", () => {
		expect(quotedAsText("char c = '\\n', d = ',';")).toBeUndefined();
		expect(quotedAsText("char c = 'a;")).toBeUndefined();
	});
});
