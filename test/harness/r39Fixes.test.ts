/**
 * nemotron adv-pkg-r39 (2026-12-26), audit fixes:
 *  1. A red test run is named in Next with every failing test, its project frame and what the exception means. The
 *     test-step move (option 1) must not shadow it (T16–T26: Next said "reqr8 s1" while the model edited the wrong thing).
 *  2. `exitValue()` called before the process ended: a runtime hint names `waitFor()` and the line.
 *  3. A sort requirement that says "case-insensitively" with a case-sensitive key comparator names the key and the fix.
 *  4. Option 1 yields while a requirement's check fails on the current code, so that requirement is named.
 */
import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce } from "../../src/harness/core/projections";
import { nextMoveLine, runtimeErrorHint, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { caseSensitiveKeyLines } from "../../src/harness/tools/caseOrder";

const MAIN = "src/main/java/com/threadestimator/ThreadEstimator.java";
const TEST = "src/test/java/com/threadestimator/ThreadEstimatorTest.java";
const SRC = "package com.threadestimator;\n\npublic class ThreadEstimator {\n    public static void main(String[] args) {}\n}\n";
const RED = [
	"[ERROR] Tests run: 9, Failures: 0, Errors: 9, Skipped: 0",
	"[ERROR] com.threadestimator.ThreadEstimatorTest.testDedupe_keepsFirstAndReportsDuplicate -- Time elapsed: 0.046 s <<< ERROR!",
	"java.lang.IllegalThreadStateException: process hasn't exited",
	"\tat java.base/java.lang.ProcessImpl.exitValue(ProcessImpl.java:452)",
	"\tat com.threadestimator.ThreadEstimatorTest.capture(ThreadEstimatorTest.java:95)",
	"\tat com.threadestimator.ThreadEstimatorTest.testDedupe_keepsFirstAndReportsDuplicate(ThreadEstimatorTest.java:120)",
	"[ERROR] com.threadestimator.ThreadEstimatorTest.testFormatCsv_headerAndPlainBytes -- Time elapsed: 0.048 s <<< ERROR!",
	"java.lang.IllegalThreadStateException: process hasn't exited",
	"\tat com.threadestimator.ThreadEstimatorTest.capture(ThreadEstimatorTest.java:95)",
].join("\n");

describe("r39: the exitValue-before-exit runtime hint", () => {
	it("names waitFor() for IllegalThreadStateException: process hasn't exited", () => {
		const hint = runtimeErrorHint("java.lang.IllegalThreadStateException: process hasn't exited");
		expect(hint).toMatch(/waitFor\(\)/);
		expect(hint).toMatch(/exitValue\(\)/);
	});
});

describe("r39: a red test run is named with every failing test (never shadowed by the test-step move)", () => {
	const build = (opts: { redTests: boolean; testStepOpen: boolean }) => {
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const task = (id: string, status: string, steps: object[], covers: string[] = []) => ({ id, title: id, acceptance: { kind: "none" }, dependsOn: [], covers, checks: [], status, evidence: [], steps, runId: "r" });
		const evs: SessionEvent[] = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "task.created", task: task("t1", "pending", [{ id: "s1", text: "Rewrite ThreadEstimator.java main", signal: { tool: "write_file", path: MAIN }, status: "pending", callIds: [] }], ["r1"]) }),
			ev({ type: "task.updated", id: "t1", to: "in_progress" }),
			ev({ type: "step.updated", taskId: "t1", stepId: "s1", to: "in_progress", callIds: [] }),
		];
		if (opts.testStepOpen) {
			evs.push(ev({ type: "task.created", task: task("t1_r8", "pending", [{ id: "s2", text: "Write JUnit tests for dedupe in ThreadEstimatorTest.java", signal: { tool: "write_file", path: TEST }, status: "pending", callIds: [] }], ["r8"]) }));
			evs.push(ev({ type: "task.updated", id: "t1_r8", to: "in_progress" }));
			evs.push(ev({ type: "step.updated", taskId: "t1_r8", stepId: "s2", to: "in_progress", callIds: [] }));
		}
		const input = { path: MAIN, content: SRC };
		evs.push(ev({ type: "model.response", text: "", toolCalls: [{ callId: "w1", name: "write_file", input }] }));
		evs.push(ev({ type: "tool.requested", callId: "w1", name: "write_file", input }));
		evs.push(ev({ type: "tool.finished", callId: "w1", name: "write_file", ok: true, output: `Wrote ${MAIN}` }));
		evs.push(ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true, output: "" }));
		evs.push(ev({ type: "step.updated", taskId: "t1", stepId: "s1", to: "done", callIds: ["w1"] }));
		if (opts.redTests) {
			const cmd = { command: "mvn -q test 2>&1" };
			evs.push(ev({ type: "model.response", text: "", toolCalls: [{ callId: "t1x", name: "run_command", input: cmd }] }));
			evs.push(ev({ type: "tool.requested", callId: "t1x", name: "run_command", input: cmd }));
			evs.push(ev({ type: "tool.finished", callId: "t1x", name: "run_command", ok: false, output: `tool error: exit 1\n${RED}` }));
		}
		const st = evs.reduce(reduce, initialState());
		return nextMoveLine(st, toolInputsByCallId(st), "r")!;
	};

	it("the red run is named with every failing test and the waitFor() cause, even with the test step open", () => {
		const next = build({ redTests: true, testStepOpen: true });
		expect(next).toMatch(/^Next: the test run/);
		expect(next).toMatch(/testDedupe_keepsFirstAndReportsDuplicate/);
		expect(next).toMatch(/testFormatCsv_headerAndPlainBytes/);
		expect(next).toMatch(/waitFor\(\)/);
		expect(next).not.toMatch(/^Next: t1_r8 s2/);
	});

	it("with the test run green the test-step move still names the step", () => {
		const next = build({ redTests: false, testStepOpen: true });
		expect(next).toMatch(/^Next: t1_r8 s2 /);
	});
});

