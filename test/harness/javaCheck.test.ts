/**
 * tools/javaCheck.ts and the Next order it feeds, on the program and test file a real run ended with (nemotron,
 * 2026-12-26, workspace ITDPvu): green at turn 4, three one-line program fixes left, then 24 turns on the tests.
 * `duplicateCount` was counted and never printed (r2), and `cmd` was built and never passed to ProcessBuilder.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HarnessLoop } from "../../src/harness/core/loop";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, ModelResponse, SessionEvent, ToolCall, ToolPort } from "../../src/harness/core/contracts";
import { parseSessionEvent } from "../../src/harness/core/contracts/events";
import { initialState, reduce } from "../../src/harness/core/projections";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { findingsForRequirement, renderFinding } from "../../src/languages/findings";
import type { CodeFinding } from "../../src/languages";
import { parseJavaCheck, runJavaCheck } from "../../src/languages/java/javaCheck";

const MAIN = "src/main/java/com/threadestimator/ThreadEstimator.java";
const TEST = "src/test/java/com/threadestimator/ThreadEstimatorTest.java";
const fixture = (name: string) => readFileSync(path.join(__dirname, "fixtures/javaCheck", `${name}.java.txt`), "utf8");
const MAIN_SRC = fixture("ThreadEstimator");
const TEST_SRC = fixture("ThreadEstimatorTest");

const workspace = (files: Record<string, string>): string => {
	const root = mkdtempSync(path.join(tmpdir(), "kronyx-javacheck-"));
	for (const [p, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
		writeFileSync(path.join(root, p), text);
	}
	return root;
};
const brief = (f: CodeFinding[] | undefined) => (f ?? []).map((x) => `${x.kind} ${x.name} ${x.line}`).sort();

describe("runJavaCheck reads the files with the JDK's compiler API", () => {
	it("the run's own files: the counter that is never printed and the command that is never passed on", async () => {
		const found = await runJavaCheck(workspace({ [MAIN]: MAIN_SRC, [TEST]: TEST_SRC }), [MAIN, TEST]);
		// No dependency is on the classpath here (no POI, no JUnit), and nothing else in either file is reported.
		// Its two chains without a last `else` pick a sort and a column: true, and shown only for a run that wanted an error.
		expect(brief(found).filter((x) => !x.startsWith("no-else"))).toEqual(["filled-unread cmd 48", "filled-unread cmd 88", "updated-unread duplicateCount 65"]);
		expect(found!.find((f) => f.line === 88)).toMatchObject({ path: TEST, lines: [89, 90, 91, 92, 93] });
	}, 60_000);

	it("the same files with the two fixed: nothing", async () => {
		const main = MAIN_SRC.replace("        // Output malformed row errors", '        System.err.println(duplicateCount + " duplicates dropped");\n        // Output malformed row errors');
		const test = TEST_SRC.replaceAll("Process proc = pb.start();", "pb.command(cmd);\n        Process proc = pb.start();").replace("pb.command(cmd);\n        Process proc = pb.start();\n        proc.getOutputStream", "Process proc = pb.start();\n        proc.getOutputStream");
		expect(main).not.toBe(MAIN_SRC);
		expect(brief(await runJavaCheck(workspace({ [MAIN]: main, [TEST]: test }), [MAIN, TEST]))).toEqual(["no-else h 220", "no-else sortBy 98"]);
	}, 60_000);

	it("a missing method gives the type's real ones, for a variable, a chained call, a static call and a project type", async () => {
		const src = [
			"import java.nio.file.*;",
			"class A {",
			"  int f(String... args) throws Exception {",
			'    ProcessBuilder pb = new ProcessBuilder("java");',
			"    pb.args(args);",
			"    Files.readAllLines(Path.of(args[0]))",
			"      .length();",
			"    Files.readLines(Path.of(args[0]));",
			"    new B().reponam();",
			"    pb.command(1, 2);",
			"    return pb.start().exitCode();",
			"  }",
			"}",
		].join("\n");
		const found = (await runJavaCheck(workspace({ "src/main/java/A.java": src, "src/main/java/B.java": "class B {\n  public String reponame() { return \"\"; }\n}\n" }), ["src/main/java/A.java"]))!;
		// `command(1, 2)` exists with other arguments: javac's own message covers it.
		expect(brief(found)).toEqual(["no-method args 5", "no-method exitCode 11", "no-method length 7", "no-method readLines 8", "no-method reponam 9"]);
		const of = (name: string) => found.find((f) => f.name === name)!;
		expect(of("exitCode").members![0]).toBe("exitValue()");
		expect(of("args").members).toContain("command(String[])");
		expect(of("readLines").members!.join()).toContain("readAllLines(Path)");
		expect(of("reponam")).toMatchObject({ type: "B", members: ["reponame()"] });
		expect(renderFinding(of("exitCode"))).toMatch(/^Line 11: `Process` has no method `exitCode`\. It has: `exitValue\(\)`/);
	}, 60_000);

	it("a list the project's own method returned and nothing uses (nemotron adv-focus-r24)", async () => {
		const src = [
			"import java.util.*;",
			"class A {",
			"  static List<String> read(String f) { return new ArrayList<>(List.of(f)); }",
			"  static List<String> lost(String f) { List<String> out = new ArrayList<>(); List<String> rows;",
			"    if (f.isEmpty()) { rows = List.of(); } else {",
			"      rows = read(f);",
			"    }",
			"    return out; }",
			"  static List<String> kept(String f) { List<String> rows; rows = read(f); return rows; }",
			"  static void filled(String f) { List<String> rows = read(f); rows.add(f); }",
			"  static void library(List<String> l) { List<String> part = l.subList(0, 1); }",
			"  static int size() { return 1; }",
			"  static void number() { int n = size(); }",
			"  static void alias(List<String> mine) { List<String> l = new ArrayList<>(); l = mine; l.add(\"x\"); }",
			"}",
		].join("\n");
		const found = (await runJavaCheck(workspace({ "src/main/java/A.java": src }), ["src/main/java/A.java"]))!;
		expect(brief(found)).toEqual(["result-unread rows 6"]);
		expect(renderFinding(found[0]!)).toBe("In A.java, `rows` gets what `read` returns at line 6, and nothing reads it afterwards: what `read` returned is lost there.");
	}, 60_000);

	it("a value read from an option that nothing uses, with the setter that should take it (nemotron adv-focus-r25)", async () => {
		const src = [
			"class A {",
			"  static class Rows { int topN = -1; void setTopN(int n) { topN = n; } int top() { return topN; } }",
			"  static int lost(String[] args) { int topN = -1;",
			"    for (String a : args) if (a.startsWith(\"--top=\")) topN = Integer.parseInt(a.substring(6));",
			"    return new Rows().top(); }",
			"  static int kept(String[] args) { int limit = -1; limit = args.length; return limit; }",
			"  static int inLambda(String[] args) { int[] box = {0}; box[0] = args.length; return box[0]; }",
			"}",
		].join("\n");
		const found = (await runJavaCheck(workspace({ "src/main/java/A.java": src }), ["src/main/java/A.java"]))!;
		expect(brief(found)).toEqual(["assigned-unread topN 4"]);
		expect(renderFinding(found[0]!)).toBe("In A.java, `topN` is set at line 4 and nothing reads it: that value has no effect. `setTopN(int)` at line 2 is there to take it, and nothing in the file calls it.");
		const called = src.replace("return new Rows().top();", "Rows r = new Rows(); r.setTopN(3); return r.top();");
		expect(renderFinding((await runJavaCheck(workspace({ "src/main/java/A.java": called }), ["src/main/java/A.java"]))![0]!)).not.toContain("setTopN");
		expect(findingsForRequirement(found, "--top=N keeps only the first N rows.")).toHaveLength(1);
		expect(findingsForRequirement(found, "Rows are sorted from the top down.")).toHaveLength(0);
	}, 60_000);

	it("a number a method changes in its own copy (nemotron adv-focus-r26)", async () => {
		const src = [
			"import java.util.*;",
			"class A {",
			"  static void read(List<String> rows, int dropped) { if (rows.isEmpty()) dropped++; }",
			"  static void plus(int total) { total = total + 1; }",
			"  static int back(int n) { n++; return n; }",
			"  static void shared(int[] count) { count[0]++; }",
			"  static void printed(int n) { n += 2; System.out.println(n); }",
			"  static void loop(int n) { while (n-- > 0) System.out.println(); }",
			"  static void list(List<String> rows) { rows.add(\"x\"); }",
			"}",
		].join("\n");
		const found = (await runJavaCheck(workspace({ "src/main/java/A.java": src }), ["src/main/java/A.java"]))!;
		expect(brief(found)).toEqual(["param-lost dropped 3", "param-lost total 4"]);
		expect(renderFinding(found[0]!)).toBe("In A.java, `read` changes its parameter `dropped` at line 3, and nothing reads it there: a method gets a copy of the value, so the caller's variable keeps its old value. Return the new value and use it in the caller, or keep it in a field or an object both share.");
		expect(findingsForRequirement(found, "the number of dropped duplicates is reported")).toHaveLength(1);
		expect(parseSessionEvent({ type: "java.findings", files: [], findings: found, seq: 1, at: 0, runId: "r" })).toMatchObject({ findings: [{ kind: "param-lost", type: "read" }, {}] });
	}, 60_000);

	it("a value that is used in any way is not reported", async () => {
		const src = [
			"import java.util.*;",
			"class A {",
			"  static List<String> a() { List<String> out = new ArrayList<>(); out.add(\"x\"); return out; }",
			"  static void b(List<String> given) { given.add(\"x\"); }",
			"  static void c() { List<String> l = new ArrayList<>(); l.add(\"x\"); Runnable r = () -> System.out.println(l); r.run(); }",
			"  static boolean d(String s) { Set<String> seen = new HashSet<>(); return seen.add(s); }",
			"  static int e() { int n = 0; for (int i = 0; i < 3; i++) { n++; } return n; }",
			"  static void f() { int id = 0; System.out.println(id++); }",
			"  static void g() { Map<String, Integer> m = new HashMap<>(); m.put(\"a\", 1); for (String k : m.keySet()) System.out.println(k); }",
			"  static void h() { int unused = 0; }",
			"}",
		].join("\n");
		expect(await runJavaCheck(workspace({ "src/main/java/A.java": src }), ["src/main/java/A.java"])).toEqual([]);
	}, 60_000);

	it("no Java file, or a checker that did not finish: no facts, not an empty list", async () => {
		expect(await runJavaCheck(workspace({ "a.ts": "" }), ["a.ts"])).toBeUndefined();
		expect(parseJavaCheck("KRONYX_JAVA\tfilled-unread\tA.java\t3\tcmd\t\t4,5\n", "/ws")).toBeUndefined();
	});
});

describe("a finding is tied to the requirement it explains", () => {
	const f = (name: string): CodeFinding => ({ path: MAIN, line: 1, kind: "updated-unread", name, lines: [2] });
	it("by a word of the name, not by a common one", () => {
		const r2 = "A githuburl that appears again is dropped and the number of dropped duplicates is reported on stderr.";
		const r6 = "A trailing summary line counts only the printed rows";
		expect(findingsForRequirement([f("duplicateCount")], r2)).toHaveLength(1);
		expect(findingsForRequirement([f("duplicateCount"), f("lineCount"), f("rows")], r6)).toHaveLength(0);
	});
});

describe("Next: a failing program check, then the tests", () => {
	const FINDINGS: CodeFinding[] = [
		{ path: MAIN, line: 65, kind: "updated-unread", name: "duplicateCount", lines: [72] },
		{ path: TEST, line: 88, kind: "filled-unread", name: "cmd", lines: [89, 90, 91, 92, 93] },
	];
	const RED = "tool error: exit 1\n[ERROR] Tests run: 9, Failures: 0, Errors: 9\n[ERROR] com.threadestimator.ThreadEstimatorTest.testTopN -- Time elapsed: 0.1 s <<< ERROR!\njava.lang.IllegalThreadStateException: process hasn't exited\n\tat com.threadestimator.ThreadEstimatorTest.capture(ThreadEstimatorTest.java:96)";
	const CHECK = "java com.threadestimator.ThreadEstimator repos.csv repos_dupes.csv";
	const next = (o: { programOk: boolean; tests?: "red"; editAfter?: boolean; testStatus?: "unmet"; reason?: string; findings?: CodeFinding[] }) => {
		let seq = 0;
		const evs: SessionEvent[] = [];
		const ev = (e: object) => evs.push({ ...e, seq: ++seq, at: seq, runId: "r" } as SessionEvent);
		const call = (callId: string, name: string, input: object, ok: boolean, output: string) => {
			ev({ type: "model.response", text: "", toolCalls: [{ callId, name, input }] });
			ev({ type: "tool.requested", callId, name, input });
			ev({ type: "tool.finished", callId, name, ok, output });
		};
		const green = () => {
			ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true, output: "" });
			ev({ type: "java.findings", files: [MAIN, TEST], findings: o.findings ?? FINDINGS });
			ev({ type: "check.result", taskId: "t1", check: 0, command: CHECK, ok: o.programOk, detail: o.programOk ? "" : `${o.reason ?? 'output lacks "1 duplicate"'}\nProcessed 7 repos` });
			ev({ type: "requirement.status", id: "r2", status: o.programOk ? "met" : "unmet", reason: `\`${CHECK}\`: output lacks "1 duplicate"` });
		};
		ev({ type: "user.input", text: "go" });
		const task = (id: string, covers: string[], checks: object[], step: object) => ev({ type: "task.created", task: { id, title: id, acceptance: { kind: "none" }, dependsOn: [], covers, checks, status: "pending", evidence: [], runId: "r", steps: [{ status: "pending", callIds: [], ...step }] } });
		task("t1", ["r2"], [{ kind: "run", command: CHECK, expect: ["1 duplicate"] }], { id: "s1", text: "Rewrite ThreadEstimator.java main", signal: { tool: "write_file", path: MAIN } });
		task("t8", ["r8"], [], { id: "s2", text: "Write JUnit tests in ThreadEstimatorTest.java", signal: { tool: "write_file", path: TEST } });
		// The model is on the tests task, as in the run.
		ev({ type: "task.updated", id: "t8", to: "in_progress" });
		ev({ type: "requirements.set", keyed: true, requirements: [{ id: "r2", text: "A githuburl that appears again is dropped and the number of dropped duplicates is reported on stderr", checks: [], protectedFiles: [] }, { id: "r8", text: "Add JUnit tests", checks: [], protectedFiles: [] }] });
		call("w1", "write_file", { path: MAIN, content: MAIN_SRC }, true, `Wrote ${MAIN}`);
		call("w2", "write_file", { path: TEST, content: TEST_SRC }, true, `Wrote ${TEST}`);
		green();
		if (o.testStatus) ev({ type: "requirement.status", id: "r8", status: "unmet", reason: "`mvn test` fails" });
		if (o.tests) call("t", "run_command", { command: "mvn -q test 2>&1" }, false, RED);
		if (o.editAfter) {
			const old = "        cmd.addAll(Arrays.asList(args));\n        Process proc = pb.start();\n        // Read output";
			expect(TEST_SRC).toContain(old);
			const now = TEST_SRC.replace(old, old.replace("Process proc", "pb.command(cmd);\n        Process proc"));
			call("e", "edit_file", { path: TEST, edits: [{ old_text: old, new_text: "…" }] }, true, `Edited ${TEST}: applied 1 of 1 edits.\n\nCurrent content of ${TEST} (lines 1-${now.split("\n").length} of ${now.split("\n").length}):\n${now.split("\n").map((l, i) => `${i + 1}| ${l}`).join("\n")}`);
			call("t2", "run_command", { command: "mvn -q test 2>&1" }, false, RED);
		}
		const st = evs.reduce(reduce, initialState());
		return nextMoveLine(st, toolInputsByCallId(st), "r")!;
	};

	it("tests written and not run, program check failing: the program, with its likely cause", () => {
		const line = next({ programOk: false });
		expect(line).toMatch(/^Next: r2 is not met/);
		expect(line).toMatch(/Likely cause: In ThreadEstimator\.java, `duplicateCount` \(line 65\) is updated at line 72 and never read/);
		expect(line).not.toMatch(/write the tests now|`cmd`/);
	});

	it("a list lost in the program is a cause whatever it is called, and also when the run failed (adv-focus-r24)", () => {
		const findings: CodeFinding[] = [{ path: MAIN, line: 177, kind: "result-unread", name: "rows", type: "readCsv", lines: [177] }];
		const cause = /Likely cause: In ThreadEstimator\.java, `rows` gets what `readCsv` returns at line 177/;
		expect(next({ programOk: false, findings })).toMatch(cause);
		expect(next({ programOk: false, findings, reason: 'it failed (non-zero exit); output lacks "1 duplicate"' })).toMatch(cause);
		expect(next({ programOk: false, findings, reason: "it exited 0, expected 1" })).not.toMatch(cause);
	});

	it("a count lost the same way in two methods is one cause (adv-focus-r26)", () => {
		const lost = (type: string, line: number): CodeFinding => ({ path: MAIN, line, kind: "param-lost", name: "duplicateCount", type, lines: [line] });
		const line = next({ programOk: false, findings: [lost("readCsv", 20), lost("readXlsx", 40)] });
		expect(line).toContain("Likely cause: In ThreadEstimator.java, `readCsv` changes its parameter `duplicateCount` at line 20");
		expect(line).toContain("The same in `readXlsx` (line 40).");
		expect(line.match(/changes its parameter/g)).toHaveLength(1);
	});

	it("a red test run does not hide it, even with the tests' own requirement unmet and its task active", () => {
		expect(next({ programOk: false, tests: "red", testStatus: "unmet" })).toMatch(/^Next: r2 is not met/);
	});

	it("the program passes: the red run leads, with the list the test never uses", () => {
		const line = next({ programOk: true, tests: "red" });
		expect(line).toMatch(/^Next: the test run/);
		expect(line).toMatch(/`cmd` \(line 88\) is filled at lines 89, 90, 91, 92, 93 and never read/);
	});

	it("once an edit passes the list on, it is no longer called unread", () => {
		const line = next({ programOk: true, tests: "red", editAfter: true });
		expect(line).toMatch(/^Next: the test run/);
		// `runThreadEstimator` (line 48) still has the bug; `capture` (line 88) was fixed.
		expect(line).toMatch(/`cmd` \(line 48\)/);
		expect(line).not.toMatch(/`cmd` \(line 88\)/);
	});
});

describe("the loop logs the findings after its build and hints with them", () => {
	it("a chained call with no text rule gets the type's real methods; the event survives the log", async () => {
		const src = "class A {\n  int f(ProcessBuilder pb) throws Exception {\n    return pb.start().exitCode();\n  }\n}\n";
		const root = workspace({});
		const file = "src/main/java/A.java";
		const tools: ToolPort = {
			specs: () => [{ name: "write_file", description: "", inputSchema: {} }],
			execute: async (_name, input) => {
				const i = input as { path: string; content: string };
				mkdirSync(path.dirname(path.join(root, i.path)), { recursive: true });
				writeFileSync(path.join(root, i.path), i.content);
				return { ok: true, output: `Wrote ${i.path}` };
			},
		};
		const script: ToolCall[][] = [[{ callId: "w", name: "write_file", input: { path: file, content: src } }]];
		const model: ModelPort = { async complete(): Promise<ModelResponse> { const calls = script.shift(); return { text: calls ? "" : "Done.", toolCalls: calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r", log, model, tools, workspaceRoot: root, writable: true,
			postEditCheck: async () => ({ ok: false, command: "mvn -q test-compile", output: `[ERROR] ${root}/${file}:[3,22] cannot find symbol\n  symbol:   method exitCode()\n  location: class java.lang.Process` }),
			inspectSources: (files) => runJavaCheck(root, files),
			behavior: { ...defaultBehavior(), planner: { plan: async () => ({ tasks: [], continueIds: [] }) } },
		});
		await loop.run("Fix A.");
		const events = (await log.read()) as SessionEvent[];
		const found = events.find((e) => e.type === "java.findings");
		expect(found).toMatchObject({ files: [file], findings: [{ kind: "no-method", name: "exitCode", line: 3, type: "Process" }] });
		expect(parseSessionEvent(JSON.parse(JSON.stringify(found)))).toMatchObject({ type: "java.findings", findings: (found as { findings: unknown }).findings });
		const hints = events.find((e) => e.type === "compile.hints") as { hints: Array<{ line: number; fix: string }> } | undefined;
		expect(hints?.hints.find((h) => h.line === 3)?.fix).toMatch(/exitValue\(\)/);
	}, 60_000);
});

describe("a loop over a text's matches that can run only once (nemotron adv-focus-r27 T30-T44)", () => {
	const src = (compile: string, body: string) => `import java.io.*;\nimport java.util.regex.*;\nclass A {\n  static final Pattern ROW = ${compile};\n  static int f(String given) throws Exception {\n    int n = 0;\n    ByteArrayOutputStream out = new ByteArrayOutputStream();\n${body}\n    return n;\n  }\n}\n`;
	const loop = "    String text = out.toString().trim();\n    Matcher m = ROW.matcher(text);\n    while (m.find()) { n++; }";
	const once = 'Pattern.compile("^(.*),(.*)$")';
	const check = async (code: string) => (await runJavaCheck(workspace({ "src/main/java/A.java": code }), ["src/main/java/A.java"]))!.filter((f) => f.kind === "one-match");
	it("names the pattern as it must be compiled, and the event keeps it", async () => {
		const [f] = await check(src(once, loop));
		expect(f).toMatchObject({ name: "ROW", line: 4, lines: [10], type: 'Pattern.compile("^(.*),(.*)$", Pattern.MULTILINE)' });
		expect(renderFinding(f!)).toContain('Compile it as `Pattern.compile("^(.*),(.*)$", Pattern.MULTILINE)`');
		const event = { seq: 1, at: 1, runId: "r", type: "java.findings", files: ["src/main/java/A.java"], findings: [f] };
		expect(parseSessionEvent(event as never)).toMatchObject({ findings: [f] });
	}, 60_000);
	it("silent when the pattern takes lines, the text is one line, or the text is not known to be whole", async () => {
		const quiet = await Promise.all([
			check(src('Pattern.compile("^(.*),(.*)$", Pattern.MULTILINE)', loop)),
			check(src('Pattern.compile("(?m)^(.*),(.*)$")', loop)),
			check(src('Pattern.compile("(.*),(.*)\\\\$")', loop)),
			check(src('Pattern.compile("(.*),x|(.*)$")', loop)),
			check(src(once, "    for (String line : out.toString().split(\"x\")) { Matcher m = ROW.matcher(line); while (m.find()) n++; }")),
			check(src(once, "    Matcher m = ROW.matcher(given);\n    while (m.find()) n++;")),
			check(src(once, loop.replace("while", "if"))),
		]);
		expect(quiet).toEqual([[], [], [], [], [], [], []]);
	}, 60_000);
});

/** nemotron adv-focus-r28 T7-T35: 29 turns on an enum constant without a body, read as a missing semicolon. */
describe("a type that lacks a method, and a method that overrides nothing", () => {
	const A = "src/A.java";
	const check = async (src: string) => (await runJavaCheck(workspace({ [A]: src }), [A]))!.filter((f) => f.kind === "no-impl" || f.kind === "no-override");
	const ENUM = (first: string) => ["import java.util.*;", "class A {", "  static class Row { long bytes; }", "  enum Order {", `    ${first}`, "    SIZE { @Override public Comparator<Row> by() { return Comparator.comparingLong(r -> r.bytes); } };", "    public abstract Comparator<Row> by();", "  }", "}"].join("\n");

	it("names the constant without a body and the code to give it", async () => {
		const found = await check(ENUM("DEFAULT,"));
		expect(found).toEqual([{ path: A, line: 5, kind: "no-impl", name: "DEFAULT", type: "constant", members: [expect.stringMatching(/^public Comparator<.*Row> by\(\)$/)] }]);
		const text = renderFinding(found[0]!);
		expect(text).toMatch(/`DEFAULT` is the constant without a body: each constant has to write .* itself/);
		expect(text).toMatch(/`DEFAULT \{ @Override public Comparator<.*Row> by\(\) \{ … \} \},`/);
		expect(text).toContain("`(left, right) -> 0`");
		// Not a line the harness may apply by itself.
		expect(text).not.toMatch(/becomes/);
	}, 60_000);
	it("nothing once it has one", async () => {
		expect(await check(ENUM("DEFAULT { @Override public Comparator<Row> by() { return (l, r) -> 0; } },"))).toEqual([]);
	}, 60_000);
	it("a class and an anonymous body, for any interface", async () => {
		const found = await check(["import java.util.*;", "class A implements Iterator<String> {", "  public boolean hasNext() { return false; }", "  Runnable r = new Runnable() { };", "}"].join("\n"));
		expect(found.map((f) => [f.line, f.name, f.members])).toEqual([[2, "A", ["public String next()"]], [4, "r", ["public void run()"]]]);
		expect(renderFinding(found[0]!)).toContain("`A` does not have `public String next()`, which it has to: add it inside its braces");
	}, 60_000);
	it("@Override on nothing gives the closest real method; correct code gives nothing", async () => {
		const found = await check(["import java.util.*;", "class A implements Comparator<String> {", "  @Override public int compare(String a, String b) { return 0; }", "  @Override public Comparator<String> reverse() { return null; }", "  @Override public String toString() { return null; }", "  @Override public void print() { }", "}"].join("\n"));
		expect(found.map((f) => [f.kind, f.line])).toEqual([["no-override", 4], ["no-override", 6]]);
		expect(found[0]!.members![0]).toBe("public Comparator<String> reversed()");
		expect(await check(["import java.util.*;", "abstract class A implements Comparator<String>, Runnable {", "  Comparator<String> c = new Comparator<String>() { @Override public int compare(String a, String b) { return 0; } };", "  record P(int x) implements Runnable { @Override public void run() { } @Override public int x() { return 1; } }", "  interface I { void f(); default void g() { } }", "}"].join("\n"))).toEqual([]);
	}, 60_000);
	it("a supertype that does not resolve says nothing", async () => {
		expect(await check("class A extends Missing {\n  @Override public void f() { }\n}")).toEqual([]);
	}, 60_000);
});
