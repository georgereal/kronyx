/** nemotron adv-focus-r34 (33 of 36): a total of 2.16 billion was kept in a `long`, twice, and our hint sent it back to
 *  `int`; a blind test helper was cleared because an unused one read the output; a task that came back repeated its first
 *  step. What receives a value takes the value's type; when the code builds, the data decides which type that is. */
import { describe, expect, it } from "vitest";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import type { ModelPort, SessionEvent, ToolPort } from "../../src/harness/core/contracts";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { CACHED_TOKEN_RATE, HarnessLoop } from "../../src/harness/core/loop";
import { initialState, reduce } from "../../src/harness/core/projections";
import { neededType } from "../../src/harness/tools/neededType";
import { compileFixHints } from "../../src/languages/java/compileHints";
import { narrowings } from "../../src/languages/java/numberType";
import { testLaunches } from "../../src/languages/java/testLaunch";
import { unreadProcessOutput } from "../../src/languages/java/testOutput";

/** The hint for a value of one type where another is needed, at the `^` in the source. */
function hint(source: string, from: string, to: string, more: Record<string, string> = {}): string {
	const lines = source.split("\n");
	const at = lines.findIndex((l) => l.includes("^"));
	const column = lines[at]!.indexOf("^") + 1;
	const text = source.replace("^", "");
	const files: Record<string, string> = { "/w/A.java": text, ...more };
	return compileFixHints(`[ERROR] /w/A.java:[${at + 1},${column}] incompatible types: possible lossy conversion from ${from} to ${to}`, (p) => files[p], 5, Object.keys(files)).map((h) => h.fix).join("\n");
}
const body = (line: string, rest = "") => `class A {\n  void m() {\n    ${line}\n  }\n${rest}}`;

describe("a number of one type where another is needed: what receives it changes", () => {
	it.each([
		["int", "short"], ["long", "int"], ["float", "long"], ["double", "int"], ["double", "float"],
	])("a variable, %s into %s", (from, to) => {
		const said = hint(body(`${to} total = ^value();`), from, to);
		expect(said).toContain(`\`${from} total = value();\``);
		expect(said).not.toContain(`(${to})`);
	});
	it("a parameter of the project's own method, not the call (T7-T25)", () => {
		const said = hint(body("print(^total);", "  static String print(int bytes) {\n    return \"\" + bytes;\n  }\n"), "long", "int");
		expect(said).toContain("Line 5 becomes `static String print(long bytes) {`");
		expect(said).not.toContain("(int)");
	});
	it("a constructor's parameter together with its field", () => {
		const said = hint(body("new Row(^size);", "  static class Row {\n    final int size;\n    Row(int size) { this.size = size; }\n  }\n"), "long", "int");
		expect(said).toContain("Row(long size)");
		expect(said).toContain("final long size;");
	});
	it("what a method returns", () => {
		expect(hint("class A {\n  int m(long x) {\n    return ^x * 2;\n  }\n}", "long", "int")).toContain("`long m(long x) {`");
	});
	it("a comparison takes the value's own compare", () => {
		expect(hint(body("rows.sort((a, b) -> Integer.compare(^a.size, b.size));"), "long", "int")).toContain("Long.compare(a.size, b.size)");
	});
	it("a position is the exception: Java takes only an int there, so the counter changes", () => {
		const said = hint(body("long i = 0;\n    list.get(^i);"), "long", "int");
		expect(said).toContain("Change line 3 to `int i = 0;`");
	});
	it("a library method cannot be changed, and nothing is cut without a word", () => {
		const said = hint(body("random.nextInt(^bound);"), "long", "int");
		expect(said).toContain("not declared in this project");
		expect(said).toContain("Math.toIntExact");
	});
	it("a variable of the same name in another method is not the one", () => {
		const said = hint(`class A {\n  void a(int size) { }\n  void m() {\n    int size = 0;\n    size = ^total;\n  }\n}`, "long", "int");
		expect(said).toContain("Line 4 becomes `long size = 0;`");
	});
	it("a fraction where whole numbers were printed names the lines whose text changes", () => {
		const said = hint(body('int kb = ^bytes / 1024.0;\n    System.out.printf("%d KB", kb);'), "double", "int");
		expect(said).toContain("Change line 3 to `double kb = bytes / 1024.0;`");
		expect(said).toMatch(/Line 4 prints `kb`: `%d` stops with an error/);
	});
});

