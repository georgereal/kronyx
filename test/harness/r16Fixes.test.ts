import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { compileExcerpts, compileFixHints, extraBraceLine } from "../../src/languages/java/compileHints";
import { nearJdkClass } from "../../src/languages/java/jdkImports";
import { createFileTools } from "../../src/tools/fileTools";
import type { ModelPort, ModelRequest, ModelResponse, ToolCall, ToolPort, ToolResult, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";

// nemotron adv-v10-plan-r16: the hints T5–T15 got were missing, wrong (T6–T9: "declare filesize before this line" for a
// lambda parameter typed Object) or not addressable (T13–T15: "remove one `}`").
const SRC = [
	"import java.util.*;",
	"import java.util.regex.Pattern;",
	"public class T {",
	"    static class RowData {",
	"        final String reponame;",
	"        final long filesize;",
	"        RowData(String a, long b) { reponame = a; filesize = b; }",
	"    }",
	"    public static void main(String[] args) {",
	"        List<RowData> allRows = new ArrayList<>();",
	"        allRows.sort(Comparator.comparingLong(RowData::filesize).reversed());",
	"        allRows.sort(Comparator.comparingLong(r -> r.filesize).reversed());",
	"        allRows.sort(Comparator.comparingDouble((RowData r) -> r.reponame.toLowerCase()));",
	"        allRows.sort(Comparator.comparingDouble(r -> r.reponame.toLowerCase()));",
	"        java.util.regex.Match m = Pattern.compile(\"x\").matcher(\"x\");",
	"        rows(args[0]);",
	"    }",
	"    static List<RowData> rows(String p) throws java.io.IOException { return null; }",
	"}",
].join("\n");

// javac 25's output for SRC (line 16's error comes in a second pass, so it is its own build below).
const JAVAC = `T.java:11: error: invalid method reference
        allRows.sort(Comparator.comparingLong(RowData::filesize).reversed());
                                              ^
  cannot find symbol
    symbol:   method filesize()
    location: class RowData
T.java:12: error: cannot find symbol
        allRows.sort(Comparator.comparingLong(r -> r.filesize).reversed());
                                                    ^
  symbol:   variable filesize
  location: variable r of type Object
T.java:13: error: incompatible types: bad return type in lambda expression
        allRows.sort(Comparator.comparingDouble((RowData r) -> r.reponame.toLowerCase()));
                                                                                     ^
    String cannot be converted to double
T.java:14: error: incompatible types: cannot infer type-variable(s) T
        allRows.sort(Comparator.comparingDouble(r -> r.reponame.toLowerCase()));
                                               ^
    (argument mismatch; bad return type in lambda expression
      String cannot be converted to double)
  where T is a type-variable:
    T extends Object declared in method <T>comparingDouble(ToDoubleFunction<? super T>)
T.java:15: error: cannot find symbol
        java.util.regex.Match m = Pattern.compile("x").matcher("x");
                       ^
  symbol:   class Match
  location: package java.util.regex
5 errors`;

describe("r16: compile hints give the corrected line", () => {
	const hints = compileFixHints(JAVAC, () => SRC, 10);
	const at = (line: number) => hints.find((h) => h.line === line)?.fix ?? "";

	it("a method reference to a field becomes a typed lambda", () => {
		expect(at(11)).toContain("`filesize` is a field of RowData, not a method");
		expect(at(11)).toContain("`allRows.sort(Comparator.comparingLong((RowData r) -> r.filesize).reversed());`");
	});

	it("a lambda parameter typed Object is typed from the list, not 'declared before this line'", () => {
		expect(at(12)).toContain("typed Object: `.reversed()`");
		expect(at(12)).toContain("`allRows.sort(Comparator.comparingLong((RowData r) -> r.filesize).reversed());`");
		expect(at(12)).not.toContain("declare it before this line");
	});

	it("a String key in comparingDouble is Comparator.comparing, in both of javac's forms", () => {
		expect(at(13)).toContain("`allRows.sort(Comparator.comparing((RowData r) -> r.reponame.toLowerCase()));`");
		expect(at(14)).toContain("`allRows.sort(Comparator.comparing(r -> r.reponame.toLowerCase()));`");
	});

	it("a near name of a standard class is named, with the line", () => {
		expect(nearJdkClass("Match", "java.util.regex")).toBe("java.util.regex.Matcher");
		expect(nearJdkClass("Lst")).toBeUndefined();
		expect(at(15)).toContain("no class `Match` in java.util.regex; the standard class is `java.util.regex.Matcher`");
		expect(at(15)).toContain("`java.util.regex.Matcher m = Pattern.compile(\"x\").matcher(\"x\");`");
	});

	it("an unreported exception names the method it sits in and its corrected declaration", () => {
		const out = "[ERROR] /w/src/T.java:[16,13] unreported exception java.io.IOException; must be caught or declared to be thrown";
		const [h] = compileFixHints(out, () => SRC);
		expect(h!.fix).toContain("it sits in `main` (line 9)");
		expect(h!.fix).toContain("`public static void main(String[] args) throws java.io.IOException {`");
	});
});

describe("r16: an early-closed class names the extra brace", () => {
	// r16 T12: the edit replaced a method's start and left its old closing `}`, indented one level too deep.
	const FILE = [
		"package p;",
		"public class A {",
		"    static int f() {",
		"            int x = 1;",
		"            try {",
		"                x++;",
		"            } catch (RuntimeException e) {",
		"                x--;",
		"            }",
		"            return x;",
		"        }",
		"    }",
		"",
		"    static int g() {",
		"        return 2;",
		"    }",
		"}",
	].join("\n");

	it("finds the one `}` whose removal balances the file with consistent indentation", () => {
		expect(extraBraceLine(FILE)).toBe(11);
	});

	it("the hint says which line to delete and how, and the excerpt shows it numbered", () => {
		const out = "[ERROR] /w/src/main/java/p/A.java:[14,12] class, interface, enum, or record expected";
		const [h] = compileFixHints(out, () => FILE);
		expect(h!.fix).toContain("The extra `}` is line 11: delete that line with replace_lines (start_line 11, end_line 11");
		const ex = compileExcerpts(out, () => FILE);
		expect(ex.some((x) => x.from <= 11 && x.from + x.lines.length - 1 >= 11)).toBe(true);
	});

	it("a balanced file has no extra brace", () => {
		expect(extraBraceLine("class A {\n    void f() {\n    }\n}\n")).toBeUndefined();
	});
});

describe("r16: edit_file with a lone brace as old_text points at replace_lines", () => {
	it("says the text names no place and how to address one line", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "r16-edit-"));
		writeFileSync(path.join(root, "A.java"), "class A {\n  void f() {\n  }\n}\n");
		const edit = createFileTools({ root }).find((t) => t.name === "edit_file")!;
		const res = await Promise.resolve(edit.execute({ path: "A.java", edits: [{ old_text: "}", new_text: "" }] } as never, { agentId: "t", iteration: 1 } as never)).catch((e: Error) => e.message);
		expect(String(res)).toContain("matches 2 places, so it cannot name one");
		expect(String(res)).toContain("use replace_lines with its line number");
	});
});

