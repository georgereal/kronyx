import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { HarnessLoop, rolledBackFailure, sameLineErrors } from "../../src/harness/core/loop";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, ModelRequest, ModelResponse, ToolCall, ToolPort, ToolResult, ToolSpec } from "../../src/harness/core/contracts";
import { compileErrors, escapeFix } from "../../src/harness/tools/compileHints";
import { renderTrace, traceValue } from "../../src/harness/tools/valueMismatch";

// nemotron adv-v10-plan-r28 T17-T24: Next quoted only the print line; the value went wrong in parseSizeToBytes, two
// calls earlier, and the model re-read the print site for 8 turns.
const PARSER = [
	"package com.threadestimator;",
	"public class Parser {",
	"    static long parseSizeToBytes(String raw) {",
	"        String s = raw.trim();",
	"        if (s.endsWith(\" KB\")) return (long) (Double.parseDouble(s.substring(0, s.length() - 3)) * 1024);",
	"        return 0;",
	"    }",
	"    static String formatSize(long bytes) {",
	"        return bytes + \" B\";",
	"    }",
	"    static void print(String[] row) {",
	"        long size = parseSizeToBytes(row[2]);",
	"        String formatted = formatSize(size);",
	"        System.out.printf(\"[%s](%s),%s,%s\\n\", row[1], row[0], row[1], formatted);",
	"    }",
	"}",
];

describe("r28: a wrong printed value is traced to the method that made it", () => {
	it("follows the printf argument back through its assignments", () => {
		const t = traceValue(PARSER, 14, "[alpha](https://x/alpha),alpha,0 B", "0 B");
		expect(t).toBeDefined();
		expect(t!.steps.map((s) => s.line)).toEqual([13, 12]);
		expect(t!.source).toMatchObject({ method: "parseSizeToBytes", declared: 3 });
	});

	it("is undefined when the row does not match the print call", () => {
		expect(traceValue(PARSER, 14, "something else", "0 B")).toBeUndefined();
		expect(traceValue(PARSER, 13, "[a](b),a,0 B", "0 B")).toBeUndefined();
	});

	it("blames the source method only when a right row printed in the same unit", () => {
		const t = traceValue(PARSER, 14, "[alpha](https://x/alpha),alpha,0 B", "0 B")!;
		const raw = { value: "512KB", where: "repos.csv line 2" };
		const blamed = renderTrace("src/Parser.java", t, "0 B", "512.00 KB", raw, [{ raw: "700 KB", printed: "700.00 KB" }]);
		expect(blamed).toContain("This row's input value is `512KB` (repos.csv line 2)");
		expect(blamed).toContain("`700 KB` printed `700.00 KB`");
		expect(blamed).toContain("line 13 `String formatted = formatSize(size);` ← line 12");
		expect(blamed).toContain("`parseSizeToBytes(\"512KB\")` (declared at Parser.java line 3) gives the wrong value: 524288 bytes belong there");

		const unblamed = renderTrace("src/Parser.java", t, "0 B", "512.00 KB", raw, [{ raw: "2 GB", printed: "2.00 GB" }]);
		expect(unblamed).not.toContain("gives the wrong value");
		expect(unblamed).toContain("It is made by `parseSizeToBytes(row[2])`");
	});
});