describe("the code builds: the data decides", () => {
	it("reads the type from the right number", () => {
		expect(neededType("Total 2.01 GB", "Total 2.00 GB")).toMatchObject({ need: "long" });
		expect(neededType("Total 2163224576 B", "Total 2147483647 B")).toMatchObject({ need: "long" });
		expect(neededType("Total 2163224576 B", "Total -2131742720 B")).toMatchObject({ need: "long" });
		expect(neededType("average 1.5", "average 1")).toMatchObject({ need: "double" });
	});
	it("says nothing when the right number fits its type, or the lines differ in more", () => {
		expect(neededType("Total 7 rows", "Total 6 rows")).toBeUndefined();
		expect(neededType("Total 1.50 MB", "Total 1.25 MB")).toBeUndefined();
		expect(neededType("a 3000000000", "a 1 2147483647")).toBeUndefined();
	});
	const SRC = `class A {
  static void main() {
    long total = sum();
    int other = 3;
    System.out.println("Processed " + size((int) total));
  }
  static String size(int bytes) {
    return bytes + " B";
  }
}`;
	it("names a division of whole numbers where a fraction is needed", () => {
		const text = "class B {\n    static void show(int work, int days) {\n        System.out.println(work / days);\n    }\n}";
		const places = narrowings([{ path: "B.java", text }], { path: "B.java", line: 3, expr: "work / days" }, "double");
		expect(places.map((p) => p.fixed)).toEqual(["System.out.println((double) work / days);"]);
	});
	it("names every place on the value's way to the print, and no other", () => {
		const places = narrowings([{ path: "A.java", text: SRC }], { path: "A.java", line: 5, expr: "size((int) total)" }, "long");
		expect(places.map((p) => p.line).sort()).toEqual([5, 7]);
		expect(places.find((p) => p.line === 7)!.fixed).toBe("static String size(long bytes) {");
		expect(places.find((p) => p.line === 5)!.fixed).toBe('System.out.println("Processed " + size(total));');
	});
});

const MAIN = "src/main/java/com/x/Main.java";
const TEST = "src/test/java/com/x/MainTest.java";
const PROGRAM = "com.x.Main";
const RUN = `java -cp target/classes ${PROGRAM} a.csv`;
const SUM = `package com.x;
class Main {
  public static void main(String[] args) {
    long total = Reader.sum(args);
    System.out.println("Processed 3 rows, total " + size((int) total));
  }
  static String size(int bytes) {
    return bytes + " B";
  }
}
`;
function project(events: object[]) {
	let seq = 0;
	const state = events.map((e) => ({ ...e, seq: ++seq, at: "t", runId: "run" }) as unknown as SessionEvent).reduce(reduce, initialState());
	return nextMoveLine(state, toolInputsByCallId(state), "run")!;
}
const write = (callId: string, path: string, content: string) => [
	{ type: "model.response", text: "", toolCalls: [{ callId, name: "write_file", input: { path, content } }] },
	{ type: "tool.requested", callId, name: "write_file", input: { path, content } },
	{ type: "tool.finished", callId, name: "write_file", ok: true, output: `Created ${path}` },
	{ type: "harness.check", check: "build", command: "mvn -q test-compile", ok: true, output: "", files: [path] },
];
const task = (id: string, covers: string[], text: string, checks: object[], more: object = {}) => ({ type: "task.created", task: { id, title: id, acceptance: { kind: "none" }, status: "pending", evidence: [], runId: "run", dependsOn: [], covers, checks, steps: [{ id: "s1", text, status: "pending", callIds: [] }], ...more } });
const requirements = (...items: object[]) => ({ type: "requirements.set", keyed: true, requirements: items.map((r) => ({ checks: [], protects: [], ...r })) });

describe("Next, when a number is too large for its type", () => {
	const failed = { type: "check.result", taskId: "t1", check: 0, command: RUN, ok: false, detail: 'output lacks "Processed 3 rows, total 2163224576 B"\nProcessed 3 rows, total 2147483647 B' };
	const start = [
		{ type: "user.input", text: "go" },
		requirements({ id: "r1", text: "Print the total of all sizes." }),
		task("t1", ["r1"], "Write Main.java", [{ kind: "run", for: "r1", command: RUN, expect: ["Processed 3 rows, total 2163224576 B"] }]),
		{ type: "task.updated", id: "t1", to: "in_progress" },
		...write("w1", MAIN, SUM),
		failed,
		{ type: "requirement.status", id: "r1", status: "unmet", reason: `\`${RUN}\` failed: output lacks` },
	];
	it("both lines and the type, not a cast (T20-T25)", () => {
		const text = project(start);
		expect(text).toContain("2147483647");
		expect(text).toContain("static String size(long bytes) {");
		expect(text).toContain("size(total)");
		expect(text).toContain("Use `long`");
	});
	it("still there when the same check fails the same way again", () => {
		const text = project([...start, ...write("w2", MAIN, `${SUM}// a\n`), failed, ...write("w3", MAIN, `${SUM}// b\n`), failed]);
		expect(text).toContain("Use `long`");
	});
});

