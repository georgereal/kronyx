/** Fixes from the nemotron adv-v10-plan-r12 audit: checks count for a requirement only when they use its feature,
 *  tests get a task of their own, several compile errors are fixed in one edit, and a no-argument run check is read
 *  against the input such a run really reads. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CompletionCheck, RequirementRecord, SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce } from "../../src/harness/core/projections";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { exercisesRequirement, hasTest, judgeCheck, judgeRequirement } from "../../src/harness/tools/completionChecks";
import { planGaps, repairPlan, testFileFor } from "../../src/harness/planning/planChecks";
import { defaultInput, gatherInitialFacts, runsWithoutArgs } from "../../src/harness/tools/initialFacts";
import { asksForTests, isTestWritingStep } from "../../src/harness/tools/requirementCheck";

const RUN = 'mvn -q compile && java -cp "target/classes" x.Main';
const req = (id: string, text: string): RequirementRecord => ({ id, text, checks: [] } as unknown as RequirementRecord);
const R4 = req("r4", "--sort=size sorts by byte size descending. --top=N keeps only the first N rows.");
const R6 = req("r6", 'A trailing summary line "Processed <N> repos, total size <human-readable>" counts the printed rows.');

describe("a check counts for a requirement only when it uses the requirement's feature", () => {
	const plain: CompletionCheck = { kind: "run", command: `${RUN} a.csv`, expect: ["alpha"] };
	it("flags and quoted literals", () => {
		expect(exercisesRequirement(plain, R4.text)).toBe(false);
		expect(exercisesRequirement({ ...plain, command: `${RUN} a.csv --sort=size` }, R4.text)).toBe(true);
		expect(exercisesRequirement(plain, R6.text)).toBe(false);
		expect(exercisesRequirement({ ...plain, expect: ["Processed 3 repos"] }, R6.text)).toBe(true);
	});
	it("a passing run check without the flag leaves the requirement open, naming the flag", () => {
		const tasks = [{ id: "t1", covers: ["r4"], checks: [plain], status: "in_progress", origin: "plan" }] as never;
		const ctx = { runs: [], lastEditSeq: 1, readFile: () => undefined, runResult: () => ({ seq: 5, ok: true, detail: "" }) };
		const v = judgeRequirement({ id: "r4", checks: [], text: R4.text }, tasks, ctx);
		expect(v.status).toBe("open");
		expect(v.reason).toContain("no check uses --sort or --top");
	});
	it("the plan check names the gap", () => {
		const tasks = [{ id: "t1", title: "t", dependsOn: [], steps: [{ text: "Write Main.java" }], covers: ["r4"], checks: [plain] }];
		expect(planGaps([R4], tasks, () => true).join("\n")).toMatch(/r4 .*no check of t1 uses `--sort`, `--top`/);
	});
});

describe("tests get a task of their own", () => {
	const tests = { isTestsRequirement: (t: string) => asksForTests(t) || isTestWritingStep(t), isTestStep: isTestWritingStep };
	const R8 = req("r8", "Add JUnit tests for dedupe, sorting, --top, and the malformed-row skip.");
	it("a tests requirement on a task that writes no tests becomes uncovered", () => {
		const tasks = [{ id: "t1", title: "Main", dependsOn: [], steps: [{ text: "Rewrite Main", signal: { tool: "write_file", path: "src/main/java/x/Main.java" } }], covers: ["r4", "r8"] }];
		const out = repairPlan([R4, R8], tasks, tests);
		expect(out.tasks[0]!.covers).toEqual(["r4"]);
		expect(out.uncovered.map((r) => r.id)).toEqual(["r8"]);
		expect(out.repairs.join("\n")).toContain("r8 asks for tests, and t1 writes none");
	});
	it("a task with a test step keeps it", () => {
		const tasks = [{ id: "t1", title: "Main", dependsOn: [], steps: [{ text: "Write the JUnit tests in MainTest.java", signal: { tool: "write_file", path: "src/test/java/x/MainTest.java" } }], covers: ["r8"] }];
		expect(repairPlan([R8], tasks, tests).uncovered).toEqual([]);
	});
	it("the test file sits beside the code in the test tree", () => {
		expect(testFileFor("src/main/java/x/Main.java")).toBe("src/test/java/x/MainTest.java");
		expect(testFileFor("src/test/java/x/MainTest.java")).toBeUndefined();
	});
	it('a test check named "*" needs a test in the file and a passing run after the edit', () => {
		const src = "class MainTest { @Test void a() {} }";
		expect(hasTest("src/test/java/x/MainTest.java", src, "*")).toBe(true);
		expect(hasTest("src/test/java/x/MainTest.java", "class MainTest {}", "*")).toBe(false);
		const check: CompletionCheck = { kind: "test", file: "src/test/java/x/MainTest.java", name: "*" };
		const ctx = (runs: never[]) => ({ runs, lastEditSeq: 3, readFile: () => src, runResult: () => undefined });
		expect(judgeCheck({ id: "t" }, 0, check, ctx([])).reason).toBe("the tests in src/test/java/x/MainTest.java not run since the latest edit");
		const pass = { seq: 4, command: "mvn test", ok: true, output: "Tests run: 1, Failures: 0", masked: false } as never;
		expect(judgeCheck({ id: "t" }, 0, check, ctx([pass])).status).toBe("met");
	});
});

describe("several compile errors are fixed in one edit", () => {
	let seq = 0;
	const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
	it("the next move lists every error, with its fix where one is known", () => {
		seq = 0;
		const MAIN = "src/main/java/x/Main.java";
		const output = [
			`[ERROR] /w/${MAIN}:[108,54] incompatible types: possible lossy conversion from double to int`,
			`[ERROR] /w/${MAIN}:[199,99] invalid case label combination`,
		].join("\n");
		const st = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "model.response", text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: MAIN, content: "x" } }] }),
			ev({ type: "tool.requested", callId: "w1", name: "write_file", input: { path: MAIN, content: "x" } }),
			ev({ type: "tool.finished", callId: "w1", name: "write_file", ok: true, output: `Wrote ${MAIN}` }),
			ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: false, output }),
			ev({ type: "compile.hints", forSeq: 5, hints: [{ path: MAIN, line: 108, error: "incompatible types: possible lossy conversion from double to int", fix: "Use `Double.compare` there.", source: "a.sort((x, y) -> Integer.compare(y.size, x.size));" }] }),
		].reduce(reduce, initialState());
		const move = nextMoveLine(st, toolInputsByCallId(st), "r") ?? "";
		expect(move).toContain("failed with 2 errors. Fix them all in one edit call");
		expect(move).toContain("1. Main.java line 108 (incompatible types: possible lossy conversion from double to int). Line 108 is `a.sort((x, y) -> Integer.compare(y.size, x.size));`. Use `Double.compare` there.");
		expect(move).toContain("2. Main.java line 199: invalid case label combination");
	});
});

describe("a run with no arguments reads the program's default input", () => {
	const root = mkdtempSync(path.join(tmpdir(), "noargs-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	writeFileSync(path.join(root, "pom.xml"), "<project><build></build></project>");
	writeFileSync(path.join(root, "src/main/java/x/Config.java"), 'package x;\nclass Config {\n  static final String DEFAULT_INPUT = "src/main/resources/tech_debt.xlsx";\n}\n');
	writeFileSync(path.join(root, "src/main/java/x/Main.java"), "package x;\npublic class Main { public static void main(String[] a) {} }\n");
	writeFileSync(path.join(root, "repos.csv"), "githuburl,reponame,filesize\nhttps://github.com/acme/delta,delta,1KB\n");
	it("finds the literal and says the file is missing", () => {
		const files = ["pom.xml", "src/main/java/x/Config.java", "src/main/java/x/Main.java", "repos.csv"];
		expect(defaultInput(root, files)).toEqual({ path: "src/main/resources/tech_debt.xlsx", file: "src/main/java/x/Config.java", line: 3, exists: false });
		const facts = gatherInitialFacts({ root, request: "Read repos.csv", where: "local" } as never);
		expect(facts?.text ?? "").toContain("With no arguments the program reads `src/main/resources/tech_debt.xlsx` (Config.java line 3), which is not in the workspace");
	});
	it("tells a no-argument command from one with an input", () => {
		expect(runsWithoutArgs(`${RUN} 2>&1`, "x.Main")).toBe(true);
		expect(runsWithoutArgs(`${RUN}`, "x.Main")).toBe(true);
		expect(runsWithoutArgs(`${RUN} repos.csv 2>&1`, "x.Main")).toBe(false);
	});
});

// ---- nemotron adv-v10-plan-r13 audit ----
import { deflateRawSync } from "node:zlib";
import { createFileTools } from "../../src/tools/fileTools";
import { xlsxRows } from "../../src/harness/tools/outputFormat";
import { runtimeErrorHint } from "../../src/context/adapters/harnessProjection";
import { readFileSync } from "node:fs";

/** A minimal .xlsx: the first sheet deflated, shared strings stored. */
function xlsx(rows: string[][]): Buffer {
	const strings = [...new Set(rows.flat())];
	const sheet = `<worksheet><sheetData>${rows.map((r, i) => `<row r="${i + 1}">${r.map((v, j) => `<c r="${"ABC"[j]}${i + 1}" t="s"><v>${strings.indexOf(v)}</v></c>`).join("")}</row>`).join("")}</sheetData></worksheet>`;
	const sst = `<sst>${strings.map((s) => `<si><t>${s.replace(/&/g, "&amp;")}</t></si>`).join("")}</sst>`;
	const files = [{ name: "xl/sharedStrings.xml", data: Buffer.from(sst), method: 0 }, { name: "xl/worksheets/sheet1.xml", data: deflateRawSync(Buffer.from(sheet)), method: 8 }];
	const parts: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const f of files) {
		const name = Buffer.from(f.name);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(f.method, 8); local.writeUInt32LE(f.data.length, 18); local.writeUInt16LE(name.length, 26);
		const cd = Buffer.alloc(46);
		cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(f.method, 10); cd.writeUInt32LE(f.data.length, 20); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42);
		parts.push(local, name, f.data);
		central.push(cd, name);
		offset += 30 + name.length + f.data.length;
	}
	const cdata = Buffer.concat(central);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cdata.length, 12); end.writeUInt32LE(offset, 16);
	return Buffer.concat([...parts, cdata, end]);
}

