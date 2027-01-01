/** Facts-first start (PLAN-026 phase 4). Measured nemotron adv-v7-r1: the planner sketch handed the model
 *  "List project root" and "Search for ThreadEstimator.java", and turns 2–6 read files the harness could have read.
 *  At l0/l1 the harness reads the project and runs the baseline before the first turn; the first call is the plan. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelRequest, ModelResponse, SessionEvent, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { FACTS_READ_PREFIX, HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { project } from "../../src/harness/core/projections";
import { buildHarnessContextProjection } from "../../src/context/adapters/harnessProjection";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import type { AutonomyTier } from "../../src/harness/control/types";
import { dataFacts, gatherInitialFacts, readmeSections } from "../../src/harness/tools/initialFacts";

const MAIN = "src/main/java/x/Main.java";
const READER = "src/main/java/x/Reader.java";
const TASK = `Extend Main to read CSV input. Reader must stay unchanged. Requirements:
1. A row in repos.csv whose size cannot be parsed is skipped, and a message naming the file goes to stderr.
2. mvn -q compile succeeds and mvn test passes.`;

function workspace(): string {
	const root = mkdtempSync(path.join(tmpdir(), "factsfirst-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	mkdirSync(path.join(root, "src/test/java/x"), { recursive: true });
	writeFileSync(path.join(root, "pom.xml"), "<project><properties><maven.compiler.release>21</maven.compiler.release></properties><dependencies><dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter-api</artifactId><version>5.10.2</version><scope>test</scope></dependency></dependencies></project>");
	writeFileSync(path.join(root, MAIN), "package x;\npublic class Main {\n  public static void main(String[] args) { new Reader().read(); }\n}\n");
	writeFileSync(path.join(root, READER), "package x;\npublic class Reader {\n  public void read() {}\n}\n");
	writeFileSync(path.join(root, "src/test/java/x/ReaderTest.java"), "package x;\nclass ReaderTest {\n  @Test void reads() { }\n  private static String capture(Runnable r) { return \"\"; }\n}\n");
	writeFileSync(path.join(root, "repos.csv"), "url,name,size\nhttps://a,a,1 GB\nhttps://b,b,2 MB\nhttps://e,eta,not-a-size\nhttps://a,a,1 GB\n");
	writeFileSync(path.join(root, "README.md"), "# X\nIntro text.\n## Build\nmvn package\n## History\nlong story\n");
	return root;
}

function run(scriptOf: ToolCall[][] | ((root: string) => ToolCall[][]), tier: AutonomyTier = "l1-scaffolded", extra: Partial<ConstructorParameters<typeof HarnessLoop>[0]> = {}) {
	const root = workspace();
	const script = typeof scriptOf === "function" ? scriptOf(root) : scriptOf;
	const requests: ModelRequest[] = [];
	const model: ModelPort = {
		async complete(request): Promise<ModelResponse> {
			requests.push(request);
			const calls = script.shift();
			return { text: calls ? "" : "Done.", toolCalls: calls ?? [], usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	const tools: ToolPort = {
		specs: () => ["write_file", "run_command", "read_file"].map((name) => ({ name, description: "", inputSchema: {} })),
		execute: async (name, input): Promise<ToolResult> => {
			const i = input as { path?: string; content?: string };
			if (name === "write_file") {
				writeFileSync(path.join(root, i.path!), i.content!);
				return { ok: true, output: `Wrote ${i.path}` };
			}
			return { ok: true, output: "Tests run: 1, Failures: 0, Errors: 0\n[INFO] BUILD SUCCESS" };
		},
	};
	const ran: string[] = [];
	const verifier = new CommandVerifier(async (command) => {
		ran.push(command);
		return { ok: true, output: "Tests run: 1, Failures: 0, Errors: 0\n[INFO] BUILD SUCCESS" };
	});
	const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: tier, autonomySource: "run" });
	const planned: string[] = [];
	const planner = { plan: async (_m: ModelPort, text: string) => (planned.push(text), { tasks: [], continueIds: [] }) };
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({ runId: "r", log, model, tools, verifier, workspaceRoot: root, writable: true, behavior: { ...defaultBehavior(), control, planner }, ...extra });
	return { loop, log, root, requests, ran, planned };
}

/** The plan asked for as a tool call (the default is plain text: planText.test.ts). */
const jsonPlans = () => ({ ...defaultBehavior(), control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" }), planForm: "json" as const });

/** A minimal accepted plan, so a test's later write is not refused as unplanned. */
const PLAN: ToolCall[] = [{ callId: "plan0", name: "task_replace", input: { tasks: [{ id: "t1", title: "Do it", acceptance: { kind: "none" }, covers: ["r1", "r2"], steps: [{ id: "s1", text: "Edit `Main.java`", signal: { tool: "write_file", path: MAIN } }] }] } }];
const text = (r: ModelRequest | undefined) => JSON.stringify(r?.messages ?? []);
const notes = (events: SessionEvent[], rule: string) => events.filter((e) => e.type === "steer.note" && e.rule === rule);

describe("facts-first start", () => {
	it("at l1 the first request carries the project facts and the baseline, not a planner sketch", async () => {
		const { loop, log, requests, ran, planned } = run([]);
		await loop.run(TASK, undefined, undefined, { plan: true });
		const events = await log.read();
		expect(planned).toEqual([]);
		const facts = events.find((e) => e.type === "run.facts");
		expect(facts?.type === "run.facts" && facts.files?.map((f) => f.path)).toEqual(expect.arrayContaining([MAIN, READER]));
		expect(ran[0]).toBe("mvn -q test");
		const first = text(requests[0]);
		expect(first).toContain("Project facts, read by the harness");
		expect(first).toContain("public void read() {}");
		expect(first).toContain("must stay unchanged");
		expect(first).toContain("Baseline check, before any change: `mvn -q test` passes");
		expect(first).toContain("not-a-size");
		expect(first).toContain("Task board: no plan yet.");
		expect(notes(events, "plan.first")).toHaveLength(1);
		expect(events.some((e) => e.type === "task.created")).toBe(false);
	});

	it("a core file's copy becomes a pointer once the file changes", async () => {
		const write: ToolCall[] = [{ callId: "w1", name: "write_file", input: { path: MAIN, content: "package x;\npublic class Main { /* new */ }\n" } }];
		const { loop, log } = run([PLAN, write]);
		await loop.run(TASK, undefined, undefined, { plan: true });
		// As the run stood after the write: it completes, and the closing recap then stands for all of it.
		const events = await log.read();
		expect(events.findLast((e) => e.type === "run.status")).toMatchObject({ status: "completed" });
		const state = project(events.slice(0, events.findIndex((e) => e.type === "tool.finished" && e.callId === "w1") + 1));
		const projected = JSON.stringify(buildHarnessContextProjection(state, [], "sys", "r").messages);
		expect(projected).toContain(`${MAIN}: changed since run start — this copy was removed`);
		expect(projected).not.toContain("new Reader().read();");
		expect(projected).toContain("public void read() {}");
	});

	it("a plan without checks is held to the project's tests, and the note says so; the plan request shows a whole plan", async () => {
		const gap: ToolCall[] = [{ callId: "p1", name: "task_replace", input: { tasks: [{ id: "t1", title: "All", covers: ["r1", "r2"], acceptance: { kind: "command", command: "mvn -q test" }, steps: [{ id: "s1", text: "Edit Main.java" }] }] } }];
		const { loop, log } = run([gap], "l1-scaffolded", { behavior: jsonPlans() });
		await loop.run(TASK, undefined, undefined, { plan: true });
		const events = await log.read();
		const first = notes(events, "plan.first")[0];
		const shown = first?.type === "steer.note" ? (JSON.parse(first.text.slice(first.text.indexOf("{"))) as { analysis: object; tasks: unknown[] }) : undefined;
		expect(Object.keys(shown?.analysis ?? {})).toEqual(["reuse", "shared", "risk"]);
		expect(shown!.tasks.length).toBeGreaterThan(2);
		const facts = events.find((e) => e.type === "run.facts");
		const example = facts?.type === "run.facts" ? facts.checkExample! : "";
		const task = JSON.parse(example) as { covers: string[]; checks: Array<{ kind: string; command?: string; expect?: string[] }> };
		expect(task.covers).toEqual(["r1"]);
		expect(task.checks[0]).toMatchObject({ kind: "run", expect: ["not-a-size"] });
		expect(task.checks[0]!.command).toContain("dependency:build-classpath");
		expect(task.checks[0]!.command).toMatch(/x\.Main repos\.csv$/);
		expect(task.checks[1]).toMatchObject({ kind: "test", file: "src/test/java/x/MainTest.java" });
		const result = events.find((e) => e.type === "tool.finished" && e.callId === "p1");
		expect(result).toMatchObject({ ok: true });
		// No check is asked for: the plan stands, and the model has no call to change it with.
		const note = notes(events, "plan.checks").map((e) => (e.type === "steer.note" ? e.text : "")).join("\n");
		expect(note).toContain("r1: the plan has no run or test that shows it, so the project's tests do.");
		expect(note).not.toContain("task_replace");
	});

	it("a facts copy gives way to the model's own whole read of the same file", async () => {
		const { loop, log, root } = run([]);
		await loop.run(TASK, undefined, undefined, { plan: true });
		const events = await log.read();
		const seq = events.at(-1)!.seq;
		const reread: SessionEvent[] = [
			{ type: "model.response", turn: 9, text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: `${root}/${READER}` } }], seq: seq + 1, at: 0, runId: "r" } as SessionEvent,
			{ type: "tool.requested", callId: "r1", name: "read_file", input: { path: `${root}/${READER}` }, seq: seq + 2, at: 0, runId: "r" } as SessionEvent,
			{ type: "tool.finished", callId: "r1", name: "read_file", ok: true, output: `${READER} (lines 1-4 of 4).\n1| package x;\n2| public class Reader {\n3|   public void read() {}\n4| }`, seq: seq + 3, at: 0, runId: "r" } as SessionEvent,
		];
		const projected = JSON.stringify(buildHarnessContextProjection(project([...events, ...reread]), [], "sys", "r").messages);
		expect(projected).toContain(`${READER}: you read it again at seq ${seq + 3}`);
		expect(projected.split("public void read() {}").length - 1).toBe(1);
	});

	it("while the plan is owed only task_replace is offered, and it is required; an accepted plan opens the rest", async () => {
		const { loop, requests } = run([PLAN], "l1-scaffolded", { behavior: jsonPlans() });
		await loop.run(TASK, undefined, undefined, { plan: true });
		expect(requests[0]!.tools.map((t) => t.name)).toEqual(["task_replace"]);
		expect(requests[0]!.toolChoice).toEqual({ name: "task_replace" });
		expect(requests[1]!.tools.map((t) => t.name)).toContain("write_file");
		expect(requests[1]!.toolChoice).toBeUndefined();
	});

	it("a read of a file the facts hold whole is answered from them once; asking again runs the read", async () => {
		const read = (id: string): ToolCall[] => [{ callId: id, name: "read_file", input: { path: READER } }];
		const { loop, log } = run([read("a"), read("b")]);
		await loop.run(TASK, undefined, undefined, { plan: true });
		const events = await log.read();
		const out = (id: string) => events.find((e) => e.type === "tool.finished" && e.callId === id);
		expect(out("a")).toMatchObject({ ok: true });
		const output = (id: string) => { const e = out(id); return e?.type === "tool.finished" ? e.output : ""; };
		expect(output("a")).toContain(`${FACTS_READ_PREFIX}${READER} (4 lines)`);
		expect(output("b")).not.toContain(FACTS_READ_PREFIX);
	});

	it("a range read spanning the whole file is answered from the facts; a part of it runs", async () => {
		const { loop, log } = run([[{ callId: "a", name: "read_file", input: { path: READER, start_line: 1, end_line: 4 } }], [{ callId: "b", name: "read_file", input: { path: MAIN, start_line: 2, end_line: 3 } }]]);
		await loop.run(TASK, undefined, undefined, { plan: true });
		const events = await log.read();
		const output = (id: string) => { const e = events.find((x) => x.type === "tool.finished" && x.callId === id); return e?.type === "tool.finished" ? e.output : ""; };
		expect(output("a")).toContain(FACTS_READ_PREFIX);
		expect(output("b")).not.toContain(FACTS_READ_PREFIX);
	});

	it("after a passing build that follows an edit, the harness runs the request's own example and shows its output", async () => {
		const task = `${TASK}\nDone means: running the program on repos.csv with --top=1 prints the first row.`;
		const plan: ToolCall[] = [{ callId: "p", name: "task_replace", input: { tasks: [{ id: "t1", title: "CSV", acceptance: { kind: "none" }, covers: ["r1", "r2"], steps: [{ id: "s1", text: "Edit `Main.java`", signal: { tool: "write_file", path: MAIN } }] }] } }];
		const { loop, log, ran } = run([plan, [{ callId: "w", name: "write_file", input: { path: MAIN, content: "package x;\npublic class Main { public static void main(String[] a) {} }\n" } }], [{ callId: "c", name: "run_command", input: { command: "mvn -q compile" } }]]);
		await loop.run(task, undefined, undefined, { plan: true });
		const events = await log.read();
		const example = events.find((e) => e.type === "example.result");
		expect(example?.type === "example.result" && example.command).toMatch(/x\.Main repos\.csv --top=1$/);
		expect(ran.filter((c) => c === (example?.type === "example.result" ? example.command : ""))).toHaveLength(1);
		const projected = JSON.stringify(buildHarnessContextProjection(project(events), [], "sys", "r").messages);
		expect(projected).toContain("The request's own example, run by the harness after your build passed");
	});

	it("an unchanged class that only prints is named in the facts, and a plan that does not say how to get its data is told", async () => {
		const { loop, log } = run((root) => {
			writeFileSync(path.join(root, READER), "package x;\npublic class Reader {\n  public Reader(String p) {}\n  public void read() {\n    System.out.println(\"row\");\n  }\n}\n");
			return [[{ callId: "p", name: "task_replace", input: { tasks: [{ id: "t1", title: "CSV", acceptance: { kind: "none" }, covers: ["r1", "r3"], checks: [{ kind: "run", command: "java x.Main repos.csv", expect: ["eta"] }], steps: [{ id: "s1", text: "Use Reader for the rows", signal: { tool: "write_file", path: MAIN } }] }] } }]];
		});
		await loop.run(`${TASK}\n3. Rows of .txt inputs come from Reader; Reader.java stays unchanged.`, undefined, undefined, { plan: true });
		const events = await log.read();
		const facts = events.find((e) => e.type === "run.facts");
		expect(facts?.type === "run.facts" && facts.text).toContain("Reader (src/main/java/x/Reader.java, must stay unchanged) — what other classes can call: new Reader(String p); void read(). None of these returns data");
		expect(notes(events, "plan.checks").map((e) => (e.type === "steer.note" ? e.text : "")).join("\n")).toContain("uses Reader, which must stay unchanged and returns no data");
	});

	it("a placeholder left in a write is named, and the step on that file stays open", async () => {
		const plan: ToolCall[] = [{ callId: "p", name: "task_replace", input: { tasks: [{ id: "t1", title: "CSV", acceptance: { kind: "none" }, covers: ["r1", "r2"], steps: [{ id: "s1", text: "Edit `Main.java`", signal: { tool: "write_file", path: MAIN } }] }] } }];
		const body = "package x;\npublic class Main {\n  // Actually, let me re-read the requirement first.\n  static int rows() { return 0; } // placeholder\n}\n";
		const { loop, log } = run([plan, [{ callId: "w", name: "write_file", input: { path: MAIN, content: body } }]]);
		await loop.run(TASK, undefined, undefined, { plan: true });
		const events = await log.read();
		const note = notes(events, "implementation.leftovers").map((e) => (e.type === "steer.note" ? e.text : ""))[0] ?? "";
		expect(note).toContain("1 placeholder");
		// The working-out line is left out of the write (stripWorkingOut), so only the placeholder is named.
		expect(note).toContain("3: static int rows() { return 0; } // placeholder");
		expect(note).not.toContain("Actually");
		const written = events.find((e) => e.type === "tool.finished" && e.callId === "w");
		expect(written && written.type === "tool.finished" ? written.output : "").toContain("1 line of working-out comments were left out");
		expect(events.some((e) => e.type === "step.updated" && e.taskId === "t1" && e.stepId === "s1" && e.to === "done")).toBe(false);
	});

	it("files changed without the plan refuse the stop like a retired sketch does", async () => {
		const write: ToolCall[] = [{ callId: "w1", name: "write_file", input: { path: MAIN, content: "package x;\npublic class Main {}\n" } }];
		// The first turns offer only the plan; a model that still never plans gets the other tools back after them.
		const { loop, log } = run([write, write, write, write], "l1-scaffolded");
		await loop.run("Extend Main to print a summary line.", undefined, undefined, { plan: true });
		const events = await log.read();
		expect(notes(events, "finish.plan-owed").some((e) => e.type === "steer.note" && e.text.includes("the plan asked for as your first call was never written"))).toBe(true);
		expect([...events].reverse().find((e) => e.type === "run.status")).not.toMatchObject({ status: "completed" });
	});

	it("a repaired plan is not asked for again: the next request goes on with the work", async () => {
		const gap: ToolCall[] = [{ callId: "p1", name: "task_replace", input: { tasks: [{ id: "t1", title: "All", acceptance: { kind: "command", command: "mvn -q test" }, steps: [{ id: "s1", text: "Edit Main.java" }] }] } }];
		const { loop, requests } = run([gap]);
		await loop.run(TASK, undefined, undefined, { plan: true });
		const second = text(requests[1]);
		expect(second).not.toContain("Still open, and the run cannot finish");
		expect(second).toContain("A row in repos.csv whose size cannot be parsed is skipped");
		expect(second).not.toContain("Refused by plan.checks");
	});

	it("absolute, ./ and short paths name one file: the model's calls are logged in the short form", async () => {
		const { loop, log, root } = run((r) => [
			[{ callId: "w1", name: "write_file", input: { path: `${r}/${MAIN}`, content: "package x;\npublic class Main { int a; }\n" } }],
			[{ callId: "w2", name: "write_file", input: { path: `./${MAIN}`, content: "package x;\npublic class Main { int b; }\n" } }],
		], "l0-supervised");
		await loop.run(TASK, undefined, undefined, { plan: true });
		const events = await log.read();
		const paths = events.flatMap((e) => (e.type === "model.response" ? e.toolCalls.map((c) => (c.input as { path?: string }).path) : []));
		expect(paths).toEqual([MAIN, MAIN]);
		const projected = buildHarnessContextProjection(project(events), [], "sys", "r", undefined, { maxFiles: 3, maxChars: 40_000, maxFileChars: 25_000 }).messages;
		const pinned = JSON.stringify(projected.filter((m) => m.kind === "system" && m.text.startsWith("Working files")));
		expect(pinned).not.toContain(root);
		expect(pinned).not.toContain("int a;");
	});

	it("a protected file edited back to its text is unchanged; a real edit is not", async () => {
		const same: ToolCall[] = [{ callId: "w1", name: "write_file", input: { path: READER, content: "package x;\r\npublic class Reader {\r\n  public void read() {}   \r\n}" } }];
		const task = `${TASK}\n3. Reader.java stays unchanged.`;
		const a = run([PLAN, same]);
		await a.loop.run(task, undefined, undefined, { plan: true });
		expect((await a.log.read()).find((e) => e.type === "requirements.set")).toMatchObject({ requirements: expect.arrayContaining([expect.objectContaining({ protects: [expect.objectContaining({ path: READER, textHash: expect.any(String) })] })]) });
		expect(notes(await a.log.read(), "requirements.broken")).toEqual([]);
		const changed: ToolCall[] = [{ callId: "w1", name: "write_file", input: { path: READER, content: "package x;\npublic class Reader {\n  public void read() { System.out.println(); }\n}\n" } }];
		const b = run([PLAN, changed]);
		await b.loop.run(task, undefined, undefined, { plan: true });
		expect(notes(await b.log.read(), "requirements.broken")).toHaveLength(1);
	});

	it("frontier tiers and runs without local facts keep the planner", async () => {
		const l3 = run([], "l3-autonomous");
		await l3.loop.run(TASK, undefined, undefined, { plan: true });
		expect(l3.planned).toHaveLength(1);
		expect((await l3.log.read()).some((e) => e.type === "run.facts")).toBe(false);
		const remote = run([], "l1-scaffolded", { initialFacts: async () => undefined });
		await remote.loop.run(TASK, undefined, undefined, { plan: true });
		expect(remote.planned).toHaveLength(1);
	});
});

