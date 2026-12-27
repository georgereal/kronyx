/** The plan request, the one look a first plan gets, and the plan score (nemotron, 21 recorded plans: 20 held one task). */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isGood, planOnce, render } from "../../eval/planScore";
import { buildHarnessContextProjection } from "../../src/context/adapters/harnessProjection";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, ModelRequest, SessionEvent, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { firstPlanTool, parseTaskReplaceInput, TASK_TOOLS } from "../../src/harness/core/taskLedger";
import { planProblems, planRequest, withRunCommands } from "../../src/harness/planning/planRequest";

const TASK = `Extend Main into a report tool. Requirements:
1. main reads the .csv path it is given and prints one line per row.
2. A url that appears again is dropped.
3. --sort=size sorts by byte size descending.
4. --top=N keeps only the first N rows after sorting.
5. Add JUnit tests for the dedupe and the sort.
6. mvn -q compile succeeds and mvn test passes.
Done means: running the program on repos.csv prints the rows.`;
const PARTS = {
	analysis: { reuse: "Reader.read() prints rows and returns nothing.", shared: "List<Row>, made by t1.", risk: "Sizes come with suffixes; print one parsed row first." },
	tasks: [
		{ id: "t1", title: "Read the csv into rows", covers: ["r1"], dependsOn: [], steps: [{ id: "s1", text: "Add Row and readCsv(path) to Main.java" }], checks: [{ kind: "run", args: "repos.csv", expect: ["alpha"] }] },
		{ id: "t2", title: "Drop repeated urls", covers: ["r2"], dependsOn: ["t1"], needs: "List<Row> from t1", steps: [{ id: "s1", text: "Add dedupe to Main.java" }], checks: [{ kind: "run", args: "repos.csv", expect: ["beta"] }] },
		{ id: "t3", title: "Sort and top", covers: ["r3", "r4"], dependsOn: ["t1"], needs: "List<Row> from t1", steps: [{ id: "s1", text: "Add the options to Main.java" }], checks: [{ kind: "run", args: "repos.csv --sort=size --top=1", expect: ["beta"] }] },
		{ id: "t4", title: "Tests", covers: ["r5"], dependsOn: ["t2", "t3"], needs: "dedupe and the sort", steps: [{ id: "s1", text: "Write MainTest.java" }], checks: [{ kind: "test", file: "src/test/java/x/MainTest.java", name: "MainTest#dedupes" }] },
	],
};
const ONE = { tasks: [{ id: "t1", title: "Everything", covers: ["r1", "r2", "r3", "r4"], acceptance: { kind: "command", command: "mvn -q test" }, steps: [{ id: "s1", text: "Rewrite Main.java" }] }] };