describe("r13: the default input is read, not guessed", () => {
	it("reads an xlsx's first sheet like a csv", () => {
		const root = mkdtempSync(path.join(tmpdir(), "xlsx-"));
		writeFileSync(path.join(root, "t.xlsx"), xlsx([["githuburl", "reponame", "filesize"], ["https://github.com/acme/delta", "delta", "1024"]]));
		const rows = xlsxRows(root, "t.xlsx")!;
		expect(rows.header).toEqual(["githuburl", "reponame", "filesize"]);
		expect(rows.rows).toEqual([{ line: 2, values: { githuburl: "https://github.com/acme/delta", reponame: "delta", filesize: "1024" } }]);
	});
	it("the facts list the default input's rows", () => {
		const root = mkdtempSync(path.join(tmpdir(), "noargs2-"));
		mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
		mkdirSync(path.join(root, "src/main/resources"), { recursive: true });
		writeFileSync(path.join(root, "pom.xml"), "<project><build></build></project>");
		writeFileSync(path.join(root, "src/main/java/x/Main.java"), 'package x;\npublic class Main {\n  static final String DEFAULT_INPUT = "src/main/resources/t.xlsx";\n  public static void main(String[] a) {}\n}\n');
		writeFileSync(path.join(root, "src/main/resources/t.xlsx"), xlsx([["githuburl", "reponame", "filesize"], ["https://github.com/acme/delta", "delta", "1024"]]));
		const facts = gatherInitialFacts({ root, request: "Go", where: "local" } as never)?.text ?? "";
		expect(facts).toContain("With no arguments the program reads `src/main/resources/t.xlsx` (Main.java line 3); its rows (githuburl,reponame,filesize):\n  line 2: https://github.com/acme/delta,delta,1024");
	});
});