describe("r39: a case-insensitive sort key is named", () => {
	it("a comparator on a String key without CASE_INSENSITIVE_ORDER is named with its line", () => {
		const src = "class A {\n  Comparator<Row> c = Comparator.comparing((Row r) -> r.reponame).thenComparing(r -> r.githuburl, String.CASE_INSENSITIVE_ORDER);\n  Comparator<Row> d = Comparator.comparing(Row::getReponame, String.CASE_INSENSITIVE_ORDER);\n}";
		const found = caseSensitiveKeyLines(src);
		expect(found).toHaveLength(1);
		expect(found[0]!.line).toBe(2);
		expect(found[0]!.fix).toMatch(/String\.CASE_INSENSITIVE_ORDER/);
	});
});

describe("r39: an unmet case-insensitive requirement names the case-sensitive key", () => {
	it("Next carries the comparator line and the fix when the sort check fails", () => {
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const SORT = "package com.threadestimator;\n\npublic class ThreadEstimator {\n  Comparator<Row> c = Comparator.comparing((Row r) -> r.reponame).thenComparing(r -> r.githuburl, String.CASE_INSENSITIVE_ORDER);\n}\n";
		const evs: SessionEvent[] = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "task.created", task: { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], covers: ["r1"], checks: [], status: "pending", evidence: [], steps: [{ id: "s1", text: "Rewrite ThreadEstimator.java main", signal: { tool: "write_file", path: MAIN }, status: "pending", callIds: [] }], runId: "r" } }),
			ev({ type: "task.updated", id: "t1", to: "in_progress" }),
			ev({ type: "step.updated", taskId: "t1", stepId: "s1", to: "in_progress", callIds: [] }),
			ev({ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "--sort=name sorts by reponame case-insensitively", checks: [], protectedFiles: [] }] as never }),
			ev({ type: "requirement.status", id: "r1", status: "unmet", reason: "`java com.threadestimator.ThreadEstimator --sort=name`: it failed; output lacks alpha" }),
		];
		const input = { path: MAIN, content: SORT };
		evs.push(ev({ type: "model.response", text: "", toolCalls: [{ callId: "w1", name: "write_file", input }] }));
		evs.push(ev({ type: "tool.requested", callId: "w1", name: "write_file", input }));
		evs.push(ev({ type: "tool.finished", callId: "w1", name: "write_file", ok: true, output: `Wrote ${MAIN}` }));
		evs.push(ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true, output: "" }));
		evs.push(ev({ type: "check.result", taskId: "t1", check: 0, command: "java com.threadestimator.ThreadEstimator --sort=name", ok: false, detail: "output lacks alpha" }));
		const st = evs.reduce(reduce, initialState());
		const next = nextMoveLine(st, toolInputsByCallId(st), "r")!;
		expect(next).toMatch(/^Next: r1 is not met/);
		expect(next).toMatch(/Line 4 orders/);
		expect(next).toMatch(/String\.CASE_INSENSITIVE_ORDER/);
	});
});

