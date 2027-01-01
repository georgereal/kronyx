/** One task at a time: the harness closes a task its checks show met, sets a stuck one aside while the build passes, and
 *  brings it back (nemotron adv-v10-plan-r29, r32, csv-nemotron-r39: one problem used the whole run). */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, ModelRequest, SessionEvent, Task, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { activeTask, applyLedgerEvent, checkTransition, type Ledger } from "../../src/harness/core/taskLedger";
import { focusOf, foldProgress, otherWork, ownersOf } from "../../src/harness/planning/taskFocus";

const TASK = `Extend Main into a report tool. Requirements:
1. main reads the .csv path it is given and prints one line per row.
2. --sort=size sorts by byte size descending.
3. --top=N keeps only the first N rows.
Done means: running the program on repos.csv prints the rows.`;
const run = (args: string, expect: string[]) => [{ kind: "run", args, expect }];
const PLAN = {
	analysis: { reuse: "Main.main is empty.", shared: "List<Row>, made by t1.", risk: "Sizes come with suffixes." },
	tasks: [
		{ id: "t1", title: "Read the csv into rows", covers: ["r1"], dependsOn: [], steps: [{ id: "s1", text: "Add readCsv(path) to Main.java" }], checks: run("repos.csv", ["alpha"]) },
		{ id: "t2", title: "Sort by size", covers: ["r2"], dependsOn: ["t1"], needs: "List<Row> from t1", steps: [{ id: "s1", text: "Add --sort to Main.java" }], checks: run("repos.csv --sort=size", ["beta"]) },
		{ id: "t3", title: "Keep the first N", covers: ["r3"], dependsOn: ["t1"], needs: "List<Row> from t1", steps: [{ id: "s1", text: "Add --top to Main.java" }], checks: run("repos.csv --top=1", ["alpha"]) },
	],
};
const MAIN = "src/main/java/x/Main.java";
const body = (...parts: string[]) => `package x;\npublic class Main {\n  public static void main(String[] args) { }\n${parts.map((p) => `  // ${p}\n`).join("")}}\n`;

/** Each turn's file text, or a read. BROKEN in any file fails the build; ROWS, SORT and TOP make that part work. */
type Turn = "ask" | { write: string; path?: string } | { cmd: string } | "read" | "replan" | "done";

const TEST = "src/test/java/x/MainTest.java";
const TESTS = (...parts: string[]) => `package x;\nclass MainTest {\n  @Test void sorts() { }\n${parts.map((p) => `  // ${p}\n`).join("")}}\n`;
const T4 = { id: "t4", title: "Tests", covers: ["r4"], dependsOn: ["t2", "t3"], needs: "the sort", steps: [{ id: "s1", text: "Write MainTest.java" }], checks: [{ kind: "test", file: TEST, name: "MainTest#sorts" }] };

