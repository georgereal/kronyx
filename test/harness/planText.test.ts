/** A plan as plain lines, and a run that ends when its requirements are met (plan-score and csv-nemotron-r40, 2026-12-27). */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isGood, planOnce, render } from "../../eval/planScore";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, ModelRequest, SessionEvent, ToolCall, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { parseTaskReplaceInput } from "../../src/harness/core/taskLedger";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { planProblems, withoutRemark, withRunCommands } from "../../src/harness/planning/planRequest";
import { parsePlanText, planTextRequest } from "../../src/harness/planning/planText";

const TASK = `Extend Main into a report tool. Requirements:
1. main reads the .csv path it is given and prints one line per row.
2. A url that appears again is dropped.
3. --sort=size sorts by byte size descending.
4. --top=N keeps only the first N rows after sorting.
5. Add JUnit tests for the dedupe and the sort.
6. mvn -q compile succeeds and mvn test passes.
Done means: running the program on repos.csv prints the rows.`;
const TEXT = `Here is the plan.

**REUSE:** Reader.read() prints rows and returns nothing.
**SHARED:** List<Row> readCsv(String path) in Main, made by task 1.
**RISK:** Sizes come with suffixes;
print one parsed row first.

### TASK 1: Read the csv into rows
COVERS: r1
NEEDS: nothing
DO: Add Row and readCsv(path) to Main.java
CHECK: \`java -cp target/classes x.Main repos.csv\` -> "alpha"

2. TASK 2: Drop repeated urls
- COVERS: r2
- NEEDS: task 1, for List<Row>
- DO:
  - Add dedupe to Main.java
  - Call it from main
- CHECK: repos.csv -> prints each url only one time

TASK 3: Sort and top
Covers: r3, r4
Needs: task 1 for List<Row>
Do: Add the options to Main.java
Check: repos.csv --sort=size --top=1 -> "beta"
Check: repos.csv --sort=colour -> fails with "colour"

TASK 4: Tests
COVERS: r5
NEEDS: tasks 2 and 3, for dedupe and the sort
DO: Write MainTest.java
TEST: MainTest.dedupes`;

