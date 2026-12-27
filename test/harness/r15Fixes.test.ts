import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createFileTools, noteShownLines } from "../../src/tools/fileTools";
import { printSiteOf } from "../../src/harness/tools/printSites";
import { compileFixHints } from "../../src/languages/java/compileHints";
import { stripWorkingOut } from "../../src/harness/tools/leftovers";
import { protectedApiFacts } from "../../src/harness/tools/initialFacts";
import type { ModelPort, ModelRequest, ModelResponse, ToolCall, ToolPort, ToolResult, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { resolveRunControl } from "../../src/harness/control/resolve";

// nemotron adv-v10-plan-r15: what the request missed at T4, T8, T11-T15.
const SRC = [
	"class ThreadEstimator {",
	"    static void read(String path, String[] parts, java.util.List<String> rows) {",
	"        String filesizeStr = parts[2].trim();",
	"        long fileSize = parseFileSizePlain(filesizeStr);",
	"        if (fileSize < 0) {",
	"            System.err.println(\"Skipping row in \" + path + \" line \" + (rows.size() + 2) + \": bad value '\" + filesizeStr + \"'\");",
	"            return;",
	"        }",
	"        switch (ext) {",
	"            default:",
	"                System.err.println(\"Error: unknown file extension '\" + ext + \"' for path: \" + path);",
	"        }",
	"    }",
	"}",
].join("\n");
const P = "src/main/java/x/ThreadEstimator.java";

describe("r15: where the example's message is printed", () => {
	it("finds the print site, the lines above it, and that the quoted size is valid", () => {
		const site = printSiteOf("Skipping row in repos.csv line 2: bad value '512KB'", [{ path: P, text: SRC }], 1024)!;
		expect(site.line).toBe(6);
		expect(site.lines.join("\n")).toContain("parseFileSizePlain(filesizeStr)");
		expect(site.note).toBe("`512KB` is a valid size (524288 bytes), so the check that sent it here rejects a good value.");
	});

	it("names a request option that reached the input handling", () => {
		const site = printSiteOf("Error: unknown file extension '' for path: --sort=size", [{ path: P, text: SRC }], 1024, ["--sort", "--top"])!;
		expect(site.line).toBe(11);
		expect(site.note).toContain("`--sort` is one of the request's options");
	});

	it("gives nothing for a message no single literal starts", () => {
		expect(printSiteOf("Processed 3 repos", [{ path: P, text: SRC }], 1024)).toBeUndefined();
	});
});

describe("r15: numbered lines the harness showed are usable by replace_lines (T8)", () => {
	it("replace_lines takes lines registered with noteShownLines", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "r15-shown-"));
		try {
			mkdirSync(path.join(root, "src"), { recursive: true });
			writeFileSync(path.join(root, "src/A.java"), "a\nb\nc\nd\n");
			const tool = createFileTools({ root }).find((t) => t.name === "replace_lines")!;
			const run = (input: unknown) => Promise.resolve(tool.execute(input as never, { agentId: "t", iteration: 1 } as never)).then(String, (e: Error) => e.message);
			expect(await run({ path: "src/A.java", start_line: 2, end_line: 3, new_text: "B" })).toContain("Nothing was written");
			noteShownLines(root, "src/A.java", 2, 3);
			expect(await run({ path: "src/A.java", start_line: 2, end_line: 3, new_text: "B" })).toContain("Replaced lines 2-3");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("r15: errors that follow from the class closing early (T4)", () => {
	it("marks the implicitly-declared-class errors as follow-ons", () => {
		const out = [
			"[ERROR] /w/src/A.java:[3,22] implicitly declared classes are a preview feature and are disabled by default.",
			"[ERROR] /w/src/A.java:[5,1] class, interface, enum, or record expected",
			"[ERROR] /w/src/A.java:[1,1] implicitly declared class should not have package declaration",
		].join("\n");
		const hints = compileFixHints(out, () => "package x;\nclass A {\n}\n  void m() {}\n}\n");
		expect(hints.find((h) => h.line === 3)!.fix).toContain("This follows from line 5");
		expect(hints.find((h) => h.line === 1)!.fix).toContain("This follows from line 5");
	});
});

describe("r15 follow-up: working-out comments are left out of writes", () => {
	const code = [
		"class A {",
		"    // Parse arguments",
		"    void main() {",
		"        // Actually we need to handle --sort and --top as separate args.",
		"        // Let's rethink: args can be paths OR flags.",
		"",
		"        // treat anything starting with -- as a flag",
		"        int x = 1; // Hmm, maybe 2",
		"        // Determine width? No, just print as-is.",
		"        // We need the header index.",
		"        // But there's a problem: it prints.",
		"        // So the approach is: capture it.",
		"        String u = \"https://x\";",
		"    }",
		"}",
	].join("\n");

	it("drops deliberation blocks and trailing deliberation, keeps code and plain comments", () => {
		const r = stripWorkingOut("src/A.java", code, new Set());
		expect(r.text).toContain("// Parse arguments");
		expect(r.text).toContain("int x = 1;\n");
		expect(r.text).toContain('String u = "https://x";');
		expect(r.text).not.toMatch(/Actually|rethink|Hmm|No, just|there's a problem|So the approach/);
		expect(r.removed).toBe(8);
	});

	it("never touches lines the file already had", () => {
		const keep = new Set(["// Actually we need to handle --sort and --top as separate args."]);
		expect(stripWorkingOut("src/A.java", code, keep).text).toContain("Actually we need");
	});
});

describe("r15 follow-up: the failing value is traced to the method that produced it", () => {
	const src = [
		"class T {",
		"    static void read(String path, String s) {",
		"        long fileSize = parseFileSizePlain(s);",
		"        if (fileSize < 0) {",
		"            System.err.println(\"Skipping row in \" + path + \": bad value '\" + s + \"'\");",
		"            return;",
		"        }",
		"    }",
		"    private static long parseFileSizePlain(String text) {",
		"        if (text.endsWith(\" KB\")) return 1024;",
		"        return -1;",
		"    }",
		"}",
	].join("\n");
	it("shows the method and what it should return", () => {
		const site = printSiteOf("Skipping row in repos.csv: bad value '512KB'", [{ path: "src/T.java", text: src }], 1024)!;
		expect(site.cause).toMatchObject({ method: "parseFileSizePlain", callLine: 3, from: 9 });
		expect(site.cause!.lines).toHaveLength(4);
		expect(site.cause!.expected).toBe('`parseFileSizePlain("512KB")` should give 524288, but gives a value `if (fileSize < 0)` (line 4) rejects');
	});
});

describe("r15 follow-up: the unchanged class's fact shows the capture code", () => {
	it("gives a compilable example with the real constructor and method", () => {
		const root = mkdtempSync(path.join(tmpdir(), "r15-pf-"));
		try {
			mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
			writeFileSync(path.join(root, "src/main/java/x/ExcelReader.java"), [
				"package x;",
				"public class ExcelReader {",
				"    public ExcelReader(String filePath) {}",
				"    public void read() throws java.io.IOException {",
				"        System.out.printf(\"[%s](%s)\\n\", a, b);",
				"    }",
				"}",
			].join("\n"));
			const fact = protectedApiFacts(root, ["src/main/java/x/ExcelReader.java"])!;
			expect(fact).toContain("new ExcelReader(filePath).read();");
			expect(fact).toContain('split("\\\\R")');
			expect(fact).toContain("read throws java.io.IOException");
			expect(fact).not.toContain("the plan's step says how");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});


describe("r15 follow-up: a failure the harness found closes reads after two (T11-T14)", () => {
	it("after the harness's own build fails, the third request offers edits but no reads", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "r15-lock-"));
		try {
			mkdirSync(path.join(root, "src"), { recursive: true });
			const specs: ToolSpec[] = ["write_file", "read_file", "edit_file"].map((name) => ({ name, description: "", inputSchema: {} }));
			const tools: ToolPort = {
				specs: () => specs,
				execute: async (name, input): Promise<ToolResult> => {
					const { path: rel, content } = input as { path: string; content?: string };
					if (name === "write_file") {
						writeFileSync(path.join(root, rel), content ?? "");
						return { ok: true, output: `wrote ${rel}` };
					}
					return { ok: true, output: `src/T.java (lines 1-3 of 3):\n1| class T {\n2|   int x = ;\n3| }` };
				},
			};
			const requests: ModelRequest[] = [];
			const script: ToolCall[][] = [
				[{ callId: "w1", name: "write_file", input: { path: "src/T.java", content: "class T {\n  int x = ;\n}\n" } }],
				[{ callId: "r1", name: "read_file", input: { path: "src/T.java", start_line: 1, end_line: 2 } }],
				[{ callId: "r2", name: "read_file", input: { path: "src/T.java", start_line: 2, end_line: 3 } }],
				[],
			];
			const model: ModelPort = {
				async complete(request) {
					requests.push(request);
					const calls = script.shift() ?? [];
					return { text: calls.length ? "" : "done", toolCalls: calls, usage: { inputTokens: 10, outputTokens: 1, cachedTokens: 0 } } as ModelResponse;
				},
			};
			const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" });
			const loop = new HarnessLoop({ runId: "r", log: new MemoryEventLog(() => 1), model, tools, workspaceRoot: root, writable: true, postEditCheck: async () => ({ ok: false, command: "mvn -q test-compile", output: "[ERROR] /w/src/T.java:[2,11] illegal start of expression" }), behavior: { ...defaultBehavior(), control, ruleSet: { id: "test", version: 1, hash: "test", modes: new Map([["force.edit-only", "enforce" as const]]) } } });
			await loop.run("Fix T.");
			const offered = (r: ModelRequest) => (r.tools ?? []).map((t) => t.name);
			expect(offered(requests[1]!)).toContain("read_file");
			expect(offered(requests[3]!)).not.toContain("read_file");
			expect(offered(requests[3]!)).toContain("edit_file");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
