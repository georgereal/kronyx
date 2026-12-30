/** nemotron adv-focus-r44: 37 of 37 gates, and a new line taken for an old one, a test blamed for the program, a file only
 *  mentioned taken for the one to write, and bad values nothing tried. */
import { describe, expect, it } from "vitest";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce } from "../../src/harness/core/projections";
import { interventions, renderInterventions } from "../../src/harness/report/interventions";
import { inferStepSignal } from "../../src/harness/planning/stepSignals";
import { unreadableValues } from "../../src/harness/tools/expectedOutput";
import { parseSize } from "../../src/harness/tools/outputFormat";
import { compileFixHints } from "../../src/languages/java/compileHints";
import { exitCodesIn } from "../../src/languages/java/testExits";

const stateOf = (events: object[]) => (events.map((e, i) => ({ seq: i + 1, at: 1, runId: "r", ...e })) as SessionEvent[]).reduce(reduce, initialState());

describe("a variable declared twice", () => {
	const OLD = ["class A {", "  void m(String[] args) {", "    String[] inputs;", "    inputs = args;", "    use(inputs);", "  }", "}"];
	const FIX = "    String[] inputs = paths.toArray(new String[0]);";
	const twice = [...OLD.slice(0, 4), FIX, ...OLD.slice(4)];
	const hint = (now: string[], line: number, green?: string[]) => compileFixHints(`[ERROR] /A.java:[${line},14] variable inputs is already defined in method m(java.lang.String[])`, () => now.join("\n"), 6, undefined, undefined, { types: [], refused: [], ...(green ? { green: () => green.join("\n") } : {}) })[0]!.fix;
	it("keeps the line the model just wrote", () => {
		const said = hint(twice, 5, OLD);
		expect(said).toMatch(/Line 5 is the one you just wrote, and line 3 .* is from before\. To keep the new value, change line 5 to `inputs = paths\.toArray\(new String\[0\]\);`/);
		expect(said).not.toMatch(/[Tt]ake line 5 out|left over/);
	});
	it("takes the older line out when the new one stands above it", () => {
		const now = ["class A {", "  void m(String[] args) {", FIX, "    String[] inputs = args;", "    use(inputs);", "  }", "}"];
		expect(hint(now, 4, ["class A {", "  void m(String[] args) {", "    String[] inputs = args;", "    use(inputs);", "  }", "}"])).toMatch(/line 4 is the older one\. Take line 4 out/);
	});
	it("does not say which is new when the past does not", () => {
		for (const green of [undefined, twice, ["class A {", "}"]]) {
			const said = hint(twice, 5, green);
			expect(said).toMatch(/If the value on line 5 is the one you want/);
			expect(said).not.toMatch(/just wrote|left over/);
		}
	});
	it("a new value of another type gets no corrected line", () => {
		const now = [...OLD.slice(0, 4), "    List<String> inputs = paths;", ...OLD.slice(4)];
		expect(hint(now, 5, OLD)).toMatch(/give the new one a name of its own/);
	});
});

describe("a JDK method that needs another first", () => {
	const code = (body: string[]) => ["import java.util.regex.*;", "class T {", "  static int run(Process p, Matcher m) throws Exception {", ...body, "  }", "}"];
	const hint = (body: string[], line: number, asked: string, on: string, type: string) => compileFixHints(`[ERROR] /T.java:[${line},12] cannot find symbol\n  symbol:   method ${asked}()\n  location: variable ${on} of type ${type}`, () => code(body).join("\n"))[0]!.fix;
	it("the variable that already holds the exit code is offered", () => {
		const said = hint(["    int finished = p.waitFor();", "    return p.exitCode();"], 5, "exitCode", "p", "java.lang.Process");
		expect(said).toMatch(/`finished` on line 4 already holds the exit code.*change line 5 to `return finished;` and leave line 4 as it is/);
	});
	it("with nothing waiting for the process, `waitFor()` is", () => {
		expect(hint(["    return p.exitCode();"], 4, "exitCode", "p", "java.lang.Process")).toMatch(/`p\.waitFor\(\)` waits for the process to end and returns its exit code/);
	});
	it("a wait with a time limit gives no exit code, and stays", () => {
		const said = hint(["    boolean ended = p.waitFor(5, TimeUnit.SECONDS);", "    return p.exitCode();"], 5, "exitCode", "p", "java.lang.Process");
		expect(said).toMatch(/The exit code is `p\.exitValue\(\)`.* on line 4 stays above it/);
		expect(said).not.toContain("already holds");
	});
	it("a wait in another method says nothing about this one", () => {
		const said = hint(["    return 0;", "  }", "  static int two(Process p) {", "    return p.exitCode();"], 7, "exitCode", "p", "java.lang.Process");
		expect(said).not.toContain("line 4");
	});
});