const helper = (name: string, reads: boolean) => `    private static String ${name}(String... args) throws Exception {
        Process p = new ProcessBuilder("java", "-cp", "target/classes", "com.x.Main").start();
${reads ? "        String out = new String(p.getInputStream().readAllBytes());\n" : ""}        p.waitFor();
        return ${reads ? "out" : '""'};
    }
`;
const twoHelpers = (first: string, second: string) => `package com.x;\nclass MainTest {\n${helper("run", false)}${helper("runDirect", true)}    @Test void sorts() throws Exception {\n        assertTrue(${first}("a.csv").contains("x"));\n    }\n    @Test void tops() throws Exception {\n        assertTrue(${second}("a.csv").contains("x"));\n    }\n}\n`;

describe("a test helper that reads nothing", () => {
	it("is named although another helper of the file reads the output (T39)", () => {
		const said = unreadProcessOutput(twoHelpers("run", "run"), "MainTest.sorts:14 expected: <true> but was: <false>");
		expect(said).toContain("line 4 starts the program as another process and nothing reads what it prints");
		expect(said).toContain("`runDirect` does read it, but these tests call `run`");
	});
	it("is judged by the tests that fail, not by the ones that pass", () => {
		expect(unreadProcessOutput(twoHelpers("runDirect", "run"), "MainTest.sorts:14 expected")).toBeUndefined();
		expect(unreadProcessOutput(twoHelpers("runDirect", "run"), "MainTest.tops:17 expected")).toContain("line 4");
	});
});

describe("how a test starts the program", () => {
	it("reads what is added through pb.command() (T33)", () => {
		const src = `package com.x;\nclass MainTest {\n    private static String run(String... args) throws Exception {\n        ProcessBuilder pb = new ProcessBuilder("java", "-cp", "target/classes", "com.x.Main");\n        pb.command().addAll(Arrays.asList(args));\n        return new String(pb.start().getInputStream().readAllBytes());\n    }\n    @Test void sorts() throws Exception {\n        assertTrue(run("a.csv", "--top=1").contains("x"));\n    }\n}\n`;
		const [l] = testLaunches(src, PROGRAM);
		expect(l?.nameless).toBeUndefined();
	});
	it("a helper that starts its own arguments as the command (T35)", () => {
		const src = `package com.x;\nclass MainTest {\n    private static String run(String... args) throws Exception {\n        Process p = new ProcessBuilder(args).start();\n        return new String(p.getInputStream().readAllBytes());\n    }\n    @Test void sorts() throws Exception {\n        assertTrue(run("a.csv").contains("x"));\n    }\n}\n`;
		expect(testLaunches(src, PROGRAM)[0]!.noRuntime).toMatchObject({ method: "run", line: 4, first: "a.csv" });
		expect(testLaunches(src.replace('run("a.csv")', 'run("java", "-cp", "x", "com.x.Main")'), PROGRAM)).toEqual([]);
	});
});

describe("what is asked for is what is missing", () => {
	it("a task whose only open part is a test asks for that test, not its first step (T43-T46)", () => {
		const back = (...after: object[]) => project([
			{ type: "user.input", text: "go" },
			requirements({ id: "r1", text: "Read the rows. Exit 0 if any row was printed, 2 if none was." }, { id: "r2", text: "--sort=size sorts." }),
			task("t1", ["r1"], "Read the rows of each input file", []),
			task("t2", ["r2"], "Sort the rows", []),
			{ type: "task.updated", id: "t1", to: "in_progress" },
			...write("w1", MAIN, SUM),
			...write("w2", TEST, "package com.x;\nclass MainTest { @Test void a() { assertTrue(true); } }\n"),
			{ type: "verifier.result", taskId: "t1", ok: true, detail: "", command: "mvn -q test" },
			{ type: "requirement.status", id: "r1", status: "open", reason: "Missing evidence for conditional exit 2. No project input produces it; a test written in this run can show it." },
			{ type: "task.updated", id: "t1", to: "pending", reason: "set aside: Missing evidence for conditional exit 2" },
			{ type: "task.updated", id: "t1", to: "in_progress" },
			...after,
		]);
		const text = back();
		expect(text).toContain("what is left of r1 is a test");
		expect(text).toContain("its exit code equals 2");
		expect(text).not.toContain("Read the rows of each input file");
		// Edits of the program instead: said, and not in the same words twice.
		const open = { type: "requirement.status", id: "r1", status: "open", reason: "Missing evidence for conditional exit 2. No project input produces it; a test written in this run can show it." };
		const once = back(...write("w3", MAIN, `${SUM}// a\n`), open);
		const twice = back(...write("w3", MAIN, `${SUM}// a\n`), open, ...write("w4", MAIN, `${SUM}// b\n`), open);
		expect(once).toContain("Your last edit changed the program and added no test");
		expect(twice).toContain("2 edits have changed the program since this was asked for");
	});
	it("a file that has to stay unchanged is never the place to add code (T6)", () => {
		const intro = (path: string) => project([
			{ type: "user.input", text: "go" },
			requirements({ id: "r1", text: "Print rows.", protects: [] }, { id: "r2", text: "Accept xlsx; Reader stays unchanged.", protects: [{ path: "src/main/java/com/x/Reader.java" }] }),
			task("t1", ["r1"], "Write Main.java", []),
			...write("w1", MAIN, SUM),
			{ type: "requirement.status", id: "r1", status: "met", reason: "ok" },
			{ type: "task.updated", id: "t1", to: "in_progress" },
			{ type: "task.updated", id: "t1", to: "done", reason: "proven: r1" },
			task("t2", ["r2"], "Take the rows from the reader", [], { steps: [{ id: "s1", text: "Take the rows of xlsx files", status: "pending", callIds: [], signal: { tool: "write_file", path } }] }),
			{ type: "task.updated", id: "t2", to: "in_progress" },
		]);
		expect(intro("src/main/java/com/x/Reader.java")).toContain("Add it to the code that is there and keep what works.");
		expect(intro(MAIN)).toContain("Add it to the code that is there in Main.java and keep what works.");
	});
});

