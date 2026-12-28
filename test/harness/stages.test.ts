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
import { givingUpLines, readStop, stopPlan } from "../../src/languages/java/stopValues";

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
	it("leaves a request with one thing to build as it is", () => expect(stage([task("t1", ["r1", "r5"])])).toBeUndefined());
});

describe("the request, as the current task sees it", () => {
	const TEXT = `Extend Main into a report tool. Requirements:\n${REQS.slice(0, 6).map((r, i) => `${i + 1}. ${r.text}`).join("\n")}\nDone means: running it with --sort=size prints the rows.`;
	const at = (id: string, met: string[], text = TEXT) => {
		const later = new Map(REQS.filter((r) => r.id !== id && r.id !== "done" && !met.includes(r.id)).map((r) => [r.id, "x"]));
		return requestForTask(text, { requirements: { items: REQS, status: Object.fromEntries(met.map((m) => [m, { status: "met" }])) } } as never, { active: { covers: [id] }, owned: [id], later, now: new Set() } as never);
	};
	it("holds its requirement and what works already", () => {
		expect(at("r1", [])).toBe("Extend Main into a report tool. Requirements:\n1. main reads the .csv paths it is given and prints one line per row.\n(5 more requirements follow, one at a time, each after the one before it works. Write only what the requirement above asks, in small methods the next ones can build on.)");
		expect(at("r2", ["r1"])).toMatch(/1\. main reads[\s\S]*2\. A githuburl/);
		expect(at("r2", ["r1"])).not.toMatch(/--sort/);
	});
	it("stays whole when nothing of it belongs to the task, or it lists something else", () => {
		expect(at("rX", [])).toBe(TEXT);
		expect(at("r1", [], "1. one thing\n2. and another")).toBe("1. one thing\n2. and another");
	});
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
	it("no stop for a command that does not start the program", async () => expect(await stopPlan("mvn -q test", SRC, "")).toBeUndefined());
});
