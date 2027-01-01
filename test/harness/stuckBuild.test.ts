/** A build error that small edits do not reach (nemotron adv-focus-r28: turns 7-35 on one enum constant, "replace only
 *  line 305" each time, 17 of 27 edits refused, about 600,000 tokens). */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nextMoveLine, stuckBuild, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, ModelRequest, SessionEvent, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";

const MAIN = "src/main/java/x/Main.java";
const LINES = ["package x;", "class Main {", "  Order order = Order.DEFAULT;", "  enum Order {", "    DEFAULT,", "    SIZE {", "      @Override", "      Comparator<Row> by() {", "        return comparing(r -> r.bytes).reversed();", "      }", "    };", "", "    abstract Comparator<Row> by();", "  }", ...Array.from({ length: 70 }, (_, i) => `  int f${i};`), "}"];
const err = (line: number, message: string, symbol?: string) => `[ERROR] /${MAIN}:[${line},5] ${message}${symbol ? `\n  symbol:   ${symbol}` : ""}`;
const ABSTRACT = err(5, "x.Main.Order is abstract; cannot be instantiated");
const TYPED = err(9, "cannot find symbol", "variable bytes");
const TYPED_FIX = "On line 9 the lambda parameter `r` is typed Object: give it its type.";

function state(steps: Array<{ build: string; fixes?: Array<{ line: number; error: string; fix: string }> } | "refused" | "talk">) {
	const events: unknown[] = [];
	let seq = 0;
	const add = (e: Record<string, unknown>) => events.push({ seq: ++seq, at: seq, runId: "r", ...e });
	add({ type: "run.status", status: "running" });
	add({ type: "user.input", text: "Sort the rows." });
	const turn = (name: string, input: unknown, ok: boolean, output: string) => {
		const callId = `c${seq}`;
		add({ type: "model.response", text: "", toolCalls: [{ callId, name, input }] });
		add({ type: "tool.finished", callId, name, ok, output });
	};
	turn("write_file", { path: MAIN, content: LINES.join("\n") }, true, `Created ${MAIN}`);
	for (const s of steps) {
		if (s === "talk") { turn("run_command", { command: "ls" }, true, "pom.xml"); continue; }
		if (s === "refused") { turn("replace_lines", { path: MAIN, start_line: 5, end_line: 5, new_text: "    DEFAULT;" }, false, "Refused: line 6 would not parse."); continue; }
		const errors = s.build;
		if (steps.indexOf(s) > 0) turn("write_file", { path: MAIN, content: LINES.join("\n") }, true, `Overwrote ${MAIN}`);
		add({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: !errors, output: errors });
		if (s.fixes) add({ type: "compile.hints", forSeq: seq, hints: s.fixes.map((f) => ({ path: MAIN, ...f })) });
	}
	const st = project(events as SessionEvent[]);
	const inputs = toolInputsByCallId(st);
	return { stuck: stuckBuild(st, inputs), next: nextMoveLine(st, inputs, "r") ?? "" };
}

describe("tries and turns on one build error", () => {
	it("a turn whose edits were all refused is a try; a passing build ends the count", () => {
		expect(state([{ build: ABSTRACT }, "refused", "refused"]).stuck).toMatchObject({ attempts: 3, turns: 2, error: { line: 5 } });
		expect(state([{ build: ABSTRACT }, "talk"]).stuck).toMatchObject({ attempts: 1, turns: 1 });
		expect(state([{ build: ABSTRACT }, "refused", { build: "" }]).stuck).toBeUndefined();
	});
	it("a build with fewer errors is progress; the same number is not", () => {
		expect(state([{ build: `${ABSTRACT}\n${TYPED}` }, "talk", { build: ABSTRACT }, "talk"]).stuck).toMatchObject({ attempts: 1, turns: 1 });
		expect(state([{ build: ABSTRACT }, "talk", { build: ABSTRACT }, "talk"]).stuck).toMatchObject({ attempts: 2, turns: 3 });
	});
	it("the error that has lasted is the one it is about, wherever it is in the list", () => {
		expect(state([{ build: ABSTRACT }, { build: `${TYPED}\n${ABSTRACT}` }]).stuck).toMatchObject({ attempts: 2, error: { line: 5 } });
	});
});