describe("cached tokens count a fifth toward the budget", () => {
	const run = async (cachedTokens: number) => {
		let n = 0;
		const model: ModelPort = { complete: async () => ({ text: "", toolCalls: [{ callId: `w${++n}`, name: "write_file", input: { path: `src/${n}.ts`, content: "x" } }], usage: { inputTokens: 1000, outputTokens: 1, cachedTokens } }) };
		const tools: ToolPort = { specs: () => [{ name: "write_file", description: "", inputSchema: {} }], execute: async () => ({ ok: true, output: "ok" }) };
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "r", log, tools, writable: true, model, behavior: { ...defaultBehavior(), inputTokenCeiling: 5000 } }).run("do it");
		const events = await log.read();
		return { turns: events.filter((e) => e.type === "model.response").length, question: JSON.stringify(events.filter((e) => e.type === "user.question").at(-1)) };
	};
	it("the same budget lasts longer when the start of the request is reused, and the question says so", async () => {
		expect(CACHED_TOKEN_RATE).toBe(0.2);
		const [none, most] = await Promise.all([run(0), run(750)]);
		expect(most.turns).toBeGreaterThan(none.turns * 2);
		expect(most.question).toContain("counted at a fifth");
		expect(none.question).not.toContain("counted at a fifth");
	});
});

describe("messages that gave one answer whatever the code said", () => {
	const at = (line: string, message: string) => compileFixHints(`[ERROR] /w/A.java:[3,9] ${message}`, () => body(line), 3).map((h) => h.fix).join("\n");
	it("a variable without a value: where it gets one, not `= 0`", () => {
		const src = "class A {\n  int f() {\n    int n;\n    if (x()) n = 1;\n    return n;\n  }\n}";
		const said = compileFixHints("[ERROR] /w/A.java:[5,12] variable n might not have been initialized", () => src, 3)[0]!.fix;
		expect(said).toContain("It gets its value on line 4");
		expect(said).toContain("Give it the right value on that path.");
	});
	it("every exception of a method goes into its one declaration, not a line for each", () => {
		const src = "import java.io.IOException;\nclass A {\n  void read() {\n    open();\n    parse();\n    open();\n  }\n}";
		const out = [[4, "java.io.IOException"], [5, "org.x.ParseException"], [6, "java.io.IOException"]].map(([n, x]) => `[ERROR] /w/A.java:[${n},9] unreported exception ${x}; must be caught or declared to be thrown`).join("\n");
		const hints = compileFixHints(out, () => src, 5);
		expect(hints).toHaveLength(1);
		expect(hints[0]).toMatchObject({ line: 4, also: [5, 6] });
		expect(hints[0]!.fix).toContain("The calls on lines 4, 5, 6 can throw");
		expect(hints[0]!.fix).toContain("Line 3 becomes `void read() throws IOException, org.x.ParseException {`");
	});
	it("two texts under `||` are not told to be ordered", () => {
		const out = `[ERROR] /w/A.java:[3,9] bad operand types for binary operator '||'\n[ERROR]   first type:  java.lang.String\n[ERROR]   second type: java.lang.String`;
		const said = compileFixHints(out, () => body('if ("-h" || "--help") { }'), 3)[0]!.fix;
		expect(said).toContain("true or false by itself");
		expect(said).not.toContain("compareTo");
		expect(at("x();", "';' expected")).not.toContain("compareTo");
	});
});