describe("r13: edit_file with both edits and a script applies the edits", () => {
	it("does not run the script", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "both-"));
		writeFileSync(path.join(root, "A.java"), "class A {\n  int x;\n}\n");
		const edit = createFileTools({ root }).find((t) => t.name === "edit_file")!;
		const out = await Promise.resolve(edit.execute({ path: "A.java", script: "old_text\n  int x;", edits: [{ old_text: "  int x;", new_text: "  int x;\n  int y;" }], files: [] } as never, {} as never));
		expect(String(out)).not.toContain("script");
		expect(readFileSync(path.join(root, "A.java"), "utf8")).toBe("class A {\n  int x;\n  int y;\n}\n");
	});
});

describe("r13: a failed example is the next move", () => {
	it("names a csv read by the xlsx reader", () => {
		expect(runtimeErrorHint("Error reading file: repos.csv: No valid entries or contents found, this is not a valid OOXML (Office Open XML) file")).toContain("repos.csv was opened by the .xlsx reader");
	});
	it("Next quotes the first real error line after the build passed", () => {
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const MAIN = "src/main/java/x/Main.java";
		const task = { id: "t1", title: "Main", acceptance: { kind: "none" }, dependsOn: [], status: "pending", evidence: [], runId: "r",
			steps: [{ id: "s1", text: "Edit Main.java", status: "pending", callIds: [] }] };
		const st = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "requirements.set", requirements: [{ id: "r1", text: "reads csv", checks: [] }], keyed: true }),
			ev({ type: "task.created", task }),
			ev({ type: "model.response", text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: MAIN, content: "x" } }] }),
			ev({ type: "tool.requested", callId: "w1", name: "write_file", input: { path: MAIN, content: "x" } }),
			ev({ type: "tool.finished", callId: "w1", name: "write_file", ok: true, output: `Wrote ${MAIN}` }),
			ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true }),
			ev({ type: "example.result", command: "java x.Main repos.csv", ok: false, output: "ERROR StatusLogger Log4j2 could not find a logging implementation.\nError reading file: repos.csv: not a valid OOXML (Office Open XML) file" }),
		].reduce(reduce, initialState());
		const move = nextMoveLine(st, toolInputsByCallId(st), "r") ?? "";
		expect(move).toContain("Next: the request's own example (`java x.Main repos.csv`, run by the harness after your build passed) failed: Error reading file: repos.csv");
		expect(move).toContain("opened by the .xlsx reader");
	});
});

