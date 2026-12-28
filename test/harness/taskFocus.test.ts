/** One task at a time: the harness closes a task its checks show met, sets a stuck one aside from the last good text, and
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
type Turn = { write: string; path?: string } | "read";

const TEST = "src/test/java/x/MainTest.java";
const TESTS = (...parts: string[]) => `package x;\nclass MainTest {\n  @Test void sorts() { }\n${parts.map((p) => `  // ${p}\n`).join("")}}\n`;
const T4 = { id: "t4", title: "Tests", covers: ["r4"], dependsOn: ["t2", "t3"], needs: "the sort", steps: [{ id: "s1", text: "Write MainTest.java" }], checks: [{ kind: "test", file: TEST, name: "MainTest#sorts" }] };

async function go(turns: Turn[], maxTurns = 40, withTests = false) {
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
			if (n++ === 0) return { text: "", toolCalls: [{ callId: "plan", name: "task_replace", input: withTests ? { ...PLAN, tasks: [...PLAN.tasks, T4] } : PLAN }], usage };
			const t = turns.shift();
			if (!t) return { text: "Done.", toolCalls: [], usage };
			return { text: "", toolCalls: [t === "read" ? { callId: `c${n}`, name: "read_file", input: { path: "repos.csv", startLine: n } } : { callId: `c${n}`, name: "write_file", input: { path: t.path ?? MAIN, content: t.write } }], usage };
		},
	} as ModelPort;
	const tools: ToolPort = {
		specs: () => ["write_file", "read_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })),
		async execute(name, raw) {
			const input = raw as { path?: string; content?: string };
			if (name !== "write_file") return { ok: true, output: `lines ${n}` };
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
	const outcome = await new HarnessLoop({ runId: "r", log, model, tools, verifier, postEditCheck, workspaceRoot: root, writable: true, behavior, limits: { maxTurns } } as never).run(withTests ? TASK.replace("Done means", "4. Add JUnit tests for the sort.\nDone means") : TASK, undefined, undefined as never);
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
		expect(r.last(2)).toMatch(/Next: t2, the task that is up now\. Add --sort to \S*Main\.java\. Add it to the code that is there/);
		expect(r.outcome.status).toBe("completed");
	});
	it("one write that does it all closes them all", async () => {
		const r = await go([{ write: body("ROWS", "SORT", "TOP") }]);
		expect(r.moves.slice(0, 3)).toEqual(["t1 done", "t2 done", "t3 done"]);
	});
	it("a build broken for five rounds: the task is set aside, the good text is back, the next goes on, and it returns", async () => {
		const broken = [1, 2, 3, 4, 5, 6].map((i) => ({ write: body("ROWS", `BROKEN ${i}`) }));
		const r = await go([{ write: body("ROWS") }, ...broken.slice(0, 5), { write: body("ROWS", "TOP") }, { write: body("ROWS", "TOP", "SORT") }]);
		expect(r.moves.slice(0, 4)).toEqual(["t1 done", "t2 set aside", "t3 done", "t2 done"]);
		expect(r.events.some((e) => e.type === "workspace.changed" && e.by === "harness" && e.changes[0]!.content === body("ROWS"))).toBe(true);
		const swap = r.last(7);
		expect(swap).toMatch(/t2 \[set aside, comes back later\]/);
		expect(swap).toMatch(/Next: (?:r3|t3)/);
		expect(r.last(8)).toMatch(/t2 \[work on this one now\]/);
		// It was set aside over a build that passes now, so nothing asks for "a different way".
		expect(r.last(8)).not.toMatch(/You are back on t2/);
		expect(project(r.events).ledger.tasks["t2"]!.status).toBe("done");
	});
	it("comes back before the tests, once another task has closed", async () => {
		const broken = [1, 2, 3, 4, 5, 6].map((i) => ({ write: body(`BROKEN ${i}`) }));
		const r = await go([...broken, { write: body("SORT") }, { write: body("SORT", "ROWS") }], 40, true);
		expect(r.moves.slice(0, 3)).toEqual(["t1 set aside", "t2 done", "t1 done"]);
		expect(r.last(8)).toMatch(/Next: r1 is not met/);
		expect(r.last(8)).not.toMatch(/a different way/);
	});
	it("a new file that broke the build is taken out with it", async () => {
		const extra = "src/main/java/x/Sorter.java";
		const r = await go([{ write: body("ROWS") }, ...[1, 2, 3, 4, 5, 6].map((i) => ({ write: `BROKEN ${i}`, path: extra }))]);
		expect(r.moves).toContain("t2 set aside");
		expect(r.events.some((e) => e.type === "workspace.changed" && e.changes.some((c) => c.path === extra && c.kind === "deleted"))).toBe(true);
	});
	it("the harness runs the tests itself when only they can settle the task, and a red run leads Next", async () => {
		const r = await go([{ write: body("ROWS", "SORT", "TOP") }, { write: TESTS("FAILS"), path: TEST }, { write: TESTS(), path: TEST }], 40, true);
		const ran = r.events.filter((e): e is Extract<SessionEvent, { type: "verifier.result" }> => e.type === "verifier.result");
		expect(ran.map((e) => `${e.taskId} ${e.ok}`).slice(0, 2)).toEqual(["t4 false", "t4 true"]);
		expect(r.last(3)).toMatch(/Next: the test run `mvn -q test` is red: 1 test fails/);
		expect(r.moves).toContain("t4 done");
		expect(r.outcome.status).toBe("completed");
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

describe("the focus", () => {
	const t = (id: string, o: Partial<Task> = {}): Task => ({ id, title: id, acceptance: { kind: "none" }, dependsOn: [], status: "pending", steps: [{ id: "s1", text: "x", status: "pending", callIds: [] }], evidence: [], runId: "r", ...o });
	const ledger = (...tasks: Task[]): Ledger => ({ order: tasks.map((x) => x.id), tasks: Object.fromEntries(tasks.map((x) => [x.id, x])), verified: [] });
	const reqs = { keyed: true, items: ["r1", "r2", "done"].map((id) => ({ id })), status: {} };

	it("the last task covering a requirement owns it; a task that only runs a command does not", () => {
		const own = ownersOf(reqs.items, [t("t1", { covers: ["r1", "r2"] }), t("t2", { covers: ["r2"] }), t("example", { covers: ["r1", "done"] })]);
		expect([...own]).toEqual([["r1", "t1"], ["r2", "t2"]]);
	});
	it("what a later task owns is later; a plan of one task has no focus", () => {
		const f = focusOf(ledger(t("t1", { covers: ["r1"], status: "in_progress" }), t("t2", { covers: ["r2"] })), reqs, "r")!;
		expect([...f.later]).toEqual([["r2", "t2"]]);
		expect(focusOf(ledger(t("t1", { covers: ["r1", "r2"] })), reqs, "r")).toBeUndefined();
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
