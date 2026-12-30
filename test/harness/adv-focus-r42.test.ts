/** nemotron adv-focus-r42: a fix half made, two variables under one name, and tests blamed for the program. */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { knownCause, nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { shownWhole } from "../../eval/filesAt";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { initialState, reduce } from "../../src/harness/core/projections";
import { aboutWhich } from "../../src/harness/planning/planChecks";
import { restOfFix } from "../../src/harness/tools/halfFix";
import type { CodeFinding } from "../../src/languages";
import { renderFinding } from "../../src/languages/findings";
import { runJavaCheck } from "../../src/languages/java/javaCheck";
import { unreadProcessOutput } from "../../src/languages/java/testOutput";

const stateOf = (events: object[]) => (events.map((e, i) => ({ seq: i + 1, at: 1, runId: "r", ...e })) as SessionEvent[]).reduce(reduce, initialState());
const F = "src/main/java/x/Main.java";
const PARTS = [
	{ path: F, line: 3, was: "    static void read(String a) {", now: "    static List<String> bad = new ArrayList<>();", before: true as const },
	{ path: F, line: 7, was: "        List<String> bad = new ArrayList<>();", now: "        bad = new ArrayList<>();" },
];
const program = (field: boolean, local: string) => `package x;
import java.util.*;
class Main {
${field ? "    private static List<String> bad = new ArrayList<>();\n" : ""}    static void read(String a) { bad.add(a); }
    public static void main(String[] args) {
        ${local}
        for (String a : args) read(a);
        for (String b : bad) System.err.println(b);
    }
}
`;
const LOCAL = "List<String> bad = new ArrayList<>();";

describe("a fix of two edits, of which one was made", () => {
	const at = (text: string) => restOfFix(PARTS, () => text);
	it("is finished only when part of it is there and the rest has one place", () => {
		expect(at(program(true, LOCAL))).toEqual([{ path: F, line: 7, was: `        ${LOCAL}`, now: "        bad = new ArrayList<>();" }]);
		expect(at(program(false, LOCAL))).toBeUndefined();
		expect(at(program(true, "bad = new ArrayList<>();"))).toBeUndefined();
		// Gone another way, or twice there: the model's to say.
		expect(at(program(true, "var bad = List.of();"))).toBeUndefined();
		expect(at(program(true, `${LOCAL}\n        ${LOCAL}`))).toBeUndefined();
	});
	async function loop(text: string, builds: boolean) {
		const root = mkdtempSync(path.join(tmpdir(), "half-"));
		mkdirSync(path.dirname(path.join(root, F)), { recursive: true });
		writeFileSync(path.join(root, F), text);
		const log = new MemoryEventLog(() => 1);
		const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l0-supervised", autonomySource: "run" });
		const l = new HarnessLoop({
			runId: "r", log, writable: true, workspaceRoot: root, behavior: { ...defaultBehavior(), control },
			tools: { specs: () => [], execute: async () => ({ ok: true, output: "" }) }, model: { complete: async () => ({ text: "", toolCalls: [] }) },
			postEditCheck: async () => (builds || readFileSync(path.join(root, F), "utf8").includes(`{\n        ${LOCAL}`) ? { ok: true, command: "mvn -q test-compile", output: "" } : { ok: false, command: "mvn -q test-compile", output: `[ERROR] /${F}:[7,9] cannot find symbol` }),
		} as never) as unknown as { emit(e: object): Promise<void>; flushPostEditBuild(): Promise<void>; pendingBuildFiles: Set<string>; writtenSourcePaths: Set<string>; successfulMutations: number };
		await l.emit({ type: "user.input", text: "Write Main." });
		await l.emit({ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "Bad rows are named.", checks: [], protects: [] }] });
		await l.emit({ type: "harness.check", check: "build", command: "mvn -q test-compile", ok: false, output: `[ERROR] /${F}:[4,34] cannot find symbol`, files: [F] });
		const forSeq = (await log.read()).at(-1)!.seq;
		await l.emit({ type: "compile.hints", forSeq, hints: [{ path: F, line: 4, error: "cannot find symbol", fix: "One field both use.", parts: PARTS }] });
		l.pendingBuildFiles.add(F);
		l.writtenSourcePaths.add(F);
		l.successfulMutations = 1;
		await l.flushPostEditBuild();
		return { text: readFileSync(path.join(root, F), "utf8"), notes: (await log.read()).filter((e) => e.type === "steer.note") as Array<{ rule: string; text: string }> };
	}
	it("gets its other part from the harness, which says so", async () => {
		const r = await loop(program(true, LOCAL), true);
		expect(r.text).toBe(program(true, "bad = new ArrayList<>();"));
		expect(r.notes.find((n) => n.rule === "implementation.fixed")?.text).toMatch(/made one part.*made the other part: .*Main\.java line 7 is now `bad = new ArrayList/s);
	}, 60_000);
	it("keeps the model's text when the build fails with the other part", async () => {
		const r = await loop(program(true, LOCAL), false);
		expect(r.text).toBe(program(true, LOCAL));
		expect(r.notes.filter((n) => /made the other part/.test(n.text))).toEqual([]);
	}, 60_000);
});

describe("one name for two variables", () => {
	const check = async (text: string) => {
		const root = mkdtempSync(path.join(tmpdir(), "hides-"));
		mkdirSync(path.dirname(path.join(root, F)), { recursive: true });
		writeFileSync(path.join(root, F), text);
		return ((await runJavaCheck(root, [F])) ?? []).filter((f) => f.kind === "hides-field");
	};
	it("is found when the one is filled and the other read, either way round", async () => {
		const [f, ...more] = await check(program(true, LOCAL));
		expect(more).toEqual([]);
		expect(f).toMatchObject({ name: "bad", line: 7, lines: [5] });
		expect(renderFinding(f as CodeFinding)).toMatch(/the field on line 4, filled at line 5 and read by nothing, and a variable `main` makes on line 7, which is the one it reads.*Delete line 7: the field is made on line 4 already/);
		expect(renderFinding({ ...f, type: "field:4:main" } as CodeFinding)).toMatch(/Leave the type out on line 7/);
		const other = `package x;\nimport java.util.*;\nclass Main {\n  private final Map<String, List<String>> all = new HashMap<>();\n  void load(String a) {\n    Map<String, List<String>> all = new HashMap<>();\n    all.computeIfAbsent(a, k -> new ArrayList<>()).add(a);\n  }\n  void print() { System.out.println(all); }\n}\n`;
		expect(await check(other)).toMatchObject([{ name: "all", line: 6, lines: [7] }]);
	}, 60_000);
	it("is no fault when each is used for itself, or a constructor or setter takes the value", async () => {
		expect(await check(program(true, "bad = new ArrayList<>();"))).toEqual([]);
		expect(await check(`package x;\nclass Main {\n  private int n;\n  Main(int n) { this.n = n; }\n  void set(int m) { int n = m + 1; this.n = n; }\n  int n() { return n; }\n}\n`)).toEqual([]);
		expect(await check(`package x;\nimport java.util.*;\nclass Main {\n  private final List<String> out = new ArrayList<>();\n  void a() { out.add("a"); }\n  List<String> b() { List<String> out = new ArrayList<>(); out.add("b"); return out; }\n  List<String> all() { return out; }\n}\n`)).toEqual([]);
	}, 60_000);
});

describe("a test that cannot see the output", () => {
	const test = (run: string, look: string) => `class T {\n  static Result run(String a) throws Exception {\n    ProcessBuilder pb = new ProcessBuilder("java", "x.Main", a);\n    ${run}\n    return new Result(p.waitFor(), out);\n  }\n  @Test void prints() throws Exception {\n    ${look}\n  }\n}\n`;
	it("says so for inheritIO, and for reading everything and keeping nothing", () => {
		expect(unreadProcessOutput(test("pb.inheritIO();\n    Process p = pb.start();\n    String out = \"\";", 'assertTrue(run("a").out.contains("x"));'))).toMatch(/line 5 starts the program.*`inheritIO\(\)` sends it to the terminal/s);
		const none = "Process p = pb.start();\n    var b = new java.io.ByteArrayOutputStream();\n    b.write(p.getInputStream().readAllBytes(), 0, p.getInputStream().available());\n    String out = b.toString();";
		expect(unreadProcessOutput(test(none, 'assertTrue(run("a").out.contains("x"));'))).toMatch(/keeps none of it.*0 bytes/s);
	});
	it("leaves a test of the exit code alone, and one that reads", () => {
		expect(unreadProcessOutput(test("pb.inheritIO();\n    Process p = pb.start();\n    int out = 0;", 'assertEquals(2, run("a").code);'))).toBeUndefined();
		expect(unreadProcessOutput(test("Process p = pb.start();\n    String out = new String(p.getInputStream().readAllBytes());", 'assertTrue(run("a").out.contains("x"));'))).toBeUndefined();
	});
});

describe("a red test and a requirement that fail for one reason", () => {
	const items = [
		{ id: "r1", text: "Rows are printed as name,size in input order." },
		{ id: "r2", text: "A row with an unreadable size is skipped, and the bad value goes to stderr with name and line." },
		{ id: "r3", text: "--sort=size sorts by size descending, --sort=name by name." },
		{ id: "r4", text: "Add JUnit tests for bad rows." },
	];
	it("is told by the words only one requirement has", () => {
		expect(aboutWhich(items, "test Unreadable Skipped name,size bad value")?.id).toBe("r2");
		expect(aboutWhich(items, "test name,size")).toBeUndefined();
	});
	const T = "src/test/java/x/MainTest.java";
	const test = `package x;\nclass MainTest {\n  @Test void skipsUnreadable() throws Exception {\n    Result r = run("bad.csv");\n    assertTrue(r.stderr.contains("bad value"), "bad value on stderr: " + r.stderr);\n  }\n  static Result run(String a) throws Exception {\n    Process p = new ProcessBuilder("java", "-cp", "target/classes", "x.Main", a).start();\n    return new Result(new String(p.getInputStream().readAllBytes()), new String(p.getErrorStream().readAllBytes()), p.waitFor());\n  }\n}\n`;
	const red = `[ERROR] x.MainTest.skipsUnreadable -- Time elapsed: 0.1 s <<< FAILURE!\norg.opentest4j.AssertionFailedError: bad value on stderr:  ==> expected: <true> but was: <false>\n\tat x.MainTest.skipsUnreadable(MainTest.java:5)\n\n[ERROR] Failures:\n[ERROR]   MainTest.skipsUnreadable:5 bad value on stderr:  ==> expected: <true> but was: <false>\n[ERROR] Tests run: 1, Failures: 1, Errors: 0, Skipped: 0`;
	const events = (ok: boolean) => [
		{ type: "user.input", text: "Write Main." },
		{ type: "requirements.set", keyed: true, requirements: items.map((r) => ({ ...r, checks: [], protects: [] })) },
		{ type: "task.created", task: { id: "t1", title: "Bad rows", acceptance: { kind: "none" }, dependsOn: [], covers: ["r2"], status: "pending", evidence: [], steps: [{ id: "s1", text: "Skip bad rows", status: "pending", callIds: [] }], checks: [{ kind: "run", command: "java x.Main bad.csv", expect: ["nope"], exit: "zero", for: "r2" }] } },
		{ type: "task.created", task: { id: "t2", title: "Tests", acceptance: { kind: "none" }, dependsOn: [], covers: ["r4"], status: "pending", evidence: [], steps: [{ id: "s1", text: `Write the tests in ${T}`, status: "pending", callIds: [] }], checks: [{ kind: "test", file: T, name: "*" }] } },
		// The task of the bad rows was set aside; the tests are up (r42 T54-T62).
		{ type: "task.updated", id: "t1", to: "in_progress" },
		{ type: "task.updated", id: "t1", to: "pending", reason: "set aside: no progress" },
		{ type: "task.updated", id: "t2", to: "in_progress" },
		...[[F, program(true, LOCAL)], [T, test]].flatMap(([p, content], i) => [
			{ type: "model.response", text: "", toolCalls: [{ callId: `w${i}`, name: "write_file", input: { path: p, content } }] },
			{ type: "tool.requested", callId: `w${i}`, name: "write_file", input: { path: p, content } },
			{ type: "tool.finished", callId: `w${i}`, name: "write_file", ok: true, output: `Created ${p}` },
		]),
		{ type: "harness.check", check: "build", command: "mvn -q test-compile", ok: true, output: "", files: [F, T] },
		{ type: "java.findings", findings: [{ path: F, line: 7, kind: "hides-field", name: "bad", type: "field:4:main", lines: [5] }], files: [F] },
		{ type: "check.result", taskId: "t1", check: 0, command: "java x.Main bad.csv", ok, detail: ok ? "nope" : 'output lacks "nope"\nrow 1', ...(ok ? {} : { traced: "The harness ran it again and followed the row of `nope`, which is missing from the output.\nThe last of them put it into `bad`, and no later line took it out: what should print it does not read that `bad`, or never runs." }) },
		{ type: "requirement.status", id: "r2", status: ok ? "met" : "unmet", reason: "x" },
		{ type: "model.response", text: "", toolCalls: [{ callId: "m", name: "run_command", input: { command: "mvn test" } }] },
		{ type: "tool.requested", callId: "m", name: "run_command", input: { command: "mvn test" } },
		{ type: "tool.finished", callId: "m", name: "run_command", ok: false, output: `exit 1\n${red}` },
	];
	it("sends the model to the program, with the cause, and leaves the test as it is", () => {
		const s = stateOf(events(false));
		expect(knownCause(s, toolInputsByCallId(s))?.text).toMatch(/followed `nope`: it went into `bad` and never came out\. In Main\.java, `bad` is two variables with one name/);
		const next = nextMoveLine(s, toolInputsByCallId(s), "r")!;
		expect(next).toMatch(/skipsUnreadable is red because the program does not do what r2 says yet/);
		expect(next).toMatch(/Change the program, not the test\..*two variables with one name/s);
	});
	it("says nothing of the kind when the requirement's check passes", () => {
		const s = stateOf(events(true));
		expect(nextMoveLine(s, toolInputsByCallId(s), "r")!).not.toMatch(/Change the program, not the test/);
	});
});

it("a tool result that shows a whole file is that file", () => {
	expect(shownWhole("Edited A.java: applied 1 of 1 edits.\n\nCurrent content of A.java (lines 1-3 of 3):\n1| a\n2| \n3|   b\n\nmore")).toBe("a\n\n  b");
	expect(shownWhole("(lines 1-2 of 9):\n1| a\n2| b")).toBeUndefined();
});