async function go(turns: Turn[], maxTurns = 40, withTests = false, shared = PLAN.analysis.shared, request = TASK, reply?: string, tasks: unknown[] = PLAN.tasks) {
	const root = mkdtempSync(path.join(tmpdir(), "focus-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	writeFileSync(path.join(root, "pom.xml"), "<project><build></build></project>");
	writeFileSync(path.join(root, MAIN), body());
	writeFileSync(path.join(root, "repos.csv"), "url,name,size\nhttps://g/alpha,alpha,2MB\nhttps://g/beta,beta,512KB\n");
	const written = new Set([MAIN]);
	const text = () => [...written].map((p) => (existsSync(path.join(root, p)) ? readFileSync(path.join(root, p), "utf8") : "")).join("\n");
	const requests: ModelRequest[] = [];
	let n = 0;
	const model: ModelPort = {
		async complete(request) {
			requests.push(request);
			const usage = { inputTokens: 10, outputTokens: 1 };
			if (n++ === 0) return { text: "", toolCalls: [{ callId: "plan", name: "task_replace", input: { ...PLAN, analysis: { ...PLAN.analysis, shared }, tasks: withTests ? [...tasks, T4] : tasks } }], usage };
			const t = turns.shift();
			if (!t) return { text: "Done.", toolCalls: [], usage };
			if (t === "replan") return { text: "", toolCalls: [{ callId: `c${n}`, name: "task_replace", input: { ...PLAN, tasks: PLAN.tasks.slice(0, 1) } }], usage };
			if (t === "ask") return { text: "", toolCalls: [{ callId: `c${n}`, name: "ask_user", input: { questions: [{ question: "Which way?" }] } }], usage };
			if (t === "done") return { text: "", toolCalls: [{ callId: `c${n}`, name: "task_update", input: { id: "t1", status: "done" } }], usage };
			if (typeof t === "object" && "cmd" in t) return { text: "", toolCalls: [{ callId: `c${n}`, name: "run_command", input: { command: t.cmd } }], usage };
			return { text: "", toolCalls: [t === "read" ? { callId: `c${n}`, name: "read_file", input: { path: "repos.csv", startLine: n } } : { callId: `c${n}`, name: "write_file", input: { path: t.path ?? MAIN, content: t.write } }], usage };
		},
	} as ModelPort;
	const tools: ToolPort = {
		specs: () => ["write_file", "read_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })),
		async execute(name, raw) {
			const input = raw as { path?: string; content?: string };
			if (name !== "write_file") return { ok: true, output: name === "run_command" ? "rows printed" : `lines ${n}` };
			const fresh = !existsSync(path.join(root, input.path!));
			mkdirSync(path.dirname(path.join(root, input.path!)), { recursive: true });
			writeFileSync(path.join(root, input.path!), input.content!);
			written.add(input.path!);
			return { ok: true, output: `${fresh ? "Created" : "Overwrote"} ${input.path}` };
		},
	};
	const verifier = {
		async check(task: Task) {
			const command = (task.acceptance as { command: string }).command;
			const t = text();
			const alpha = "https://g/alpha alpha 2MB";
			const beta = "https://g/beta beta 512KB";
			if (/ test$/.test(command)) return t.includes("FAILS") ? { ok: false, detail: "[ERROR] Tests run: 1, Failures: 1, Errors: 0\n[ERROR] x.MainTest.sorts -- Time elapsed: 0.1 s <<< FAILURE!\norg.opentest4j.AssertionFailedError: expected: <1> but was: <2>\n\tat x.MainTest.sorts(MainTest.java:3)" } : { ok: !t.includes("BROKEN"), detail: "Tests run: 1, Failures: 0, Errors: 0" };
			// Takes its options and does nothing with them (nemotron adv-focus-r35).
			if (t.includes("IGNORES") && / repos\.csv/.test(command)) return { ok: true, detail: alpha };
			// Reads its options only in front of the files (nemotron adv-focus-r30).
			if (t.includes("FRONT") && / repos\.csv/.test(command)) return { ok: true, detail: /--\S+ repos\.csv/.test(command) ? beta : / --top/.test(command) && t.includes("ZETA") ? "zeta" : alpha };
			const ok = !t.includes("BROKEN") && (/--sort/.test(command) ? t.includes("SORT") : /--top/.test(command) ? t.includes("TOP") : t.includes("ROWS"));
			return { ok, detail: ok ? (/--top/.test(command) ? alpha : `${alpha}\n${beta}`) : "exit 1\nnothing yet" };
		},
	};
	const postEditCheck = async () => {
		const bad = [...written].find((p) => existsSync(path.join(root, p)) && readFileSync(path.join(root, p), "utf8").includes("BROKEN"));
		return bad ? { ok: false, command: "mvn -q test-compile", output: `[ERROR] COMPILATION ERROR :\n[ERROR] /${bad}:[4,3] ';' expected` } : { ok: true, command: "mvn -q test-compile", output: "" };
	};
	const log = new MemoryEventLog(() => 1);
	const behavior = { ...defaultBehavior(), control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" }) };
	const loop = new HarnessLoop({ runId: "r", log, model, tools, verifier, postEditCheck, workspaceRoot: root, writable: true, behavior, limits: { maxTurns }, ...(turns.includes("ask") ? { answerQuestion: async () => "No user is available. Use your best judgment." } : {}) } as never);
	let outcome = await loop.run(withTests ? request.replace("Done means", "4. Add JUnit tests for the sort.\nDone means") : request, undefined, undefined as never);
	if (reply) outcome = await loop.resume(reply);
	const events = await log.read();
	const moves = events.filter((e): e is Extract<SessionEvent, { type: "task.updated" }> => e.type === "task.updated" && (e.to === "done" || !!e.reason)).map((e) => `${e.id} ${e.to === "done" ? "done" : e.reason!.split(":")[0]}`);
	const last = (i: number) => requests[i]!.messages.map((m) => (m as { text?: string }).text ?? "").join("\n");
	return { outcome, events, moves, requests, last, main: () => readFileSync(path.join(root, MAIN), "utf8"), root };
}

describe("one task at a time, in the loop", () => {
	it("the whole program in one write closes every task it does, with no turn in between", async () => {
		const r = await go([{ write: body("ROWS", "SORT", "TOP") }]);
		expect(r.moves.slice(0, 3)).toEqual(["t1 done", "t2 done", "t3 done"]);
		expect(r.outcome.status).toBe("completed");
		expect(r.requests.length).toBeLessThanOrEqual(3);
	});
	it("closes each task when its check passes, then shows the next", async () => {
		const r = await go([{ write: body("ROWS") }, { write: body("ROWS", "SORT") }, { write: body("ROWS", "SORT", "TOP") }]);
		expect(r.moves.slice(0, 3)).toEqual(["t1 done", "t2 done", "t3 done"]);
		expect(r.last(2)).toMatch(/t2 \[work on this one now\]/);
		expect(r.last(2)).toMatch(/t1 \[done\]/);
		expect(r.last(2)).toMatch(/Next: t2, the task that is up now\. Add --sort to \S*Main\.java\. The task is done when all of r\d holds: "[^"]*--sort[^"]*" Add it to the code that is there/);
		expect(r.outcome.status).toBe("completed");
	});
	it("keeps the default constraint visible before the sorting task (r20 T2)", async () => {
		const r = await go([{ write: body("ROWS", "SORT", "TOP") }], 40, false, "Read and return sorted rows.", TASK.replace("descending.", "descending. Default keeps input order."));
		expect(r.last(1)).toMatch(/Next: t1.*Default keeps input order/);
		expect(r.last(1)).not.toContain("make it now: Read and return sorted rows");
	});
	it("the design the plan worked out stays in view while the later tasks are not", async () => {
		const r = await go([{ write: body("ROWS") }, { write: body("ROWS", "SORT") }, { write: body("ROWS", "SORT", "TOP") }]);
		for (const i of [1, 2, 3]) expect(r.last(i)).toMatch(/Your plan's design, for this task and the ones after it: reuse: Main\.main is empty\. · shared: List<Row>, made by t1\./);
		// Prose names nothing to write, so Next does not quote it (nemotron adv-focus-r20: "merged, deduped, sorted").
		expect(r.last(1).split("Next:").at(-1)).not.toContain("List<Row>");
		// The request is whole; what steers (the board and what follows it) is about this task only.
		expect(r.last(1).split("Task board:")[0]).toContain("--sort=size");
		expect(r.last(1).split("Task board:")[1]).not.toMatch(/t2 \[|--sort/);
	});
	it("a failing check says when the program never uses the file the run just wrote (r20 T4-T11)", async () => {
		const helper = "src/main/java/x/Report.java";
		const write = (text: string) => ({ write: `package x;\nclass Report { /* ${text} */ }\n`, path: helper });
		const r = await go([{ write: body("nothing yet") }, write("one"), { write: body("x.Report.run(args);") }]);
		expect(r.last(3)).toMatch(/Next: .*Main is what this command starts, and nothing it uses names `Report`, which you wrote in this run: call it from Main\.java\./);
		expect(r.last(4)).not.toContain("nothing it uses names");
	});
	it("does not redirect the new task to the previous task's last written file", async () => {
		const r = await go([{ write: body("ROWS"), path: "src/main/java/x/Helper.java" }, { write: body("ROWS", "SORT", "TOP") }]);
		const next = r.last(2).split("Next:").at(-1)!;
		expect(next).toContain("Main.java");
		expect(next).not.toContain("Helper.java");
	});
	it("one write that does it all closes them all", async () => {
		const r = await go([{ write: body("ROWS", "SORT", "TOP") }]);
		expect(r.moves.slice(0, 3)).toEqual(["t1 done", "t2 done", "t3 done"]);
	});
	it("options that only work in front of the files are found by running the program, and named with the loop (r30 T25-T46)", async () => {
		const main = (n: number) => ({ write: `package x;\npublic class Main {\n  public static void main(String[] args) {\n    int i = 0;\n    while (i < args.length) {\n      if (args[i].startsWith("--sort=")) { i++; }\n      else {\n        break;\n      }\n    }\n  }\n  // FRONT ${n}\n}\n` });
		const r = await go([main(1), main(2), "read"]);
		const probes = r.events.filter((e) => e.type === "options.probe");
		expect(probes[0]).toMatchObject({ options: ["--sort=size"], first: { differs: true, passes: true }, path: MAIN, from: 5, end: 10, stop: 8 });
		expect(probes.length).toBeLessThanOrEqual(2);
		expect(r.last(2)).toMatch(/The cause: the options are read only in front of the input files\. The harness ran `[^`]*--sort=size` without `--sort=size` and it printed exactly the same/);
		expect(r.last(2)).toMatch(/Main\.java line 8 ends the loop that reads them \(lines 5-10\)[\s\S]*> 8\|         break;/);
	});
	it("an option that is read right and then not used: Next names the variable, not the loop that sets it (r35 T16-T20)", async () => {
		const main = (n: number) => ({ write: `package x;\npublic class Main {\n  public static void main(String[] args) {\n    String sort = null;\n    for (String a : args) {\n      if (a.equals("--sort=size")) {\n        sort = "size";\n      }\n    }\n  }\n  // IGNORES ${n}\n}\n` });
		const r = await go([main(1), main(2), main(3), main(4), main(5)]);
		const said = [3, 4, 5].map((i) => r.last(i).split("Next:").at(-1)!);
		expect(said[0]).toMatch(/The cause: `--sort=size` changes nothing\.[\s\S]*Main\.java line 7 sets `sort` for `--sort=size`, which is right, and nothing reads `sort` after it/);
		for (const s of said) expect(s).not.toContain("Correct the lines shown");
	});
	it("the next task fails for the same cause, so the run stays on the first (r30: three tasks, one line)", async () => {
		const r = await go([{ write: body("ROWS") }, ...[1, 2, 3, 4, 5, 6, 7].map((i) => ({ write: body("FRONT", "ZETA", `${i}`) }))]);
		expect(r.moves).toEqual(["t1 done"]);
	});
	it("a red test that starts the program is run the same way, and Next has the line that is missing (r33 T24-T40)", async () => {
		const test = (name: string, tail: string) => ({ path: TEST, write: `package x;\nclass MainTest {\n  @Test void sorts() throws Exception {\n    Process p = new ProcessBuilder("java", "-cp", "target/classes", ${name}"repos.csv", "--sort=size").start();\n  }\n  // ${tail}\n}\n` });
		const r = await go([{ write: body("ROWS", "SORT", "TOP") }, test("", "FAILS 1"), test('"x.Main", ', "FAILS 2"), test('"x.Main", ', "good")], 40, true);
		const probes = r.events.flatMap((e) => (e.type === "test.probe" ? [e] : []));
		expect(probes).toHaveLength(2);
		expect(probes[0]).toMatchObject({ path: TEST, test: "sorts", args: ["repos.csv", "--sort=size"], nameless: { line: 4, add: '"x.Main"' } });
		expect(probes[0]!.command).toMatch(/^java -cp (?:"[^"]*"|\S+) repos\.csv --sort=size$/);
		expect(probes[1]!.nameless).toBeUndefined();
		expect(probes[1]!.command).toMatch(/ x\.Main repos\.csv --sort=size$/);
		expect(r.last(3).split("Next:").at(-1)).toMatch(/does not name the program, so Java takes `repos\.csv` for it[\s\S]*On line 4 put `"x\.Main"` right after the class path/);
		expect(r.last(4).split("Next:").at(-1)).not.toContain("does not name the program");
		expect(r.outcome.status).toBe("completed");
	});
	const harnessWrites = (events: SessionEvent[]) => events.filter((e) => e.type === "workspace.changed" && e.by === "harness");
	it("a broken build keeps its task and its files: nothing is put back, and the run goes on once it is mended", async () => {
		const broken = [1, 2, 3, 4, 5, 6].map((i) => ({ write: body("ROWS", `BROKEN ${i}`) }));
		const r = await go([{ write: body("ROWS") }, ...broken, { write: body("ROWS", "SORT") }, { write: body("ROWS", "SORT", "TOP") }]);
		expect(r.moves.slice(0, 3)).toEqual(["t1 done", "t2 done", "t3 done"]);
		expect(harnessWrites(r.events)).toEqual([]);
		expect(r.last(7)).toMatch(/t2 \[work on this one now\]/);
		expect(r.last(7)).toMatch(/Next: the edits so far have not made Main\.java compile\. Write the file again with write_file in a simpler form[\s\S]*Main\.java line 4: ';' expected/);
		expect(r.outcome.status).toBe("completed");
	});
	it("a new file that broke the build stays too", async () => {
		const extra = "src/main/java/x/Sorter.java";
		const r = await go([{ write: body("ROWS") }, ...[1, 2, 3, 4, 5, 6].map((i) => ({ write: `BROKEN ${i}`, path: extra }))]);
		expect(readFileSync(path.join(r.root, extra), "utf8")).toContain("BROKEN 6");
		expect(harnessWrites(r.events)).toEqual([]);
	});
	it("a build just mended leaves its task a few turns to act on its checks, once", async () => {
		const broken = [1, 2, 3, 4, 5, 6].map((i) => ({ write: body("ROWS", `BROKEN ${i}`) }));
		const near = await go([{ write: body("ROWS") }, ...broken, { write: body("ROWS", "nearly") }, { write: body("ROWS", "SORT") }, { write: body("ROWS", "SORT", "TOP") }]);
		expect(near.moves.slice(0, 3)).toEqual(["t1 done", "t2 done", "t3 done"]);
		const far = await go([{ write: body("ROWS") }, ...broken, ...[1, 2, 3].map((i) => ({ write: body("ROWS", `still ${i}`) })), { write: body("ROWS", "TOP") }]);
		expect(far.moves.slice(0, 3)).toEqual(["t1 done", "t2 set aside", "t3 done"]);
	});
	it("a requirement lost to a later edit is not a reason to take that edit back", async () => {
		const r = await go([{ write: body("ROWS") }, ...[1, 2, 3, 4, 5, 6].map((i) => ({ write: body(`try ${i}`) }))]);
		expect(harnessWrites(r.events)).toEqual([]);
		expect(r.main()).toBe(body("try 6"));
	});
	it("warns about process exits before the first test write, excluding comments, literals and other methods", async () => {
		const source = body("ROWS", "SORT", "TOP").replace("{ }", '{ String s = "System.exit(0)"; /* System.exit(2); */ }\n  static void other() { System.exit(3); }');
		const run = (write: string) => go([{ write }, { write: TESTS(), path: TEST }], 40, true);
		expect((await run(source)).last(2)).not.toContain("ProcessBuilder");
		const unsafe = await run(source.replace("String s", "if (args.length == 0) System.exit(1); String s"));
		expect(unsafe.last(2)).toMatch(/Main.java line 3 in main calls System.exit.*ProcessBuilder/);
		expect(unsafe.last(2)).toContain("getErrorStream()");
		expect(unsafe.last(2)).toContain("local result class");
	});
	it("distinguishes test compilation from an assertion and cannot close on broken test code", async () => {
		const r = await go([{ write: body("ROWS", "SORT", "TOP") }, { write: TESTS("BROKEN"), path: TEST }], 4, true);
		expect(r.last(3)).toContain("test compilation");
		expect(r.outcome.status).not.toBe("completed");
		expect(r.moves).not.toContain("t4 done");
	});
	it("the harness runs the tests itself when only they can settle the task, and a red run leads Next", async () => {
		const r = await go([{ write: body("ROWS", "SORT", "TOP") }, { write: TESTS("FAILS"), path: TEST }, { write: TESTS(), path: TEST }], 40, true);
		const ran = r.events.filter((e): e is Extract<SessionEvent, { type: "verifier.result" }> => e.type === "verifier.result");
		expect(ran.map((e) => `${e.taskId} ${e.ok}`).slice(0, 2)).toEqual(["t4 false", "t4 true"]);
		expect(r.last(3)).toMatch(/Next: the test run `mvn -q test` is red: 1 test fails/);
		expect(r.moves).toContain("t4 done");
		expect(r.outcome.status).toBe("completed");
	});
	it("resumes a parked task when the last other task closes on a green build", async () => {
		const attempts = Array.from({ length: 5 }, (_, i) => ({ write: body("ROWS", `attempt ${i}`) }));
		const r = await go([{ write: body("ROWS") }, ...attempts, { write: body("ROWS", "TOP") }, { write: body("ROWS", "TOP", "SORT") }]);
		const transitions = r.events.flatMap((e) => e.type === "task.updated" ? [e.id + " " + e.to] : []);
		expect(transitions.slice(transitions.indexOf("t2 pending"), transitions.indexOf("t2 done") + 1)).toContain("t2 in_progress");
		expect(transitions.indexOf("t2 pending")).toBeGreaterThan(-1);
		expect(transitions.indexOf("t2 in_progress", transitions.indexOf("t2 pending"))).toBeGreaterThan(transitions.indexOf("t3 done"));
		expect(project(r.events).ledger.tasks.t2?.status).toBe("done");
	});
	it("a branch no project input reaches does not hold the next task, and never points at a requirement not shown (r21, r23)", async () => {
		const request = TASK.replace("descending.", "descending. Exit 0 if at least one row printed, 2 if none did.");
		const r = await go([{ write: body("ROWS") }, { write: body("ROWS", "SORT") }, "read", { write: body("ROWS", "SORT", "TOP") }, ...Array.from({ length: 6 }, () => "read" as const)], 12, false, PLAN.analysis.shared, request);
		expect(r.moves.slice(0, 2)).toEqual(["t1 done", "t2 set aside"]);
		expect(r.last(3)).toMatch(/Next: t3, the task that is up now/);
		expect(r.moves).toContain("t3 done");
		expect(r.outcome.status).not.toBe("completed");
		const after = r.requests.map((_, i) => r.last(i).split("\nNext:").at(-1)!).filter((x) => /exits with/.test(x));
		expect(after[0]).toMatch(/r2 also says when the program exits with 0 or 2, and no input of this project makes it do that/);
		expect(r.requests.map((_, i) => r.last(i).split("\nNext:").at(-1)!).join("\n")).not.toMatch(/Identify an existing project input/);
	});
	it("a stop does not take a task set aside up again beside the active one (adv-focus-r25 seq 678)", async () => {
		const r = await go([{ write: body("ROWS") }, ...Array.from({ length: 5 }, (_, i) => ({ write: body("ROWS", `attempt ${i}`) }))]);
		expect(r.moves).toContain("t2 set aside");
		const status = new Map<string, string>();
		let most = 0;
		for (const e of r.events) if (e.type === "task.updated") {
			status.set(e.id, e.to);
			most = Math.max(most, [...status].filter(([id, s]) => /^t\d$/.test(id) && s === "in_progress").length);
		}
		expect(most).toBe(1);
	});
	it("an edit after a dependent task closed never ends the run: its check is run again instead (adv-focus-r36 T59)", async () => {
		// t3 waits for t2, closes while t2 is set aside, and has a step that ran a check; then t2 comes back and edits.
		const tasks = [PLAN.tasks[0], PLAN.tasks[1], { ...PLAN.tasks[2], dependsOn: ["t2"], steps: [{ id: "s1", text: "Add --top to Main.java" }, { id: "s2", text: "Run `mvn -q compile` and check that it passes", signal: { tool: "run_command", pathIncludes: "mvn -q compile" } }] }];
		const r = await go([{ write: body("ROWS") }, ...Array.from({ length: 5 }, (_, i) => ({ write: body("ROWS", `attempt ${i}`) })), { write: body("ROWS", "TOP") }, { cmd: "mvn -q compile" }, { write: body("ROWS", "TOP", "again") }, { write: body("ROWS", "TOP", "SORT") }], 40, false, PLAN.analysis.shared, TASK, undefined, tasks);
		expect(r.moves).toEqual(expect.arrayContaining(["t2 set aside", "t3 done"]));
		expect(r.outcome.status).toBe("completed");
		expect(project(r.events).ledger.tasks.t2?.status).toBe("done");
	});
	it("ten turns of reading set it aside too", async () => {
		const r = await go([{ write: body("ROWS") }, ...Array.from({ length: 12 }, () => "read" as const)]);
		expect(r.moves).toContain("t2 set aside");
	});
	it("stuck with nothing else to do: it pauses and says on what", async () => {
		const r = await go([{ write: body("ROWS", "SORT") }, ...Array.from({ length: 30 }, (_, i) => ({ write: body("ROWS", "SORT", `try ${i}`) }))]);
		expect(r.outcome.status).toBe("paused");
		expect(r.requests.length).toBeLessThan(20);
		expect(JSON.stringify(r.events)).toContain('stuck on \\"Keep the first N\\"');
	});
});

describe("the method the plan's later tasks build on", () => {
	const SIG = "List<Row> readRows(String path) in Main, made by t1.";
	const code = (method: string, main: string, ...parts: string[]) => `package x;\npublic class Main {\n  public static void main(String[] args) { ${main} }\n${method}\n${parts.map((p) => `  // ${p}\n`).join("")}}\n`;
	const READ = "  private static List<Row> readRows(String path) { return null; }";
	const goShared = (turns: Turn[]) => go(turns, 40, false, SIG);
	const looks = (events: SessionEvent[]) => events.flatMap((e) => (e.type === "design.shared" ? [e.status] : []));
	it("is asked for before the next task, and the first task closes once the program uses it", async () => {
		const r = await goShared([{ write: code("", "", "ROWS") }, { write: code(READ, "", "ROWS") }, { write: code(READ, "print(readRows(args[0]));", "ROWS") }, { write: code(READ, "print(readRows(args[0]));", "ROWS", "SORT", "TOP") }]);
		expect(looks(r.events)).toEqual(["missing", "unused", "ok"]);
		expect(r.last(1)).toMatch(/Next: t1.*get their data from `List<Row> readRows\(String path\)`, from your plan: write that method now/);
		expect(r.last(2)).toMatch(/Next: t1 does what it should\. The tasks after it build on `List<Row> readRows\(String path\)` from your plan, and no method like it is there yet\. Write it/);
		expect(r.last(3)).toMatch(/`readRows` \(Main\.java line 4\) is there, but the program does not call it\. Keep it/);
		expect(r.last(4)).toMatch(/t2 \[work on this one now\]/);
		expect(r.moves.slice(0, 3)).toEqual(["t1 done", "t2 done", "t3 done"]);
		expect(r.outcome.status).toBe("completed");
	});
	it("is not asked for when one write does the whole program", async () => {
		const r = await goShared([{ write: code("", "", "ROWS", "SORT", "TOP") }]);
		expect(looks(r.events)).toEqual([]);
		expect(r.moves.slice(0, 3)).toEqual(["t1 done", "t2 done", "t3 done"]);
	});
	it("is let go after three edits, so a wrong plan does not hold the run", async () => {
		const r = await goShared([...[1, 2, 3, 4].map((i) => ({ write: code("", `go(${i});`, "ROWS") })), { write: code("", "", "ROWS", "SORT", "TOP") }]);
		expect(looks(r.events)).toEqual(["missing", "missing", "missing", "waived"]);
		expect(r.last(5)).toMatch(/t2 \[work on this one now\]/);
		expect(r.outcome.status).toBe("completed");
	});
	it("a model that calls the task done is told what is missing", async () => {
		const r = await goShared([{ write: code("", "", "ROWS") }, "done", { write: code(READ, "print(readRows(args[0]));", "ROWS", "SORT", "TOP") }]);
		expect(JSON.stringify(r.events)).toContain("Task t1 works, but the tasks after it build on");
		expect(r.outcome.status).toBe("completed");
	});
	it("a plan that names no method asks for nothing", async () => {
		expect(looks((await go([{ write: body("ROWS") }, { write: body("ROWS", "SORT", "TOP") }])).events)).toEqual([]);
	});
});

describe("the tool list stays as it is (nemotron adv-focus-r32: it changed on 12 of 47 turns)", () => {
	const RUN = "java -cp target/classes x.Main repos.csv --sort=size";
	it("runs of the program do not take commands away, and the same run on the same code runs, and says its result is the same", async () => {
		const r = await go([{ write: body("ROWS") }, { cmd: `${RUN} 2>&1` }, { cmd: RUN }, { cmd: `${RUN} --top=1` }, { write: body("ROWS", "SORT") }, { cmd: RUN }, { write: body("ROWS", "SORT", "TOP") }]);
		const names = r.requests.slice(1, 8).map((q) => (q.tools ?? []).map((t) => t.name).join());
		expect(new Set(names).size).toBe(1);
		expect(names[0]).toContain("run_command");
		const said = r.events.flatMap((e) => (e.type === "tool.finished" && e.name === "run_command" ? [e.output] : []));
		expect(said).toHaveLength(4);
		expect(said[1]).toMatch(/^It ran again, with the same result as before: nothing has changed since your identical earlier call/);
		// A program that exits 0 has not "passed": its check decides that.
		expect(said[1]!.split("\n")[0]).toMatch(/it ran and exited 0, which says nothing about whether its output is right/);
		expect(said[1]).toContain(said[0]!.split("\n").at(-1));
		// Other arguments, and the same ones after an edit, run.
		expect(said[2]).not.toContain("same result");
		expect(said[3]).not.toContain("same result");
		expect(r.last(5)).not.toContain("commands are off");
	});
});

describe("once accepted, the plan stands", () => {
	it("task_replace is not offered, and a call to it changes nothing", async () => {
		const r = await go([{ write: body("ROWS") }, "replan", { write: body("ROWS", "SORT", "TOP") }]);
		const offered = (i: number) => (r.requests[i]!.tools ?? []).map((t) => t.name);
		for (const i of [1, 2, 3]) {
			expect(offered(i).filter((x) => x.startsWith("task_"))).toEqual([]);
		}
		expect(JSON.stringify(r.events)).toContain("The plan stands: the harness made one task per requirement");
		expect(r.moves.slice(0, 3)).toEqual(["t1 done", "t2 done", "t3 done"]);
		expect(Object.values(project(r.events).ledger.tasks).some((x) => x.status === "stale")).toBe(false);
		expect(r.last(1)).not.toContain("task_replace");
	});
});

describe("the board belongs to the harness while the plan stands", () => {
	it("a message from the user after the plan brings the board tools back", async () => {
		const r = await go([{ write: body("ROWS") }, "read", "read", "read"], 3, false, undefined, undefined, "Leave out --top.");
		const offered = r.requests.map((q) => (q.tools ?? []).map((t) => t.name).includes("task_replace"));
		expect(offered.slice(1, 3)).toEqual([false, false]);
		expect(offered.at(-1)).toBe(true);
	});
});

describe("an answer nobody gave", () => {
	it("does not open the plan again (nemotron excel-focus-r1: a second plan after the eval's standing answer)", async () => {
		const r = await go([{ write: body("ROWS") }, "ask", "read", { write: body("ROWS", "SORT") }]);
		expect(r.events.filter((e) => e.type === "user.input").map((e) => (e as { auto?: boolean }).auto ?? false)).toEqual([false, true]);
		for (const q of r.requests.slice(1, 5)) expect((q.tools ?? []).map((t) => t.name)).not.toContain("task_replace");
	});
});

describe("the focus", () => {
	const t = (id: string, o: Partial<Task> = {}): Task => ({ id, title: id, acceptance: { kind: "none" }, dependsOn: [], status: "pending", steps: [{ id: "s1", text: "x", status: "pending", callIds: [] }], evidence: [], runId: "r", ...o });
	const ledger = (...tasks: Task[]): Ledger => ({ order: tasks.map((x) => x.id), tasks: Object.fromEntries(tasks.map((x) => [x.id, x])), verified: [] });
	const reqs = { keyed: true, items: ["r1", "r2", "done"].map((id) => ({ id })), status: {} };

	it("the last task covering a requirement owns it; a task that only runs a command does not", () => {
		const own = ownersOf(reqs.items, [t("t1", { covers: ["r1", "r2"] }), t("t2", { covers: ["r2"] }), t("example", { covers: ["r1", "done"] })]);
		expect([...own]).toEqual([["r1", "t1"], ["r2", "t2"]]);
	});
	it("what a later task owns is later; a plan of one task is driven the same way", () => {
		const f = focusOf(ledger(t("t1", { covers: ["r1"], status: "in_progress" }), t("t2", { covers: ["r2"] })), reqs, "r")!;
		expect([...f.later]).toEqual([["r2", "t2"]]);
		expect(focusOf(ledger(t("t1", { covers: ["r1", "r2"], status: "in_progress" })), reqs, "r")).toMatchObject({ active: { id: "t1" }, owned: ["r1", "r2"], later: new Map() });
		// Code first, and a task of its own for the one requirement (nemotron tiers-r6 node-pages).
		expect(focusOf(ledger(t("t1", { covers: [], status: "in_progress" }), t("t2", { covers: ["r1"], dependsOn: ["t1"] })), reqs, "r")!.active.id).toBe("t1");
		expect(focusOf(ledger(t("t1", { covers: [], status: "in_progress" })), reqs, "r")).toBeUndefined();
	});
	it("a task set aside does not hold up its dependents, and comes back last", () => {
		let l = ledger(t("t1", { status: "in_progress" }), t("t2", { dependsOn: ["t1"] }));
		expect(checkTransition(l, "t2", "in_progress").ok).toBe(false);
		l = applyLedgerEvent(l, { type: "task.updated", id: "t1", to: "pending", reason: "set aside: no luck" });
		expect(l.tasks["t1"]).toMatchObject({ parked: "no luck", parkedTimes: 1 });
		expect(activeTask(l, "r")!.id).toBe("t2");
		expect(checkTransition(l, "t2", "in_progress").ok).toBe(true);
		l = applyLedgerEvent(l, { type: "task.updated", id: "t2", to: "done", reason: "proven: r2 is shown met" });
		expect(l.tasks["t2"]!.steps[0]!.status).toBe("done");
		expect(activeTask(l, "r")!.id).toBe("t1");
		l = applyLedgerEvent(l, { type: "task.updated", id: "t1", to: "in_progress" });
		expect(l.tasks["t1"]!.parked).toBeUndefined();
		expect(l.tasks["t1"]!.parkedTimes).toBe(1);
	});
	it("a bare done is still refused", () => {
		expect(checkTransition(ledger(t("t1", { status: "in_progress" })), "t1", "done").ok).toBe(false);
	});
	it("work set aside once comes back before the run stops, the least often set aside first", () => {
		const l = ledger(t("t1", { status: "in_progress" }), t("t2", { parked: "x", parkedTimes: 1 }), t("t3", { parked: "y", parkedTimes: 2 }));
		expect(otherWork(l, "t1", "r")?.id).toBe("t2");
		expect(otherWork(ledger(t("t1", { status: "in_progress" }), t("t3", { parked: "y", parkedTimes: 2 })), "t1", "r")).toBeUndefined();
	});
	it("two stuck tasks do not hand the run back and forth for ever", () => {
		expect(otherWork(ledger(t("t1", { parkedTimes: 1 }), t("t2", { parked: "x", parkedTimes: 2 })), "t1", "r")).toBeUndefined();
	});
	it("a first number is a baseline; only a better one is progress", () => {
		const a = foldProgress({ up: {}, down: {} }, { up: { met: 1 }, down: { c: 3 } });
		expect(a.moved).toBe(false);
		expect(foldProgress(a.best, { up: { met: 1 }, down: { c: 4 } }).moved).toBe(false);
		expect(foldProgress(a.best, { up: { met: 1 }, down: { c: 2 } }).moved).toBe(true);
	});
});

it("sets aside an evidence gap without spending ten turns probing temporary files", async () => {
	const request = TASK.replace("descending.", "descending. Exit 0 if at least one row printed, 2 if none did.");
	const r = await go([{ write: body("ROWS") }, { write: body("ROWS", "SORT") }, { write: body("ROWS", "SORT", "TOP") }], 8, false, PLAN.analysis.shared, request);
	expect(r.moves).toContain("t2 set aside");
	expect(r.last(3)).toMatch(/Next: t3/);
	expect(r.moves).not.toContain("t2 done");
	expect(r.events.filter(e => e.type === "user.question")).toHaveLength(1);
});
