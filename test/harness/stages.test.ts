/** One requirement, one task, and only that one in front of the model (nemotron adv-focus-r9, r10: the whole program
 *  written in the first call, then 30 turns of repair, with six tasks "in progress" at once). */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { requestForTask } from "../../src/context/adapters/harnessProjection";
import type { Task } from "../../src/harness/core/contracts";
import { planProgress } from "../../src/harness/core/runner";
import { stagePlan } from "../../src/harness/planning/stages";
import { rowReader } from "../../src/languages/java/project";
import { emptyOrigin, givingUpLines, readStop, stopPlan } from "../../src/languages/java/stopValues";

const REQS = [
	{ id: "r1", text: "main reads the .csv paths it is given and prints one line per row." },
	{ id: "r2", text: "A githuburl that appears again is dropped." },
	{ id: "r3", text: "A row whose filesize cannot be parsed is skipped, and a message goes to stderr." },
	{ id: "r4", text: "--sort=size sorts by byte size descending." },
	{ id: "r5", text: "mvn test passes." },
	{ id: "r6", text: "Add JUnit tests for the sort." },
	{ id: "done", text: "running it prints the rows" },
];
const task = (id: string, covers: string[], checks: unknown[] = [], extra: object = {}) => ({ id, title: id, covers, checks, dependsOn: [], status: "pending", evidence: [], acceptance: { kind: "none" }, steps: [{ id: "s1", text: `do ${id}`, status: "pending", callIds: [], signal: { tool: "write_file", path: "src/Main.java" } }], ...extra }) as unknown as Task;
const run = (args: string, forReq?: string) => ({ kind: "run", command: `java Main ${args}`, expect: ["x"], ...(forReq ? { for: forReq } : {}) });
const stage = (tasks: Task[]) => stagePlan(tasks, { requirements: REQS, isTests: (t) => /JUnit/.test(t), isBuildOnly: (r) => r.id === "r5", judge: () => undefined, mint: (b) => b, programFile: "src/Main.java" });

