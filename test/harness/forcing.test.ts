/** Board-anchored forcing, tier-scoped by the control matrix: enforce (l0/l1) fails a green build with unmet
 *  requirements, pauses identical FAILING verifications (a repeated pass only notes — reruns are waste, not a
 *  stall), and narrows tools to edits+board after a read budget;
 *  advise (l2) notes; off (l3) observes. A plan change (task_replace) resets forcing. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { parseSessionEvent, type ModelPort, type ModelRequest, type ToolCall, type ToolPort, type ToolSpec } from "../../src/harness/core/contracts";
import { dueTestRecheck } from "../../src/harness/tools/testRecheck";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { resolveBehaviorProfile } from "../../src/harness/behaviors";

/** force.edit-only is off by default since r26; these tests turn it on to keep the mechanism covered. */
const withEditLock = (d: Parameters<typeof resolveBehaviorProfile>[0]) => ({ ...resolveBehaviorProfile(d), ruleSet: { id: "test", version: 1, hash: "test", modes: new Map([["force.edit-only", "enforce" as const]]) } });
import { asksForTests, forbiddenHits, isTestPath, reintroducedForbidden, unmetRequirements } from "../../src/harness/tools/requirementCheck";

const TASK = "Rework the reader. Done means the production read path no longer constructs a full XSSFWorkbook, and add tests covering formulas.";

function workspace(reader: string): string {
	const root = mkdtempSync(path.join(tmpdir(), "force-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	mkdirSync(path.join(root, "src/test/java/x"), { recursive: true });
	writeFileSync(path.join(root, "src/main/java/x/Reader.java"), reader);
	writeFileSync(path.join(root, "src/test/java/x/ReaderTest.java"), "class ReaderTest { Object w = new XSSFWorkbook(); }");
	return root;
}

describe("requirementCheck", () => {
	it("finds constructions in production only — imports, comments and tests never count", () => {
		const root = workspace("import org.apache.poi.xssf.usermodel.XSSFWorkbook;\n// new XSSFWorkbook( is gone\nclass Reader { Object w = new XSSFWorkbook(in); }\n");
		const hits = forbiddenHits(root, TASK);
		expect(hits).toHaveLength(1);
		expect(hits[0]!.detail).toContain("src/main/java/x/Reader.java:3");
		expect(forbiddenHits(workspace("class Reader { Object w = new org.apache.poi.xssf.usermodel.XSSFWorkbook(in); }"), TASK)).toHaveLength(1);
		expect(forbiddenHits(workspace("class Reader { XSSFReader r; }"), TASK)).toEqual([]);
	});
	it("detects a write that puts a forbidden construct back into a file that no longer has it", () => {
		const clean = workspace("class Reader { XSSFReader r; }");
		const revert = { path: "src/main/java/x/Reader.java", content: "class Reader { Object w = new XSSFWorkbook(fis); }" };
		expect(reintroducedForbidden(clean, TASK, revert)?.construct).toContain("new XSSFWorkbook(fis)");
		expect(reintroducedForbidden(clean, TASK, { path: "src/main/java/x/Reader.java", edits: [{ old_text: "a", new_text: "Workbook w = new XSSFWorkbook(in);" }] })).toBeDefined();
		// Still present on disk: editing around it is not a revert.
		expect(reintroducedForbidden(workspace("class Reader { Object w = new XSSFWorkbook(in); }"), TASK, revert)).toBeUndefined();
		// Imports, comments, tests and unrelated tasks never count.
		expect(reintroducedForbidden(clean, TASK, { path: "src/main/java/x/Reader.java", content: "import org.apache.poi.xssf.usermodel.XSSFWorkbook;\n// new XSSFWorkbook( removed\n" })).toBeUndefined();
		expect(reintroducedForbidden(clean, TASK, { path: "src/test/java/x/ReaderTest.java", content: "Object w = new XSSFWorkbook();" })).toBeUndefined();
		expect(reintroducedForbidden(clean, "Fix the parser.", revert)).toBeUndefined();
	});
	it("distinguishes requested test changes from running the existing tests", () => {
		expect(asksForTests("Add or update tests covering multi-row input.")).toBe(true);
		expect(asksForTests("Fix the reader and run the existing tests for errors.")).toBe(false);
		expect(asksForTests("Do not add tests.")).toBe(false);
	});
	it("judges requirements only on test runs, never on a compile", async () => {
		const { runsTests } = await import("../../src/harness/tools/requirementCheck");
		expect(runsTests("mvn test")).toBe(true);
		expect(runsTests("cd /tmp/ws && mvn -q test 2>&1 | tail -20")).toBe(true);
		expect(runsTests("./gradlew check")).toBe(true);
		expect(runsTests("npx vitest run")).toBe(true);
		expect(runsTests("mvn compile -q 2>&1")).toBe(false);
		expect(runsTests("npm run build")).toBe(false);
	});
	it("requires a written test file when the task asks for tests", () => {
		expect(asksForTests(TASK)).toBe(true);
		expect(asksForTests("Fix the null check in the parser.")).toBe(false);
		expect(isTestPath("src/test/java/x/ReaderFormulaTest.java")).toBe(true);
		expect(isTestPath("src/main/java/x/Reader.java")).toBe(false);
		const root = workspace("class Reader {}");
		expect(unmetRequirements(root, TASK, 0, true).map((u) => u.requirement)).toEqual(["the plan's test step"]);
		expect(unmetRequirements(root, TASK, 1, true)).toEqual([]);
		expect(unmetRequirements(root, TASK, 0)).toEqual([]);
	});
});

const spec = (name: string): ToolSpec => ({ name, description: "", inputSchema: {} });
const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });

function run(root: string, script: ToolCall[][], autonomy: "l1-scaffolded" | "l2-guided" | "l3-autonomous" = "l1-scaffolded", research?: { research: (q: { subject: string }) => Promise<{ facts: string; citations: string[]; source: "web" } | undefined> }) {
	const requests: ModelRequest[] = [];
	const model: ModelPort = {
		async complete(r) {
			requests.push(r);
			const calls = script.shift();
			return { text: calls ? "" : "done", toolCalls: calls ?? [], usage: { inputTokens: 100, outputTokens: 5, cachedTokens: 0 } };
		},
	};
	const tools: ToolPort = {
		specs: () => ["read_file", "edit_file", "write_file", "run_command"].map(spec),
		execute: async (name) => (name === "run_command" ? { ok: true, output: "exit 0\nTests run: 3, Failures: 0\nBUILD SUCCESS" } : { ok: true, output: "ok" }),
	};
	const behavior = withEditLock({ providerId: "p", modelId: "m", autonomy, autonomySource: "run" });
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({ runId: "r", log, model, tools, behavior, workspaceRoot: root, writable: true, ...(research ? { research: research as never } : {}) });
	return { loop, log, requests };
}

const mvn = (id: string) => [call(id, "run_command", { command: "mvn test" })];

describe("forcing in the loop", () => {
	it.each([true, false])("reports the actual test retry after a changed-state compile (retry passed: %s)", async (pass) => {
		const test = "mvn test -Dtest=ExcelReaderTest#testNormalOutput_CSVFormat";
		const attempted = `cd /tmp/eval-ws && ${test} 2>&1 | tail -80`;
		const compile = "cd /tmp/eval-ws && mvn compile 2>&1 | tail -30";
		const shell = (id: string, command: string) => [call(id, "run_command", { command, timeout_seconds: 75 })];
		const edit = (id: string) => [call(id, "edit_file", { path: "Reader.java", edits: [{ old_text: id, new_text: "fixed" }] })];
		const script = [shell("first", attempted), shell("unchanged", compile), edit("repair"), shell("fixed", compile), shell("again", compile)];
		const seen: ModelRequest[] = [];
		const model: ModelPort = { async complete(r) { seen.push(r); return { text: script.length ? "" : "done", toolCalls: script.shift() ?? [] }; } };
		const tests: unknown[] = [];
		const tools: ToolPort = { specs: () => ["edit_file", "run_command"].map(spec), async execute(_, input) {
			if (![test, attempted].includes((input as { command?: string }).command!)) return { ok: true, output: "ok" };
			tests.push(input);
			if (tests.length === 1) return { ok: false, output: "tool error: exit 1\n[ERROR] ReaderTest.java:[92,30] unreported exception" };
			return pass ? { ok: true, output: "exit 0" } : { ok: false, output: "tool error: exit 1\n[ERROR] Errors:\n[ERROR]   ReaderTest.rows:92 No Sheet found with r:id sheet1" };
		} };
		const log = new MemoryEventLog();
		await new HarnessLoop({ runId: "r", log, model, tools, writable: true }).run("Repair the reader");
		const events = (await log.read()).map((e) => parseSessionEvent(JSON.parse(JSON.stringify(e))));
		expect(tests).toEqual([{ command: attempted, timeout_seconds: 75 }, { command: test, timeout_seconds: 75 }]);
		expect(events.filter((e) => e.type === "test.rechecked")).toEqual([expect.objectContaining({ ok: pass, command: test })]);
		expect(seen[4]!.messages.some((m) => m.kind === "system" && m.text.includes(pass ? `${test}\`: PASSED` : "No Sheet found with r:id sheet1"))).toBe(true);
		expect(events.find((e) => e.type === "tool.finished" && e.callId === "fixed")).toMatchObject({ ok: true });
		expect(dueTestRecheck(events, "r", (c) => c.name === "edit_file")).toBeUndefined();
		// Authoritative evidence survives reloading; a natural passing rerun also clears it.
		const idx = events.findIndex((e) => e.type === "test.rechecked");
		const before = events.slice(0, idx);
		expect(dueTestRecheck(before, "r", (c) => c.name === "edit_file")?.call.callId).toBe("first");
		expect(dueTestRecheck([...before, { type: "verifier.result", taskId: "t", command: test, ok: true, detail: "passed", at: 0, seq: idx + 1, runId: "r" }], "r", (c) => c.name === "edit_file")).toBeUndefined();
	});

	it.each([false, true])("a green suite reports outstanding requested coverage honestly (sibling test written: %s)", async (sibling) => {
		const write = (id: string, p: string) => [call(id, "write_file", { path: p, content: "class Example {}" })];
		const { loop, log } = run(workspace("class Reader {}"), [
			mvn("baseline"), write("prod", "src/main/java/x/Reader.java"),
			...(sibling ? [write("test", "src/test/java/x/ExtraTest.java")] : []),
			mvn("after"),
		]);
		await loop.run("Update the reader. Add regression tests.");
		const events = await log.read();
		const after = events.find((e) => e.type === "tool.finished" && e.callId === "after");
		expect(after).toMatchObject({ ok: true, output: expect.stringContaining("exit 0") });
		if (sibling) expect(events.find((e) => e.type === "tool.finished" && e.callId === "test")).toMatchObject({ ok: true });
		const notes = events.filter((e) => e.type === "steer.note" && e.rule === "acceptance.requested-tests");
		expect(notes).toHaveLength(sibling ? 0 : 1);
		if (!sibling) expect(notes[0]!.seq).toBeGreaterThan(after!.seq);
	});

	it("a green compile with an unmet requirement stays green", async () => {
		const root = workspace("class Reader { Object w = new XSSFWorkbook(in); }");
		const { loop, log } = run(root, [[call("c1", "run_command", { command: "mvn compile" })]]);
		await loop.run(TASK);
		const v = (await log.read()).find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "c1") as { ok: boolean };
		expect(v.ok).toBe(true);
	});

	it("a green test run with an unmet requirement is reported as a failed verification", async () => {
		const root = workspace("class Reader { Object w = new XSSFWorkbook(in); }");
		// The run's own production write comes first — requirements judge the work, not the baseline.
		const { loop, log } = run(root, [[call("w0", "edit_file", { path: "src/main/java/x/Reader.java", edits: [{ old_text: "a", new_text: "b" }] })], mvn("v1")]);
		await loop.run(TASK);
		const v = (await log.read()).find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "v1") as { ok: boolean; output: string };
		expect(v.ok).toBe(false);
		expect(v.output).toContain("REQUIREMENT NOT MET");
		expect(v.output).toContain("Reader.java:1");
	});

	it.each(["l2-guided", "l3-autonomous"] as const)("%s leaves the same green build green (forcing is tier-scoped)", async (tier) => {
		const root = workspace("class Reader { Object w = new XSSFWorkbook(in); }");
		const { loop, log } = run(root, [mvn("v1")], tier);
		await loop.run(TASK);
		const v = (await log.read()).find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "v1") as { ok: boolean };
		expect(v.ok).toBe(true);
	});

	it("l2 notes the repeated verification instead of pausing", async () => {
		const root = workspace("class Reader {}");
		const { loop, log } = run(root, [mvn("v1"), mvn("v2")], "l2-guided");
		const outcome = await loop.run("Make the build pass.");
		expect(outcome.status).not.toBe("paused");
		expect((await log.read()).some((e) => e.type === "steer.note" && (e as { rule: string }).rule === "force.repeat-pass")).toBe(true);
	});

	it("changing the plan resets the repeat streak — the model's replan is the legitimate exit", async () => {
		const root = workspace("class Reader { Object w = new XSSFWorkbook(in); }");
		const replan = [call("p1", "task_replace", { tasks: [{ id: "t1", title: "Stream rows", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Rewrite \`Reader.java\` with XSSFReader" }] }] })];
		const { loop, log } = run(root, [mvn("v1"), replan, mvn("v2"), mvn("v3")]);
		await loop.run(TASK);
		const events = await log.read();
		const pause = events.find((e) => e.type === "steer.note" && (e as { rule: string }).rule === "force.loop-pause");
		// v1 then v2 are identical, but the replan between them resets the streak: v2 runs, no pause before it.
		const v2 = events.find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "v2");
		expect(v2).toBeDefined();
		expect(pause === undefined || pause.seq > v2!.seq).toBe(true);
	});

	it("a repeated passing verification notes once and the run continues — reruns are waste, not a stall", async () => {
		// The measured qwen loop: tests green, task unfinished in the model's own words, mvn test re-run ~10x.
		// A repeated PASS cannot produce new information, so it is noted once — never paused; the token
		// ceiling bounds true rerun spirals. (A repeated FAILED verification still pauses: no new information either way.)
		const root = workspace("class Reader {}");
		const { loop, log, requests } = run(root, [mvn("v1"), mvn("v2"), mvn("v3"), mvn("v4"), mvn("v5")]);
		const outcome = await loop.run("Make the build pass.");
		const events = await log.read();
		expect(outcome.status).not.toBe("paused");
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule: string }).rule === "force.repeat-pass")).toHaveLength(1);
		expect(events.some((e) => e.type === "steer.note" && (e as { rule: string }).rule === "force.loop-pause")).toBe(false);
		expect(requests).toHaveLength(6);
	});

	it("after a failed build and three reads, only edit and board tools are offered until an edit lands", async () => {
		const root = workspace("class Reader { Object w = new XSSFWorkbook(in); }");
		const read = (id: string) => [call(id, "read_file", { path: `src/main/java/x/Reader.java`, start_line: Number(id.slice(1)) })];
		const { loop, log, requests } = run(root, [[call("w0", "edit_file", { path: "src/main/java/x/Reader.java", edits: [{ old_text: "a", new_text: "b" }] })], mvn("v1"), read("r1"), read("r2"), read("r3"), [call("e1", "edit_file", { path: "src/main/java/x/Reader.java", edits: [{ old_text: "Object w", new_text: "Object v" }] })]]);
		await loop.run(TASK);
		const offered = (r: ModelRequest) => r.tools.map((t) => t.name).sort();
		expect(offered(requests[5]!)).not.toContain("read_file");
		expect(offered(requests[5]!)).not.toContain("run_command");
		expect(offered(requests[5]!)).toEqual(expect.arrayContaining(["edit_file", "write_file", "task_replace"]));
		expect(offered(requests[6]!)).toContain("read_file");
		expect((await log.read()).some((e) => e.type === "steer.note" && (e as { rule: string }).rule === "force.edit-only")).toBe(true);
	});

	it("language-intel lookups never count toward the edit-only read budget (audit F5, 2m-r5 E8)", async () => {
		const root = workspace("class Reader { Object w = new XSSFWorkbook(in); }");
		const requests: ModelRequest[] = [];
		const lookup = (id: string, name: string) => [call(id, name, { path: "src/main/java/x/Reader.java", line: 3, character: 20, type: "OPCPackage" })];
		const script: ToolCall[][] = [
			[call("w0", "edit_file", { path: "src/main/java/x/Reader.java", edits: [{ old_text: "a", new_text: "b" }] })],
			mvn("v1"),
			lookup("l1", "get_repair_context"), lookup("l2", "get_type_api"), lookup("l3", "get_symbol_context"), lookup("l4", "get_type_api"),
			[call("e1", "edit_file", { path: "src/main/java/x/Reader.java", edits: [] })],
		];
		const model: ModelPort = { async complete(r) { requests.push(r); const c = script.shift(); return { text: c ? "" : "done", toolCalls: c ?? [] }; } };
		const tools: ToolPort = {
			specs: () => ["read_file", "edit_file", "write_file", "run_command", "get_repair_context", "get_type_api", "get_symbol_context"].map(spec),
			execute: async (name) => (name === "run_command" ? { ok: false, output: "exit 1\n[ERROR] /ws/src/main/java/x/Reader.java:[3,20] cannot find symbol" } : { ok: true, output: "ok" }),
		};
		const behavior = withEditLock({ providerId: "p", modelId: "m", autonomy: "l1-scaffolded", autonomySource: "run" });
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "r", log, model, tools, behavior, workspaceRoot: root, writable: true }).run(TASK);
		const events = await log.read();
		expect(events.some((e) => e.type === "steer.note" && (e as { rule: string }).rule === "force.edit-only")).toBe(false);
		for (const r of requests.slice(3, 7)) expect(r.tools.map((t) => t.name)).toContain("get_type_api");
	});

	const loopWith = (specs: string[], execute: ToolPort["execute"], script: ToolCall[][]) => {
		const requests: ModelRequest[] = [];
		const model: ModelPort = { async complete(r) { requests.push(r); const c = script.shift(); return { text: c ? "" : "done", toolCalls: c ?? [] }; } };
		const behavior = withEditLock({ providerId: "p", modelId: "m", autonomy: "l1-scaffolded", autonomySource: "run" });
		const log = new MemoryEventLog(() => 1);
		return { requests, log, run: (root: string) => new HarnessLoop({ runId: "r", log, model, tools: { specs: () => specs.map(spec), execute }, behavior, workspaceRoot: root, writable: true }).run(TASK) };
	};

	it("the edit-only lock keeps API lookups offered (audit R3-4: XmlOptions lookup refused as never offered)", async () => {
		const root = workspace("class Reader { Object w = new XSSFWorkbook(in); }");
		const read = (id: string) => [call(id, "read_file", { path: "src/main/java/x/Reader.java", start_line: Number(id.slice(1)) })];
		const h = loopWith(["read_file", "edit_file", "write_file", "run_command", "get_type_api", "search_symbols"],
			async (name) => (name === "run_command" ? { ok: false, output: "exit 1\n[ERROR] /ws/src/main/java/x/Reader.java:[3,20] cannot find symbol" } : { ok: true, output: "ok" }),
			[[call("w0", "edit_file", { path: "src/main/java/x/Reader.java", edits: [{ old_text: "a", new_text: "b" }] })], mvn("v1"), read("r1"), read("r2"), read("r3"), [call("t1", "get_type_api", { type: "XmlOptions" })], [call("e1", "edit_file", { path: "src/main/java/x/Reader.java", edits: [] })]]);
		await h.run(root);
		const events = await h.log.read();
		expect(events.some((e) => e.type === "steer.note" && (e as { rule: string }).rule === "force.edit-only")).toBe(true);
		const locked = h.requests[5]!.tools.map((t) => t.name);
		expect(locked).not.toContain("read_file");
		expect(locked).toEqual(expect.arrayContaining(["get_type_api", "search_symbols", "edit_file"]));
		const lookup = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "t1") as { ok: boolean; output: string };
		expect(lookup.ok).toBe(true);
	});

	it("a grep-hidden build outcome is neither a pass nor a failure in the loop (audit R3-6/E12)", async () => {
		const root = workspace("class Reader {}");
		const hidden = "exit 1\n(the grep in this pipeline matched nothing, so this exit status does NOT tell whether the build/test passed — the filter hid the build's own output. Run the build/test command without piping it into grep; the harness distills its errors for you.)";
		const masked = (id: string) => [call(id, "run_command", { command: 'mvn compile 2>&1 | grep -E "error:|cannot find symbol"' })];
		const h = loopWith(["read_file", "edit_file", "write_file", "run_command"],
			async (name, input) => (name !== "run_command" ? { ok: true, output: "ok" } : String((input as { command: string }).command).includes("grep") ? { ok: false, output: hidden } : { ok: true, output: "exit 0\nBUILD SUCCESS" }),
			[[call("w0", "edit_file", { path: "src/main/java/x/Reader.java", edits: [{ old_text: "a", new_text: "b" }] })], masked("g1"), masked("g2"), [call("v1", "run_command", { command: "mvn compile" })]]);
		await h.run(root);
		const events = await h.log.read();
		const rules = events.filter((e) => e.type === "steer.note").map((e) => (e as { rule: string }).rule);
		expect(rules).not.toContain("force.run-acceptance");
		expect(rules).not.toContain("force.edit-only");
		expect(rules).not.toContain("implementation.verify-failure-repair");
		expect(events.some((e) => e.type === "research.requested")).toBe(false);
		const v1 = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "v1") as { ok: boolean; output: string };
		expect(v1.ok).toBe(true);
		expect(v1.output).not.toMatch(/^Refused by/);
	});

	it("tests are not demanded while the model's plan still has implementation ahead of its test step", async () => {
		const root = workspace("class Reader { XSSFReader r; }");
		const plan = [call("p1", "task_replace", { tasks: [{ id: "t1", title: "Stream", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Rewrite Reader.java with XSSFReader" }, { id: "s2", text: "Add formula cell tests" }, { id: "s3", text: "Run mvn test" }] }] })];
		const { loop, log } = run(root, [plan, mvn("v1")]);
		await loop.run(TASK);
		const events = await log.read();
		expect(events.some((e) => e.type === "task.created")).toBe(true);
		const v = events.find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "v1") as { ok: boolean };
		expect(v.ok).toBe(true);
	});

	it("a plan test step closed without any test file written is refused at finish", async () => {
		const root = workspace("class Reader { XSSFReader r; }");
		const plan = [call("p1", "task_replace", { tasks: [{ id: "t1", title: "Stream", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Add formula cell tests" }] }] })];
		const write = [call("w1", "edit_file", { path: "src/main/java/x/Reader.java", edits: [] })];
		const close = [call("u1", "task_step_update", { taskId: "t1", stepId: "s1", status: "done", callIds: ["w1"] })];
		const { loop, log } = run(root, [plan, write, close]);
		await loop.run(TASK);
		const events = await log.read();
		expect(events.some((e) => e.type === "task.created")).toBe(true);
		expect(events.some((e) => e.type === "steer.note" && (e as { rule: string }).rule.startsWith("finish.requirements"))).toBe(true);
	});

	it("a finish is not refused for tests when the plan never had a test step", async () => {
		const root = workspace("class Reader { XSSFReader r; }");
		const { loop, log } = run(root, []);
		await loop.run(TASK);
		expect((await log.read()).some((e) => e.type === "steer.note" && (e as { rule: string }).rule === "finish.requirements")).toBe(false);
	});

	it("a write-signaled source step stays open until a verification passes after the write", async () => {
		const root = workspace("class Reader { XSSFReader r; }");
		const plan = [call("p1", "task_replace", { tasks: [{ id: "t1", title: "Stream", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Rewrite `src/main/java/x/Reader.java` with XSSFReader" }, { id: "s2", text: "Run `mvn test`" }] }] })];
		const write = [call("w1", "edit_file", { path: "src/main/java/x/Reader.java", edits: [] })];
		const { loop, log } = run(root, [plan, write, mvn("v1")]);
		await loop.run("Stream the reader rows.");
		const events = await log.read();
		const seqOf = (id: string) => events.find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === id)!.seq;
		const s1Done = events.find((e) => e.type === "step.updated" && (e as { stepId: string; to: string }).stepId === "s1" && (e as { to: string }).to === "done");
		expect(s1Done).toBeDefined();
		expect(s1Done!.seq).toBeGreaterThan(seqOf("v1"));
		expect(s1Done!.seq).toBeGreaterThan(seqOf("w1"));
	});

	it("reading a test file is never refused as reconstruction after an uncompiled write", async () => {
		const root = workspace("class Reader {}");
		const write = [call("w1", "edit_file", { path: "src/main/java/x/Reader.java", edits: [] })];
		const readTest = [call("r1", "read_file", { path: "src/test/java/x/ReaderTest.java" })];
		const readSrc = [call("r2", "read_file", { path: "src/main/java/x/Reader.java" })];
		const { loop, log } = run(root, [write, readTest, readSrc]);
		await loop.run("Fix the reader.");
		const events = await log.read();
		const out = (id: string) => events.find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === id) as { ok: boolean; output: string };
		expect(out("r1").ok).toBe(true);
		// Reads after an uncompiled write are answered: guidance is a note, not a refusal.
		expect(out("r2").output).not.toMatch(/^Refused by/);
	});

	it.each([["l1-scaffolded", true], ["l2-guided", false]] as const)("%s writes code the request rules out, and says so: %s", async (tier, noted) => {
		const root = workspace("class Reader { XSSFReader r; }");
		const revert = [call("w1", "write_file", { path: "src/main/java/x/Reader.java", content: "class Reader { Object w = new XSSFWorkbook(fis); }" })];
		const { loop, log } = run(root, [revert], tier);
		await loop.run(TASK);
		const events = await log.read();
		expect(events.find((e) => e.type === "tool.finished" && e.callId === "w1")).toMatchObject({ ok: true });
		const said = events.flatMap((e) => (e.type === "steer.note" && e.rule === "force.no-revert" ? [e.text] : []));
		expect(said).toHaveLength(noted ? 1 : 0);
		if (noted) expect(said[0]).toMatch(/^The edit is written\. It uses `new XSSFWorkbook\(…\)`, and the request says ".*that requirement stays open/);
	});

	it.each(["l1-scaffolded", "l3-autonomous"] as const)("%s refuses writing the harness's history placeholder into a file", async (tier) => {
		const root = workspace("class Reader {}");
		const stub = "[elided-by-harness: 392 lines, 16537 chars were written in full; this is a history placeholder, NOT file content.]";
		const w = [call("w1", "write_file", { path: "src/main/java/x/Reader.java", content: stub })];
		const { loop, log } = run(root, [w], tier);
		await loop.run("Stream the reader.");
		const out = (await log.read()).find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "w1") as { ok: boolean; output: string };
		expect(out.ok).toBe(false);
		expect(out.output).toMatch(/^Refused by write.history-placeholder/);
	});

	it("a board target with a guessed directory still accepts edits to the real file of the same name", async () => {
		const root = workspace("class Reader {}");
		const plan = [call("p1", "task_replace", { tasks: [{ id: "t1", title: "Stream", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Refactor `src/main/java/guessed/Reader.java` to stream" }, { id: "s2", text: "Add `src/main/java/guessed/Other.java`" }] }] })];
		const edit = (id: string) => [call(id, "edit_file", { path: "src/main/java/x/Reader.java", edits: [{ old_text: "a", new_text: `b${id}` }] })];
		const compile = (id: string) => [call(id, "run_command", { command: "mvn compile" })];
		const { loop, log } = run(root, [plan, edit("e1"), compile("c1"), edit("e2")]);
		await loop.run("Stream the reader.");
		const out = (await log.read()).find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "e2") as { output: string };
		expect(out.output).not.toMatch(/helper-only polishing/);
	});

	it("a replanned step's guessed path is corrected to the real file before it reaches the board", async () => {
		const root = workspace("class Reader {}");
		const plan = [call("p1", "task_replace", { tasks: [{ id: "t1", title: "Stream", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Refactor `src/main/java/guessed/Reader.java` to stream" }] }] })];
		const { loop, log } = run(root, [plan]);
		await loop.run("Stream the reader.");
		const created = (await log.read()).filter((e) => e.type === "task.created").map((e) => (e as { task: { steps: { text: string; signal?: { path?: string } }[] } }).task);
		const step = created.flatMap((t) => t.steps).find((st) => st.text.includes("Reader.java"))!;
		expect(step.signal?.path).toBe("src/main/java/x/Reader.java");
		expect(step.text).toContain("src/main/java/x/Reader.java");
	});

	it("code the request rules out, written again and again: looked up once, and never a pause of its own", async () => {
		const root = workspace("class Reader { XSSFReader r; }");
		const revert = (id: string) => [call(id, "edit_file", { path: "src/main/java/x/Reader.java", edits: [{ old_text: `a${id}`, new_text: `Workbook w = new XSSFWorkbook(fis); // ${id}` }] })];
		const subjects: string[] = [];
		const research = { research: async (q: { subject: string }) => (subjects.push(q.subject), { facts: "Use XSSFReader with XSSFSheetXMLHandler and a SheetContentsHandler callback.", citations: ["https://poi.apache.org/"], source: "web" as const }) };
		const task = "Rework the reader. Use Apache POI streaming/XSSF event reader APIs. Done means the production read path no longer constructs a full XSSFWorkbook.";
		const { loop, log } = run(root, [1, 2, 3, 4, 5, 6, 7].map((i) => revert(`w${i}`)), "l1-scaffolded", research);
		await loop.run(task);
		const events = await log.read();
		expect(subjects).toHaveLength(1);
		expect(subjects[0]).toMatch(/Apache POI streaming/);
		expect(events.some((e) => e.type === "steer.note" && (e as { rule: string }).rule === "research.facts")).toBe(true);
		expect(events.filter((e) => e.type === "tool.finished" && !e.ok)).toEqual([]);
		expect(events.some((e) => e.type === "steer.note" && e.rule === "force.requirement-stuck")).toBe(false);
	});

	it("a task_replace whose tasks string is missing one brace is repaired and accepted", async () => {
		const root = workspace("class Reader {}");
		const broken = '[{"id":"t1","title":"Stream","acceptance":{"kind":"none"},"steps":[{"id":"s1","text":"Rewrite Reader","signal":{"tool":"edit_file","path":"src/main/java/x/Reader.java"}, {"id":"s2","text":"Run mvn test"}]}]';
		const { loop, log } = run(root, [[call("p1", "task_replace", { tasks: broken })]]);
		await loop.run("Stream the reader.");
		const events = await log.read();
		const out = events.find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "p1") as { ok: boolean; output: string };
		expect(out.ok).toBe(true);
		expect(events.filter((e) => e.type === "task.created").length).toBeGreaterThan(0);
	});
});

describe("requirements come from the user's own words and real code only", () => {
	it("constructions in comments and string literals never count; fully qualified ones do", async () => {
		const { blankStringsAndComments } = await import("../../src/harness/tools/requirementCheck");
		expect(blankStringsAndComments('a = "new XSSFWorkbook(x)"; // new XSSFWorkbook(\nb();').split("\n")).toHaveLength(2);
		const quoted = workspace('class Reader {\n  // used to call new XSSFWorkbook(fis)\n  String s = "new XSSFWorkbook(fis)";\n  /* new XSSFWorkbook(fis) */\n}\n');
		expect(forbiddenHits(quoted, TASK)).toEqual([]);
		const fq = workspace("class Reader {\n  Object w = new org.apache.poi.xssf.usermodel.XSSFWorkbook(fis);\n}\n");
		expect(forbiddenHits(fq, TASK)[0]?.detail).toContain("Reader.java:2");
	});

	it("repository-guide text in the composed message is never mined as a requirement", async () => {
		const root = workspace("class Reader { Object w = new XSSFWorkbook(in); }");
		const { loop, log } = run(root, [mvn("v1")]);
		await loop.run("Make the build pass.", "Repository guide: streaming readers are used instead of constructing a full XSSFWorkbook.");
		const v = (await log.read()).find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "v1") as { ok: boolean };
		expect(v.ok).toBe(true);
	});

	it("a file grown past whole-file echoes stays readable after an uncompiled write; a small one does not", async () => {
		const root = workspace("class Reader {}");
		// Too large to pin (> 40k chars), so the read reaches the rule instead of being answered from the pin.
		const big = ["class Big {", ...Array.from({ length: 2500 }, (_, i) => `  int field${i} = ${i};`), "}"].join("\n");
		const { loop, log } = run(root, [
			[call("w1", "write_file", { path: "src/main/java/x/Big.java", content: big })],
			[call("w2", "edit_file", { path: "src/main/java/x/Reader.java", edits: [] })],
			[call("r1", "read_file", { path: "src/main/java/x/Big.java", start_line: 190 })],
			[call("r2", "read_file", { path: "src/main/java/x/Reader.java" })],
		]);
		await loop.run("Fix the reader.");
		const events = await log.read();
		const out = (id: string) => events.find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === id) as { output: string };
		expect(out("r1").output).not.toMatch(/^Refused by/);
		expect(out("r2").output).not.toMatch(/^Refused by/);
	});

	it("a task_replace whose tasks string stops one closer short is salvaged and accepted", async () => {
		const root = workspace("class Reader {}");
		const cutShort = '[{"id":"t1","title":"Stream","acceptance":{"kind":"none"},"steps":[{"id":"s1","text":"Rewrite Reader"}]},{"id":"t2","title":"Test","acceptance":{"kind":"none"},"steps":[{"id":"s2","text":"Run mvn test"}]}';
		const { loop, log } = run(root, [[call("p1", "task_replace", { tasks: cutShort })]]);
		await loop.run("Stream the reader.");
		const events = await log.read();
		expect((events.find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "p1") as { ok: boolean }).ok).toBe(true);
		expect(events.filter((e) => e.type === "task.created").length).toBeGreaterThanOrEqual(2);
	});

	it("reads the done-check the request names", async () => {
		const { taskAcceptanceCommand } = await import("../../src/harness/tools/requirementCheck");
		expect(taskAcceptanceCommand("Done means the production read path no longer constructs a full XSSFWorkbook, mvn compile succeeds, and mvn test passes.")).toBe("mvn test");
		expect(taskAcceptanceCommand("Make sure `npm test` is green")).toBe("npm test");
		expect(taskAcceptanceCommand("Fix the parser and run ./gradlew check")).toBeUndefined(); // check is not "test" shaped here
		expect(taskAcceptanceCommand("Rename the helper.")).toBeUndefined();
	});

	it("a repeated green compile is pointed at the request's test command once, then noted", async () => {
		const root = workspace("class Reader { XSSFReader r; }");
		const compile = (id: string) => [call(id, "run_command", { command: "mvn compile" })];
		const { loop, log, requests } = run(root, [compile("c1"), compile("c2"), compile("c3"), compile("c4")]);
		const outcome = await loop.run("Stream the reader rows. Done means mvn compile succeeds and mvn test passes.");
		const events = await log.read();
		const nudges = events.filter((e) => e.type === "steer.note" && (e as { rule: string }).rule === "force.run-acceptance");
		expect(nudges).toHaveLength(1);
		expect((nudges[0] as { text: string }).text).toContain("`mvn test`");
		// The nudge already fired once; the next identical pass is noted. The run stops because nothing was written for r1,
		// not because of the repeats.
		expect(outcome.status).toBe("paused");
		expect(events.some((e) => e.type === "steer.note" && (e as { rule: string }).rule === "force.loop-pause")).toBe(false);
		expect(events.some((e) => e.type === "steer.note" && (e as { rule: string }).rule === "force.repeat-pass")).toBe(true);
		// The four compiles, the reply, and the refused stops that ask for the work itself.
		expect(requests.length).toBeGreaterThanOrEqual(5);
	});

	it("a green baseline test run before any production write stays green", async () => {
		const root = workspace("class Reader { Object w = new XSSFWorkbook(in); }");
		const { loop, log } = run(root, [mvn("v1")]);
		await loop.run(TASK);
		const v = (await log.read()).find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "v1") as { ok: boolean; output: string };
		expect(v.ok).toBe(true);
		expect(v.output).not.toContain("REQUIREMENT NOT MET");
	});

	it("editing a build file re-arms verification after a failure (re-runs are not refused)", async () => {
		const root = workspace("class Reader {}");
		const fails = { specs: () => ["run_command", "edit_file", "read_file"].map(spec), execute: async (name: string) => (name === "run_command" ? { ok: false, output: "exit 1\n[ERROR] pom.xml dependency missing" } : { ok: true, output: "ok" }) };
		const behavior = withEditLock({ providerId: "p", modelId: "m", autonomy: "l1-scaffolded", autonomySource: "run" });
		const script = [[call("v1", "run_command", { command: "mvn test" })], [call("p1", "edit_file", { path: "pom.xml", edits: [{ old_text: "a", new_text: "b" }] })], [call("v2", "run_command", { command: "mvn test" })]];
		const model: ModelPort = { async complete() { const c = script.shift(); return { text: c ? "" : "done", toolCalls: c ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "r", log, model, tools: fails as never, behavior, workspaceRoot: root, writable: true }).run("Fix the build.");
		const v2 = (await log.read()).find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "v2") as { output: string };
		expect(v2.output).not.toMatch(/^Refused by implementation.verify-before-reconstruction/);
	});

	it("a plan with one malformed optional signal is accepted (the bad signal is dropped, r6's exact shape)", async () => {
		const root = workspace("class Reader {}");
		const tasks = [{ id: "t1", title: "Stream", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Rewrite Reader" }, { id: "s3", text: "Run mvn test to verify formula handling", signal: { tool: "command", path: "" } }] }];
		const { loop, log } = run(root, [[call("p1", "task_replace", { tasks })]]);
		await loop.run("Stream the reader.");
		const events = await log.read();
		expect((events.find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "p1") as { ok: boolean }).ok).toBe(true);
		const step = events.filter((e) => e.type === "task.created").flatMap((e) => (e as { task: { steps: { id: string; signal?: { tool: string; path?: string } }[] } }).task.steps).find((st) => st.id === "s3");
		expect(step).toBeDefined();
		expect(step?.signal?.path ?? "").not.toBe("");
	});

	it("a repeated unresolved-symbol failure suggests documentation lookup instead of a harness web search", async () => {
		const root = workspace("class Reader {}");
		const failing = { specs: () => ["run_command", "edit_file", "web_search"].map(spec), execute: async (name: string) => (name === "run_command" ? { ok: false, output: "exit 1\n[ERROR] /ws/src/main/java/x/Reader.java:[71,14] cannot find symbol\n  symbol:   class SheetHandler\n  location: class x.Reader" } : { ok: true, output: "ok" }) };
		const behavior = withEditLock({ providerId: "p", modelId: "m", autonomy: "l1-scaffolded", autonomySource: "run" });
		const edit = (i: number) => [call(`e${i}`, "edit_file", { path: "src/main/java/x/Reader.java", edits: [{ old_text: `a${i}`, new_text: `b${i}` }] })];
		const compile = (i: number) => [call(`v${i}`, "run_command", { command: "mvn compile" })];
		const script = [compile(1), edit(1), compile(2), edit(2), compile(3)];
		const model: ModelPort = { async complete() { const c = script.shift(); return { text: c ? "" : "done", toolCalls: c ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		let researched = 0;
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "r", log, model, tools: failing as never, behavior, workspaceRoot: root, writable: true, research: { research: async () => (researched++, undefined) } as never }).run("Fix the build.");
		expect(researched).toBe(0);
		const note = (await log.read()).find((e) => e.type === "steer.note" && (e as { rule: string }).rule === "research.suggest") as { text: string } | undefined;
		expect(note?.text).toContain("web_search");
		expect(note?.text).toContain("SheetHandler");
	});

	it("repairs mechanical acceptance problems instead of refusing the plan; gaming stays refused", async () => {
		const { repairAcceptanceCommand } = await import("../../src/harness/core/taskLedger");
		expect(repairAcceptanceCommand("! grep -q 'new XSSFWorkbook' src/x.java && mvn compile 2>&1 | grep -q 'BUILD SUCCESS'")).toBe("mvn compile");
		expect(repairAcceptanceCommand("mvn test -Dtest=ExcelReaderTest 2>&1 | grep -q 'BUILD SUCCESS'")).toBe("mvn test -Dtest=ExcelReaderTest");
		expect(repairAcceptanceCommand("mvn test -DskipTests")).toBe("mvn test");
		expect(repairAcceptanceCommand("echo ok")).toBeUndefined();
	});

	it("r7's real task_replace payload is accepted, with its acceptance rewritten and noted", async () => {
		const root = workspace("class Reader {}");
		const tasks = "[{\"id\": \"t1\", \"title\": \"Rework ExcelReader to use streaming approach with formula caching\", \"acceptance\": {\"kind\": \"command\", \"command\": \"! grep -q 'new XSSFWorkbook' src/main/java/com/threadestimator/ExcelReader.java && mvn compile 2>&1 | grep -q 'BUILD SUCCESS'\"}, \"steps\": [{\"id\": \"s1\", \"text\": \"Replace XSSFWorkbook with SXSSFWorkbook for streaming memory-efficient processing\", \"signal\": {\"tool\": \"read_file\", \"path\": \"src/main/java/com/threadestimator/ExcelReader.java\"}}, {\"id\": \"s2\", \"text\": \"Ensure formula cells are read as cached/evaluated values using FormulaEvaluator\", \"signal\": {\"tool\": \"read_file\", \"path\": \"src/main/java/com/threadestimator/ExcelReader.java\"}}, {\"id\": \"s3\", \"text\": \"Verify mvn compile succeeds with streaming implementation\", \"signal\": {\"tool\": \"run_command\", \"command\": \"mvn compile\"}}]}, {\"id\": \"t2\", \"title\": \"Add tests for multi-row input and formula cell handling\", \"acceptance\": {\"kind\": \"command\", \"command\": \"mvn test -Dtest=ExcelReaderTest 2>&1 | grep -q 'BUILD SUCCESS'\"}, \"steps\": [{\"id\": \"s1\", \"text\": \"Add test for multiple rows with formula cells (numeric and string results)\", \"signal\": {\"tool\": \"read_file\", \"path\": \"src/test/java/com/threadestimator/ExcelReaderTest.java\"}}, {\"id\": \"s2\", \"text\": \"Run mvn test to verify all tests pass\", \"signal\": {\"tool\": \"run_command\", \"command\": \"mvn test\"}}]}";
		const { loop, log } = run(root, [[call("p1", "task_replace", { tasks })]]);
		await loop.run("Stream the reader.");
		const events = await log.read();
		expect((events.find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === "p1") as { ok: boolean }).ok).toBe(true);
		const created = events.filter((e) => e.type === "task.created").map((e) => (e as { task: { acceptance: { kind: string; command?: string } } }).task);
		expect(created.map((t) => t.acceptance.command)).toEqual(expect.arrayContaining(["mvn compile", "mvn test -Dtest=ExcelReaderTest"]));
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule: string }).rule === "acceptance.normalized").length).toBeGreaterThanOrEqual(2);
	});

	it("writes are never capped as divergence against a plan with no implementation steps (the sketch); one note asks for the real plan", async () => {
		const root = workspace("class Reader {}");
		const sketch = [call("p1", "task_replace", { tasks: [{ id: "t1", title: "Investigate", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Review the build file", signal: { tool: "read_file", path: "pom.xml" } }] }] })];
		const writes = [1, 2, 3, 4, 5, 6].map((i) => [call(`w${i}`, "write_file", { path: `src/main/java/x/Part${i}.java`, content: `class Part${i} {}` })]);
		const { loop, log } = run(root, [sketch, ...writes]);
		await loop.run("Stream the reader.");
		const events = await log.read();
		const refusedWrites = events.filter((e) => e.type === "tool.finished" && /^w\d$/.test((e as { callId: string }).callId) && /divergence-cap/.test((e as { output: string }).output));
		expect(refusedWrites).toHaveLength(0);
		expect(events.filter((e) => e.type === "steer.note" && /investigation sketch/.test((e as { text: string }).text))).toHaveLength(1);
	});

	it("a deferred tool called by name runs on a normal turn and is refused on an edit-locked turn", async () => {
		const { withDeferred, FOCUSED_DEFER } = await import("../../src/harness/tools/deferredTools");
		const root = workspace("class Reader { XSSFReader r; }");
		const ran: string[] = [];
		const base = { specs: () => ["read_file", "edit_file", "write_file", "run_command", "rename_symbol"].map(spec), execute: async (name: string) => (ran.push(name), name === "run_command" ? { ok: false, output: "exit 1\n[ERROR] R.java:[1,1] boom" } : { ok: true, output: "ok" }) };
		const tools = withDeferred(base as never, FOCUSED_DEFER);
		const behavior = withEditLock({ providerId: "p", modelId: "m", autonomy: "l1-scaffolded", autonomySource: "run" });
		const read = (id: string) => [call(id, "read_file", { path: "src/main/java/x/Reader.java", start_line: Number(id.slice(1)) })];
		const script = [
			[call("d1", "rename_symbol", { x: "a" })],
			[call("w0", "edit_file", { path: "src/main/java/x/Reader.java", edits: [{ old_text: "a", new_text: "b" }] })],
			[call("v1", "run_command", { command: "mvn compile" })],
			read("r1"), read("r2"), read("r3"),
			[call("d2", "rename_symbol", { x: "b" })],
		];
		const model: ModelPort = { async complete() { const c = script.shift(); return { text: c ? "" : "done", toolCalls: c ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "r", log, model, tools, behavior, workspaceRoot: root, writable: true }).run("Fix the build.");
		const events = await log.read();
		const out = (id: string) => events.find((e) => e.type === "tool.finished" && (e as { callId: string }).callId === id) as { ok: boolean; output: string };
		expect(out("d1").ok).toBe(true);
		expect(out("d2").output).toMatch(/^Refused: "rename_symbol" is not available/);
		expect(ran.filter((n) => n === "rename_symbol")).toHaveLength(1);
	});
});