// ---- r13 T4: the model re-read the file because the request had no numbered copy of it ----
import { compileErrors as parseCompileErrors, compileExcerpts, compileFixHints as fixHints } from "../../src/languages/java/compileHints";
import { failureDigest } from "../../src/context/ingest/failureDigest";

describe("r13 T4: a failed build after a whole-file write carries what the fix needs", () => {
	const MAIN = "src/main/java/x/Main.java";
	const src = [
		"package x;", // 1
		"import java.util.*;", // 2
		"public class Main {", // 3
		"  static void run(List<RowData> rows) {", // 4
		"    for (RowData row : rows) {", // 5
		"      if (row.filesizeParse < 0) {", // 6
		"        System.err.println(row.lineNumber + \" \" + row.rawFilesize);", // 7
		"      }", // 8
		"    }", // 9
		"  }", // 10
		"  static RowData make() {", // 11
		"    return new RowData(\"u\", \"n\", 1.0, \"l\");", // 12
		"  }", // 13
		"  /** Data class for a row from input. */", // 14
		"  private static class RowData {", // 15
		"    final String githuburl;", // 16
		"    final String reponame;", // 17
		"    final double filesizeBytes;", // 18
		"    final String rawLine;", // 19
		"    RowData(String githuburl, String reponame, double filesizeBytes, String rawLine) {", // 20
		"      this.githuburl = githuburl; this.reponame = reponame; this.filesizeBytes = filesizeBytes; this.rawLine = rawLine;", // 21
		"    }", // 22
		"  }", // 23
		"}", // 24
		"",
	].join("\n");
	const err = (l: number, c: number, sym: string) => `[ERROR] /w/${MAIN}:[${l},${c}] cannot find symbol\n  symbol:   variable ${sym}\n  location: variable row of type x.Main.RowData`;
	// Maven: each error with its symbol, then bare again in the "Compilation failure" summary.
	const output = ["[ERROR] COMPILATION ERROR :", err(6, 14, "filesizeParse"), err(7, 32, "lineNumber"), err(7, 55, "rawFilesize"),
		"[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.13.0:compile (default-compile) on project x: Compilation failure: Compilation failure:",
		`[ERROR] /w/${MAIN}:[6,14] cannot find symbol`, `[ERROR] /w/${MAIN}:[7,32] cannot find symbol`, `[ERROR] /w/${MAIN}:[7,55] cannot find symbol`].join("\n");

	it("counts two errors on one line as two, and the bare repeats as none", () => {
		expect(parseCompileErrors(output).map((e) => `${e.line}:${e.column}`)).toEqual(["6:14", "7:32", "7:55"]);
		expect(failureDigest(output, 12).lines).toHaveLength(3);
	});
	it("one hint names every missing field, the class's lines and where it is constructed", () => {
		const hints = fixHints(output, () => src);
		expect(hints).toHaveLength(1);
		expect(hints[0]!.fix).toBe("`RowData` (lines 14-23) has no fields `filesizeParse`, `lineNumber`, `rawFilesize`; its fields are `githuburl`, `reponame`, `filesizeBytes`, `rawLine`. Use those, or add `filesizeParse`, `lineNumber`, `rawFilesize` to RowData. It is constructed at line 12: a field set in the constructor is a new constructor parameter, so update that call in the same edit.");
	});
	it("the excerpt numbers the error lines, the class and its construction", () => {
		const ex = compileExcerpts(output, () => src);
		expect(ex.map((x) => [x.from, x.from + x.lines.length - 1])).toEqual([[4, 23]]);
	});
	it("Next shows the excerpt after a write_file, and not after an edit that echoed the whole file", () => {
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const build = (tool: string, input: object, out: string) => [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "model.response", text: "", toolCalls: [{ callId: "w1", name: tool, input }] }),
			ev({ type: "tool.requested", callId: "w1", name: tool, input }),
			ev({ type: "tool.finished", callId: "w1", name: tool, ok: true, output: out }),
			ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: false, output }),
			ev({ type: "compile.hints", forSeq: 5, hints: fixHints(output, () => src), excerpts: compileExcerpts(output, () => src) }),
		].reduce(reduce, initialState());
		const afterWrite = build("write_file", { path: MAIN, content: src }, `Overwrote ${MAIN} (24 lines).`);
		const move = nextMoveLine(afterWrite, toolInputsByCallId(afterWrite), "r") ?? "";
		expect(move).toContain("failed with 3 errors");
		expect(move).toContain("2. Main.java line 7: cannot find symbol (symbol: variable lineNumber) — fixed by the same change as 1.");
		expect(move).toContain(`Those lines as the file is now`);
		expect(move).toContain("12|     return new RowData(\"u\", \"n\", 1.0, \"l\");");
		seq = 0;
		const afterEdit = build("replace_lines", { path: MAIN, start_line: 1, end_line: 1, new_text: "package x;" }, `Replaced lines 1-1 of ${MAIN} with 1 line(s).\n\nCurrent content of ${MAIN} (lines 1-24 of 24):\n 1| package x;`);
		expect(nextMoveLine(afterEdit, toolInputsByCallId(afterEdit), "r") ?? "").not.toContain("Those lines as the file is now");
	});
});