describe("the board, one task per requirement", () => {
	const board = stage([task("t1", ["r1", "r2", "r3", "r5"], [run("a.csv", "r1"), run("b.csv", "r3"), run("a.csv b.csv", "r2")]), task("t2", ["r4"], [run("--sort=size")], { needs: "the rows of t1" }), task("t3", ["r6"]), task("example", ["done"])])!;
	it("splits what one task held, bad rows before what runs on the same input, tests and the build last", () => {
		expect(board.map((t) => [t.id, t.covers!.join()])).toEqual([["t1", "r1"], ["t1_r3", "r3"], ["t1_r2", "r2"], ["t2", "r4"], ["t3", "r6"], ["t1_r5", "r5"], ["example", "done"]]);
	});
	it("gives each its own check, and the one before it to wait for", () => {
		expect(board.map((t) => (t.checks ?? []).map((c) => (c as { command: string }).command.slice(10)))).toEqual([["a.csv"], ["b.csv"], ["a.csv b.csv"], ["--sort=size"], [], [], []]);
		expect(board.slice(1, 5).map((t) => t.dependsOn)).toEqual([["t1"], ["t1_r3"], ["t1_r2"], ["t2"]]);
	});
	it("asks for that requirement and nothing else, and keeps a step that already did", () => {
		expect(board[0]!.steps.map((s) => s.text)).toEqual(["In Main.java: main reads the .csv paths it is given and prints one line per row."]);
		expect(board[3]!.steps[0]!.text).toBe("do t2");
		expect(board[3]!.needs).toBe("the rows of t1");
	});
	it("does not assign the first helper file to every split requirement", () => {
		const steps = [{ id: "s1", text: "Create Row.java", status: "pending", callIds: [], signal: { tool: "write_file", path: "src/Row.java" } }];
		const split = stage([task("t1", ["r1", "r2"], [], { steps })])!;
		expect(split[0]!.steps[0]!.signal?.path).toBe("src/Main.java");
		expect(split[1]!.steps[0]!.signal).toEqual({ tool: "edit_file" });
		expect(split[1]!.steps[0]!.text).not.toContain("Row.java");
	});
	it("keeps the code the other tasks wait for first (nemotron adv-focus-r24)", () => {
		const step = (text: string) => ({ steps: [{ id: "s1", text, status: "pending", callIds: [] }] });
		const plan = (needs: string[]) => stagePlan([
			task("t1", ["r4"], [run("--sort=size")], step("Add src/Runner.java with a method that returns the rows")),
			...["r1", "r2", "r3"].map((r) => task(`t1_${r}`, [r], [run(r)], { dependsOn: needs, ...step(`do ${r}`) })),
			task("t3", ["r6"], [], { dependsOn: needs }),
		], { requirements: REQS, isTests: (t) => /JUnit/.test(t), isBuildOnly: (r) => r.id === "r5", judge: () => undefined, mint: (b) => b, programFile: "src/Main.java", fileIn: (t) => /\S+\.java/.exec(t)?.[0] })!;
		const b = plan(["t1"]);
		expect(b.map((t) => [t.id, t.covers!.join()])).toEqual([["t1", "r1"], ["t1_r3", "r3"], ["t1_r2", "r2"], ["t1_r4", "r4"], ["t3", "r6"]]);
		expect(b[0]!.steps.map((s) => [s.id, s.signal?.tool, s.signal?.path])).toEqual([["s1", "write_file", "src/Runner.java"], ["s2", "edit_file", undefined]]);
		expect(b[0]!.dependsOn).toEqual([]);
		expect(b[0]!.checks).toHaveLength(1);
		// Its own requirement keeps its place, in the request's words, with its check.
		expect(b[3]!.steps.map((s) => s.text)).toEqual(["--sort=size sorts by byte size descending."]);
		expect(b[3]!.checks).toHaveLength(1);
		// Nothing waits for it: the requirements' own order.
		expect(plan([]).map((t) => t.id)).toEqual(["t1_r1", "t1_r3", "t1_r2", "t1", "t3"]);
	});
	it("a code step only a write can finish", () => {
		const b = stage([task("t1", ["r1"], [], { steps: [{ id: "s1", text: "Return 0", status: "pending", callIds: [] }] }), task("t2", ["r4"]), task("t3", ["r6"], [], { steps: [{ id: "s1", text: "Add tests", status: "pending", callIds: [] }] })])!;
		expect(b[0]!.steps[0]!.signal).toEqual({ tool: "edit_file" });
		// Tests are written too: reading a test file closed the step.
		expect(b[2]!.steps[0]!.signal).toEqual({ tool: "edit_file" });
	});
	it("leaves a request with one thing to build as it is", () => expect(stage([task("t1", ["r1", "r5"])])).toBeUndefined());
});

describe("the request while one task is up", () => {
	const TEXT = `Extend Main into a report tool. Requirements:\n${REQS.slice(0, 6).map((r, i) => `${i + 1}. ${r.text}`).join("\n")}\nDone means: running it with --sort=size prints the rows.`;
	const at = (met: string[], text = TEXT) => requestForTask(text, { requirements: { items: REQS, status: Object.fromEntries(met.map((m) => [m, { status: "met" }])) } } as never);
	it("is shown whole, with one line that says it is done one requirement at a time", () => {
		expect(at([]).startsWith(`${TEXT}\n(These requirements are done one at a time`)).toBe(true);
	});
	it("does not change from task to task, so the start of the request stays cached", () => expect(at(["r1", "r3"])).toBe(at([])));
	it("a message that lists something else stays as written", () => expect(at([], "1. one thing\n2. and another")).toBe("1. one thing\n2. and another"));
});

describe("the chat's progress strip", () => {
	it("says what is done, what is up and what comes later", () => {
		const t = (id: string, status: string, x: object = {}) => ({ id, title: id, status, origin: "plan", dependsOn: [], steps: [], covers: [id], ...x });
		const state = { ledger: { order: ["r1", "r2", "r3", "x1"], tasks: { r1: t("r1", "done"), r2: t("r2", "in_progress"), r3: t("r3", "pending"), x1: t("x1", "in_progress", { origin: "divergence" }) } }, requirements: { keyed: true, items: REQS, status: {} } } as never;
		expect(planProgress(state)!.tasks.map((x) => x.status)).toEqual(["done", "now", "later"]);
	});
});