// r28 T31-T35: a regex line with illegal escapes. T32's repair left 2 of 4 errors, the rollback undid the whole readXlsx
// edit, its note quoted `/private/var/…/Parser.java:[205,75]` (line 205 of the restored file was the printf) and no
// later request held the corrected line, so T34 re-sent the change with the same errors.
describe("r28: escape repair and rollback", () => {
	it("the corrected regex line doubles single \\s too, as its own rule says", () => {
		const src = 'Pattern p = Pattern.compile("\\\\s*\\[(.+?)\\\\](\\([^)]+\\)),\\s*([^,]+),\\s*(\\S+)");';
		const fix = escapeFix(src)!;
		expect(fix.line).toBe('Pattern p = Pattern.compile("\\\\s*\\\\[(.+?)\\\\](\\\\([^)]+\\\\)),\\\\s*([^,]+),\\\\s*(\\\\S+)");');
		// Outside a regex call a single \s is a legal space escape and stays.
		expect(escapeFix('String s = "a\\sb\\q";')!.line).toBe('String s = "a\\sbq";');
	});

	it("lists errors javac reports several times on one line once, with their columns", () => {
		const out = ["[205,75]", "[205,86]", "[205,93]"].map((c) => `[ERROR] /ws/src/P.java:${c} illegal escape character`).join("\n");
		expect(sameLineErrors(compileErrors(out))).toEqual(["P.java line 205: illegal escape character (3 times, columns 75, 86, 93)"]);
	});

	it("the rollback note gives the failing line and its fix, with no line numbers or workspace path", () => {
		const text = rolledBackFailure("[ERROR] /private/var/x/P.java:[205,75] illegal escape character", [
			{ path: "src/P.java", line: 205, error: "illegal escape character", source: 'Pattern.compile("\\[a\\]");', fix: "line 205 has a backslash escape Java does not have (`\\[`). Replace the line with `Pattern.compile(\"\\\\[a\\\\]\");`." },
		]);
		expect(text).toContain('`Pattern.compile("\\[a\\]");` (illegal escape character): that line has a backslash escape');
		expect(text).toContain("Replace the line with");
		expect(text).not.toMatch(/205|private\/var/);
		expect(rolledBackFailure("[ERROR] /private/var/x/P.java:[205,75] illegal escape character", [])).toBe(" Their first error: illegal escape character in P.java, on a line of the text that failed.");
	});

	it("a repair that leaves fewer errors is not a second failure; one that does not is", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "r28-rollback-"));
		mkdirSync(path.join(root, "src"), { recursive: true });
		const good = "public class T {}\n";
		const writeSpec: ToolSpec = { name: "write_file", description: "", inputSchema: {} };
		const tools: ToolPort = {
			specs: () => [writeSpec],
			execute: async (_name, input): Promise<ToolResult> => {
				const { path: rel, content } = input as { path: string; content: string };
				writeFileSync(path.join(root, rel), content);
				return { ok: true, output: `wrote ${rel}` };
			},
		};
		const write = (id: string, content: string): ToolCall => ({ callId: id, name: "write_file", input: { path: "src/T.java", content } });
		const script = [
			{ text: "", calls: [write("w1", good)] },
			{ text: "", calls: [write("w2", "public class T { /* 4 errors */ }\n")] },
			{ text: "", calls: [write("w3", "public class T { /* 2 errors */ }\n")] },
			{ text: "", calls: [write("w4", "public class T { /* still 2 */ }\n")] },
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
		const errs = (cols: number[]) => cols.map((c) => `[ERROR] /w/src/T.java:[1,${c}] illegal escape character`).join("\n");
		const verdicts: Array<{ ok: boolean; output: string }> = [{ ok: true, output: "" }, { ok: false, output: errs([3, 5, 7, 9]) }, { ok: false, output: errs([3, 9]) }, { ok: false, output: errs([3, 9]) }];
		const snapshots: string[] = [];
		const loop = new HarnessLoop({
			runId: "r28-rollback",
			log: new MemoryEventLog(() => 1),
			model,
			tools,
			workspaceRoot: root,
			behavior: { ...defaultBehavior(), experimentArm: "minimal" as const },
			postEditCheck: async () => {
				snapshots.push(readFileSync(path.join(root, "src/T.java"), "utf8"));
				return verdicts.shift() ?? { ok: true, output: "" };
			},
		});
		await loop.run("make T compile");
		const sent = requests.map((r) => JSON.stringify(r.messages));
		// After w3 (4 -> 2 errors) the file keeps w3's text: no rollback note in the request that follows it.
		expect(sent[3]).not.toContain("back to the text they had");
		// w4 left as many errors as w3: two failures in a row, so the file goes back to the green text.
		expect(sent[4]).toContain("back to the text they had");
		expect(readFileSync(path.join(root, "src/T.java"), "utf8")).toBe(good);
	});
});