describe("r16: only the newest post-edit build note stays whole", () => {
	it("an earlier build failure becomes a one-line marker once a later build ran", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "r16-notes-"));
		const writeSpec: ToolSpec = { name: "write_file", description: "", inputSchema: {} };
		const tools: ToolPort = {
			specs: () => [writeSpec],
			execute: async (_name, input): Promise<ToolResult> => {
				const { path: rel, content } = input as { path: string; content: string };
				mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
				writeFileSync(path.join(root, rel), content);
				return { ok: true, output: `wrote ${rel}` };
			},
		};
		const write = (id: string, body: string): ToolCall => ({ callId: id, name: "write_file", input: { path: "src/T.java", content: `class T {\n  void f() { ${body} }\n}\n` } });
		const script = [
			{ text: "", calls: [write("w1", "int x = ;")] },
			{ text: "", calls: [write("w2", "int y = ;")] },
			{ text: "done", calls: [] },
		];
		const requests: ModelRequest[] = [];
		const model: ModelPort = {
			async complete(request) {
				requests.push(request);
				const next = script.shift();
				if (!next) throw new Error("model called more times than scripted");
				return { text: next.text, toolCalls: next.calls, usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } } as ModelResponse;
			},
		};
		let n = 0;
		const loop = new HarnessLoop({
			runId: "r16-notes",
			log: new MemoryEventLog(() => 1),
			model,
			tools,
			workspaceRoot: root,
			postEditCheck: async () => ({ ok: false, output: `[ERROR] /w/src/T.java:[2,${++n === 1 ? 22 : 23}] illegal start of expression` }),
		});
		await loop.run("add a parser");
		const third = JSON.stringify(requests[2]!.messages);
		expect(third).toContain("[earlier build failure, seq");
		expect((third.match(/The build failed after this round of edits/g) ?? []).length).toBe(1);
		expect(readFileSync(path.join(root, "src/T.java"), "utf8")).toContain("int y");
	});
});