describe("the file a step changes", () => {
	const FILES = "src/main/java/x/Config.java\nsrc/main/java/x/Report.java\nsrc/main/java/x/Reader.java";
	const of = (text: string) => inferStepSignal(text, `${text}\n${FILES}`)?.path;
	it("is not one it only mentions", () => {
		expect(of('Add a constant COL = "size" already exists in Config. Create a new class Row holding name and size. Modify Report.main to take several files')).toBe("src/main/java/x/Report.java");
		expect(of("Extend Report to read the default from Config")).toBe("src/main/java/x/Report.java");
		expect(of("Write a loader that uses Reader")).toBeUndefined();
	});
	it("is still found where the step says so plainly", () => {
		expect(of("Rewrite the row loop in Reader.read()")).toBe("src/main/java/x/Reader.java");
		expect(of("Add a constant to Config")).toBe("src/main/java/x/Config.java");
	});
});

describe("values that cannot be read", () => {
	const reads = (v: string) => parseSize(v) !== undefined;
	it("come from the column's own form", () => {
		expect(unreadableValues(["lots", "512KB", "10"], reads)).toEqual(["x512KB", "1.2.3KB", "12/3"]);
		expect(unreadableValues(["10", "20"], reads)).toEqual(["x10", "1.2.3", "12/3"]);
	});
	it("leave out what the column does take, and need a good value to start from", () => {
		expect(unreadableValues(["512KB"], (v) => reads(v) || v.includes("/"))).toEqual(["x512KB", "1.2.3KB"]);
		expect(unreadableValues(["lots"], reads)).toEqual([]);
	});
});

describe("the exit codes a source names", () => {
	it("only what is written out", () => {
		expect(exitCodesIn('System.exit(1); // System.exit(2);\nString s = "System.exit(3)";').codes).toContain(1);
		expect(exitCodesIn("System.exit(1); // System.exit(2);").codes).toEqual([1]);
		expect(exitCodesIn("System.exit(rows == 0 ? 2 : 0);")).toEqual({ codes: [2, 0], open: false });
		expect(exitCodesIn("System.exit(run(args));").open).toBe(true);
	});
});