describe("a printed row, taken apart by the harness's own code", () => {
	it("is made from the printf that prints it, a repeated argument once", () => {
		const code = rowReader('System.out.printf("[%s](%s),%s,%s\\n", reponame, githuburl, reponame, formattedSize);')!;
		expect(code).toContain('compile("\\\\[(.*?)\\\\]\\\\((.*?)\\\\),\\\\1,(.*)")');
		expect(code).toMatch(/String reponame = m\.group\(1\);\s+String githuburl = m\.group\(2\);\s+String formattedSize = m\.group\(3\);/);
	});
	it("not when an argument has no name of its own", () => expect(rowReader('System.out.printf("%s,%s\\n", a.b(), c);')).toBeUndefined());
});

describe("a failing run, stopped where it gave up", () => {
	const SRC = `import java.util.*;
public class Main {
    record Row(String name) { }
    public static void main(String[] args) {
        List<Row> rows = new ArrayList<>(List.of(new Row("a")));
        for (String path : args) {
            String ext = path.contains(".") ? path.substring(path.lastIndexOf('.')) : "";
            if (!ext.equals(".csv")) {
                System.err.println("Error: unsupported file extension: " + ext);
                System.exit(1);
            }
        }
    }
}
`;
	const jdk = (() => { try { execFileSync("javac", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();
	it("looks at the message it printed and at every exit", () => {
		expect(givingUpLines(SRC, "Error: unsupported file extension: ")).toEqual([9, 10]);
		expect(givingUpLines(SRC, "something else")).toEqual([10]);
	});
	it.skipIf(!jdk)("reads the variables there", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "stop-"));
		mkdirSync(path.join(root, "target/classes"), { recursive: true });
		writeFileSync(path.join(root, "Main.java"), SRC);
		execFileSync("javac", ["-g", "-d", "target/classes", "Main.java"], { cwd: root, stdio: "ignore" });
		const plan = await stopPlan('mvn -q compile && java -cp "target/classes" Main a.csv --sort=size', SRC, "Error: unsupported file extension: ");
		const at = readStop(execFileSync("bash", ["-c", plan!.command], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))!;
		expect(at).toMatchObject({ line: 10, method: "main" });
		expect(at.values).toEqual([
			{ name: "ext", value: '""' }, { name: "path", value: '"--sort=size"' },
			{ name: "rows", value: '1 element, the first is Main.Row{name="a"}' }, { name: "args", value: '["a.csv", "--sort=size"]' },
		]);
	}, 60_000);
	it("an exit over an empty value points at where the value came from", () => {
		const main = (set: string, test: string) => ({ path: "src/Main.java", text: `class Main {\n  public static void main(String[] a) {\n    ${set}\n    if (${test}) {\n      System.exit(2);\n    }\n  }\n  private static List<String> load(String[] a) {\n    return null;\n  }\n}` });
		const runner = { path: "src/Runner.java", text: "class Runner {\n  // process(args) reads\n  static Result process(String[] a) {\n    return new Result();\n  }\n}" };
		const at = (f: { path: string; text: string }, value: string, name = "r") => emptyOrigin([f, runner], { path: f.path, line: 5, values: [{ name: "a", value: '["x"]' }, { name, value }] });
		expect(at(main("Result r = Runner.process(a);", "r.rows.isEmpty()"), "Result{rows=empty, dropped=0}")).toEqual({ name: "r.rows", line: 3, call: "Runner.process", path: "src/Runner.java", declared: 3 });
		expect(at(main("List<String> r = load(a);", "r.isEmpty()"), "empty")).toEqual({ name: "r", line: 3, call: "load", path: "src/Main.java", declared: 8 });
		expect(at(main("List<String> r = new ArrayList<>(); r.add(a[0]);", "r.isEmpty()"), "empty")).toEqual({ name: "r", line: 3, fills: [3] });
		// Not what the condition tests, not empty, or from code that is not the project's.
		expect(at(main("Result r = Runner.process(a);", "a.length > 3"), "Result{rows=empty}")).toBeUndefined();
		expect(at(main("Result r = Runner.process(a);", "r.rows.isEmpty()"), "Result{rows=2 elements}")).toBeUndefined();
		expect(at(main("List<String> r = Files.list(a);", "r.isEmpty()"), "empty")).toBeUndefined();
	});
	it("no stop for a command that does not start the program", async () => expect(await stopPlan("mvn -q test", SRC, "")).toBeUndefined());
});