describe("r39: option 1 yields to a failing check", () => {
	it("a requirement check that fails on the current code is named, not the test step", () => {
		// Built on the same events as above, with a failing requirement check after the last write.
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const evs: SessionEvent[] = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "task.created", task: { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], covers: ["r1"], checks: [], status: "pending", evidence: [], steps: [{ id: "s1", text: "Rewrite ThreadEstimator.java main", signal: { tool: "write_file", path: MAIN }, status: "pending", callIds: [] }], runId: "r" } }),
			ev({ type: "task.updated", id: "t1", to: "in_progress" }),
			ev({ type: "step.updated", taskId: "t1", stepId: "s1", to: "in_progress", callIds: [] }),
			ev({ type: "task.created", task: { id: "t1_r8", title: "t1_r8", acceptance: { kind: "none" }, dependsOn: [], covers: ["r8"], checks: [], status: "pending", evidence: [], steps: [{ id: "s2", text: "Write JUnit tests in ThreadEstimatorTest.java", signal: { tool: "write_file", path: TEST }, status: "pending", callIds: [] }], runId: "r" } }),
			ev({ type: "task.updated", id: "t1_r8", to: "in_progress" }),
			ev({ type: "step.updated", taskId: "t1_r8", stepId: "s2", to: "in_progress", callIds: [] }),
			ev({ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "--sort=name sorts by reponame case-insensitively", checks: [], protectedFiles: [] }] as never }),
			ev({ type: "requirement.status", id: "r1", status: "unmet", reason: "`java com.threadestimator.ThreadEstimator --sort=name`: it failed; output lacks alpha" }),
		];
		const input = { path: MAIN, content: SRC };
		evs.push(ev({ type: "model.response", text: "", toolCalls: [{ callId: "w1", name: "write_file", input }] }));
		evs.push(ev({ type: "tool.requested", callId: "w1", name: "write_file", input }));
		evs.push(ev({ type: "tool.finished", callId: "w1", name: "write_file", ok: true, output: `Wrote ${MAIN}` }));
		evs.push(ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true, output: "" }));
		evs.push(ev({ type: "step.updated", taskId: "t1", stepId: "s1", to: "done", callIds: ["w1"] }));
		evs.push(ev({ type: "check.result", taskId: "t1", check: 0, command: "java com.threadestimator.ThreadEstimator --sort=name", ok: false, detail: "output lacks alpha" }));
		const st = evs.reduce(reduce, initialState());
		const next = nextMoveLine(st, toolInputsByCallId(st), "r")!;
		expect(next).not.toMatch(/^Next: t1_r8 s2/);
	});
});

describe("r36/r39 review: the test-step move order and wording", () => {
	let seq = 0;
	const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
	const base = (opts: { testFileWritten: boolean; reqUnmet: boolean; testRunAfterWrite?: boolean }) => {
		seq = 0;
		const evs: SessionEvent[] = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "task.created", task: { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], covers: ["r1"], checks: [], status: "pending", evidence: [], steps: [{ id: "s1", text: "Rewrite ThreadEstimator.java main", signal: { tool: "write_file", path: MAIN }, status: "pending", callIds: [] }], runId: "r" } }),
			ev({ type: "task.updated", id: "t1", to: "in_progress" }),
			ev({ type: "step.updated", taskId: "t1", stepId: "s1", to: "in_progress", callIds: [] }),
			ev({ type: "task.created", task: { id: "t1_r8", title: "t1_r8", acceptance: { kind: "none" }, dependsOn: [], covers: ["r8"], checks: [], status: "pending", evidence: [], steps: [{ id: "s2", text: "Write JUnit tests in ThreadEstimatorTest.java", signal: { tool: "write_file", path: TEST }, status: "pending", callIds: [] }], runId: "r" } }),
			ev({ type: "task.updated", id: "t1_r8", to: "in_progress" }),
			ev({ type: "step.updated", taskId: "t1_r8", stepId: "s2", to: "in_progress", callIds: [] }),
		];
		if (opts.reqUnmet) {
			evs.push(ev({ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "The program prints the summary", checks: [], protectedFiles: [] }] as never }));
			evs.push(ev({ type: "requirement.status", id: "r1", status: "unmet", reason: "`java com.threadestimator.ThreadEstimator repos.csv`: output lacks alpha" }));
		}
		const write = (id: string, path: string, content: string) => {
			const input = { path, content };
			evs.push(ev({ type: "model.response", text: "", toolCalls: [{ callId: id, name: "write_file", input }] }));
			evs.push(ev({ type: "tool.requested", callId: id, name: "write_file", input }));
			evs.push(ev({ type: "tool.finished", callId: id, name: "write_file", ok: true, output: `Wrote ${path}` }));
		};
		write("w1", MAIN, SRC);
		evs.push(ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true, output: "" }));
		evs.push(ev({ type: "step.updated", taskId: "t1", stepId: "s1", to: "done", callIds: ["w1"] }));
		if (opts.testFileWritten) write("w2", TEST, "class ThreadEstimatorTest {}\n");
		if (opts.testRunAfterWrite) {
			const cmd = { command: "mvn -q test 2>&1" };
			evs.push(ev({ type: "model.response", text: "", toolCalls: [{ callId: "t9", name: "run_command", input: cmd }] }));
			evs.push(ev({ type: "tool.requested", callId: "t9", name: "run_command", input: cmd }));
			evs.push(ev({ type: "tool.finished", callId: "t9", name: "run_command", ok: true, output: "Tests run: 9, Failures: 0, Errors: 0" }));
		}
		const st = evs.reduce(reduce, initialState());
		return nextMoveLine(st, toolInputsByCallId(st), "r")!;
	};

	it("an unmet requirement comes before the test step even when its check result is older than the last edit", () => {
		const next = base({ testFileWritten: false, reqUnmet: true });
		expect(next).toMatch(/^Next: r1 is not met/);
	});

	it("'write the tests' only while the test file does not exist", () => {
		expect(base({ testFileWritten: false, reqUnmet: false })).toMatch(/write the tests now/);
		const exists = base({ testFileWritten: true, reqUnmet: false, testRunAfterWrite: true });
		expect(exists).not.toMatch(/write the tests now/);
		expect(exists).toMatch(/test file exists/);
	});

	it("after a test-file edit that no test run has seen, Next says to run the tests", () => {
		const next = base({ testFileWritten: true, reqUnmet: false, testRunAfterWrite: false });
		expect(next).toMatch(/has not been run since your edit/);
	});
});

