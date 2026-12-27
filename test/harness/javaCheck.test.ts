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
		expect(brief(found)).toEqual(["filled-unread cmd 48", "filled-unread cmd 88", "updated-unread duplicateCount 65"]);
		expect(found!.find((f) => f.line === 88)).toMatchObject({ path: TEST, lines: [89, 90, 91, 92, 93] });
	}, 60_000);

	it("the same files with the two fixed: nothing", async () => {
		const main = MAIN_SRC.replace("        // Output malformed row errors", '        System.err.println(duplicateCount + " duplicates dropped");\n        // Output malformed row errors');
		const test = TEST_SRC.replaceAll("Process proc = pb.start();", "pb.command(cmd);\n        Process proc = pb.start();").replace("pb.command(cmd);\n        Process proc = pb.start();\n        proc.getOutputStream", "Process proc = pb.start();\n        proc.getOutputStream");
		expect(main).not.toBe(MAIN_SRC);
		expect(await runJavaCheck(workspace({ [MAIN]: main, [TEST]: test }), [MAIN, TEST])).toEqual([]);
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
	const next = (o: { programOk: boolean; tests?: "red"; editAfter?: boolean; testStatus?: "unmet" }) => {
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
			ev({ type: "java.findings", files: [MAIN, TEST], findings: FINDINGS });
			ev({ type: "check.result", taskId: "t1", check: 0, command: CHECK, ok: o.programOk, detail: o.programOk ? "" : 'output lacks "1 duplicate"\nProcessed 7 repos' });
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
