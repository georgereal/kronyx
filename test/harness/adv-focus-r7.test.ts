/** nemotron adv-focus-r7 (26 of 36) and r8 (24 of 36), solar r6 (32 of 36): few refused edits, and most turns spent
 *  running the program again, on messages that named another file each time and left out half the command. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { optionNeverRead, programRunsSpent, testedElsewhere } from "../../src/context/adapters/harnessProjection";
import type { ModelPort, ToolCall, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { shortCommand } from "../../src/harness/tools/commandText";

const RUN = "java -cp target/classes x.Main";
const stateWith = (runs: string[], checks: Record<string, string>) => ({
	state: {
		messages: [{ kind: "tool", seq: 5, callId: "w", name: "write_file", ok: true, output: "Wrote Main.java" }, ...runs.map((_, i) => ({ kind: "tool", seq: 10 + i, callId: `r${i}`, name: "run_command", ok: true, output: "exit 0" }))],
		requirements: { checks: Object.fromEntries(Object.entries(checks).map(([k, command]) => [k, { seq: 7, ok: false, detail: "output lacks …", command }])) },
		ledger: { tasks: {}, order: [] },
	} as never,
	inputs: (content = "class Main {}") => new Map<string, unknown>([["w", { path: "src/main/java/x/Main.java", content }], ...runs.map((command, i) => [`r${i}`, { command }] as const)]),
});

describe("what a run by the model shows", () => {
	const checks = { "t1#0": `${RUN} dupes.csv`, "t1#1": `${RUN} debt.xlsx` };
	it("is not called beside the point when a failing check reads the same file", () => {
		for (const f of ["dupes.csv", "debt.xlsx"]) {
			const s = stateWith([`${RUN} ${f}`], checks);
			expect(testedElsewhere(s.state, s.inputs(), "Next: r1 is not met — `java x.Main debt.xlsx`: …")).toBeUndefined();
		}
	});
	it("names only the check Next is about", () => {
		const s = stateWith([`${RUN} other.csv`], checks);
		expect(testedElsewhere(s.state, s.inputs(), "Next: r1 is not met — `java x.Main debt.xlsx`: …")).toContain("runs `java x.Main debt.xlsx`");
		expect(testedElsewhere(s.state, s.inputs(), "Next: t2 s1 \"Write the tests\"")).toBeUndefined();
	});
	it("after two runs on the same code an edit comes next, and not before", () => {
		const core = "Next: r1 is not met — `java x.Main debt.xlsx`: it failed.";
		const spent = (runs: string[], c = core) => { const s = stateWith(runs, checks); return programRunsSpent(s.state, s.inputs(), undefined, c); };
		expect(spent([`${RUN} debt.xlsx`, `${RUN} dupes.csv`])).toBe(2);
		expect(spent([`${RUN} debt.xlsx`, "mvn -q compile"])).toBeUndefined();
		expect(spent([`${RUN} debt.xlsx`, `${RUN} dupes.csv`], "Next: run `mvn -q test`: your edit has not been run")).toBeUndefined();
	});
	it("a failing command is shown with all its options", () => {
		expect(shortCommand(`mvn -q compile && ${RUN.replace("x.Main", "com.threadestimator.ThreadEstimator")} repos.csv repos_dupes.csv repos_more.csv --sort=size --top=1`)).toMatch(/--sort=size --top=1$/);
	});
});

describe("an option the program never looks for", () => {
	const cause = (line: string) => { const s = stateWith([], {}); return optionNeverRead(s.state, s.inputs(`if (arg.startsWith("--")) {\n    String flag = arg.substring(2);\n    ${line}\n}`), `${RUN} a.csv --sort=size --top=1`); };
	it("is the cause, with the line that compares its value alone", () => {
		expect(cause('if (flag.equals("size")) bySize = true; else if (flag.startsWith("top=")) top = 1;')).toMatch(/never looks for `--sort`\. Main\.java line 3 is .*the whole text `--sort=size`/);
	});
	it("not when a text names it", () => {
		expect(cause('if (flag.startsWith("sort=")) sort = flag.substring(5); else if (flag.startsWith("top=")) top = 1;')).toBe("");
	});
});

describe("in the loop", () => {
	const TESTS = "class ReaderTest {\n    @Test\n    void reads() {\n    }\n\n    @Test\n    void skips() {\n    }\n}\n";
	async function run(...calls: Array<[string, unknown]>) {
		const root = mkdtempSync(path.join(tmpdir(), "r7-"));
		for (const d of ["src/main/java/x", "src/test/java/x"]) mkdirSync(path.join(root, d), { recursive: true });
		writeFileSync(path.join(root, "pom.xml"), "<project/>");
		writeFileSync(path.join(root, "src/main/java/x/Main.java"), "package x;\npublic class Main {\n    public static void main(String[] args) {\n    }\n}\n");
		writeFileSync(path.join(root, "src/test/java/x/ReaderTest.java"), TESTS);
		const ran: Array<{ name: string; input: unknown }> = [];
		const script = [...calls.map(([name, input], i) => ({ text: "", toolCalls: [{ callId: `c${i}`, name, input }] as ToolCall[] })), { text: "done", toolCalls: [] as ToolCall[] }];
		const model: ModelPort = { complete: async () => ({ ...(script.shift() ?? { text: "done", toolCalls: [] }), usage: { inputTokens: 10, outputTokens: 1, cachedTokens: 0 } }) };
		const tools: ToolPort = { specs: () => ["run_command", "write_file", "edit_file"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async (name, input) => { ran.push({ name, input }); return { ok: true, output: "ok" }; } };
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "r", log, model, tools, verifier: { check: async () => ({ ok: true, detail: "" }) }, workspaceRoot: root }).run("do it");
		return { ran, said: (await log.read()).flatMap((e) => (e.type === "tool.finished" ? [e.output] : [])) };
	}
	it("a program named without its classpath is run with it", async () => {
		const { ran, said } = await run(["run_command", { command: 'cd /w && java x.Main a.csv 2>&1; echo "EXIT: $?"' }]);
		expect((ran[0]!.input as { command: string }).command).toMatch(/^cd \/w && mvn -q compile .*&& java -cp "target\/classes[:;]\$\(cat target\/cp\.txt\)" x\.Main a\.csv 2>&1; echo/);
		expect(said[0]).toContain("run with its classpath");
	});
	it("an edit without a path goes to the one file that holds its text", async () => {
		const edit = (old_text: string) => ["edit_file", { edits: [{ old_text, new_text: "x" }] }] as [string, unknown];
		const { ran, said } = await run(edit("void skips() {"), edit("nowhere at all"));
		expect(ran.map((r) => (r.input as { path: string }).path)).toEqual(["src/test/java/x/ReaderTest.java"]);
		expect(said[0]).toMatch(/^ok\nThe call named no file\. Only src\/test\/java\/x\/ReaderTest\.java holds the text/);
		expect(said[1]).toContain("No file in the workspace holds the text");
	});
	it("a command that has its classpath is left as it is", async () => {
		const command = 'java -cp "target/classes" x.Main a.csv';
		expect((await run(["run_command", { command }])).ran[0]!.input).toEqual({ command });
	});
	it("tests the project had that a write leaves out are named, with the two ways on", async () => {
		const { ran, said } = await run(["write_file", { path: "src/test/java/x/ReaderTest.java", content: TESTS.replace("skips", "sorts") }]);
		expect(ran).toHaveLength(1);
		expect(said[0]).toMatch(/leaves out 1 of them \(skips\).*undo_edit.*new file src\/test\/java\/x\/MainTest\.java/);
	});
	it("a rewrite that keeps them goes through", async () => {
		expect((await run(["write_file", { path: "src/test/java/x/ReaderTest.java", content: `${TESTS}// more\n` }])).ran).toHaveLength(1);
	});
	it("tasks that wait for each other are put in an order, code before tests", async () => {
		const task = (id: string, title: string, dependsOn: string[]) => ({ id, title, dependsOn, acceptance: { kind: "none" }, steps: [{ id: "s1", text: title }] });
		const { said } = await run(["task_replace", { tasks: [task("t1", "Add JUnit tests", ["t2"]), task("t2", "Read the csv in Main.java", ["t1"])] }]);
		expect(said[0]).toMatch(/2 created/);
	});
});