import { failingProjectFile } from "../../src/harness/tools/failingFile";
describe("r36/r39 review: the failing file is a project file, not a JDK frame", () => {
	it("skips the JDK frame and names the project test file", () => {
		const out = "IllegalThreadStateException: process hasn't exited\n\tat java.base/java.lang.ProcessImpl.exitValue(ProcessImpl.java:452)\n\tat com.threadestimator.ThreadEstimatorTest.capture(ThreadEstimatorTest.java:95)";
		expect(failingProjectFile(out)).toBe("ThreadEstimatorTest.java");
	});
	it("a JDK-only output names no file", () => {
		expect(failingProjectFile("\tat java.base/java.lang.ProcessImpl.exitValue(ProcessImpl.java:452)")).toBeUndefined();
	});
});

import { unreadLocals } from "../../src/languages/java/unreadRows";
describe("r36/r39 review: a local list that is filled and never read", () => {
	it("names the list the test helper fills and never passes on (`cmd` in capture)", () => {
		const text = [
			"class T {",
			"  private static String capture(String... args) throws Exception {",
			"    List<String> cmd = new ArrayList<>();",
			'    cmd.add("java");',
			"    cmd.addAll(Arrays.asList(args));",
			'    ProcessBuilder pb = new ProcessBuilder("java");',
			"    Process proc = pb.start();",
			"    return \"\";",
			"  }",
			"}",
		].join("\n");
		expect(unreadLocals(text)).toEqual([{ name: "cmd", declared: 3, filled: [4, 5] }]);
	});
	it("a list that is passed on is read", () => {
		const text = "class T {\n  void m() {\n    List<String> cmd = new ArrayList<>();\n    cmd.add(\"java\");\n    new ProcessBuilder(cmd).start();\n  }\n}";
		expect(unreadLocals(text)).toEqual([]);
	});
});

