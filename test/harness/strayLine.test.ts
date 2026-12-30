/** nemotron adv-focus-r1: one leftover line, `public static void main old(String[] args) {`, and 36 turns and a million
 *  tokens on it. Each thing the harness did to keep the model there, one test each. */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, ModelRequest, SessionEvent, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { initialState, reduce } from "../../src/harness/core/projections";
import { certainEdit } from "../../src/harness/tools/certainEdit";
import { judgeRequirement } from "../../src/harness/tools/completionChecks";
import { isVerificationCommand } from "../../src/harness/tools/verification";
import { compileFixHints } from "../../src/languages/java/compileHints";
import { braceOnlyEdit, lineRangeDamage, rangeFor } from "../../src/tools/matching";

const MAIN = "src/main/java/x/Main.java";
const FILE = ["package x;", "public class Main {", "    public static void main(String[] args) {", "    }", "", "    public static void main old(String[] args) {", "    }", "}"];
const CLEAN = ["package x;", "public class Main {", "    public static void main(String[] args) {", "    }", "", "}"];
const ERR = `[ERROR] COMPILATION ERROR : \n[ERROR] /${MAIN}:[6,29] '(' expected`;
const apply = (start: number, end: number, text: string[]) => {
	const r = braceOnlyEdit("A.java", FILE, text, start, end);
	return r && [...FILE.slice(0, start - 1), ...r.replacement, ...FILE.slice(r.end)];
};

describe("braces sent for a range that should go", () => {
	it("each form the run sent for the stray method takes it out", () => {
		for (const [s, e] of [[6, 8], [6, 7], [6, 6]] as const) expect(apply(s, e, ["}", "}"])).toEqual(CLEAN);
	});
	it("a range of nothing but braces, or a block that holds code, is left to the model", () => {
		expect(apply(7, 8, ["}"])).toBeUndefined();
		const code = ["class A {", "  void a() {", "    int x = 1;", "  }", "}"];
		expect(braceOnlyEdit("A.java", code, ["}", "}"], 2, 2)).toBeUndefined();
	});
	it("a range whose lines new_text only re-indents is never suggested", () => {
		expect(rangeFor(FILE, "}\n}", 6, 8)).toBeUndefined();
		expect(lineRangeDamage("A.java", FILE.join("\n"), [...FILE.slice(0, 5), "}", "}"].join("\n"), FILE.slice(5).join("\n"), "}\n}", 6, 8) ?? "").not.toMatch(/start_line 7 and end_line 8/);
	});
});

describe("the hint", () => {
	const hint = (lines: string[]) => compileFixHints(ERR, () => lines.join("\n"))[0]!.fix;
	it("a method named in two words: an empty one is deleted, a used one renamed", () => {
		expect(hint(FILE)).toMatch(/delete lines 6-7 with replace_lines/);
		expect(certainEdit(hint(FILE))).toEqual({ start: 6, end: 7, text: "" });
		const full = [...FILE.slice(0, 6), "        run();", ...FILE.slice(6)];
		expect(certainEdit(hint(full))).toEqual({ start: 6, end: 6, text: "public static void mainOld(String[] args) {" });
	});
	it("a hint that leaves a choice is not a certain edit", () => {
		expect(certainEdit("line 4 becomes `a;` or line 5 becomes `b;`")).toBeUndefined();
		expect(certainEdit("rewrite the line, not the lines around it.")).toBeUndefined();
		expect(certainEdit("Line 4 becomes `a long line…`")).toBeUndefined();
	});
});

describe("what is not a check", () => {
	it("asking a compiler for its version", () => {
		for (const c of ["javac -version", "javac --version 2>&1", "mvn -v", "tsc --version && ls"]) expect(isVerificationCommand(c)).toBe(false);
		for (const c of ["javac A.java", "mvn -q compile", "javac -version && mvn test"]) expect(isVerificationCommand(c)).toBe(true);
	});
	it("tests that were there before, for tests the request asks to add", () => {
		const req = { id: "r6", checks: [], text: "Add JUnit tests covering the CSV path." };
		const task = { id: "t3", covers: ["r6"], checks: [{ kind: "test" as const, file: "src/test/java/x/OldTest.java", name: "*" }], status: "in_progress" as const };
		const ctx = { runs: [{ seq: 5, command: "mvn -q test", ok: true, output: "", masked: false }], lastEditSeq: 3, readFile: () => "class OldTest { @Test void a() {} }", runResult: () => undefined };
		expect(judgeRequirement(req, [task], { ...ctx, testsWritten: false })).toMatchObject({ status: "open", reason: "no test was added or changed in this run yet" });
		expect(judgeRequirement(req, [task], { ...ctx, testsWritten: true }).status).toBe("met");
	});
});

it("a turn without edit tools is one turn, whatever the model does in it", () => {
	const e = (seq: number, body: object) => ({ runId: "r", at: 1, seq, ...body }) as unknown as SessionEvent;
	const strip = e(1, { type: "loop.verdict", callId: "a", level: "strip", reason: "stuck", strikes: 3, fingerprint: "replace_lines:{}" });
	const st = reduce(initialState(), strip);
	expect(st.stripNext).toBe(true);
	expect(reduce(st, e(2, { type: "model.response", turn: 2, text: "", toolCalls: [] })).stripNext).toBe(false);
});