describe("r16 follow-up: no guesses, stuck errors, code that computes nothing", () => {
	it("an undeclared name gets what the file shows, not 'declare it before this line'", async () => {
		const { compileFixHints } = await import("../../src/languages/java/compileHints");
		const src = "class A {\n  void f() {\n    if (true) { int n = 1; }\n    int k = n + 1;\n    int j = zz;\n  }\n}\n";
		const out = "[ERROR] /w/src/A.java:[4,13] cannot find symbol\n[ERROR]   symbol:   variable n\n[ERROR]   location: class A\n[ERROR] /w/src/A.java:[5,13] cannot find symbol\n[ERROR]   symbol:   variable zz\n[ERROR]   location: class A";
		const hints = compileFixHints(out, () => src);
		expect(hints[0]!.fix).toContain("`n` is declared at line 3, but not in scope on line 4");
		expect(hints[1]!.fix).toContain("Nothing in this file declares `zz`");
		expect(hints.map((h) => h.fix).join(" ")).not.toContain("declare it before this line");
	});

	it("flags a ternary with identical branches and a loop that does nothing with its items", async () => {
		const { leftoversIn, leftoversNote } = await import("../../src/harness/tools/leftovers");
		const text = [
			"class A {",
			"  void f(java.util.List<String> rows, String[] lines) {",
			"    rows.sort(java.util.Comparator.comparingDouble(r -> Double.parseDouble(r) == 0 ? 0 : 0));",
			"    for (String line : lines) {",
			"      if (line.isBlank()) continue;",
			"      // Format: [reponame](githuburl),reponame,size",
			"    }",
			"    int ok = rows.isEmpty() ? 0 : 1;",
			"  }",
			"}",
		].join("\n");
		const found = leftoversIn("A.java", text, "");
		expect(found.filter((f) => f.kind === "noop").map((f) => f.line)).toEqual([3, 4]);
		const note = leftoversNote("A.java", found);
		expect(note).toContain("2 lines of code that compute nothing");
		expect(note).toContain("`? 0 : 0` gives 0 either way");
		expect(note).toContain("the loop's body does nothing with each item");
	});

	it("an error that stays through two edits gets its whole block, not 'replace only that line' (adv-focus-r28)", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "r16-stuck-"));
		const writeSpec: ToolSpec = { name: "write_file", description: "", inputSchema: {} };
		const tools: ToolPort = {
			specs: () => [writeSpec],
			execute: async (_name, input): Promise<ToolResult> => {
				const { path: rel, content } = input as { path: string; content: string };
				mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
				writeFileSync(path.join(root, rel), content);
				return { ok: true, output: `wrote ${rel}` };
			},
		};
		const write = (id: string, n: number): ToolCall => ({ callId: id, name: "write_file", input: { path: "src/T.java", content: `class T {\n  void f() { int x = ${"(".repeat(n)}; }\n}\n` } });
		const script = [1, 2, 3].map((n) => ({ text: "", calls: [write(`w${n}`, n)] })).concat([{ text: "done", calls: [] }]);
		const requests: ModelRequest[] = [];
		const model: ModelPort = {
			async complete(request) {
				requests.push(request);
				const next = script.shift();
				if (!next) throw new Error("model called more times than scripted");
				return { text: next.text, toolCalls: next.calls, usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } } as ModelResponse;
			},
		};
		const loop = new HarnessLoop({
			runId: "r16-stuck",
			log: new MemoryEventLog(() => 1),
			model,
			tools,
			workspaceRoot: root,
			postEditCheck: async () => ({ ok: false, output: "[ERROR] /w/src/T.java:[2,22] illegal start of expression" }),
		});
		await loop.run("add a parser");
		const last = (r: ModelRequest) => JSON.stringify(r.messages.at(-1));
		expect(last(requests[2]!)).not.toContain("has stayed through");
		expect(last(requests[3]!)).toContain("T.java line 2 still fails the build after 3 tries: illegal start of expression");
		expect(last(requests[3]!)).toContain("rewrite the whole block it is in, lines 1-3");
	});
});