describe("what Next says then", () => {
	const fixes = [{ line: 9, error: "cannot find symbol", fix: TYPED_FIX }];
	it("the whole block with its other error, and every other time a simpler way", () => {
		const third = state([{ build: `${ABSTRACT}\n${TYPED}`, fixes }, "refused", "refused"]).next;
		expect(third).toMatch(/Main\.java line 5 still fails the build after 3 tries: x\.Main\.Order is abstract/);
		expect(third).toMatch(/rewrite the whole block it is in, lines 4-14\. Send it as one replace_lines with start_line 4 and end_line 14/);
		expect(third).toContain(`line 9: cannot find symbol (variable bytes). ${TYPED_FIX}`);
		expect(third).toMatch(/Used outside it:\n3\| Order order = Order\.DEFAULT;/);
		expect(third).toContain("13|     abstract Comparator<Row> by();");
		const fourth = state([{ build: `${ABSTRACT}\n${TYPED}`, fixes }, "refused", "refused", "refused"]).next;
		expect(fourth).toMatch(/lines 4-14 a simpler way that does without what the compiler rejects/);
		expect(fourth).not.toContain("rewrite the whole block it is in");
	});
	it("a missing import is still the import, not a block to rewrite (adv-focus-r4)", () => {
		const f = [{ line: 9, error: "cannot find symbol", fix: "`Row` is a standard class that is not imported: add `import java.util.Row;` with the other imports." }];
		const r = state([{ build: err(9, "cannot find symbol", "class Row"), fixes: f }, "refused", "refused", "refused"]).next;
		expect(r).toContain("add `import java.util.Row;`");
		expect(r).not.toContain("rewrite the whole block");
	});
	it("the missing type is what it is about, not the @Override that only follows from it (nemotron excel-focus-r1)", () => {
		const gone = { line: 6, error: "cannot find symbol", fix: "There is no class `SizeOrder` in this project or its libraries. The nearest the libraries have is `lib.RowOrder`." };
		const after = { line: 7, error: "method does not override or implement a method from a supertype", fix: "This follows from line 6: `SizeOrder` does not exist, so nothing can be said about its methods. Name a real type there first." };
		const build = (name: string) => `${err(7, after.error)}\n${err(6, "cannot find symbol", `class ${name}`)}`;
		const renamed = { ...gone, fix: gone.fix.replace("SizeOrder", "SizeSorter") };
		const r = state([{ build: build("SizeSorter"), fixes: [renamed, after] }, { build: build("SizeOrder"), fixes: [gone, after] }, { build: build("SizeOrder"), fixes: [gone, after] }, { build: build("SizeOrder"), fixes: [gone, after] }]);
		expect(r.stuck).toMatchObject({ error: { line: 6 } });
		expect(r.next).toContain("The nearest the libraries have is `lib.RowOrder`");
		expect(r.next).not.toMatch(/line 7 .* has stayed through|make the change given for it above/);
	});
	it("no message asks for one line only", () => {
		for (const n of [2, 3, 4, 5, 6]) expect(state(Array.from({ length: n }, () => ({ build: ABSTRACT }))).next).not.toMatch(/replace only line|Replace only the line|for one line/);
	});
	it("a hint about another name on the line is still that error's hint, and nothing speaks against it (r28 line 309)", () => {
		const r = state([{ build: TYPED, fixes }, { build: TYPED, fixes }]).next;
		expect(r).toContain(TYPED_FIX);
		expect(r).not.toMatch(/No hint for this|Add the declaration|is not what is wrong/);
	});
});