function workspace(): string {
	const root = mkdtempSync(path.join(tmpdir(), "plantext-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	writeFileSync(path.join(root, "pom.xml"), "<project><build></build></project>");
	writeFileSync(path.join(root, "src/main/java/x/Main.java"), "package x;\npublic class Main {\n  public static void main(String[] args) { }\n}\n");
	writeFileSync(path.join(root, "repos.csv"), "url,name,size\nhttps://g/alpha,alpha,512KB\nhttps://g/beta,beta,1.5 MB\n");
	return root;
}
const behaviorOf = () => ({ ...defaultBehavior(), control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" }) });
type Move = string | ToolCall[];
const modelOf = (moves: Move[], requests: ModelRequest[] = []): ModelPort => ({
	async complete(request) { requests.push(request); const m = moves.shift() ?? "Done."; return { text: typeof m === "string" ? m : "", toolCalls: typeof m === "string" ? [] : m, usage: { inputTokens: 100, outputTokens: 50, cachedTokens: 0 } }; },
});
async function run(moves: Move[], o: { task?: string; checks?: (command: string) => { ok: boolean; output: string }; maxTurns?: number } = {}) {
	const requests: ModelRequest[] = [];
	const root = workspace();
	const green = "Tests run: 1, Failures: 0, Errors: 0\n[INFO] BUILD SUCCESS";
	const answer = o.checks ?? (() => ({ ok: true, output: green }));
	const tools: ToolPort = {
		specs: () => ["write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })),
		execute: async (name, input) => {
			const i = input as { path?: string; content?: string; command?: string };
			if (name !== "write_file") return answer(i.command!);
			mkdirSync(path.dirname(path.join(root, i.path!)), { recursive: true });
			writeFileSync(path.join(root, i.path!), i.content!);
			return { ok: true, output: `Created ${i.path} (1 lines).` };
		},
	};
	const log = new MemoryEventLog(() => 1);
	const outcome = await new HarnessLoop({ runId: "r", log, model: modelOf(moves, requests), tools, verifier: new CommandVerifier(async (c) => answer(c)), postEditCheck: async () => ({ ok: true, output: green, command: "mvn -q test-compile" }), workspaceRoot: root, writable: true, behavior: behaviorOf(), limits: { maxTurns: o.maxTurns ?? 4 } } as ConstructorParameters<typeof HarnessLoop>[0]).run(o.task ?? TASK, undefined, undefined, { plan: true });
	const events = await log.read();
	return { outcome, events, requests, notes: (rule: string) => events.flatMap((e) => (e.type === "steer.note" && e.rule === rule ? [e.text] : [])), plans: events.filter((e): e is Extract<SessionEvent, { type: "tool.finished" }> => e.type === "tool.finished" && e.name === "task_replace") };
}

describe("a plan in plain text", () => {
	const options = { args: true, program: "Main", testFile: (n: string) => `src/test/java/x/${n}.java` };
	it("reads what models really write: bold, headings, lists, wrapped lines, a whole command", () => {
		const plan = parsePlanText(TEXT, options)!;
		expect(plan.analysis.risk).toBe("Sizes come with suffixes; print one parsed row first.");
		expect(plan.tasks.map((t) => [t.id, t.covers.join(), t.dependsOn.join(), t.steps.length])).toEqual([["t1", "r1", "", 1], ["t2", "r2", "t1", 2], ["t3", "r3,r4", "t1", 1], ["t4", "r5", "t2,t3", 1]]);
		expect(plan.tasks[0]!.checks).toEqual([{ kind: "run", args: "repos.csv", expect: ["alpha"] }]);
		// A description is not output: no check rather than one that cannot pass.
		expect(plan.tasks[1]!.checks).toEqual([]);
		expect(plan.tasks[2]!.checks).toContainEqual({ kind: "run", args: "repos.csv --sort=colour", expect: ["colour"], exit: "nonzero" });
		expect(plan.tasks[3]).toMatchObject({ needs: "tasks 2 and 3, for dedupe and the sort", checks: [{ kind: "test", file: "src/test/java/x/MainTest.java", name: "MainTest#dedupes" }] });
	});
	it("its own example reads back whole and would be taken", () => {
		const shown = planTextRequest(true);
		const plan = parsePlanText(shown.slice(shown.indexOf("REUSE: Gzip")), { ...options, program: "LogTool" })!;
		expect(plan.tasks.map((t) => t.dependsOn.join())).toEqual(["", "t1", "t1", "t1,t3"]);
		expect(plan.tasks.every((t) => t.checks.length && t.steps.length)).toBe(true);
		expect(planProblems({ tasks: parseTaskReplaceInput(withRunCommands(plan, "run")).tasks, analysis: plan.analysis, requirements: ["r1", "r2", "r3", "r4", "r5"].map((id) => ({ id, text: "" })) })).toEqual([]);
	});
	it("circles, unknown tasks, a plan started over, no reason, no plan", () => {
		expect(parsePlanText("TASK 1: a\nNEEDS: task 2, for x data\nTASK 2: b\nNEEDS: task 1 for y data; task 9", options)!.tasks.map((t) => t.dependsOn)).toEqual([["t2"], []]);
		// Written twice: the fuller one, so a second copy that was cut short does not replace the plan.
		expect(parsePlanText("TASK 1: old\nCOVERS: r1\nTASK 2: old\nTASK 1: cut\nCOVERS: r2", options)!.tasks.map((t) => t.title)).toEqual(["old", "old"]);
		expect(parsePlanText("TASK 1: list\nTASK 2: list\nTASK 1: full\nCOVERS: r1\nTASK 2: full\nCOVERS: r2", options)!.tasks.map((t) => t.title)).toEqual(["full", "full"]);
		expect(parsePlanText("TASK 1: a\nNEEDS: task 2\nTASK 2: b", options)!.tasks[0]!.needs).toBeUndefined();
		expect(parsePlanText("I will first read the file, then write the code.", options)).toBeUndefined();
	});
	it("goes from the reply to the board, with no tool offered and no JSON asked for", async () => {
		const { events, requests, plans } = await run([TEXT]);
		expect(requests[0]!.tools).toEqual([]);
		const asked = JSON.stringify(requests[0]!.messages);
		expect(asked).toContain("write your plan, in the form shown above");
		// The note filter reads "TASK 2: Read …" as an order: the form has to arrive as it was written.
		expect(asked).toContain(JSON.stringify(planTextRequest(true, undefined, "group:artifact")).slice(1, -1));
		expect(asked).not.toContain("task_replace");
		expect(plans.map((r) => r.ok)).toEqual([true]);
		const tasks = project(events).ledger.tasks;
		expect(tasks.t2).toMatchObject({ dependsOn: ["t1"], needs: "task 1, for List<Row>" });
		expect(JSON.stringify(tasks.t3!.checks)).toMatch(/x\.Main repos\.csv --sort=size --top=1/);
		expect(requests[1]!.tools.length).toBeGreaterThan(0);
	});
	it("a good plan whose SHARED is prose is kept, and only that line is asked for, once", async () => {
		const prose = TEXT.replace("List<Row> readCsv(String path) in Main, made by task 1.", "a Report class that merges and sorts the rows.");
		const shared = (r: { events: readonly SessionEvent[] }) => r.events.flatMap((e) => (e.type === "model.response" ? e.toolCalls : [])).map((c) => (c.input as { analysis?: { shared: string }; tasks?: unknown[] })).find((i) => i.analysis)!;
		const named = await run([prose, "SHARED: `List<Row> readCsv(String path)` in Main"]);
		expect(named.notes("plan.returned")).toHaveLength(1);
		expect(named.notes("plan.returned")[0]).toContain("Reply with that line only");
		expect(JSON.stringify(named.requests[1]!.messages)).toContain("Next: reply with the one SHARED line asked for above; the plan itself is kept.");
		expect(named.plans.map((r) => r.ok)).toEqual([true]);
		expect(shared(named).analysis!.shared).toContain("List<Row> readCsv(String path)");
		expect(shared(named).tasks).toEqual(shared(await run([TEXT])).tasks);
		// No method named, or a whole other plan sent: the first plan goes on the board as it was.
		for (const reply of ["SHARED: none", "TASK 1: Everything\nCOVERS: r1\nDO: Rewrite Main.java"]) {
			const kept = await run([prose, reply]);
			expect(kept.notes("plan.returned")).toHaveLength(1);
			expect(shared(kept)).toMatchObject({ analysis: { shared: "a Report class that merges and sorts the rows." }, tasks: shared(named).tasks });
		}
	});
	it("a poor plan goes back once in the same form; a reply with no plan is asked again", async () => {
		const poor = await run(["TASK 1: Everything\nCOVERS: r1, r2, r3, r4\nDO: Rewrite Main.java", TEXT]);
		expect(poor.notes("plan.returned")[0]).toMatch(/No task covers r5[\s\S]*every task, in the same form/);
		expect(JSON.stringify(poor.requests[1]!.messages)).toContain("TASK 2: Read a .gz file");
		expect(poor.plans.map((r) => r.ok)).toEqual([true]);
		const chat = await run(["Sure, let me look at the code first.", TEXT]);
		expect(chat.notes("plan.returned")[0]).toContain("holds no plan");
		expect(chat.plans.map((r) => r.ok)).toEqual([true]);
	});
	it("the plan score reads text plans and shows what a poor one looked like", async () => {
		const good = await planOnce({ model: modelOf([TEXT]), behavior: behaviorOf() as never, root: workspace(), task: TASK });
		expect(good).toMatchObject({ sent: 1, uncovered: [], analysis: true });
		expect(isGood(good)).toBe(true);
		const none = await planOnce({ model: modelOf(["Let me think.", "Hmm.", "Hmm.", "Hmm."]), behavior: behaviorOf() as never, root: workspace(), task: TASK });
		expect(none.error).toBe("no plan was accepted");
		expect(render("s", "m", [none])).toContain("Let me think.");
	});
});

/** The advanced task's requirements, as the replies below answered them. */
const ADVANCED = readFileSync("eval/scenarios.ts", "utf8").match(/id: "threadestimator-csv-advanced",[\s\S]*?task: `([\s\S]*?)`,/)![1]!;

describe("what nemotron-3.5-lightning really wrote (plan-score, 2026-12-27: these seven of ten scored not good)", () => {
	const replies = JSON.parse(readFileSync("test/fixtures/plan-replies.json", "utf8")) as Array<{ plan: number; replies: string[] }>;
	const score = (texts: string[]) => {
		const root = workspace();
		writeFileSync(path.join(root, "src/main/java/x/ThreadEstimator.java"), "package x;\npublic class ThreadEstimator {\n  public static void main(String[] args) { }\n}\n");
		return planOnce({ model: modelOf([...texts, texts.at(-1)!, texts.at(-1)!]), behavior: behaviorOf() as never, root, task: ADVANCED });
	};
	for (const c of replies) it(`plan ${c.plan}`, async () => {
		const t = await score(c.replies);
		expect(t.error).toBeUndefined();
		expect(t.uncovered).toEqual([]);
		expect(t.tasks.length).toBeGreaterThan(3);
		// Plan 2 puts the whole program in one class and one task, plan 4 most of it: the board is split either way
		// (stages.ts), so neither is asked for again on that account.
		expect(isGood(t)).toBe(![2, 4].includes(c.plan));
		// Tests never come before the code.
		const tests = t.tasks.filter((x) => x.covers?.includes("r8"));
		expect(tests.length && tests.every((x) => x.dependsOn?.length)).toBeTruthy();
	});
	it("a check keeps the arguments and drops what is only described", () => {
		const o = { args: true, program: "ThreadEstimator" };
		const check = (line: string) => parsePlanText(`TASK 1: a\nCHECK: ${line}`, o)!.tasks[0]!.checks;
		expect(check('`java -jar target/... --format=csv repos.csv` -> header line + "a,b,c".')).toEqual([{ kind: "run", args: "--format=csv repos.csv", expect: ["a,b,c"] }]);
		expect(check('`java ... x.ThreadEstimator repos.csv --top=3` prints 3 rows -> "Processed 3 repos, total size ..." appears')).toEqual([]);
		expect(check('x.ThreadEstimator repos.csv -> exit 2 "malformed"')).toEqual([{ kind: "run", args: "repos.csv", expect: ["malformed"], exit: "nonzero", exitCode: 2 }]);
		expect(check("`mvn -q compile` -> exits 0")).toEqual([]);
	});
});

describe("a run ends when its requirements are met, not when its plan's steps are", () => {
	const SMALL = `Extend Main. Requirements:
1. main prints the url column of the .csv it is given.
2. mvn -q compile succeeds and mvn test passes.`;
	// Step s2 has no call that closes it: the board alone would keep the run going, as csv-nemotron-r40's did.
	const PLAN: ToolCall[] = [{ callId: "p", name: "task_replace", input: { tasks: [{ id: "t1", title: "Print the urls", covers: ["r1"], acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Rewrite Main.java", signal: { tool: "write_file", path: "src/main/java/x/Main.java" } }, { id: "s2", text: "Add a helper to Extra.java", signal: { tool: "write_file", path: "src/main/java/x/Extra.java" } }], checks: [{ kind: "run", command: "java -cp target/classes x.Main repos.csv", expect: ["https://g/alpha"] }] }] } }];
	const WRITE: ToolCall[] = [{ callId: "w", name: "write_file", input: { path: "src/main/java/x/Main.java", content: "package x;\nimport java.nio.file.*;\npublic class Main { public static void main(String[] a) throws Exception { for (String l : Files.readAllLines(Path.of(a[0]))) System.out.println(l.split(\",\")[0]); } }\n" } }];
	const test = (n: number): ToolCall[] => [{ callId: `m${n}`, name: "run_command", input: { command: "mvn -q test" } }];
	const answers = (c: string) => ({ ok: true, output: /x\.Main/.test(c) ? "https://g/alpha\nhttps://g/beta" : "Tests run: 1, Failures: 0, Errors: 0\n[INFO] BUILD SUCCESS" });
	const met = (events: readonly SessionEvent[]) => Object.values(project(events).requirements!.status).every((s) => s.status === "met");

	it("says the work is done, then closes the board and ends, though the model keeps running the tests", async () => {
		const r = await run([PLAN, WRITE, test(1), test(2), "It prints the urls; the tests pass.", test(3), test(4)], { task: SMALL, checks: answers, maxTurns: 12 });
		expect(met(r.events)).toBe(true);
		expect(r.outcome.status).toBe("completed");
		expect(r.requests).toHaveLength(5);
		expect(JSON.stringify(r.requests[3]!.messages.at(-1))).toContain("the work is done");
		expect(r.requests[4]!.tools.map((t) => t.name)).not.toContain("run_command");
		expect(Object.values(project(r.events).ledger.tasks).filter((t) => t.origin !== "divergence").map((t) => t.status).filter((s) => s === "pending" || s === "in_progress")).toEqual([]);
	});
	it("a stop with everything met is accepted, whatever steps are open", async () => {
		const r = await run([PLAN, WRITE, test(1), "Done: it prints the urls."], { task: SMALL, checks: answers, maxTurns: 12 });
		expect(r.outcome.status).toBe("completed");
		expect(r.requests).toHaveLength(4);
	});
	it("a requirement that is not met keeps the run going", async () => {
		const r = await run([PLAN, WRITE, test(1), "Done."], { task: SMALL, checks: (c) => (/x\.Main/.test(c) ? { ok: true, output: "nothing" } : answers(c)), maxTurns: 6 });
		expect(r.outcome.status).not.toBe("completed");
		expect(r.notes("finish.requirements-met")).toEqual([]);
	});
});

/** solar adv-focus-r14, r15: "repos.csv with no options" ran with four files, "repos.csv (no --format)" was a shell syntax error. */
describe("a remark after a check's arguments is not an argument", () => {
	it("is taken off after a file, a number or a whole option", () => {
		expect(withoutRemark("repos.csv with no options")).toBe("repos.csv");
		expect(withoutRemark("repos.csv (no --format)")).toBe("repos.csv");
		expect(withoutRemark("a.csv b.csv (no sort/top)")).toBe("a.csv b.csv");
		expect(withoutRemark("a.csv out.txt --sort=size is rejected")).toBe("a.csv out.txt --sort=size");
		expect(withoutRemark("a.csv --top 3 with default format")).toBe("a.csv --top 3");
	});
	it("real arguments stay", () => {
		for (const a of ["", "a.csv --sort=size --top=3", "--sort name a.csv", "add buy milk", "say.txt with", "--message with love", 'log.txt "with no options"', "a.csv; test $? -ne 0", "data/in.csv name"]) expect(withoutRemark(a)).toBe(a);
	});
	it("for arguments and for whole commands", () => {
		const cmds = (withRunCommands({ tasks: [{ checks: [{ kind: "run", args: "a.csv with no options" }, { kind: "run", command: "java x.Main a.csv (default)" }, { kind: "run", command: "mvn test (all)" }] }] }, "java x.Main") as { tasks: Array<{ checks: Array<{ command: string }> }> }).tasks[0]!.checks.map((c) => c.command);
		expect(cmds).toEqual(["java x.Main a.csv", "java x.Main a.csv", "mvn test (all)"]);
	});
});

describe("a command with a remark around it", () => {
	const checks = (line: string) => parsePlanText(`REUSE: a\nSHARED: b\nRISK: c\n\nTASK 1: Add slug\nCOVERS: r1\nNEEDS: nothing\nDO: Add it.\nCHECK: ${line}\n`, { args: false })!.tasks[0]!.checks;
	it("only what stands in code marks is the command", () => {
		expect(checks('`mvn test` passes (existing tests keep working) -> "BUILD SUCCESS"')).toMatchObject([{ command: "mvn test", expect: ["BUILD SUCCESS"] }]);
		expect(checks('Run `node a.js x.txt` -> "3"')).toMatchObject([{ command: "node a.js x.txt" }]);
		expect(checks('`node a.js x.txt` -> "3"')).toMatchObject([{ command: "node a.js x.txt" }]);
		expect(checks('node a.js x.txt -> "3"')).toMatchObject([{ command: "node a.js x.txt" }]);
	});
});