describe("gathering", () => {
	it("README keeps build/run/usage sections only", () => {
		expect(readmeSections("# X\nintro\n## Build\nmvn package\n## History\nold\n")).toBe("## Build\nmvn package");
	});
	it("data rows that break the file's own pattern are named with their line", () => {
		const root = workspace();
		const out = dataFacts(root, ["repos.csv"], "repos.csv")!;
		expect(out).toContain('line 4: https://e,eta,not-a-size — size "not-a-size" is text, the column holds quantities');
		expect(out).toContain("line 5: https://a,a,1 GB — url repeats line 2");
	});
	it("a small data file is listed whole, so no row is left for a read to find", () => {
		const root = workspace();
		const out = dataFacts(root, ["repos.csv"], "repos.csv")!;
		// In read_file's own format: a read of it is answered from the facts.
		expect(out).toContain("repos.csv (lines 1-5 of 5), 4 data rows:\n1| url,name,size");
		expect(out).toContain("5| https://a,a,1 GB");
		expect(out).not.toContain("more rows");
		expect(gatherInitialFacts({ root, request: TASK })!.files.some((f) => f.path === "repos.csv")).toBe(true);
	});
	it("the core files' tests and the build file are shown whole while they fit", () => {
		const root = workspace();
		const f = gatherInitialFacts({ root, request: TASK })!;
		expect(f.files.find((x) => x.path === "src/test/java/x/ReaderTest.java")?.block).toContain("lines 1-5 of 5");
		expect(f.files.find((x) => x.path === "pom.xml")?.block).toContain("lines 1-1 of 1");
	});
	it("past the cap whole files give way to signatures", () => {
		const root = workspace();
		const methods = Array.from({ length: 300 }, (_, i) => `  public int m${i}(int a) {\n    return a + ${i};\n  }`).join("\n");
		writeFileSync(path.join(root, READER), `package x;\npublic class Reader {\n  public void read() {}\n${methods}\n}\n`);
		const f = gatherInitialFacts({ root, request: TASK, maxChars: 100 })!;
		const reader = f.files.find((x) => x.path === READER)!;
		expect(reader.block).toContain("signatures only");
		expect(reader.block).toContain("public void read()");
		expect(f.files.find((x) => x.path === MAIN)!.block).toContain("lines 1-4 of 4");
		expect(f.text).toContain("ReaderTest.java (package x): tests reads; helpers: private static String capture(Runnable r) [private to this class]");
	});
});