/** The loop with a build that never passes. `after` turns, the file is mended. */
async function go(turns: number, opts: { mendAt?: number; stuck?: "none"; onContinue?: boolean } = {}) {
	const root = mkdtempSync(path.join(tmpdir(), "stuck-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	writeFileSync(path.join(root, "pom.xml"), "<project><build></build></project>");
	writeFileSync(path.join(root, MAIN), LINES.join("\n"));
	const requests: ModelRequest[] = [];
	const t = (id: string, req: string, dep: string[]) => ({ id, title: `Part ${id}`, covers: [req], dependsOn: dep, needs: "the rows", steps: [{ id: "s1", text: "Change Main.java" }], checks: [{ kind: "run", args: "repos.csv", expect: [id] }] });
	const plan = { analysis: { reuse: "none", shared: "none", risk: "none" }, tasks: [t("t1", "r1", []), t("t2", "r2", ["t1"])] };
	const model = { async complete(request: ModelRequest) {
		requests.push(request);
		const n = requests.length;
		const usage = { inputTokens: 10, outputTokens: 1 };
		if (n > turns) return { text: "Done.", toolCalls: [], usage };
		return { text: "", toolCalls: [n === 1 ? { callId: "plan", name: "task_replace", input: plan } : { callId: `c${n}`, name: "write_file", input: { path: MAIN, content: `${LINES.join("\n")}\n// ${n}\n` } }], usage };
	} } as unknown as ModelPort;
	const tools: ToolPort = {
		specs: () => ["write_file", "read_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })),
		async execute(name, raw) { const i = raw as { path: string; content: string }; if (name === "write_file" && refuse && ++writes > 1) return { ok: false, output: `Refused: line ${writes} would not parse.` }; if (name === "write_file") writeFileSync(path.join(root, i.path), i.content); return { ok: true, output: `Overwrote ${i.path}` }; },
	};
	const refuse = !opts.mendAt;
	let writes = 0;
	const asked: string[] = [];
	const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" });
	const base = defaultBehavior();
	const behavior = { ...base, control, context: { ...base.context, outputReserveTokens: 32000 }, thinking: { plan: "none", firstWrite: "none", afterEmpty: "none", default: "none", planOutputTokens: 6000, ...(opts.stuck ? { stuck: opts.stuck } : {}) } };
	const log = new MemoryEventLog(() => 1);
	const outcome = await new HarnessLoop({
		runId: "r", log, model, tools, behavior, workspaceRoot: root, writable: true, limits: { maxTurns: 40 },
		verifier: { check: async () => ({ ok: false, detail: "exit 1\nnothing" }) },
		postEditCheck: async () => (opts.mendAt && requests.length >= opts.mendAt ? { ok: true, command: "mvn -q test-compile", output: "" } : { ok: false, command: "mvn -q test-compile", output: ABSTRACT }),
		...(opts.onContinue ? { onContinue: async (q: { reason?: string }) => { asked.push(String(q.reason ?? JSON.stringify(q))); return asked.length === 1; } } : {}),
	} as never).run("Extend Main. Requirements:\n1. main prints the rows of the .csv path it is given.\n2. --sort=size sorts them by size.", undefined, undefined as never);
	return { outcome, requests, asked, events: await log.read() };
}

describe("in the loop", () => {
	it("two turns per stuck error may think, inside a cap; every other turn stays as the profile says", async () => {
		const r = await go(8);
		const effort = r.requests.map((q) => [q.reasoningEffort, q.maxOutputTokens]);
		expect(effort.filter(([e]) => e === "low")).toEqual([["low", 6000], ["low", 6000]]);
		// Three failed tries (turns 2-4) come first.
		expect(effort.findIndex(([e]) => e === "low")).toBe(4);
		expect(effort.slice(0, 4).every(([e]) => e === "none")).toBe(true);
		// The harness adds the imports after the first edit, and builds after each: those builds are no tries of the model's.
		const second = r.events.filter((e) => e.type === "model.response").map((e) => e.seq!)[2]!;
		expect(r.events.filter((e) => e.type === "harness.check" && e.seq! < second).length).toBeGreaterThan(2);
		expect(r.events.some((e) => e.type === "steer.note" && e.rule === "implementation.stuck-error")).toBe(false);
		expect((await go(8, { stuck: "none" })).requests.some((q) => q.reasoningEffort === "low")).toBe(false);
	});
	it("asks for the file another way before it stops to ask the user, and still stops well before the budget (solar excel-solar-r7)", async () => {
		const r = await go(39);
		expect(r.outcome.status).toBe("paused");
		expect(r.events.filter((e) => e.type === "steer.note" && e.rule === "task.approach")).toHaveLength(2);
		expect(r.requests.length).toBeLessThan(30);
		expect(JSON.stringify(r.events.filter((e) => e.type === "steer.note" && e.rule === "task.stuck"))).toMatch(/stuck on one build error for \d+ turns: Main\.java line 5/);
	});
	it("a run told to go on gets six more turns before it asks again", async () => {
		const r = await go(30, { onContinue: true });
		expect(r.asked.length).toBe(2);
		expect(r.requests.length).toBeGreaterThanOrEqual(15);
	});
	it("a build that is mended in time is never stopped", async () => {
		const r = await go(9, { mendAt: 6 });
		expect(r.events.some((e) => e.type === "steer.note" && e.rule === "task.stuck")).toBe(false);
	});
});