function workspace(): string {
	const root = mkdtempSync(path.join(tmpdir(), "plan-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	writeFileSync(path.join(root, "pom.xml"), "<project><build></build></project>");
	writeFileSync(path.join(root, "src/main/java/x/Main.java"), "package x;\npublic class Main {\n  public static void main(String[] args) { }\n}\n");
	writeFileSync(path.join(root, "repos.csv"), "url,name,size\nhttps://g/alpha,alpha,512KB\nhttps://g/beta,beta,1.5 MB\n");
	return root;
}
const behaviorOf = () => ({ ...defaultBehavior(), control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" }) });
const modelOf = (plans: unknown[], requests: ModelRequest[] = []): ModelPort => {
	let n = 0;
	return { async complete(request) { requests.push(request); const plan = plans.shift(); return { text: plan ? "" : "Done.", toolCalls: plan ? [{ callId: `p${n++}`, name: "task_replace", input: plan }] : [], usage: { inputTokens: 100, outputTokens: 50, cachedTokens: 0 } }; } };
};
async function run(plans: unknown[], behavior: object = {}) {
	const requests: ModelRequest[] = [];
	const tools: ToolPort = { specs: () => ["write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async () => ({ ok: true, output: "" }) };
	const log = new MemoryEventLog(() => 1);
	await new HarnessLoop({ runId: "r", log, model: modelOf(plans, requests), tools, workspaceRoot: workspace(), writable: true, behavior: { ...behaviorOf(), ...behavior }, limits: { maxTurns: 4 } }).run(TASK, undefined, undefined, { plan: true });
	const events = await log.read();
	return { events, requests, results: events.filter((e): e is Extract<SessionEvent, { type: "tool.finished" }> => e.type === "tool.finished" && e.name === "task_replace") };
}

describe("the plan request", () => {
	it("shows a whole plan of several tasks, two of them independent, and nothing from this project", () => {
		const text = planRequest("java x.Main");
		const plan = JSON.parse(text.slice(text.indexOf("{\"analysis"))) as typeof PARTS;
		expect(plan.tasks.length).toBeGreaterThan(2);
		expect(plan.tasks.filter((t) => t.dependsOn.join() === "t1").length).toBeGreaterThan(1);
		expect(plan.tasks.every((t) => !t.dependsOn.length || t.needs)).toBe(true);
		// It would pass the look it is the example for.
		expect(planProblems({ tasks: parseTaskReplaceInput(withRunCommands(plan, "run")).tasks, analysis: plan.analysis, requirements: ["r1", "r2", "r3", "r4", "r5"].map((id) => ({ id, text: "" })) })).toEqual([]);
	});
	it("asks for commands only when the harness cannot start the program itself", () => {
		const spec = TASK_TOOLS.find((t) => t.name === "task_replace")!;
		expect(planRequest(undefined)).toContain('"command" and the text');
		const schema = JSON.stringify(firstPlanTool(spec, true).inputSchema);
		expect(schema).not.toMatch(/acceptance|java -cp/);
		expect(schema.indexOf('"analysis"')).toBeLessThan(schema.indexOf('"tasks"'));
		expect(JSON.stringify(firstPlanTool(spec, false).inputSchema)).not.toContain('"args"');
	});
	it("fills in the command for arguments, and leaves a command alone", () => {
		const out = withRunCommands({ tasks: [{ checks: [{ kind: "run", args: "a.csv --top=1", expect: ["x"] }, { kind: "run", command: "java y", expect: ["x"] }, { kind: "test", file: "f", name: "n" }] }] }, "java x.Main") as { tasks: Array<{ checks: object[] }> };
		expect(out.tasks[0]!.checks).toEqual([{ kind: "run", command: "java x.Main a.csv --top=1", expect: ["x"] }, { kind: "run", command: "java y", expect: ["x"] }, { kind: "test", file: "f", name: "n" }]);
	});
});

describe("a first plan gets one look", () => {
	it("one task for everything goes back once, with the request still whole; the second plan is taken", async () => {
		const { events, requests, results } = await run([ONE, PARTS], { planForm: "json" });
		expect(results.map((r) => r.ok)).toEqual([false, true]);
		expect(results[0]!.output).toMatch(/one task for 5 requirements/);
		expect(results[0]!.output).toContain("No task covers r5");
		expect(JSON.stringify(requests[1]!.messages)).toContain("One task per building block");
		const tasks = Object.values(project(events).ledger.tasks);
		expect(tasks.find((t) => t.id === "t2")).toMatchObject({ dependsOn: ["t1"], needs: "List<Row> from t1" });
		expect(tasks.find((t) => t.id === "t3")!.checks!.some((c) => c.kind === "run" && /x\.Main repos\.csv --sort=size --top=1$/.test(c.command))).toBe(true);
		const shown = JSON.stringify(buildHarnessContextProjection(project(events), [], "sys", "r").messages);
		expect(shown).toContain("after t1: List<Row> from t1");
		expect(shown).toContain("reuse: Reader.read() prints rows and returns nothing.");
	});
	it("a second poor plan is taken and repaired: a weak model is never stuck at the plan", async () => {
		const { events, results } = await run([ONE, ONE]);
		expect(results.map((r) => r.ok)).toEqual([false, true]);
		expect(Object.keys(project(events).ledger.tasks).length).toBeGreaterThan(1);
	});
	it("a replay takes the recorded plan as it is", async () => {
		expect((await run([ONE], { planReview: "off" })).results.map((r) => r.ok)).toEqual([true]);
	});
	it("names what is wrong, and leaves small requests alone", () => {
		const reqs = ["r1", "r2", "r3", "r4"].map((id) => ({ id, text: "" }));
		const t = (id: string, covers: string[], dependsOn: string[] = [], needs?: string) => ({ id, covers, dependsOn, ...(needs ? { needs } : {}) });
		const look = (tasks: ReturnType<typeof t>[], requirements = reqs) => planProblems({ tasks, analysis: PARTS.analysis, requirements }).join("\n");
		expect(look([t("a", ["r1", "r2"]), t("b", ["r3", "r4"], ["a"], "rows")])).toBe("");
		expect(look([t("a", ["r1", "r2"]), t("b", ["r3", "r4"], ["a"])])).toMatch(/b waits for other tasks without saying what for/);
		expect(look([t("a", ["r1", "r2", "r3", "r4"]), t("b", [])])).toMatch(/a covers r1, r2, r3, r4: split it/);
		expect(look([t("a", ["r1", "r2", "r3"])], reqs.slice(0, 3))).toBe("");
	});
});

describe("the plan score", () => {
	it("scores what the model sent, stops once a plan is taken, and never counts a failed call as a plan", async () => {
		const requests: ModelRequest[] = [];
		const score = (plans: unknown[], reqs: ModelRequest[] = []) => planOnce({ model: modelOf(plans, reqs), behavior: behaviorOf() as never, root: workspace(), task: TASK });
		const good = await score([ONE, PARTS, PARTS, PARTS], requests);
		expect(requests).toHaveLength(2);
		expect(good).toMatchObject({ sent: 2, uncovered: [], deps: 3, explained: 3, depth: 3, analysis: true, outputTokens: 100 });
		expect(isGood(good)).toBe(true);
		const poor = await score([ONE, ONE]);
		expect(isGood(poor)).toBe(false);
		expect(poor.tasks).toHaveLength(1);
		const broken = await planOnce({ model: { complete: async () => { throw new Error("401 Unauthorized"); } }, behavior: behaviorOf() as never, root: workspace(), task: TASK });
		expect(broken.error).toBeTruthy();
		const text = render("s", "m", [good, poor, broken]);
		expect(text).toContain("| 1 of 3 |");
		expect(text).toContain("After t1: List<Row> from t1");
	});
});