// ---- r28 review: wrong checks pile up, and history stops saying what was tried ----
import { unprintedExpects } from "../../src/harness/tools/expectedOutput";
import { callChange, compactHistory, earlierBuildMarker, intentLine } from "../../src/context/adapters/harnessProjection";

describe("r28: a computed check holds only what the request states", () => {
	const request = "1. With no arguments it uses Config.DEFAULT_INPUT as today.\nDone means: the bad row is reported and skipped.";
	const output = "[alpha](u),alpha,512.00 KB\nfilesize \"not-a-size\" is not a size";
	it("drops wording the run does not print and the request does not ask for", () => {
		expect(unprintedExpects(["Hello World!", "[alpha](u),alpha,512.00 KB"], output, request, "java x.Main 2>&1", () => false)).toEqual(["Hello World!"]);
	});
	it("keeps what the request states or the command names, and still drops unprinted row data", () => {
		expect(unprintedExpects(["reported and skipped", "bad.csv"], output, request, "java x.Main bad.csv", () => false)).toEqual([]);
		expect(unprintedExpects(["700.00 KB"], output, "700.00 KB", "java x.Main", () => true)).toEqual(["700.00 KB"]);
	});
});

describe("r28: shortened history keeps what was tried", () => {
	it("an intent line ending in a colon keeps the sentence after it", () => {
		expect(intentLine("The issue is clear: `Parser` class doesn't exist yet. Let me add it.")).toBe("The issue is clear: `Parser` class doesn't exist yet.");
		expect(intentLine("Now I need to fix the type mismatch. Then build.")).toBe("Now I need to fix the type mismatch.");
	});

	it("an elided edit says which line it changed, code before comments", () => {
		const edits = [{ old_text: "// list of paths\nList<String[]> filePaths = new ArrayList<>();", new_text: "// list of paths\nList<String> filePaths = new ArrayList<>();" }];
		expect(callChange("edit_file", { path: "A.java", edits })).toBe("`List<String[]> filePaths = new ArrayList<>();` → `List<String> filePaths = new ArrayList<>();`");
		expect(callChange("write_file", { path: "A.java", content: "a\nb\nc" })).toBe("wrote the whole file (3 lines)");
		expect(callChange("edit_file", { edits: [{ old_text: "a", new_text: "a\n// note\nint b;\nint c;" }] })).toBe("added `int b;` (+2 more lines)");
	});

	it("older calling turns keep path and change next to the pointer", () => {
		const big = "x".repeat(2500);
		const msgs = Array.from({ length: 21 }, (_, i) => ({ kind: "assistant" as const, seq: i, text: "The fix is clear: swap the type. More.", toolCalls: [{ callId: `c${i}`, name: "edit_file", input: { path: "src/A.java", edits: [{ old_text: `int a; // ${big}`, new_text: `long a; // ${big}` }] } }] }));
		const first = compactHistory(msgs as never)[0] as unknown as { text: string; toolCalls: Array<{ input: Record<string, string> }> };
		expect(first.text).toBe("The fix is clear: swap the type.");
		expect(first.toolCalls[0]!.input.path).toBe("src/A.java");
		expect(first.toolCalls[0]!.input.changed).toMatch(/^`int a; \/\/ x+…` → `long a; \/\/ x+…`$/);
		expect(first.toolCalls[0]!.input.elided).toContain("log_slice from 0 to 0");
	});

	it("a superseded build note keeps its errors, without the line numbers of that time", () => {
		const note = "The build failed after this round of edits (src/T.java):\nT.java line 14: incompatible types: java.lang.String cannot be converted to java.lang.String[]\nT.java line 20: illegal escape character (2 times, columns 5, 9)\nNext, at the end of this request, gives the fix for each.";
		expect(earlierBuildMarker(note, 131)).toBe("[earlier build failure, seq 131: T.java: incompatible types: java.lang.String cannot be converted to java.lang.String[]; T.java: illegal escape character — a later build replaced it; the latest build note and Next say what fails now]");
	});
});