// ---- nemotron adv-v10-plan-r13 second audit ----
import { expectedRun, programArgs, programRules, statesData } from "../../src/harness/tools/expectedOutput";
import { leftoversIn, leftoversNote } from "../../src/harness/tools/leftovers";
import { chatBody } from "../../src/agent/openaiWire";
import type { ModelPort, ModelResponse, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import type { DataRows, RowFormat } from "../../src/harness/tools/outputFormat";

const REQS = [
	"Rows from all inputs are merged in argument order. A githuburl that appears again is dropped (keep the first occurrence).",
	"A row whose filesize cannot be parsed is skipped, and a message naming the file, the line number and the bad value goes to stderr.",
	"--sort=size sorts by byte size descending, --sort=name sorts by reponame case-insensitively. --top=N keeps only the first N rows after sorting.",
	"--format=csv prints a header line githuburl,reponame,filesize and plain-byte sizes instead of the default human-readable rows.",
	'A trailing summary line "Processed <N> repos, total size <human-readable>" counts only the printed rows.',
	"main accepts one or more input paths. With no arguments it uses Config.DEFAULT_INPUT as today.",
];
const FMT: RowFormat = { file: "E.java", line: 1, format: "[%s](%s),%s,%s\n", args: [{ column: "reponame", size: false }, { column: "githuburl", size: false }, { column: "reponame", size: false }, { column: "filesize", size: true }], size: { units: ["B", "KB", "MB", "GB", "TB"], base: 1024, firstUnit: "%.0f %s", larger: "%.2f %s", zero: "0 B" } };
const rows = (file: string, data: string[][]): DataRows => ({ file, header: ["githuburl", "reponame", "filesize"], rows: data.map((d, i) => ({ line: i + 2, values: { githuburl: d[0]!, reponame: d[1]!, filesize: d[2]! } })) });
const DATA: Record<string, DataRows> = {
	"repos.csv": rows("repos.csv", [["https://github.com/acme/alpha", "alpha", "512KB"], ["https://github.com/acme/beta", "beta", "1.5 MB"], ["https://github.com/acme/gamma", "Gamma Utils", "2 GB"], ["https://github.com/acme/delta", "delta", "1024"]]),
	"repos_dupes.csv": rows("repos_dupes.csv", [["https://github.com/acme/alpha", "alpha", "512KB"], ["https://github.com/acme/eta", "eta", "not-a-size"], ["https://github.com/acme/theta", "theta", "700 KB"]]),
	"repos_more.csv": rows("repos_more.csv", [["https://github.com/acme/iota", "iota", "4096"], ["https://github.com/acme/kappa", "kappa", "10 MB"]]),
};

describe("expected output is worked out from the rows", () => {
	const rules = programRules(REQS);
	it("the request's example: three rows, the summary, the bad row reported", () => {
		const r = expectedRun(rules, FMT, (f) => DATA[f], ["repos.csv", "repos_dupes.csv", "repos_more.csv", "--sort=size", "--top=3"])!;
		expect(r.stdout).toEqual([
			"[Gamma Utils](https://github.com/acme/gamma),Gamma Utils,2.00 GB",
			"[kappa](https://github.com/acme/kappa),kappa,10.00 MB",
			"[beta](https://github.com/acme/beta),beta,1.50 MB",
			"Processed 3 repos, total size 2.01 GB",
		]);
		expect(r.reported).toEqual(["not-a-size", "repos_dupes.csv"]);
		expect(r.dropped).toBe(1);
	});
	it("reads that the number of dropped duplicates is reported (r14: nothing checked it)", () => {
		expect(rules.reportDropped).toBe(false);
		expect(programRules(["A githuburl that appears again is dropped and the number of dropped duplicates is reported on stderr."]).reportDropped).toBe(true);
	});
	it("an unknown flag or a tie gives no answer", () => {
		expect(expectedRun(rules, FMT, (f) => DATA[f], ["repos.csv", "--weird"])).toBeUndefined();
		const tie = { "t.csv": rows("t.csv", [["https://a/x", "x", "1 KB"], ["https://a/y", "y", "1 KB"]]) };
		expect(expectedRun(rules, FMT, (f) => tie[f as "t.csv"], ["t.csv", "--sort=size"])).toBeUndefined();
	});
	it("reads a command's arguments up to the first shell operator", () => {
		expect(programArgs('mvn -q compile && java -cp "a:$(cat b)" x.Main repos.csv --top=3 2>&1 | head -20', "x.Main")).toEqual(["repos.csv", "--top=3"]);
		expect(programArgs('java x.Main weird.foo 2>&1; echo "exit: $?"', "x.Main")).toEqual(["weird.foo"]);
	});
	it("tells data from message words", () => {
		const all = Object.values(DATA).flatMap((d) => d.rows.map((r) => r.values));
		expect(statesData("512.00 KB", all, ["githuburl"])).toBe(true);
		expect(statesData("reponame", all, ["githuburl", "reponame"])).toBe(true);
		expect(statesData("duplicate", all, ["githuburl"])).toBe(false);
	});
});

describe("filler values are leftovers", () => {
	it("a constructor call filling two parameters with 0 or \"\" holds the step", () => {
		const src = [
			"class Main {",
			"  void f() { rows.add(new RowData(\"u\", \"n\", 1.0, line, 0, 0, \"\")); }",
			"  static class RowData {",
			"    RowData(String githuburl, String reponame, double filesizeBytes, String rawLine, double filesizeParse, int lineNumber, String rawFilesize) {}",
			"  }",
			"}",
		].join("\n");
		const found = leftoversIn("src/main/java/x/Main.java", src, "");
		expect(found).toEqual([{ line: 2, text: 'void f() { rows.add(new RowData("u", "n", 1.0, line, 0, 0, "")); }', kind: "filler", detail: '0 for filesizeParse, 0 for lineNumber, "" for rawFilesize' }]);
		expect(leftoversNote("Main.java", found)).toContain("Pass the real value for each named parameter");
		expect(leftoversIn("src/main/java/x/Main.java", src.replace('0, 0, ""', 'p, n, raw'), "")).toEqual([]);
	});
});

describe("strict schemas do not offer edit_file's script form", () => {
	it("script and files are left out, with their sentence", () => {
		const tool = { name: "edit_file", description: "Edit a file. Pass script instead of edits for a script. The harness checks the result.", inputSchema: { type: "object", properties: { path: { type: "string" }, edits: { type: "array", items: { type: "object", properties: { old_text: { type: "string" }, new_text: { type: "string" } }, required: ["old_text", "new_text"] } }, script: { type: "string" }, files: { type: "array", items: { type: "string" } } }, required: ["path"] } };
		const body = chatBody({ model: "m", messages: [], tools: [tool], strictTools: true } as never) as { tools: Array<{ function: { description: string; parameters: { properties: Record<string, unknown> } } }> };
		expect(Object.keys(body.tools[0]!.function.parameters.properties)).toEqual(["path", "edits"]);
		expect(body.tools[0]!.function.description).toBe("Edit a file. The harness checks the result.");
	});
});

describe("the harness runs the checks after its own build passes", () => {
	it("check.result lands before the next turn, the shared setup runs once", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "greenchecks-"));
		mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
		const MAIN = "src/main/java/x/Main.java";
		writeFileSync(path.join(root, MAIN), "class Main {}\n");
		const SETUP = "mvn -q compile dependency:build-classpath -Dmdep.outputFile=target/cp.txt";
		const tasks = [{ id: "t1", title: "CSV", acceptance: { kind: "none" }, covers: ["r1"], steps: [{ id: "s1", text: "Skip bad rows in `Main.java`", signal: { tool: "write_file", path: MAIN } }],
			checks: [{ kind: "run", command: `${SETUP} && java x.Main bad.csv`, expect: ["not-a-size"] }, { kind: "run", command: `${SETUP} && java x.Main bad.csv 2>&1`, expect: ["bad.csv"] }] }];
		const script: ToolCall[][] = [[{ callId: "plan", name: "task_replace", input: { tasks } }], [{ callId: "w1", name: "write_file", input: { path: MAIN, content: "class Main { int a; }\n" } }]];
		const requests: string[] = [];
		const model: ModelPort = { async complete(req): Promise<ModelResponse> { requests.push(JSON.stringify(req)); const calls = script.shift(); return { text: calls ? "" : "Done.", toolCalls: calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools: ToolPort = { specs: () => ["write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async (_n, input): Promise<ToolResult> => { const i = input as { path: string; content: string }; writeFileSync(path.join(root, i.path), i.content); return { ok: true, output: `Wrote ${i.path}` }; } };
		const ran: string[] = [];
		const verifier = new CommandVerifier(async (command) => { ran.push(command); return { ok: true, output: command === SETUP ? "" : "Skipping bad.csv line 3: not-a-size" }; });
		const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" });
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools, verifier, workspaceRoot: root, writable: true, postEditCheck: async () => ({ ok: true, command: "mvn -q test-compile", output: "" }), behavior: { ...defaultBehavior(), control } });
		await loop.run("Add CSV input. Requirements:\n1. A row whose size cannot be parsed is skipped, and a message naming the file and the bad value goes to stderr.\n2. mvn -q compile succeeds.");
		const events = await log.read();
		const results = events.filter((e) => e.type === "check.result");
		expect(results.map((e) => (e as { ok: boolean }).ok)).toEqual([true, true]);
		// One setup, then one java run: the two commands differ only by 2>&1.
		expect(ran.filter((c) => c === SETUP)).toHaveLength(1);
		expect(ran.filter((c) => c.startsWith("java x.Main"))).toHaveLength(1);
		const writeTurn = events.findIndex((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "w1");
		const nextRequest = events.findIndex((e, i) => i > writeTurn && e.type === "model.request");
		expect(events.findIndex((e) => e.type === "check.result")).toBeLessThan(nextRequest);
	});
});

// ---- nemotron adv-v10-plan-r24: checks hold the output to exact lines ----
import { rowPrefixes } from "../../src/harness/tools/expectedOutput";
import { linesOutcome, runCheckOutcome } from "../../src/harness/tools/completionChecks";

describe("r24: computed checks hold the output to its exact lines", () => {
	const rules = programRules(REQS);
	const rowsOf = (f: string) => DATA[f];
	it("every input row's printed start, bad and duplicate rows included", () => {
		const p = rowPrefixes(rules, FMT, rowsOf, ["repos_dupes.csv"])!;
		expect(p).toContain("[eta](https://github.com/acme/eta),eta,");
		expect(rowPrefixes(rules, FMT, rowsOf, ["repos.csv", "--format=csv"])).toContain("https://github.com/acme/alpha,alpha,");
	});
	it("a skipped row printed as 0 B, a header before every row and decimal bytes fail; the right output passes", () => {
		const dupes = expectedRun(rules, FMT, rowsOf, ["repos_dupes.csv"])!;
		const rowsLines = dupes.stdout.slice(0, -1);
		const prefixes = rowPrefixes(rules, FMT, rowsOf, ["repos_dupes.csv"])!;
		const good = [...dupes.stdout, "Skipping repos_dupes.csv line 3: bad filesize not-a-size"].join("\n");
		expect(linesOutcome(rowsLines, prefixes, good)).toEqual([]);
		const zero = [rowsLines[0], "[eta](https://github.com/acme/eta),eta,0 B", rowsLines[1]].join("\n");
		expect(linesOutcome(rowsLines, prefixes, zero).join(" ")).toContain('printed a line it should not: "[eta](https://github.com/acme/eta),eta,0 B"');
		const csv = expectedRun(rules, FMT, rowsOf, ["repos.csv", "--format=csv"])!;
		const csvPrefixes = rowPrefixes(rules, FMT, rowsOf, ["repos.csv", "--format=csv"])!;
		const repeated = csv.stdout.slice(1).flatMap((l) => [csv.stdout[0]!, l.replace(/(\d+)$/, "$1.0")]).join("\n");
		const msg = linesOutcome(csv.stdout, csvPrefixes, repeated).join(" ");
		expect(msg).toContain('"githuburl,reponame,filesize" printed 4 times, expected once');
		expect(msg).toContain('"https://github.com/acme/alpha,alpha,524288.0" where the line is "https://github.com/acme/alpha,alpha,524288"');
		expect(runCheckOutcome({ kind: "run", command: "x", expect: csv.stdout, lines: csv.stdout, rows: csvPrefixes }, true, csv.stdout.join("\n")).ok).toBe(true);
	});
	it("rows out of order fail", () => {
		const r = expectedRun(rules, FMT, rowsOf, ["repos.csv", "--sort=size"])!;
		const lines = r.stdout.slice(0, -1);
		expect(linesOutcome(lines, [], [...lines].reverse().join("\n")).join(" ")).toContain("lines out of order");
	});
	it("with no arguments the run prints today's rows, with no summary line", () => {
		const r = expectedRun(rules, FMT, rowsOf, [], "repos.csv")!;
		expect(r.stdout).toHaveLength(4);
		expect(r.stdout.some((l) => l.startsWith("Processed"))).toBe(false);
	});
});

import { withoutInventedWording } from "../../src/harness/tools/expectedOutput";
describe("r24: a failure check is held to what the request says", () => {
	const request = "1. Each path is chosen by extension. Any other extension is a clear error with non-zero exit.";
	it("made-up wording goes; the rejected input stays", () => {
		const r = withoutInventedWording({ kind: "run", command: "java x.T something.invalid 2>&1", expect: ["Unknown file extension: something.invalid"], exit: "nonzero" }, request);
		expect(r.check.expect).toEqual(["something.invalid"]);
		expect(r.dropped).toEqual(["Unknown file extension: something.invalid"]);
	});
	it("wording the request states stays, and a passing check is not touched", () => {
		expect(withoutInventedWording({ kind: "run", command: "java x.T a.foo", expect: ["non-zero exit"], exit: "nonzero" }, request).dropped).toEqual([]);
		expect(withoutInventedWording({ kind: "run", command: "java x.T a.csv", expect: ["Made up"] }, request).dropped).toEqual([]);
	});
	it("a check left with nothing to look for is kept as sent", () => {
		const c = { kind: "run", command: "java x.T --bad", expect: ["Invalid option"], exit: "nonzero" };
		expect(withoutInventedWording(c, request).check).toBe(c);
	});
});

// ---- nemotron adv-v10-plan-r25 ----
import { optionsReadAsInput } from "../../src/harness/tools/completionChecks";
import { clipReasons } from "../../src/context/adapters/harnessProjection";
import { leftoversIn as leftovers25 } from "../../src/harness/tools/leftovers";

describe("r25: what a check result says, and to which requirement", () => {
	const OUT = "[Gamma Utils](https://github.com/acme/gamma),Gamma Utils,2.00 GB\nProcessed 1 repos, total size 2.00 GB\nrepos_dupes.csv: line 1: bad filesize value: not-a-size\nError reading file: --sort=size: --sort=size (No such file or directory)\nError reading file: --top=1: --top=1 (No such file or directory)";
	const CMD = "java -cp x com.threadestimator.ThreadEstimator repos.csv --sort=size --top=1";
	it("an option the program opened as a file fails the check, whatever else it printed", () => {
		expect(optionsReadAsInput(CMD, OUT)).toEqual(["it read `--sort=size` and `--top=1` as input files (the output reports them as a file it could not use)"]);
		expect(runCheckOutcome({ kind: "run", command: CMD, expect: ["[Gamma Utils](https://github.com/acme/gamma),Gamma Utils,2.00 GB"] }, true, OUT).ok).toBe(false);
		expect(optionsReadAsInput(CMD, OUT.split("\n").slice(0, 3).join("\n"))).toEqual([]);
	});
	it("the runtime hint names the option, not a path to check", () => {
		expect(runtimeErrorHint("Error reading file: --sort=size: --sort=size (No such file or directory)")).toContain("read the option `--sort=size` as an input file");
		expect(runtimeErrorHint("java.nio.file.NoSuchFileException: data/x.csv")).toContain("does not exist from where the program runs");
	});
	it("a check made for one requirement judges that one only", () => {
		const ctx = { runs: [], lastEditSeq: 1, readFile: () => undefined, runResult: (_t: string, i: number) => (i === 0 ? { seq: 5, ok: true, detail: "ok" } : { seq: 5, ok: false, detail: 'output lacks "line 3"' }) };
		const task = { id: "t1", covers: ["r1", "r3"], status: "in_progress" as const, checks: [
			{ kind: "run" as const, command: "java x.T repos.csv", expect: ["a"] },
			{ kind: "run" as const, command: "java x.T repos_dupes.csv", expect: ["line 3"], for: "r3" },
		] };
		expect(judgeRequirement({ id: "r1", checks: [], text: "main accepts input paths" }, [task], ctx).status).toBe("met");
		expect(judgeRequirement({ id: "r3", checks: [], text: "A bad row is skipped" }, [task], ctx).status).toBe("unmet");
	});
	it("reasons are cut at whole entries", () => {
		const r = clipReasons(Array.from({ length: 6 }, (_, i) => `\`java com.threadestimator.ThreadEstimator input${i}.csv\`: output lacks "row ${i}"`).join("; "), 200);
		expect(r).toMatch(/; and \d more \(Current state lists them\)$/);
		expect(r).not.toMatch(/java com\.t\./);
	});
	it("`if (false)` is code that computes nothing", () => {
		const found = leftovers25("src/T.java", "class T {\n  void m() {\n    if (false) {\n      print();\n    }\n  }\n}\n", "class T {}\n");
		expect(found.some((f) => f.kind === "noop" && /never runs/.test(f.detail ?? ""))).toBe(true);
	});
});
