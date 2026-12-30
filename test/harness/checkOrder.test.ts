/** Checks judge the code as built. In nemotron adv-focus-r18 a check without a compile step ran 0.3s after an edit and
 *  8.5s before its build, on the previous classes: Next called working code broken for nine turns. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HarnessAgentEngine } from "../../src/harness/agentEngine";
import { runHarness } from "../../src/harness/core/runner";
import * as assembly from "../../src/harness/assemble";
import * as toolSet from "../../src/agent/toolSet";
import { expect, it, vi } from "vitest";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, SessionEvent, Task, ToolCall, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { createFsWorkspaceObserver } from "../../src/harness/tools/workspaceObserver";

const TASK = `Extend Main into a report tool. Requirements:
1. main reads the .csv path it is given and prints one line per row.
2. --sort=size sorts by byte size descending.
Done means: running the program on repos.csv prints the rows.`;
const JAVA = 'java -cp "target/classes" x.Main repos.csv';
const task = (id: string, r: string, command: string, expected: string, dependsOn: string[] = []) => ({ id, title: `Do ${r}`, covers: [r], dependsOn, steps: [{ id: "s1", text: `Write ${r} in Main.java` }], checks: [{ kind: "run", command, expect: [expected] }] });
const PLAN = { analysis: { reuse: "none", shared: "none", risk: "none" }, tasks: [task("t1", "r1", JAVA, "alpha"), task("t2", "r2", `${JAVA} --sort=size`, "beta", ["t1"])] };
const MAIN = "src/main/java/x/Main.java";
const body = (...parts: string[]) => `package x;\npublic class Main {\n  public static void main(String[] args) { }\n${parts.map((p) => `  // ${p}\n`).join("")}}\n`;

type Call = Omit<ToolCall, "callId">;
const write = (...parts: string[]): Call => ({ name: "write_file", input: { path: MAIN, content: body(...parts) } });
const shell = (...parts: string[]): Call => ({ name: "run_command", input: { command: `cat > ${MAIN} <<'EOF'\n${body(...parts)}EOF` } });
const done: Call = { name: "task_update", input: { id: "t1", status: "done" } };

/** The program that runs is `classes`: the source as it was at the last build that passed. */
async function go(turns: Call[][], plan = PLAN, independent?: import("../../src/harness/verification/independent").IndependentHost, request = TASK, via: "ide" | "worker" | "loop" = "loop") {
	const root = mkdtempSync(path.join(tmpdir(), "order-"));
	try {
		mkdirSync(path.join(root, path.dirname(MAIN)), { recursive: true });
		writeFileSync(path.join(root, "pom.xml"), "<project><build></build></project>");
		writeFileSync(path.join(root, MAIN), body());
		writeFileSync(path.join(root, "repos.csv"), "url,name,size\nhttps://g/alpha,alpha,2MB\n");
		const source = () => readFileSync(path.join(root, MAIN), "utf8");
		let classes = source();
		const compile = () => { const ok = !source().includes("BROKEN"); if (ok) classes = source(); return ok; };
		/** Whether each program run used the current source. */
		const ran: boolean[] = [];
		const commands: string[] = [];
		let n = 0;
		const queue = [[{ name: "task_replace", input: plan }], ...turns];
		const seen: string[] = [];
		const model = { async complete(req: { messages: unknown }) {
			seen.push(JSON.stringify(req.messages));
			const calls = queue.shift() ?? [];
			return { text: calls.length ? "" : "Done.", toolCalls: calls.map((c) => ({ ...c, callId: `c${n++}` })), usage: { inputTokens: 10, outputTokens: 1, cachedTokens: 0 } };
		} } as ModelPort;
		const tools: ToolPort = {
			specs: () => ["write_file", "read_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })),
			async execute(name, raw) {
				const input = raw as { content?: string; command?: string };
				const text = name === "write_file" ? input.content : /<<'EOF'\n([\s\S]*)EOF$/.exec(input.command ?? "")?.[1];
				if (text !== undefined) {
					const file = path.join(root, name === "write_file" ? (raw as { path: string }).path : MAIN);
					mkdirSync(path.dirname(file), { recursive: true });
					writeFileSync(file, text);
				}
				return { ok: true, output: name === "write_file" ? `Overwrote ${MAIN}` : "exit 0" };
			},
		};
		const verifier = { async check(t: Task) {
			const command = (t.acceptance as { command: string }).command;
			commands.push(command);
			if (/mvn/.test(command) && !compile()) return { ok: false, detail: "[ERROR] COMPILATION ERROR" };
			if (/java /.test(command)) ran.push(classes === source());
			const ok = /--sort/.test(command) ? classes.includes("SORT") : classes.includes("ROWS");
			return { ok, exitCode: ok ? 0 : 1, detail: ok ? (/--sort/.test(command) ? "beta\nalpha" : "alpha\nbeta") : "nothing yet" };
		} };
		const postEditCheck = async () => compile() ? { ok: true, command: "mvn -q test-compile", output: "" } : { ok: false, command: "mvn -q test-compile", output: `[ERROR] COMPILATION ERROR :\n[ERROR] /${MAIN}:[4,3] ';' expected` };
		const log = new MemoryEventLog(() => 1);
		const behavior = { ...defaultBehavior(), control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" }) };
		const deps = { runId: "r", log, model, tools, verifier, independent, postEditCheck, workspaceObserver: createFsWorkspaceObserver(root), workspaceRoot: root, behavior, limits: { maxTurns: turns.length + 1 } };
		if (via === "worker") {
			const toolMock = vi.spyOn(toolSet, "assembleToolSet").mockResolvedValue({} as never);
			const mock = vi.spyOn(assembly, "assembleHarnessRun").mockResolvedValue({ model, behavior, toolPort: tools, postEditCheck, system: "", nudgeWrites: false } as never);
			try {
				const host = { currentMode: () => "code", emit: () => {}, workspaceRoot: root, workspaceObserver: deps.workspaceObserver };
				await new HarnessAgentEngine({ runId: "r", log, host, independent, verifier } as never).run(request, { maxIterations: deps.limits.maxTurns } as never);
			} finally { mock.mockRestore(); toolMock.mockRestore(); }
		} else if (via === "ide") {
			await runHarness({ ...deps, system: "", nudgeWrites: false, emit: () => {}, writable: () => true } as never, request);
		} else await new HarnessLoop({ ...deps, writable: true } as never).run(request);
		const events = await log.read();
		const results = events.filter((e): e is Extract<SessionEvent, { type: "check.result" }> => e.type === "check.result");
		return { events, results, ran, commands, seen, closed: events.some((e) => e.type === "task.updated" && e.id === "t1" && e.to === "done") };
	} finally { rmSync(root, { recursive: true, force: true }); }
}

it("a check never runs between an edit and its build", async () => {
	const r = await go([[write("NOTHING")], [write("ROWS")], [write("ROWS", "SORT")]]);
	expect(r.results.length).toBeGreaterThan(0);
	expect(r.ran).not.toContain(false);
	expect(r.closed).toBe(true);
});

it("'done' in the same reply as the edit is judged on the edited code", async () => {
	const r = await go([[write("NOTHING")], [write("ROWS"), done]]);
	expect(r.ran).not.toContain(false);
	expect(r.events.find((e) => e.type === "tool.finished" && e.name === "task_update")).toMatchObject({ ok: true });
	expect(r.closed).toBe(true);
});

it("a source edit made from the shell is built before a check judges it", async () => {
	const r = await go([[write("NOTHING")], [shell("ROWS")], [done]]);
	expect(r.ran).not.toContain(false);
	expect(r.closed).toBe(true);
});

it("after a failed build, a check that does not compile for itself is not run on the old classes", async () => {
	const r = await go([[write("ROWS")], [write("ROWS", "BROKEN")], [{ name: "task_update", input: { id: "t2", status: "done" } }]]);
	const red = r.events.findIndex((e) => e.type === "harness.check" && e.ok === false);
	expect(red).toBeGreaterThan(0);
	expect(r.events.slice(red).filter((e) => e.type === "check.result" && !/mvn/.test(e.command))).toEqual([]);
	expect(r.ran).not.toContain(false);
});

it("does not re-execute the active check in the remaining checks on the same edit", async () => {
	const r = await go([[write("ROWS")], [write("ROWS", "SORT")]]);
	const builds = r.events.filter(e => e.type === "harness.check");
	expect(builds).toHaveLength(2);
	expect(r.results.filter(e => e.taskId === "t1" && e.seq < builds[1]!.seq)).toHaveLength(1);
	expect(r.results.some(e => e.taskId === "t1" && e.seq > builds[1]!.seq)).toBe(true);
});

it("skips an identical production compilation while its source error is current", async () => {
	const plan = { ...PLAN, tasks: [task("t1", "r1", "mvn -q compile && " + JAVA, "alpha"), PLAN.tasks[1]!] };
	const r = await go([[write("BROKEN")]], plan);
	expect(r.events.some(e => e.type === "harness.check" && !e.ok)).toBe(true);
	expect(r.commands.filter(c => c.startsWith("mvn -q compile &&"))).toEqual([]);
});

it.each(["loop", "ide", "worker"] as const)("%s refreshes independent evidence before closure", async via => {
	let count = 0;
	const r = await go([[write("ROWS", "SORT")], [write("ROWS", "SORT", "updated")]], PLAN, {
		checks: [{ id: "saved", scope: "fixture", domain: "values", requirement: "r1", revision: () => "v1",
			assertions: [{ field: "value", rule: { kind: "equal", expected: 2 } }] }],
		providers: { values: async () => ({ domain: "values", value: ++count }) },
	}, TASK, via);
	const verdicts = r.events.filter(e => e.type === "verification.observed");
	expect(verdicts.map(e => e.status)).toEqual(["unmet", "met"]);
	const close = r.events.find(e => e.type === "task.updated" && e.id === "t1" && e.to === "done");
	expect(close?.seq).toBeGreaterThan(verdicts[1]!.seq);
});

it("asks for the missing branch once other requirements pass", async () => {
	const request = TASK.replace("per row.", "per row. Exit 0 if at least one row printed, 2 if none did.");
	const r = await go([[write("ROWS", "SORT")], [done]], PLAN, undefined, request);
	const questions = r.events.filter(e => e.type === "user.question");
	expect(questions).toHaveLength(1);
	expect(questions[0]!.questions[0]!.question).toContain("conditional exit 2");
	expect(r.closed).toBe(false);
});

/** r1's exit 2 is reached by no input of the project; the tests are part of the request. */
const BRANCH = TASK.replace("per row.", "per row. Exit 0 if at least one row printed, 2 if none did.").replace("\nDone means", "\n3. Add JUnit tests for the sort.\nDone means");
const TESTS = "src/test/java/x/MainTest.java";
const WITH_TESTS = { ...PLAN, tasks: [...PLAN.tasks, { id: "t3", title: "Tests", covers: ["r3"], dependsOn: ["t2"], steps: [{ id: "s1", text: `Add JUnit tests for the sort in ${TESTS}` }], checks: [{ kind: "test", file: TESTS, name: "*" }] }] } as unknown as typeof PLAN;
const testFile = (extra: string): Call => ({ name: "write_file", input: { path: TESTS, content: `package x;
class MainTest {
  int exitOf(String... a) throws Exception { return new ProcessBuilder("java", "-cp", "target/classes", "x.Main", a[0]).start().waitFor(); }
  @Test void sorts() throws Exception { assertEquals(0, exitOf("repos.csv")); }
${extra}}
` } });

it("a passing test the run wrote shows an exit code no project input produces, and closes the task", async () => {
	const proof = '  @Test void noRowsExitsTwo() throws Exception { int exit = exitOf("empty.csv"); assertEquals(2, exit, "no row printed"); }\n';
	const r = await go([[write("ROWS", "SORT")], [testFile(proof)], []], WITH_TESTS, undefined, BRANCH);
	expect(r.seen.some((x) => /Next: t3[^]*\(r1\): make an input[^]*exit code equals 2/.test(x))).toBe(true);
	expect(r.closed).toBe(true);
	expect(r.events.filter((e) => e.type === "user.question")).toEqual([]);
	const met = r.events.filter((e) => e.type === "requirement.status" && e.id === "r1").at(-1);
	expect(met).toMatchObject({ status: "met", reason: expect.stringContaining("exit 2 by noRowsExitsTwo, a test written in this run") });
});

it("without such a test Next asks for it, and the user is asked only when that brought nothing", async () => {
	const more = [1, 2, 3, 4].flatMap((n) => [[testFile(`  // ${n}\n`)], [{ name: "run_command", input: { command: "mvn -q test" } }]]);
	const r = await go([[write("ROWS", "SORT")], [testFile("")], ...more], WITH_TESTS, undefined, BRANCH);
	expect(r.closed).toBe(false);
	const askedForTest = r.seen.findIndex((x) => /Next: what is left of r1 is a test[^]*exit code equals 2/.test(x));
	expect(askedForTest).toBeGreaterThan(0);
	const questions = r.events.filter((e) => e.type === "user.question").filter((e) => e.questions[0]!.question.includes("conditional exit 2"));
	expect(questions).toHaveLength(1);
	const turns = r.events.filter((e) => e.type === "model.response" && e.seq < questions[0]!.seq).length;
	expect(turns).toBeGreaterThan(askedForTest + 1);
});

it("a check met by a value written into the code is not met", async () => {
	const { results: all } = await go([[write('ROWS\n  static String name = "alpha";')], [write("ROWS")]]);
	const results = all.filter((r) => r.command === JAVA);
	expect(results[0]).toMatchObject({ ok: false, detail: expect.stringContaining('"alpha" is written into the program instead of read from repos.csv') });
	expect(results.at(-1)!.ok).toBe(true);
});
