/** nemotron adv-focus-r33 (31 of 36): the program worked by T20; seventeen turns went on a test helper that started Java
 *  without the program's name, over notes that showed three of seven failures and never the error Java printed. */
import { describe, expect, it } from "vitest";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce } from "../../src/harness/core/projections";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { testLaunches } from "../../src/languages/java/testLaunch";

const PROGRAM = "com.x.Main";
const helper = (name: string) => `package com.x;
import java.util.*;
class MainTest {
    private static String run(String... args) throws Exception {
        List<String> cmd = new ArrayList<>();
        cmd.add("java");
        cmd.add("-cp");
        cmd.add(System.getProperty("java.class.path"));
${name}        for (String a : args) cmd.add(a);
        Process p = new ProcessBuilder(cmd).start();
        return new String(p.getInputStream().readAllBytes());
    }
    @Test void sorts() throws Exception {
        String out = run("a.csv", "--sort=size");
        assertTrue(out.contains("alpha,512.00 KB"), "alpha");
        assertTrue(out.contains("[gamma]"));
    }
}
`;
const one = (command: string, more = "") => `package com.x;\nclass MainTest {\n    @Test void sorts() throws Exception {\n        Process p = new ProcessBuilder(${command}).start();${more}\n    }\n}\n`;

describe("how a test starts the program", () => {
	it("a command without the program's name: the line and what to add (T24-T40)", () => {
		expect(testLaunches(helper(""), PROGRAM)).toEqual([
			{ test: "sorts", args: ["a.csv", "--sort=size"], nameless: { method: "run", line: 8, add: `cmd.add("${PROGRAM}");`, own: true }, wants: ["alpha,512.00 KB", "[gamma]"] },
		]);
	});
	it("a command that names it: the arguments the test gives", () => {
		const [l] = testLaunches(helper(`        cmd.add("${PROGRAM}");\n`), PROGRAM);
		expect(l!.nameless).toBeUndefined();
		expect(l!.args).toEqual(["a.csv", "--sort=size"]);
	});
	it("written in one list, with and without the name", () => {
		expect(testLaunches(one(`"java", "-cp", "target/classes", "${PROGRAM}", "a.csv"`), PROGRAM)[0]).toMatchObject({ args: ["a.csv"] });
		expect(testLaunches(one('"java", "-cp", "target/classes", "a.csv"'), PROGRAM)[0]!.nameless).toMatchObject({ line: 4, add: `"${PROGRAM}"`, own: false });
	});
	it("says nothing where the name may be in a variable, or another class is started", () => {
		expect(testLaunches(helper("        cmd.add(mainClass);\n"), PROGRAM)).toEqual([]);
		expect(testLaunches(helper('        cmd.add("com.x.Other");\n'), PROGRAM)).toEqual([]);
		expect(testLaunches("class MainTest { @Test void a() { new Main(); } }", PROGRAM)).toEqual([]);
	});
	it("arguments are not claimed when the test runs in another folder", () => {
		const text = helper(`        cmd.add("${PROGRAM}");\n`).replace("new ProcessBuilder(cmd).start()", "new ProcessBuilder(cmd).directory(dir).start()");
		expect(testLaunches(text, PROGRAM)[0]).not.toHaveProperty("args");
	});
});

const MAIN = "src/main/java/com/x/Main.java";
const TEST = "src/test/java/com/x/MainTest.java";
const RUN = `java -cp target/classes ${PROGRAM}`;
const RED = "[ERROR] Tests run: 1, Failures: 1, Errors: 0, Skipped: 0\n[ERROR] com.x.MainTest.sorts -- Time elapsed: 0.1 s <<< FAILURE!\norg.opentest4j.AssertionFailedError: alpha ==> expected: <true> but was: <false>\n\tat com.x.MainTest.sorts(MainTest.java:15)";
function next(testText: string, probe?: object, r1: { status: string; reason: string } = { status: "met", reason: "ok" }, passes = true, red = RED) {
	let seq = 0;
	const step = (text: string) => [{ id: "s1", text, status: "pending", callIds: [] }];
	const base = { acceptance: { kind: "none" }, status: "pending", evidence: [], runId: "run" };
	const write = (callId: string, path: string, content: string) => [
		{ type: "model.response", text: "", toolCalls: [{ callId, name: "write_file", input: { path, content } }] },
		{ type: "tool.requested", callId, name: "write_file", input: { path, content } },
		{ type: "tool.finished", callId, name: "write_file", ok: true, output: `Created ${path}` },
		{ type: "harness.check", check: "build", command: "mvn -q test-compile", ok: true, output: "", files: [path] },
	];
	const check = (n: number) => ({ type: "check.result", taskId: "t1", check: n, command: `${RUN} a.csv`, ok: passes, detail: passes ? "all expected output printed" : 'output lacks "x"' });
	const events = [
		{ type: "user.input", text: "go" },
		{ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "Reads a.csv, exits 2 when it cannot.", checks: [], protects: [] }, { id: "r2", text: "--sort=size sorts.", checks: [], protects: [] }, { id: "r3", text: "Add JUnit tests.", checks: [], protects: [] }] },
		{ type: "task.created", task: { ...base, id: "t1", title: "Program", dependsOn: [], covers: ["r1", "r2"], steps: step("Write Main.java"), checks: [{ kind: "run", for: "r1", command: `${RUN} a.csv`, expect: ["alpha"] }, { kind: "run", for: "r2", command: `${RUN} a.csv --sort=size`, expect: ["alpha"] }] } },
		{ type: "task.created", task: { ...base, id: "t2", title: "Tests", dependsOn: ["t1"], covers: ["r3"], steps: step("Write MainTest.java"), checks: [{ kind: "test", file: TEST, name: "*" }] } },
		...write("w1", MAIN, "package com.x;\nclass Main {}\n"),
		check(0), check(1),
		{ type: "requirement.status", id: "r1", ...r1 },
		{ type: "requirement.status", id: "r2", status: "met", reason: "ok" },
		{ type: "task.updated", id: "t1", to: "in_progress" },
		{ type: "task.updated", id: "t1", to: "done", reason: "proven: r1, r2" },
		{ type: "task.updated", id: "t2", to: "in_progress" },
		...write("w2", TEST, testText),
		{ type: "verifier.result", taskId: "t2", ok: false, detail: red, command: "mvn -q test" },
		...(probe ? [{ type: "test.probe", path: TEST, test: "sorts", command: RUN, args: ["a.csv", "--sort=size"], wants: ["alpha,512.00 KB", "[gamma]"], ...probe }] : []),
	].map((e) => ({ ...e, seq: ++seq, at: "t", runId: "run" }) as unknown as SessionEvent);
	const state = events.reduce(reduce, initialState());
	return nextMoveLine(state, toolInputsByCallId(state), "run")!;
}
const NAMED = helper(`        cmd.add("${PROGRAM}");\n`);