describe("in the loop", () => {
	const TASK = "Extend Main. Requirements:\n1. main reads the .csv path it is given.\n2. --top=N keeps only the first N rows.\nDone means: it prints the rows.";
	const PLAN = { analysis: { reuse: "none", shared: "none", risk: "none" }, tasks: ["r1", "r2"].map((r, i) => ({ id: `t${i + 1}`, title: `Part ${i + 1}`, covers: [r], dependsOn: [], steps: [{ id: "s1", text: "Edit Main.java" }], checks: [{ kind: "run", args: `repos.csv${i ? " --top=1" : ""}`, expect: ["alpha"] }] })) };
	async function go(first: string, turns: number, writes = 1) {
		const root = mkdtempSync(path.join(tmpdir(), "stray-"));
		mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
		writeFileSync(path.join(root, "pom.xml"), "<project><build></build></project>");
		writeFileSync(path.join(root, MAIN), CLEAN.join("\n"));
		writeFileSync(path.join(root, "repos.csv"), "url,name,size\nhttps://g/alpha,alpha,2MB\n");
		const requests: ModelRequest[] = [];
		let n = 0;
		const model = { async complete(request: ModelRequest) {
			requests.push(request);
			const usage = { inputTokens: 10, outputTokens: 1 };
			n++;
			if (n === 1) return { text: "", toolCalls: [{ callId: "p", name: "task_replace", input: PLAN }], usage };
			if (n >= 2 && n < 2 + writes) return { text: "", toolCalls: [{ callId: `w${n}`, name: "write_file", input: { path: MAIN, content: first } }], usage };
			if (n > turns) return { text: "Done.", toolCalls: [], usage };
			return { text: "", toolCalls: [{ callId: `c${n}`, name: "read_file", input: { path: "pom.xml", start_line: n } }], usage };
		} } as ModelPort;
		const tools: ToolPort = { specs: () => ["write_file", "read_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })), async execute(name, raw) {
			const i = raw as { path: string; content: string };
			if (name === "write_file") writeFileSync(path.join(root, i.path), i.content);
			return { ok: true, output: name === "write_file" ? `Overwrote ${i.path}` : `lines ${n}` };
		} };
		const postEditCheck = async () => { const t = readFileSync(path.join(root, MAIN), "utf8"); const c = t.split("\n").findIndex((l) => /catch \(IOException/.test(l)); if (c >= 0) return { ok: false, command: "mvn -q test-compile", output: `[ERROR] COMPILATION ERROR :\n[ERROR] /${MAIN}:[${c + 1},7] exception java.io.IOException is never thrown in body of corresponding try statement` }; const at = t.split("\n").findIndex((l) => /main old|BROKEN/.test(l)); return at < 0 ? { ok: true, command: "mvn -q test-compile", output: "" } : { ok: false, command: "mvn -q test-compile", output: ERR.replace("[6,", `[${at + 1},`) }; };
		const log = new MemoryEventLog(() => 1);
		const behavior = { ...defaultBehavior(), control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" }) };
		const outcome = await new HarnessLoop({ runId: "r", log, model, tools, verifier: { check: async () => ({ ok: false, detail: "exit 1" }) }, postEditCheck, inspectSources: async () => [], workspaceRoot: root, writable: true, behavior, limits: { maxTurns: 40 } } as never).run(TASK, undefined, undefined as never);
		const text = (i: number) => requests[i]!.messages.map((m) => (m as { text?: string }).text ?? "").join("\n");
		return { outcome, events: await log.read(), requests, text, main: () => readFileSync(path.join(root, MAIN), "utf8") };
	}
	it("a fix the harness is certain of is made before the model has its next turn", async () => {
		const r = await go(FILE.join("\n"), 7);
		expect(r.text(2)).toContain("The harness made this fix itself");
		expect(r.text(2)).not.toMatch(/Next: .*delete lines 6-7/);
		expect(r.main()).toBe(CLEAN.join("\n"));
		expect(r.events.some((e) => e.type === "steer.note" && e.rule === "implementation.fixed")).toBe(true);
	});
	it("a slip written again is corrected again, three times at most (nemotron adv-focus-r44)", async () => {
		for (const times of [2, 4]) {
			const r = await go(FILE.join("\n"), 9, times);
			expect(r.events.filter((e) => e.type === "steer.note" && e.rule === "implementation.fixed")).toHaveLength(Math.min(times, 3));
			expect(r.main()).toBe(CLEAN.join("\n"));
		}
	});
	it("a catch nothing throws is taken out by the harness, and the model is told", async () => {
		const withTry = [...CLEAN.slice(0, -1), "    static void go() {", "        try {", "            run();", "        } catch (IOException e) {", "            log(e);", "        }", "    }", "}"];
		const r = await go(withTry.join("\n"), 4);
		expect(r.main()).toBe([...CLEAN.slice(0, -1), "    static void go() {", "        run();", "    }", "}"].join("\n"));
		expect(r.text(2)).toContain("The harness made this fix itself: in src/main/java/x/Main.java, the catch for IOException was taken out");
	});
	it("broken with no certain fix and only reads: the files stay, and the run stops to say on what, long before the budget", async () => {
		const first = [...CLEAN.slice(0, 5), "    BROKEN", "}"].join("\n");
		const r = await go(first, 40);
		expect(r.main()).toBe(first);
		expect(r.events.some((e) => e.type === "task.updated" && e.reason?.startsWith("set aside:"))).toBe(false);
		expect(r.outcome.status).toBe("paused");
		expect(JSON.stringify(r.events)).toContain("the build is broken, so no other task can start");
		expect(r.requests.length).toBeLessThan(26);
	});
});