describe("r36/r39 review: the red run names a test-file list that is filled and never read", () => {
	it("Next says cmd is filled and never read", () => {
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const TESTSRC = ["class ThreadEstimatorTest {", "  private static String capture(String... args) throws Exception {", "    List<String> cmd = new ArrayList<>();", '    cmd.add("java");', "    cmd.addAll(Arrays.asList(args));", '    ProcessBuilder pb = new ProcessBuilder("java");', "    return \"\";", "  }", "}"].join("\n");
		const evs: SessionEvent[] = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "task.created", task: { id: "t1_r8", title: "t1_r8", acceptance: { kind: "none" }, dependsOn: [], covers: ["r8"], checks: [], status: "pending", evidence: [], steps: [{ id: "s2", text: "Write JUnit tests in ThreadEstimatorTest.java", signal: { tool: "write_file", path: TEST }, status: "pending", callIds: [] }], runId: "r" } }),
			ev({ type: "task.updated", id: "t1_r8", to: "in_progress" }),
			ev({ type: "step.updated", taskId: "t1_r8", stepId: "s2", to: "in_progress", callIds: [] }),
		];
		const write = { path: TEST, content: TESTSRC };
		evs.push(ev({ type: "model.response", text: "", toolCalls: [{ callId: "w1", name: "write_file", input: write }] }));
		evs.push(ev({ type: "tool.requested", callId: "w1", name: "write_file", input: write }));
		evs.push(ev({ type: "tool.finished", callId: "w1", name: "write_file", ok: true, output: `Wrote ${TEST}` }));
		const cmd = { command: "mvn -q test 2>&1" };
		evs.push(ev({ type: "model.response", text: "", toolCalls: [{ callId: "t1", name: "run_command", input: cmd }] }));
		evs.push(ev({ type: "tool.requested", callId: "t1", name: "run_command", input: cmd }));
		evs.push(ev({ type: "tool.finished", callId: "t1", name: "run_command", ok: false, output: "tool error: exit 1\n[ERROR] Tests run: 1, Failures: 0, Errors: 1\n[ERROR] ThreadEstimatorTest.testX -- Time elapsed: 0.1 s <<< ERROR!\njava.lang.IllegalThreadStateException: process hasn't exited\n\tat com.threadestimator.ThreadEstimatorTest.capture(ThreadEstimatorTest.java:8)" }));
		const st = evs.reduce(reduce, initialState());
		const next = nextMoveLine(st, toolInputsByCallId(st), "r")!;
		expect(next).toMatch(/^Next: the test run/);
		expect(next).toMatch(/`cmd` \(line 3\) is filled at lines 4, 5 and never read/);
	});
});

import { compileFixHints } from "../../src/languages/java/compileHints";
import { jdkMembers, parseJavapMethods } from "../../src/languages/java/jdkMembers";
describe("r36/r39 review: a missing method on a JDK type names the real ones", () => {
	it("parses javap's public methods with their parameter counts", () => {
		const javap = [
			"public class java.lang.ProcessBuilder {",
			"  public java.lang.ProcessBuilder(java.util.List<java.lang.String>);",
			"  public java.lang.ProcessBuilder command(java.lang.String...);",
			"  public java.util.List<java.lang.String> command();",
			"  public java.lang.ProcessBuilder command(java.util.List<java.lang.String>);",
			"  public java.lang.Process start() throws java.io.IOException;",
			"}",
		].join("\n");
		const m = parseJavapMethods(javap);
		expect(m.map((x) => `${x.name}/${x.params}`)).toEqual(["command/1", "command/0", "command/1", "start/0"]);
	});

	it("javap reads the JDK's own classes", () => {
		const members = jdkMembers("java.lang.Process");
		expect(members?.map((m) => m.name)).toEqual(expect.arrayContaining(["exitValue", "waitFor"]));
	});

	it("pb.args(args) names the ProcessBuilder methods that take that many arguments", () => {
		const src = ["package x;", "import java.util.*;", "class T {", "  void capture(String... args) throws Exception {", '    ProcessBuilder pb = new ProcessBuilder("java");', "    pb.args(args);", "  }", "}"].join("\n");
		const out = "[ERROR] /ws/src/main/java/x/T.java:[6,8] cannot find symbol\n  symbol:   method args(java.lang.String[])\n  location: variable pb of type ProcessBuilder";
		const hint = compileFixHints(out, (p) => (p.endsWith("T.java") ? src : undefined)).find((h) => h.line === 6);
		expect(hint?.fix).toMatch(/ProcessBuilder has no method `args`/);
		expect(hint?.fix).toMatch(/command\(/);
	});

	it("proc.exitCode() on a Process names exitValue()", () => {
		const src = ["package x;", "class T {", "  void m() throws Exception {", '    Process proc = new ProcessBuilder("java").start();', "    int c = proc.exitCode();", "  }", "}"].join("\n");
		const out = "[ERROR] /ws/src/main/java/x/T.java:[5,22] cannot find symbol\n  symbol:   method exitCode()\n  location: variable proc of type Process";
		const hint = compileFixHints(out, (p) => (p.endsWith("T.java") ? src : undefined)).find((h) => h.line === 5);
		expect(hint?.fix).toMatch(/exitValue\(\)/);
	});
});