describe("Next, when tests that start the program fail", () => {
	it("names the missing program and what Java said, and nothing that points elsewhere", () => {
		const said = "Error: Could not find or load main class a.csv";
		const text = next(helper(""), { exitCode: 1, output: `${said}\nCaused by: java.lang.ClassNotFoundException: a.csv`, nameless: { method: "run", line: 8, add: "x", own: true } });
		expect(text).toContain("MainTest.java: the command in `run` does not name the program, so Java takes `a.csv` for it and the program never runs.");
		expect(text).toContain(`Run that way it prints: "${said}".`);
		expect(text).toContain(`After line 8 add the line \`cmd.add("${PROGRAM}");\`, before any argument.`);
		expect(text).not.toContain("The program checks passed for their inputs");
	});
	it("says it from the test's text alone when nothing was run", () => {
		const text = next(helper(""));
		expect(text).toContain("does not name the program");
		expect(text).not.toContain("Run that way");
	});
	it("a text the input cannot give is shown beside what the program prints for it", () => {
		const text = next(NAMED, { exitCode: 0, output: "[Gamma Utils](u),2.00 GB\nalpha,512.00 KB" });
		expect(text).toContain('sorts looks for "[gamma]", and run with that test\'s arguments (`a.csv --sort=size`) the program prints "[Gamma Utils](u),2.00 GB"');
		expect(text).toContain("correct what the test expects, or the input it uses");
	});
	it("does not blame the test while the program's own checks fail", () => {
		expect(next(NAMED, { exitCode: 0, output: "nothing" }, { status: "unmet", reason: "output lacks" }, false)).not.toContain("sorts looks for");
	});
	it("still says it when a requirement is only open for an exit code no input shows (r3 of the run)", () => {
		const open = { status: "open", reason: "no run shows exit code 2" };
		expect(next(NAMED, { exitCode: 0, output: "alpha,512.00 KB" }, open)).toContain('sorts looks for "[gamma]"');
		expect(next(NAMED, { exitCode: 0, output: "alpha,512.00 KB" }, open, false)).not.toContain("sorts looks for");
	});
	it("without a run of that command nothing is claimed about its output", () => {
		expect(next(NAMED)).not.toContain("the program prints");
	});
	it("does not call the list complete when the output was cut", () => {
		expect(next(NAMED, undefined, undefined, true, RED.replace("Failures: 1", "Failures: 7"))).toContain("1 of the 7 failures are listed");
		expect(next(NAMED)).toContain("Every failure, with its project frame");
	});
});

describe("what the harness keeps of a failed test run", () => {
	const frames = ["org.junit.jupiter.api.AssertTrue.assertTrue(AssertTrue.java:36)", ...Array.from({ length: 13 }, (_, i) => `java.base/java.lang.reflect.Method.invoke(Method.java:${i})`)];
	const seven = Array.from({ length: 7 }, (_, i) => [`[ERROR] com.x.MainTest.t${i} -- Time elapsed: 0.1 s <<< FAILURE!`, `org.opentest4j.AssertionFailedError: message ${i} ==> expected: <true> but was: <false>`, ...frames.map((f) => `\tat ${f}`), `\tat com.x.MainTest.t${i}(MainTest.java:${i + 10})`].join("\n")).join("\n");
	const check = (command: string, output: string) => new CommandVerifier(async () => ({ ok: false, output })).check({ acceptance: { kind: "command", command } } as never);
	it("all seven failures, each with its project line", async () => {
		const { detail } = await check("mvn -q test", seven);
		for (let i = 0; i < 7; i++) expect(detail).toContain(`message ${i} ==> expected: <true> but was: <false>`);
		expect(detail).toContain("MainTest.t6(MainTest.java:16)");
	});
	it("only a runaway output is cut, between lines, and its end stays", async () => {
		const rows = (n: number) => Array.from({ length: n }, (_, i) => `row ${i}`).join("\n");
		expect((await check(`${RUN} a.csv`, rows(900))).detail).toContain(rows(900));
		const lines = (await check(`${RUN} a.csv`, rows(20_000))).detail.split("\n");
		expect(lines.at(-1)).toBe("row 19999");
		expect(lines.filter((l) => !/^row \d+$/.test(l)).slice(1)).toEqual([expect.stringMatching(/^… \[\d+ characters left out here\] …$/)]);
	});
});