describe("a red test of an exit code the request asks for", () => {
	const F = "src/main/java/x/Main.java";
	const T = "src/test/java/x/MainTest.java";
	const test = `package x;\nclass MainTest {\n  @Test void exitsTwo() throws Exception {\n    Result r = run("empty.csv");\n    assertEquals(2, r.code(), "no rows");\n  }\n  @Test void countsRows() throws Exception {\n    Result r = run("a.csv");\n    assertEquals(1, count(r.out()), "rows once");\n  }\n}\n`;
	const program = (end: string) => `package x;\nclass Main {\n    public static void main(String[] args) {\n        if (args.length == 0) System.exit(1);\n        ${end}\n    }\n}\n`;
	const red = "[ERROR] x.MainTest.exitsTwo -- Time elapsed: 0.1 s <<< FAILURE!\norg.opentest4j.AssertionFailedError: no rows ==> expected: <2> but was: <0>\n\tat x.MainTest.exitsTwo(MainTest.java:5)\n\n[ERROR] x.MainTest.countsRows -- Time elapsed: 0.1 s <<< FAILURE!\norg.opentest4j.AssertionFailedError: rows once ==> expected: <1> but was: <3>\n\tat x.MainTest.countsRows(MainTest.java:9)\n\n[ERROR] Failures:\n[ERROR]   MainTest.exitsTwo:5 no rows ==> expected: <2> but was: <0>\n[ERROR]   MainTest.countsRows:9 rows once ==> expected: <1> but was: <3>\n[ERROR] Tests run: 2, Failures: 2, Errors: 0, Skipped: 0";
	const next = (end: string, status = "open") => {
		const run = (id: string) => [
			{ type: "model.response", text: "", toolCalls: [{ callId: id, name: "run_command", input: { command: "mvn test" } }] },
			{ type: "tool.requested", callId: id, name: "run_command", input: { command: "mvn test" } },
			{ type: "tool.finished", callId: id, name: "run_command", ok: false, output: `exit 1\n${red}` },
		];
		const write = (id: string, p: string, content: string) => [
			{ type: "model.response", text: "", toolCalls: [{ callId: id, name: "write_file", input: { path: p, content } }] },
			{ type: "tool.requested", callId: id, name: "write_file", input: { path: p, content } },
			{ type: "tool.finished", callId: id, name: "write_file", ok: true, output: `Created ${p}` },
			{ type: "harness.check", check: "build", command: "mvn -q test-compile", ok: true, output: "", files: [p] },
		];
		const s = stateOf([
			{ type: "user.input", text: "Write Main." },
			{ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "Rows print in order.", checks: [], protects: [] }, { id: "r2", text: "Exit 0 if a row printed, 2 if none did.", checks: [], protects: [] }] },
			{ type: "task.created", task: { id: "t1", title: "Exit", acceptance: { kind: "none" }, dependsOn: [], covers: ["r1", "r2"], status: "pending", evidence: [], steps: [{ id: "s1", text: "Exit codes", status: "pending", callIds: [] }], checks: [{ kind: "run", command: "java x.Main a.csv", expect: ["a"], exit: "zero", for: "r2" }] } },
			{ type: "task.updated", id: "t1", to: "in_progress" },
			...write("w1", F, program(end)), ...write("w2", T, test), ...run("a"), ...write("w3", T, `${test}\n`), ...run("b"), ...write("w4", T, test),
			{ type: "check.result", taskId: "t1", check: 0, command: "java x.Main a.csv", ok: true, detail: "a" }, ...run("c"),
			{ type: "requirement.status", id: "r1", status: "met", reason: "x" },
			{ type: "requirement.status", id: "r2", status, reason: status === "met" ? "x" : "exit 2 is checked by a test that has not passed yet: exitsTwo failed: x" },
		]);
		return nextMoveLine(s, toolInputsByCallId(s), "r")!;
	};
	it("names the program when no line of it exits that way", () => {
		const said = next('System.out.println("done");');
		expect(said).toMatch(/exitsTwo is right, and red: it expects exit code 2, which is what r2 asks for .*Change the program, not the test\. The program ended with 0, and no line of Main\.java exits with 2/s);
		expect(said).toMatch(/Also failing, for after it: countsRows/);
	});
	it("does not call either one wrong when the program has that exit", () => {
		const said = next("if (args.length > 5) System.exit(2);");
		expect(said).not.toMatch(/exitsTwo is right|exitsTwo[^\n]*change what it looks for/);
	});
});

describe("what the harness did, and whether it helped", () => {
	const F = "A.java";
	const hint = (error: string, source: string, fix: string) => ({ path: F, line: 3, error, source, fix });
	const turn = { type: "model.response", text: "", toolCalls: [] };
	const hints = (...h: object[]) => ({ type: "compile.hints", forSeq: 1, hints: h });
	const green = { type: "harness.check", check: "build", ok: true, files: [] };
	const EXACT = hint("int cannot be converted", "boolean b = f();", "Line 3 becomes `int b = f();`");
	const WORDS = hint("cannot find symbol", "g();", "This file declares no method `g`.");
	const of = (events: object[]) => interventions(events.map((e, i) => ({ seq: i, at: 1, runId: "r", ...e })) as never);
	it("follows each error to the build without it", () => {
		const r = of([turn, hints(EXACT, WORDS), hints(WORDS), turn, turn, green]);
		expect(r.errors["fixed-by-harness"]).toEqual({ given: 1, solved: 1, turns: 0 });
		expect(r.errors.explained).toEqual({ given: 1, solved: 1, turns: 2 });
		expect(r.returned).toEqual([]);
	});
	it("names an error that comes back, and one still open", () => {
		const r = of([turn, hints(EXACT), turn, green, turn, turn, hints(EXACT)]);
		expect(r.errors["exact-line"]).toEqual({ given: 2, solved: 1, turns: 1 });
		expect(r.returned).toEqual([{ error: EXACT.error, path: F, solvedAt: 2, backAt: 4 }]);
		expect(renderInterventions(r).join("\n")).toContain("back T4");
	});
	it("a check counts by how it ends, a task by whether it was finished", () => {
		const r = of([{ type: "check.result", taskId: "t1", check: 0, command: "x", ok: false }, { type: "check.result", taskId: "t1", check: 0, command: "x", ok: true }, { type: "check.result", taskId: "t1", check: 1, command: "y", ok: true },
			{ type: "task.updated", id: "t1", to: "pending", reason: "set aside: no progress" }, { type: "task.updated", id: "t1", to: "done" }]);
		expect(r.checks).toEqual({ failed: 1, passing: 1 });
		expect(r.setAside).toEqual({ times: 1, finished: 1 });
	});
});
