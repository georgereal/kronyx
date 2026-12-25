/**
 * Harness-owned board: the planner pass writes the checklist, signals complete
 * steps on matching tool calls, and close-out verifies what remains. The model
 * never calls task tools.
 */
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelRequest, ModelResponse, ToolCall, ToolPort, ToolSpec, VerifierPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { fallbackPlan, makePlan, parsePlan } from "../../src/harness/defaults/planning";

const readSpec: ToolSpec = { name: "read_file", description: "", inputSchema: {}, parallel: true };
const noopSpec: ToolSpec = { name: "noop", description: "", inputSchema: {} };

function fakeTools(specs: ToolSpec[] = [], output = "ok") {
	const executed: string[] = [];
	const tools: ToolPort = {
		specs: () => specs,
		execute: async (name) => {
			executed.push(name);
			return { ok: true, output };
		},
	};
	return { tools, executed };
}

const pass: VerifierPort = { check: async () => ({ ok: true, detail: "passed" }) };

function scripted(steps: Array<Partial<ModelResponse>>) {
	const queue = [...steps];
	const requests: ModelRequest[] = [];
	const model: ModelPort = {
		async complete(req) {
			requests.push(req);
			const next = queue.shift();
			if (!next) throw new Error("model called more times than scripted");
			return { text: next.text ?? "", toolCalls: next.toolCalls ?? [], usage: next.usage ?? { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	return { model, requests, left: () => queue.length };
}

const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const acting = (...toolCalls: ToolCall[]): Partial<ModelResponse> => ({ toolCalls });
const finish = (text = "done"): Partial<ModelResponse> => ({ text, toolCalls: [] });

const PLAN_JSON = JSON.stringify({
	tasks: [
		{
			id: "inv1",
			title: "Read and change",
			acceptance: { kind: "command", command: "npm test" },
			steps: [
				{ id: "s1", text: "read the files", signal: { tool: "read_file" } },
				{ id: "s2", text: "review the diff" },
			],
		},
	],
});

describe("planner", () => {
	it("parses a valid plan and coerces reviewer acceptance to none", () => {
		const plan = parsePlan(JSON.stringify({ tasks: [{ id: "A", title: "T", acceptance: { kind: "reviewer", rubric: "x" }, steps: [{ id: "s", text: "do", signal: { tool: "noop", path: "src/**" } }] }] }));
		expect(plan?.tasks).toHaveLength(1);
		expect(plan?.tasks[0]?.acceptance).toEqual({ kind: "none" });
		expect(plan?.tasks[0]?.steps[0]?.signal).toEqual({ tool: "noop", path: "src/**" });
	});

	it("returns null on garbage and clamps to the task cap", () => {
		expect(parsePlan("no json here")).toBeNull();
		// An empty tasks array is the reuse signal, not garbage.
		expect(parsePlan('{"tasks":[]}')).toEqual({ tasks: [], continueIds: [] });
		// {"continue":[...]} adopts prior tasks without minting new ones.
		expect(parsePlan('{"continue":["t2","t3"],"tasks":[]}')).toEqual({ tasks: [], continueIds: ["t2", "t3"] });
		const many = JSON.stringify({ tasks: Array.from({ length: 9 }, (_, i) => ({ id: `t${i}`, title: "x", acceptance: { kind: "none" }, steps: [{ id: "s", text: "y" }] })) });
		expect(parsePlan(many)?.tasks).toHaveLength(4);
	});

	it("makePlan falls back to a single none-acceptance task when the model fails", async () => {
		const model: ModelPort = {
			complete: async () => {
				throw new Error("provider down");
			},
		};
		const plan = await makePlan(model, "do a thing");
		expect(plan.tasks).toHaveLength(1);
		expect(plan.tasks[0]?.acceptance).toEqual({ kind: "none" });
	});

	it("fallbackPlan always produces one closable task", () => {
		const [task] = fallbackPlan("fix the bug");
		expect(task?.acceptance.kind).toBe("none");
		expect(task?.steps.length).toBeGreaterThan(0);
	});

	it("adds the read-only rules to the planner prompt when writable is false", async () => {
		const m = scripted([{ text: PLAN_JSON, toolCalls: [] }]);
		const plan = await makePlan(m.model, "explain the code", { writable: false });
		expect(plan.tasks).toHaveLength(1);
		expect(m.requests[0]?.system).toContain("READ-ONLY");
		const writableRun = scripted([{ text: PLAN_JSON, toolCalls: [] }]);
		await makePlan(writableRun.model, "fix the bug");
		expect(writableRun.requests[0]?.system).not.toContain("READ-ONLY");
	});

	it("retries once with corrective feedback when the planner reply doesn't parse", async () => {
		const m = scripted([
			{ text: "I think the plan is to read some files and then decide", toolCalls: [] },
			{ text: PLAN_JSON, toolCalls: [] },
		]);
		const plan = await makePlan(m.model, "fix the bug");
		expect(plan.tasks).toHaveLength(1);
		expect(plan.fallback).toBeUndefined();
		expect(m.requests).toHaveLength(2);
		const retryMsg = m.requests[1]?.messages.at(-1);
		expect(retryMsg?.kind === "user" && retryMsg.text).toContain("ONLY the JSON");
	});

	it("falls back after the retry also fails, reporting the last error", async () => {
		const m = scripted([
			{ text: "prose, no json", toolCalls: [] },
			{ text: "still prose", toolCalls: [] },
		]);
		const plan = await makePlan(m.model, "do a thing");
		expect(plan.fallback).toBe(true);
		expect(plan.tasks).toHaveLength(1);
		expect(plan.error).toContain("no usable JSON plan");
		expect(m.requests).toHaveLength(2);
	});

	it("passes the existing board to the planner and honors a reuse answer", async () => {
		const m = scripted([{ text: '{"tasks":[]}', toolCalls: [] }]);
		const plan = await makePlan(m.model, "redo the same task", { board: "Task board:\n- inv1 [in_progress] Survey" });
		expect(plan.tasks).toEqual([]);
		const msg = m.requests[0]?.messages[0];
		expect(msg?.kind === "user" && msg.text).toContain("PLANS FROM EARLIER RUNS");
		// Without a board to reuse, an empty answer still falls back to a plan.
		const fresh = scripted([{ text: '{"tasks":[]}', toolCalls: [] }]);
		expect((await makePlan(fresh.model, "do a thing")).tasks).toHaveLength(1);
	});
});

describe("signal validation and matching", () => {
	it("parsePlan strips placeholder signal paths but keeps the tool signal", async () => {
		const { parsePlan } = await import("../../src/harness/defaults/planning");
		const raw = JSON.stringify({
			tasks: [{
				id: "inv1", title: "X", acceptance: { kind: "none" },
				steps: [
					{ id: "s1", text: "edit calc", signal: { tool: "edit_file", path: "<path_to_calculator_js>" } },
					{ id: "s2", text: "verify", signal: { tool: "run_command", path: "npm test" } },
				],
			}],
		});
		const parsed = parsePlan(raw);
		expect(parsed?.tasks[0]?.steps[0]?.signal).toEqual({ tool: "edit_file" });
		expect(parsed?.tasks[0]?.steps[1]?.signal).toEqual({ tool: "run_command", path: "npm test" });
	});

	it("parsePlan strips unsupported character-class glob paths instead of deadlocking the sketch", () => {
		const parsed = parsePlan(JSON.stringify({
			tasks: [{ id: "inv1", title: "X", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "find Excel code", signal: { tool: "search_files", path: "**/*[Ee]xcel*" } }] }],
		}));
		expect(parsed?.tasks[0]?.steps[0]?.signal).toEqual({ tool: "search_files" });
	});

	it("parsePlan keeps duplicate pathless investigation signals; evidence allocation prevents one-call overclosure", () => {
		const parsed = parsePlan(JSON.stringify({
			tasks: [{ id: "inv1", title: "X", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "search for the constants", signal: { tool: "search_files" } },
				{ id: "s2", text: "read the constants", signal: { tool: "read_file" } },
				{ id: "s3", text: "read the tests", signal: { tool: "read_file" } },
			] }],
		}));
		const steps = parsed?.tasks[0]?.steps ?? [];
		expect(steps.map((s) => s.signal)).toEqual([{ tool: "search_files" }, { tool: "read_file" }, { tool: "read_file" }]);
	});

	it("a path-qualified read signal is satisfied by any read-shaped call touching that file", async () => {
		const { signalHits } = await import("../../src/harness/core/taskLedger");
		const sig = { tool: "search_files", path: "calculator.js" };
		// reading the file IS locating it — the tool choice is free, the file is not
		expect(signalHits(sig, { name: "read_file", input: { path: "calculator.js" } })).toBe(true);
		expect(signalHits(sig, { name: "search_files", input: { file_glob: "calculator.js" } })).toBe(true);
		expect(signalHits(sig, { name: "read_file", input: { path: "src/calculator.js" } })).toBe(true);
		expect(signalHits(sig, { name: "read_file", input: { path: "other.js" } })).toBe(false);
		expect(signalHits(sig, { name: "write_file", input: { path: "calculator.js" } })).toBe(false);
	});

	it("read-only shell reconnaissance satisfies investigation signals, but verification and mutation do not", async () => {
		const { signalHits } = await import("../../src/harness/core/taskLedger");
		expect(signalHits({ tool: "read_file" }, { name: "run_command", input: { command: "cd repo && cat src/Config.java" } })).toBe(true);
		expect(signalHits({ tool: "read_file", path: "Config.java" }, { name: "run_command", input: { command: "cd repo && cat src/Config.java" } })).toBe(true);
		expect(signalHits({ tool: "read_file", path: "Config.java" }, { name: "run_command", input: { command: "cd repo && cat src/Other.java" } })).toBe(false);
		expect(signalHits({ tool: "read_file" }, { name: "run_command", input: { command: "mvn test" } })).toBe(false);
		expect(signalHits({ tool: "read_file" }, { name: "run_command", input: { command: "cat src/Config.java > copy.java" } })).toBe(false);
	});
});

describe("harness-owned board", () => {
	it("production-shaped investigation sketch graduates to informed replan without re-reading activated dependency evidence", async () => {
		const sketchJson = JSON.stringify({
			tasks: [
				{ id: "inv1", title: "Locate the Excel reader and trace the current read path", acceptance: { kind: "none" }, dependsOn: [], steps: [
					{ id: "s1", text: "Find the Excel reader implementation and any related tests in the repository", signal: { tool: "search_files", path: "**/*[Ee]xcel*" } },
					{ id: "s2", text: "Explore the repository layout to see where the reader sits and how it is invoked", signal: { tool: "explore_codebase" } },
					{ id: "s3", text: "Read the reader implementation to trace how workbooks and rows are currently loaded" },
				] },
				{ id: "inv2", title: "Determine available streaming and formula/value support plus constraints", acceptance: { kind: "none" }, dependsOn: ["inv1"], steps: [
					{ id: "s1", text: "Identify the spreadsheet library and its APIs", signal: { tool: "search_files", path: "**/pom.xml" } },
					{ id: "s2", text: "Check callers, tests, and docs describing the expected reading behavior", signal: { tool: "search_files", path: "**/*Test*" } },
					{ id: "s3", text: "Note constraints the change must preserve" },
				] },
			],
		});
		const informedTasks = [{ id: "t1", title: "Implement streaming reads", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Edit reader", signal: { tool: "edit_file", path: "src/main/java/com/threadestimator/ExcelReader.java" } }] }];
		const m = scripted([
			{ text: sketchJson, toolCalls: [] },
			acting(call("search", "search_files", { pattern: "(?i)xlsx|excel|workbook|xls", path: "." })),
			acting(call("reader", "read_file", { path: "src/main/java/com/threadestimator/ExcelReader.java" })),
			acting(call("test-read", "read_file", { path: "src/test/java/com/threadestimator/ExcelReaderTest.java" })),
			acting(call("pom", "read_file", { path: "pom.xml" })),
			acting(call("replace", "task_replace", { tasks: informedTasks })),
			acting(call("edit", "edit_file", { path: "src/main/java/com/threadestimator/ExcelReader.java", edits: [{ old_text: "a", new_text: "b" }] })),
			finish("implemented"),
		]);
		const log = new MemoryEventLog(() => 1);
		const specs: ToolSpec[] = ["search_files", "read_file", "edit_file"].map((name) => ({ name, description: "", inputSchema: {} }));
		const { tools } = fakeTools(specs);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		const outcome = await loop.run("add streaming reads", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		const replans = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "informed.replan");
		expect(replans).toHaveLength(1);
		const closedManualSteps = events.filter((e) => e.type === "step.updated" && (e as { stepId?: string }).stepId === "s3" && (e as { to?: string }).to === "done");
		expect(closedManualSteps.length).toBeGreaterThanOrEqual(2);
		const pomFinished = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "pom")!;
		const replaceFinished = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "replace")!;
		expect(replans[0]!.seq).toBeGreaterThan(pomFinished.seq);
		expect(replans[0]!.seq).toBeLessThan(replaceFinished.seq);
		expect(m.left()).toBe(0);
	});

	it("repaired reconnaissance signals consume distinct evidence calls instead of all greening on one read", async () => {
		const sketchJson = JSON.stringify({
			tasks: [
				{ id: "inv1", title: "Locate the four tunables and their current use sites", acceptance: { kind: "none" }, steps: [
					{ id: "s1", text: "Search the workspace for the tunables", signal: { tool: "search_files" } },
					{ id: "s2", text: "Read the source files containing the declarations" },
					{ id: "s3", text: "Inspect the existing Config fields and construction patterns" },
					{ id: "s4", text: "Map CLI argument parsing and JSON request schema" },
				] },
				{ id: "inv2", title: "Determine build, test, and documentation context", acceptance: { kind: "none" }, steps: [
					{ id: "s1", text: "Explore the project layout to identify the build system" },
					{ id: "s2", text: "Search docs and saved plans for the intended migration" },
					{ id: "s3", text: "Find existing tests that touch these tunables" },
				] },
			],
		});
		const informedTasks = [{ id: "t1", title: "Implement", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Write target", signal: { tool: "write_file", path: "target.java" } }] }];
		const m = scripted([
			{ text: sketchJson, toolCalls: [] },
			acting(call("search", "search_files", { pattern: "MIN_TIME", path: "." })),
			acting(call("read-config", "read_file", { path: "src/Config.java" })),
			acting(call("read-main", "read_file", { path: "src/ThreadEstimator.java" })),
			acting(call("read-pom", "read_file", { path: "pom.xml" })),
			acting(call("list", "list_files", { path: "." })),
			acting(call("read-docs", "read_file", { path: "README.md" })),
			acting(call("search-tests", "search_files", { pattern: "MIN_TIME", file_glob: "**/*Test*" })),
			acting(call("replace", "task_replace", { tasks: informedTasks })),
			acting(call("write", "write_file", { path: "target.java", content: "x" })),
			finish("implemented"),
		]);
		const log = new MemoryEventLog(() => 1);
		const specs: ToolSpec[] = ["search_files", "read_file", "list_files", "write_file"].map((name) => ({ name, description: "", inputSchema: {} }));
		const { tools } = fakeTools(specs);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		const outcome = await loop.run("move the tunables", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const investigationSteps = [...(loop.projection.ledger.tasks.inv1?.steps ?? []), ...(loop.projection.ledger.tasks.inv2?.steps ?? [])];
		expect(investigationSteps.map((s) => s.status)).toEqual(Array(7).fill("done"));
		// The omitted signals were repaired from the workspace-facing reconnaissance verbs.
		expect(investigationSteps.every((s) => s.signal)).toBe(true);
		const proofs = investigationSteps.map((s) => s.callIds[0]);
		expect(new Set(proofs).size).toBe(proofs.length);
		expect(proofs).toEqual(["search", "read-config", "read-main", "read-pom", "list", "read-docs", "search-tests"]);
		const events = await log.read();
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "informed.replan")).toHaveLength(1);
		expect(m.left()).toBe(0);
	});

	it("read evidence gathered before a dependency activates still closes the dependent investigation step", async () => {
		const sketchJson = JSON.stringify({
			tasks: [
				{ id: "inv1", title: "Inspect the entry point", acceptance: { kind: "none" }, dependsOn: [], steps: [{ id: "s1", text: "Read target", signal: { tool: "read_file", path: "target.java" } }] },
				{ id: "inv2", title: "Inspect the build constraints", acceptance: { kind: "none" }, dependsOn: ["inv1"], steps: [
					{ id: "s1", text: "Inspect the build file", signal: { tool: "read_file", path: "pom.xml" } },
					{ id: "s2", text: "Note constraints the change must preserve" },
				] },
			],
		});
		const informedTasks = [{ id: "t1", title: "Implement", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Edit target", signal: { tool: "edit_file", path: "target.java" } }] }];
		const m = scripted([
			{ text: sketchJson, toolCalls: [] },
			acting(call("pom-early", "read_file", { path: "pom.xml" })),
			acting(call("target", "read_file", { path: "target.java" })),
			acting(call("replace", "task_replace", { tasks: informedTasks })),
			acting(call("edit", "edit_file", { path: "target.java", edits: [{ old_text: "a", new_text: "b" }] })),
			finish("implemented"),
		]);
		const log = new MemoryEventLog(() => 1);
		const specs: ToolSpec[] = ["read_file", "edit_file"].map((name) => ({ name, description: "", inputSchema: {} }));
		const { tools } = fakeTools(specs);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		const outcome = await loop.run("implement after investigating", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		expect(events.filter((e) => e.type === "tool.requested" && (e as { name?: string }).name === "read_file" && JSON.stringify((e as { input?: unknown }).input).includes("pom.xml"))).toHaveLength(1);
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "informed.replan")).toHaveLength(1);
		expect(loop.projection.ledger.tasks.inv2?.steps[0]?.status).toBe("done");
		expect(loop.projection.ledger.tasks.inv2?.steps[0]?.callIds).toEqual(["pom-early"]);
	});

	it("the planner writes the board before the first model turn; the model never sees task tools", async () => {
		const m = scripted([{ text: PLAN_JSON, toolCalls: [] }, acting(call("r", "read_file", { path: "a.ts" })), finish("done"), finish('{"steps":[{"task":"inv1","step":"s2","done":true,"reason":"reviewed"}]}')]);
		const log = new MemoryEventLog(() => 1);
		const { tools } = fakeTools([readSpec]);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass });
		const outcome = await loop.run("read a.ts and review", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		// First model call is the planner (no tools offered); the run's calls come after.
		expect(m.requests[0]?.tools).toEqual([]);
		expect(m.requests[1]?.tools.map((t) => t.name)).not.toContain("task_create");
		const events = await log.read();
		const created = events.find((e) => e.type === "task.created");
		expect(created?.type === "task.created" && created.task.id).toBe("inv1");
		// Planner usage rode on the first task.created.
		expect(created?.type === "task.created" && created.usage?.inputTokens).toBe(100);
		// s1 closed on its signal with the real callId; s2 was covered by acceptance.
		const s1 = events.find((e) => e.type === "step.updated" && e.stepId === "s1" && e.to === "done");
		expect(s1?.type === "step.updated" && s1.callIds).toEqual(["r"]);
		expect(loop.projection.ledger.tasks.inv1?.status).toBe("done");
	});

	it("does not plan on resume or when plan is off", async () => {
		const m = scripted([finish("done")]);
		const log = new MemoryEventLog(() => 1);
		const { tools } = fakeTools();
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass });
		await loop.run("just chat");
		const events = await log.read();
		expect(events.some((e) => e.type === "task.created")).toBe(false);
	});

	it("remaps ids into the session id space across runs", async () => {
		const m = scripted([
			{ text: PLAN_JSON, toolCalls: [] },
			acting(call("r1", "read_file", { path: "a" })),
			finish(),
			{ text: PLAN_JSON, toolCalls: [] },
			acting(call("r2", "read_file", { path: "b" })),
			finish(),
		]);
		const log = new MemoryEventLog(() => 1);
		const { tools } = fakeTools([readSpec]);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass });
		await loop.run("first", undefined, undefined, { plan: true });
		await loop.run("second", undefined, undefined, { plan: true });
		const ids = (await log.read()).flatMap((e) => (e.type === "task.created" ? [e.task.id] : []));
		expect(ids).toEqual(["inv1", "inv2"]);
	});

	it("a continuation ask never adopts a prior run's plan — new runs own only their own tasks", async () => {
		const log = new MemoryEventLog(() => 1);
		await log.append({
			type: "task.created",
			runId: "r1",
			task: {
				id: "inv1",
				title: "Survey the codebase",
				acceptance: { kind: "none" },
				dependsOn: [],
				status: "pending",
				steps: [
					{ id: "s1", text: "list the tree", status: "pending", callIds: [] },
					{ id: "s2", text: "read the modules", status: "pending", callIds: [] },
				],
				evidence: [],
			},
		});
		const m = scripted([{ text: '{"continue":["inv1"],"tasks":[]}', toolCalls: [] }, acting(call("x", "read_file", { path: "a" })), finish("done")]);
		const { tools } = fakeTools([readSpec]);
		const loop = new HarnessLoop({ runId: "r2", log, model: m.model, tools, verifier: pass });
		await loop.recover();
		const outcome = await loop.run("redo the same task", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		// The planner saw the earlier run's plan grouped under its run id.
		expect(m.requests[0]?.messages[0]?.kind === "user" && m.requests[0].messages[0].text).toContain("Run r1");
		const events = await log.read();
		// The prior board is context for the planner, never executable scope:
		// continue ids are ignored, inv1 stays owned by r1, and the run completes
		// with an empty board of its own.
		expect(events.some((e) => e.type === "task.adopted")).toBe(false);
		expect(events.filter((e) => e.type === "task.created")).toHaveLength(1);
		expect(events.some((e) => e.type === "steer.note" && e.rule === "plan.reuse")).toBe(true);
		expect(loop.projection.ledger.tasks.inv1?.runId).toBe("r1");
	});

	it("an empty planner answer never adopts earlier tasks", async () => {
		const log = new MemoryEventLog(() => 1);
		const stale = { id: "inv1", title: "old run", acceptance: { kind: "none" as const }, dependsOn: [], status: "pending" as const, steps: [], evidence: [] };
		const recent = { id: "inv2", title: "recent run", acceptance: { kind: "none" as const }, dependsOn: [], status: "pending" as const, steps: [], evidence: [] };
		await log.append({ type: "task.created", runId: "r1", task: stale });
		await log.append({ type: "task.created", runId: "r2", task: recent });
		const m = scripted([{ text: '{"tasks":[]}', toolCalls: [] }, finish("done")]);
		const { tools } = fakeTools([readSpec]);
		const loop = new HarnessLoop({ runId: "r3", log, model: m.model, tools, verifier: pass });
		await loop.recover();
		await loop.run("continue", undefined, undefined, { plan: true });
		const events = await log.read();
		expect(events.some((e) => e.type === "task.adopted")).toBe(false);
		expect(events.some((e) => e.type === "steer.note" && e.rule === "plan.reuse")).toBe(true);
		// Both stay owned by their own runs — neither enters r3's board.
		expect(loop.projection.ledger.tasks.inv1?.runId).toBe("r1");
		expect(loop.projection.ledger.tasks.inv2?.runId).toBe("r2");
	});

	it("a seeded step closes when the model cites the call that proves it", async () => {
		const m = scripted([
			{ text: "{\"tasks\":[{\"id\":\"t1\",\"title\":\"Read a\",\"acceptance\":{\"kind\":\"none\"},\"steps\":[{\"id\":\"s1\",\"text\":\"read a.ts\"}]}]}" },
			acting(call("r1", "read_file", { path: "a" })),
			acting(call("d1", "task_step_update", { taskId: "inv1", stepId: "s1", status: "done", callIds: ["r1"] })),
			finish("done"),
		]);
		const { tools } = fakeTools([readSpec]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass });
		await loop.run("read a", undefined, undefined, { plan: true });
		const step = loop.projection.ledger.tasks.inv1?.steps[0];
		expect(step?.status).toBe("done");
		expect(step?.callIds).toEqual(["r1"]);
	});

	it("a done step the model finds wrong is failed with a reason and replaced — the replacement carries the work", async () => {
		const m = scripted([
			{ text: "{\"tasks\":[{\"id\":\"t1\",\"title\":\"Read\",\"acceptance\":{\"kind\":\"none\"},\"steps\":[{\"id\":\"s1\",\"text\":\"read a\"},{\"id\":\"s2\",\"text\":\"read b\"}]}]}" },
			acting(call("r1", "read_file", { path: "a" })),
			acting(call("d1", "task_step_update", { taskId: "inv1", stepId: "s1", status: "done", callIds: ["r1"] })),
			acting(call("f1", "task_step_update", { taskId: "inv1", stepId: "s1", status: "failed", reason: "a was the wrong file", replacement: { id: "s3", text: "read c" } })),
			acting(call("r2", "read_file", { path: "b" })),
			acting(call("d2", "task_step_update", { taskId: "inv1", stepId: "s2", status: "done", callIds: ["r2"] })),
			acting(call("r3", "read_file", { path: "c" })),
			acting(call("d3", "task_step_update", { taskId: "inv1", stepId: "s3", status: "done", callIds: ["r3"] })),
			finish("done"),
		]);
		const { tools } = fakeTools([readSpec]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass });
		await loop.run("read files", undefined, undefined, { plan: true });
		const task = loop.projection.ledger.tasks.inv1;
		expect(task?.steps.map((s) => [s.id, s.status])).toEqual([
			["s1", "failed"],
			["s2", "done"],
			["s3", "done"],
		]);
		expect(task?.steps[0]?.reason).toBe("a was the wrong file");
		expect(task?.status).toBe("done");
	});

	it("a done step gets the successful calls since it started attached — the model never copies ids", async () => {
		const m = scripted([
			{ text: "{\"tasks\":[{\"id\":\"t1\",\"title\":\"Read a\",\"acceptance\":{\"kind\":\"none\"},\"steps\":[{\"id\":\"s1\",\"text\":\"read a.ts\"}]}]}" },acting(call("r1", "read_file", { path: "a" })), acting(call("d1", "task_step_update", { taskId: "inv1", stepId: "s1", status: "done" })), finish("done")]);
		const { tools } = fakeTools([readSpec]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass });
		await loop.run("read a", undefined, undefined, { plan: true });
		expect(loop.projection.ledger.tasks.inv1?.steps[0]).toMatchObject({ status: "done", callIds: ["r1"] });
	});

	it("a done step with no successful call since it started is refused until the work is done", async () => {
		const m = scripted([
			{ text: "{\"tasks\":[{\"id\":\"t1\",\"title\":\"Read a\",\"acceptance\":{\"kind\":\"none\"},\"steps\":[{\"id\":\"s1\",\"text\":\"read a.ts\"}]}]}" },
			acting(call("d0", "task_step_update", { taskId: "inv1", stepId: "s1", status: "done" })),
			acting(call("r1", "read_file", { path: "a" })),
			acting(call("d1", "task_step_update", { taskId: "inv1", stepId: "s1", status: "done" })),
			finish("done"),
		]);
		const { tools } = fakeTools([readSpec]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass });
		await loop.run("read a", undefined, undefined, { plan: true });
		const refusal = (await log.read()).find((e) => e.type === "tool.finished" && e.callId === "d0");
		expect(refusal?.type === "tool.finished" && refusal.ok).toBe(false);
		expect(loop.projection.ledger.tasks.inv1?.steps[0]).toMatchObject({ status: "done", callIds: ["r1"] });
	});

	it("work done while an earlier step is open proves the next step too — the window is the task's", async () => {
		const m = scripted([
			{ text: "{\"tasks\":[{\"id\":\"t1\",\"title\":\"Read\",\"acceptance\":{\"kind\":\"none\"},\"steps\":[{\"id\":\"s1\",\"text\":\"read a\"},{\"id\":\"s2\",\"text\":\"read b\"}]}]}" },
			acting(call("r1", "read_file", { path: "a" }), call("r2", "read_file", { path: "b" })),
			acting(call("d1", "task_step_update", { taskId: "inv1", stepId: "s1", status: "done" })),
			acting(call("d2", "task_step_update", { taskId: "inv1", stepId: "s2", status: "done" })),
			finish("done"),
		]);
		const { tools } = fakeTools([readSpec]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass });
		await loop.run("read a and b", undefined, undefined, { plan: true });
		const steps = loop.projection.ledger.tasks.inv1?.steps ?? [];
		expect(steps.map((s) => [s.status, s.callIds])).toEqual([
			["done", ["r1", "r2"]],
			["done", ["r1", "r2"]],
		]);
	});

	it("a signaled step that activates after its proof ran closes on that earlier call", async () => {
		const PLAN = JSON.stringify({
			tasks: [
				{
					id: "inv1",
					title: "Two reads",
					acceptance: { kind: "none" },
					steps: [
						{ id: "s1", text: "read a", signal: { tool: "read_file", path: "a" } },
						{ id: "s2", text: "read b", signal: { tool: "read_file", path: "b" } },
					],
				},
			],
		});
		const m = scripted([
			{ text: PLAN, toolCalls: [] },
			acting(call("r1", "read_file", { path: "b" })),
			acting(call("r2", "read_file", { path: "a" })),
			finish("done"),
		]);
		const { tools } = fakeTools([readSpec]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass });
		await loop.run("read a and b", undefined, undefined, { plan: true });
		const steps = loop.projection.ledger.tasks.inv1?.steps ?? [];
		expect(steps.map((s) => [s.status, s.callIds])).toEqual([
			["done", ["r2"]],
			["done", ["r1"]],
		]);
	});

	it("the model's own check run never counts — the harness runs its check once for the task", async () => {
		let checks = 0;
		const verifier: VerifierPort = { check: async () => (checks++, { ok: true, detail: "passed" }) };
		const m = scripted([
			{ text: "{\"tasks\":[{\"id\":\"t1\",\"title\":\"Check\",\"acceptance\":{\"kind\":\"command\",\"command\":\"npm run typecheck\"},\"steps\":[{\"id\":\"s1\",\"text\":\"run the check\"}]}]}" },
			acting(call("c1", "run_command", { command: "npm run typecheck" })),
			acting(call("d1", "task_step_update", { taskId: "inv1", stepId: "s1", status: "done" })),
			acting(call("u1", "task_update", { id: "inv1", status: "done" })),
			finish("done"),
		]);
		const { tools } = fakeTools([{ name: "run_command", description: "", inputSchema: {} }]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier });
		await loop.run("check it", undefined, undefined, { plan: true });
		expect(checks).toBe(1);
		expect(loop.projection.ledger.tasks.inv1?.status).toBe("done");
	});

	it("a check that passed earlier in the run proves a later task's acceptance, whenever it ran", async () => {
		let checks = 0;
		const verifier: VerifierPort = { check: async () => (checks++, { ok: true, detail: "passed" }) };
		const PLAN = JSON.stringify({
			tasks: [
				{ id: "A", title: "First", acceptance: { kind: "none" }, dependsOn: [], steps: [{ id: "s1", text: "check it" }] },
				{ id: "B", title: "Second", acceptance: { kind: "command", command: "npm run typecheck" }, dependsOn: ["A"], steps: [{ id: "s1", text: "read it" }] },
			],
		});
		const m = scripted([
			{ text: PLAN, toolCalls: [] },
			acting(call("c1", "run_command", { command: "npm run typecheck" })),
			acting(call("d1", "task_step_update", { taskId: "inv1", stepId: "s1", status: "done" })),
			acting(call("r2", "read_file", { path: "a" })),
			acting(call("d2", "task_step_update", { taskId: "inv2", stepId: "s1", status: "done" })),
			finish("done"),
		]);
		const { tools } = fakeTools([readSpec, { name: "run_command", description: "", inputSchema: {} }]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier });
		await loop.run("two tasks", undefined, undefined, { plan: true });
		expect(loop.projection.ledger.tasks.inv2?.status).toBe("done");
		expect(checks).toBe(1);
	});

	it("a harness check that ran after the last write proves a later task's acceptance too", async () => {
		let checks = 0;
		const verifier: VerifierPort = { check: async () => (checks++, { ok: true, detail: "passed" }) };
		const PLAN = JSON.stringify({
			tasks: [
				{ id: "A", title: "Write", acceptance: { kind: "command", command: "npm run typecheck" }, dependsOn: [], steps: [{ id: "s1", text: "write it" }] },
				{ id: "B", title: "Write again", acceptance: { kind: "command", command: "npm run typecheck" }, dependsOn: ["A"], steps: [{ id: "s1", text: "write again" }] },
			],
		});
		const m = scripted([
			{ text: PLAN, toolCalls: [] },
			acting(call("w1", "write_file", { path: "a.txt", content: "x" })),
			acting(call("d1", "task_step_update", { taskId: "inv1", stepId: "s1", status: "done" })),
			acting(call("w2", "write_file", { path: "a.txt", content: "y" })),
			acting(call("d2", "task_step_update", { taskId: "inv2", stepId: "s1", status: "done" })),
			finish("done"),
			finish('{"steps":[{"task":"inv2","step":"s1","done":true,"reason":"written"}]}'),
		]);
		const { tools } = fakeTools([{ name: "write_file", description: "", inputSchema: {} }]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier });
		await loop.run("write twice", undefined, undefined, { plan: true });
		expect(checks).toBe(1);
		expect(loop.projection.ledger.tasks.inv2?.status).toBe("done");
	});


	it("a search_files pattern hits a filename-glob signal — brace globs included", async () => {
		const SEARCH_PLAN = JSON.stringify({
			tasks: [
				{
					id: "inv1",
					title: "Find manifests",
					acceptance: { kind: "none" },
					steps: [{ id: "s1", text: "locate build manifests", signal: { tool: "search_files", path: "**/{package.json,Cargo.toml}" } }],
				},
			],
		});
		const m = scripted([
			{ text: SEARCH_PLAN, toolCalls: [] },
			acting(call("s", "search_files", { pattern: "package\\.json|Cargo\\.toml" })),
			finish(),
		]);
		const log = new MemoryEventLog(() => 1);
		const { tools } = fakeTools([{ name: "search_files", description: "", inputSchema: {}, parallel: true }]);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass });
		const outcome = await loop.run("find the build manifests", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const done = (await log.read()).find((e) => e.type === "step.updated" && e.stepId === "s1" && e.to === "done");
		expect(done?.type === "step.updated" && done.callIds).toEqual(["s"]);
	});

	it("signals on tools the run cannot call don't block close-out", async () => {
		// A planner task carries an explore_codebase signal this run doesn't
		// offer — the signal is stripped and the step resolves via acceptance.
		const PLAN = JSON.stringify({
			tasks: [
				{
					id: "inv1",
					title: "Survey",
					acceptance: { kind: "none" },
					steps: [{ id: "s1", text: "explore src", signal: { tool: "explore_codebase", path: "src/**" } }],
				},
			],
		});
		const m = scripted([{ text: PLAN, toolCalls: [] }, acting(call("x", "read_file", { path: "src/a.ts" })), finish("done")]);
		const { tools } = fakeTools([readSpec]); // no explore_codebase offered
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r2", log, model: m.model, tools, verifier: pass });
		const outcome = await loop.run("survey the code", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		expect(loop.projection.ledger.tasks.inv1?.status).toBe("done");
	});

	it("a saved-plan answer short-circuits the board — no adoption, no new tasks", async () => {
		const log = new MemoryEventLog(() => 1);
		await log.append({ type: "task.created", runId: "r1", task: { id: "t1", title: "old plan", acceptance: { kind: "none" }, dependsOn: [], status: "pending", steps: [{ id: "s1", text: "x", status: "pending", callIds: [] }], evidence: [] } });
		const m = scripted([{ text: '{"reuse_plan":"codebase-explanation"}', toolCalls: [] }, acting(call("p", "read_plan", { slug: "codebase-explanation" })), finish("here is the existing answer")]);
		const planSpec: ToolSpec = { name: "list_plans", description: "", inputSchema: {} };
		const { tools } = fakeTools([readSpec, planSpec], "codebase-explanation");
		const loop = new HarnessLoop({ runId: "r2", log, model: m.model, tools, verifier: pass });
		await loop.recover();
		const outcome = await loop.run("explain the codebase again", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		// Saved-plan slugs were offered to the planner.
		expect(m.requests[0]?.messages[0]?.kind === "user" && m.requests[0].messages[0].text).toContain("codebase-explanation");
		expect(events.some((e) => e.type === "task.adopted")).toBe(false);
		expect(events.some((e) => e.type === "steer.note" && e.text.includes("codebase-explanation"))).toBe(true);
		// t1 stays r1's — the run answered from the artifact.
		expect(loop.projection.ledger.tasks.t1?.runId).toBe("r1");
	});

	it("boardOf surfaces the adopting task's origin run", async () => {
		const { boardOf } = await import("../../src/harness/core/runner");
		const log = new MemoryEventLog(() => 1);
		await log.append({ type: "task.created", runId: "r1", task: { id: "t1", title: "x", acceptance: { kind: "none" }, dependsOn: [], status: "pending", steps: [], evidence: [] } });
		await log.append({ type: "task.adopted", id: "t1", runId: "r2" });
		const { project } = await import("../../src/harness/core/projections");
		const board = boardOf(project(await log.read()), "r2");
		expect(board[0]?.from).toBe("r1");
	});

	it("coerces command acceptance to none in read-only runs", async () => {
		// Read-only close-out is evidence-based now: s1 auto-closes on the read_file
		// signal hit, but signal-free s2 must be closed by the model citing real
		// evidence — the harness refuses a stop that would otherwise force-close it.
		const m = scripted([
			{ text: PLAN_JSON, toolCalls: [] },
			acting(call("r", "read_file", { path: "a.ts" })),
			finish("done"),
			acting(call("u1", "task_step_update", { taskId: "inv1", stepId: "s2", status: "done", callIds: ["r"] })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const { tools } = fakeTools([readSpec]);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: false });
		const outcome = await loop.run("explain a.ts", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		const created = events.find((e) => e.type === "task.created");
		expect(created?.type === "task.created" && created.task.acceptance).toEqual({ kind: "none" });
		// the first finish was refused because s2 was still open — no silent close
		expect(events.some((e) => e.type === "stop.refused")).toBe(true);
		expect(events.some((e) => e.type === "task.updated" && e.id === "inv1" && e.to === "done")).toBe(true);
	});

	it("pauses when acceptance never passes instead of cascading blocked tasks into completion", async () => {
		const DEP_PLAN = JSON.stringify({
			tasks: [
				{ id: "inv1", title: "Write a doc", acceptance: { kind: "command", command: "test -s DOC.md" }, steps: [{ id: "s1", text: "write the doc" }] },
				{ id: "inv2", title: "Review it", acceptance: { kind: "none" }, dependsOn: ["inv1"], steps: [{ id: "s1", text: "check the doc" }] },
			],
		});
		const fail: VerifierPort = { check: async () => ({ ok: false, detail: "file missing" }) };
		const m = scripted([{ text: DEP_PLAN, toolCalls: [] }, finish("can't write"), finish('{"steps":[]}'), finish("still blocked"), finish("still blocked"), finish("still blocked")]);
		const log = new MemoryEventLog(() => 1);
		const { tools } = fakeTools([readSpec]);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: fail, writable: true });
		const outcome = await loop.run("write and review", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("paused");
		const events = await log.read();
		expect(events.some((e) => e.type === "run.status" && (e as { status?: string }).status === "completed")).toBe(false);
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "finish.open-paused")).toBe(true);
		expect(loop.projection.ledger.tasks.inv1?.status).not.toBe("blocked");
		expect(loop.projection.ledger.tasks.inv2?.status).not.toBe("blocked");
	});

	it("task_replace strips dead dependency edges into step-less container tasks and warns on backward edges", async () => {
		const planJson = JSON.stringify({ tasks: [{ id: "t0", title: "seed", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "read the seed", signal: { tool: "read_file", path: "seed.txt" } }] }] });
		const replacement = [
			{ id: "prep", title: "Prepare", acceptance: { kind: "none" }, dependsOn: ["check"], steps: [{ id: "s1", text: "Edit the setup file", signal: { tool: "edit_file", path: "setup.java" } }] },
			{ id: "work", title: "Implement", acceptance: { kind: "none" }, dependsOn: ["reqs"], steps: [{ id: "s1", text: "Edit the reader", signal: { tool: "edit_file", path: "reader.java" } }] },
			{ id: "reqs", title: "Requirements", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Rows stream without materializing the workbook" },
				{ id: "s2", text: "Formula cells resolve from cached values" },
			] },
			{ id: "check", title: "Verify", acceptance: { kind: "none" }, dependsOn: ["work"], steps: [{ id: "s1", text: "Run mvn test" }] },
		];
		const m = scripted([
			{ text: planJson, toolCalls: [] },
			acting(call("seed-read", "read_file", { path: "seed.txt" })),
			acting(call("extra-read", "read_file", { path: "notes.md" })),
			acting(call("replace", "task_replace", { tasks: replacement })),
			acting(call("edit-work", "edit_file", { path: "reader.java", edits: [{ old_text: "a", new_text: "b" }] })),
			acting(call("verify", "run_command", { command: "mvn test" })),
			acting(call("edit-prep", "edit_file", { path: "setup.java", edits: [{ old_text: "a", new_text: "b" }] })),
			// The edit after the check reopens it (its pass predates setup.java's change); rerunning closes it again.
			acting(call("verify-2", "run_command", { command: "mvn test" })),
			// The step-less container's prose steps cascade-close on distinct
			// post-replace investigation evidence.
			acting(call("req-read-1", "read_file", { path: "a.txt" })),
			acting(call("req-read-2", "read_file", { path: "b.txt" })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const specs: ToolSpec[] = ["read_file", "edit_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} }));
		const { tools } = fakeTools(specs);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		const outcome = await loop.run("stream the reader", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		const replaceFinished = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "replace") as { ok?: boolean; output?: string };
		expect(replaceFinished.ok).toBe(true);
		expect(replaceFinished.output).toContain("Normalized 1 dependency edge");
		expect(replaceFinished.output).toContain("listed later");
		const ledger = loop.projection.ledger;
		expect(ledger.tasks.work?.dependsOn ?? []).not.toContain("reqs");
		// prep→check pointed forward in submission order — topo sort kept the
		// edge but the result warns the model its listing contradicted its deps.
		expect(ledger.tasks.prep?.dependsOn).toEqual(["check"]);
		expect(ledger.tasks.check?.dependsOn).toEqual(["work"]);
		expect(m.left()).toBe(0);
	});

	it("a read_files batch satisfies a read_file signal", async () => {
		const m = scripted([
			{ text: PLAN_JSON, toolCalls: [] },
			acting(call("rb", "read_files", { files: [{ path: "a.ts" }, { path: "b.ts" }] })),
			finish(),
			finish('{"steps":[{"task":"inv1","step":"s2","done":true,"reason":"reviewed"}]}'),
		]);
		const log = new MemoryEventLog(() => 1);
		const base = fakeTools([{ name: "read_file", description: "", inputSchema: {}, parallel: true }]);
		const { withBatchReads } = await import("../../src/harness/tools/batchReads");
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools: withBatchReads(base.tools), verifier: pass });
		const outcome = await loop.run("read both", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const s1 = (await log.read()).find((e) => e.type === "step.updated" && e.stepId === "s1" && e.to === "done");
		expect(s1?.type === "step.updated" && s1.callIds).toEqual(["rb"]);
	});
});

describe("usage accounting", () => {
	it("counts tool-reported usage (subagent spend) against the session counters", async () => {
		const m = scripted([acting(call("e", "noop", {})), finish()]);
		const log = new MemoryEventLog(() => 1);
		const tools: ToolPort = {
			specs: () => [noopSpec],
			execute: async () => ({ ok: true, output: "summary", usage: { inputTokens: 500, outputTokens: 50, cachedTokens: 0 } }),
		};
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools });
		await loop.run("go");
		// Two model calls at 100 input tokens each + 500 from the tool's nested spend.
		expect(loop.projection.counters.inputTokens).toBe(700);
	});
});

describe("boardOf attribution", () => {
	it("emits step callIds so the UI can nest calls under steps", async () => {
		const { boardOf } = await import("../../src/harness/core/runner");
		const { project } = await import("../../src/harness/core/projections");
		const log = new MemoryEventLog(() => 1);
		await log.append({
			type: "task.created",
			runId: "r1",
			task: {
				id: "inv1",
				title: "plan",
				acceptance: { kind: "none" },
				dependsOn: [],
				status: "pending",
				steps: [
					{ id: "s1", text: "explore", status: "pending", callIds: [] },
					{ id: "s2", text: "implement", status: "pending", callIds: [] },
				],
				evidence: [],
			},
		});
		await log.append({ type: "task.updated", runId: "r1", id: "inv1", to: "in_progress" });
		await log.append({ type: "tool.finished", runId: "r1", callId: "c1", name: "read_file", ok: true, output: "ok" });
		await log.append({ type: "tool.finished", runId: "r1", callId: "c2", name: "read_file", ok: true, output: "ok" });
		await log.append({ type: "step.updated", runId: "r1", taskId: "inv1", stepId: "s1", to: "in_progress", callIds: [] });
		await log.append({ type: "step.updated", runId: "r1", taskId: "inv1", stepId: "s1", to: "done", callIds: ["c1", "c2"] });
		await log.append({ type: "step.updated", runId: "r1", taskId: "inv1", stepId: "s2", to: "in_progress", callIds: [] });
		const board = boardOf(project(await log.read()), "r1");
		expect(board[0]?.steps[0]).toMatchObject({ id: "s1", callIds: ["c1", "c2"] });
		expect(board[0]?.steps[1]).toMatchObject({ id: "s2", callIds: [] });
	});

	it("a replacement that collides with a sketch id takes a task id, not another inv id (v9-r2)", async () => {
		const firstTasks = [{ id: "inv1", title: "Sketch", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Read it" }] }];
		const replacementTasks = [{ id: "inv1", title: "Real plan", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Write b", signal: { tool: "write_file", path: "b.java" } }] }];
		const m = scripted([
			acting(call("replace1", "task_replace", { tasks: firstTasks })),
			acting(call("replace2", "task_replace", { tasks: replacementTasks })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const specs: ToolSpec[] = ["write_file"].map((name) => ({ name, description: "", inputSchema: {} }));
		const { tools } = fakeTools(specs);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		await loop.run("implement things", undefined, undefined, {});
		const events = await log.read();
		const replace2 = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "replace2")!;
		const out = String((replace2 as { output?: string }).output);
		const minted = /inv1→(\S+?)[.,\s]/.exec(out)?.[1];
		expect(minted).toBeTruthy();
		expect(minted).toMatch(/^t\d+$/);
	});

	it("remaps colliding replacement ids instead of refusing — harness owns the id space", async () => {
		// v9 eval deadlock: the model replanned with ids that done/stale history already
		// owned ("r1" reused 7+ times) and every attempt was refused. Model ids are
		// payload-local aliases; collisions mint fresh harness ids and the mapping is
		// returned so the model can correct its references.
		const firstTasks = [{ id: "r1", title: "First plan task", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Write a file", signal: { tool: "write_file", path: "a.java" } }] }];
		const replacementTasks = [
			{ id: "r1", title: "Replacement root", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Write b", signal: { tool: "write_file", path: "b.java" } }] },
			{ id: "r2", title: "Replacement dependent", acceptance: { kind: "none" }, dependsOn: ["r1"], steps: [{ id: "s1", text: "Write c", signal: { tool: "write_file", path: "c.java" } }] },
		];
		const m = scripted([
			acting(call("replace1", "task_replace", { tasks: firstTasks })),
			acting(call("replace2", "task_replace", { tasks: replacementTasks })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const specs: ToolSpec[] = ["write_file"].map((name) => ({ name, description: "", inputSchema: {} }));
		const { tools } = fakeTools(specs);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		await loop.run("implement things", undefined, undefined, {});
		const events = await log.read();
		const replace2 = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "replace2")!;
		// The colliding alias r1 must not refuse — it mints a fresh id and says so.
		expect((replace2 as { ok?: boolean }).ok).toBe(true);
		expect(String((replace2 as { output?: string }).output)).toContain("r1→");
		// Both replacement tasks exist, the remapped one under its minted id.
		const created = events.filter((e) => e.type === "task.created").map((e) => (e as { task?: { id: string } }).task!.id);
		expect(created.filter((id) => id === "r1")).toHaveLength(1); // only the first plan's
		const remapped = created.find((id) => /^r1\d+$/.test(id) && id !== "r1") ?? created.find((id) => id !== "r1" && id !== "r2");
		expect(remapped).toBeTruthy();
		// dependsOn followed the remap: the dependent points at the minted id, not the alias.
		const dependent = (loop.projection.ledger.tasks as Record<string, { dependsOn?: string[]; planId?: string } | undefined>)["r2"];
		expect(dependent?.dependsOn).toEqual([remapped]);
	});

	it("closes a write step when the signal directory was wrong but the artifact identity matches", async () => {
		const planJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Create streaming reader", acceptance: { kind: "command", command: "npm test" }, steps: [{ id: "s1", text: "Create StreamingExcelReader.java skeleton", signal: { tool: "write_file", path: "wrong/dir/StreamingExcelReader.java" } }] }],
		});
		const m = scripted([
			{ text: planJson, toolCalls: [] },
			acting(call("w1", "write_file", { path: "src/main/java/com/threadestimator/StreamingExcelReader.java", content: "class" })),
			finish("done"),
		]);
		const { tools } = fakeTools([{ name: "write_file", description: "", inputSchema: {} }]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		const outcome = await loop.run("implement streaming", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		expect(loop.projection.ledger.tasks.inv1?.steps[0]).toMatchObject({ status: "done", callIds: ["w1"] });
	});

	it("a green acceptance does not close a write-signaled step whose file was never written, even when an unrelated write happened", async () => {
		const planJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Add reader tests", acceptance: { kind: "command", command: "npm test" }, steps: [{ id: "s1", text: "Add ExcelReaderTest.java coverage", signal: { tool: "write_file", path: "src/test/java/com/threadestimator/ExcelReaderTest.java" } }] }],
		});
		const m = scripted([
			{ text: planJson, toolCalls: [] },
			acting(call("w1", "write_file", { path: "src/main/java/com/threadestimator/ExcelReader.java", content: "impl" })),
			finish("done"), finish("done"), finish("done"), finish("done"),
		]);
		const { tools } = fakeTools([{ name: "write_file", description: "", inputSchema: {} }]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		const outcome = await loop.run("add tests", undefined, undefined, { plan: true });
		// A passing check is proof only for the steps whose own signal is that command. The write-signaled step
		// names a file this run never wrote, so the green check does not close it and the run does not complete on it.
		expect(outcome.status).not.toBe("completed");
		expect(loop.projection.ledger.tasks.inv1?.steps.find((s) => s.id === "s1")?.status).not.toBe("done");
	});

	it("reopens done tasks when post-verification writes regress acceptance at finish", async () => {
		const planJson = JSON.stringify({
			tasks: [
				{ id: "t1", title: "Implement feature", acceptance: { kind: "command", command: "check-one" }, steps: [{ id: "s1", text: "Write one", signal: { tool: "write_file", path: "one.java" } }] },
			],
		});
		const m = scripted([
			{ text: planJson, toolCalls: [] },
			acting(call("w1", "write_file", { path: "one.java", content: "v1" })),
			// The mid-run task_update makes the first verdict genuinely land here.
			// The next write is then a mutation after verification — the nano shape.
			acting(call("close1", "task_update", { id: "inv1", status: "done" })),
			acting(call("w2", "write_file", { path: "two.java", content: "v2" })),
			finish("all done"),
			finish("repaired"),
		]);
		const log = new MemoryEventLog(() => 1);
		const specs: ToolSpec[] = ["write_file"].map((name) => ({ name, description: "", inputSchema: {} }));
		const { tools } = fakeTools(specs);
		const counts: Record<string, number> = {};
		const verifier = {
			check: async (task: { acceptance: { kind: string; command?: string } }) => {
				const cmd = task.acceptance.command ?? "";
				counts[cmd] = (counts[cmd] ?? 0) + 1;
				if (cmd === "check-one" && counts[cmd] === 2) return { ok: false, detail: "failed: check-one\nregression" };
				return { ok: true, detail: `passed: ${cmd}` };
			},
		};
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: verifier as never, writable: true });
		const outcome = await loop.run("implement features", undefined, undefined, { plan: true });
		const events = await log.read();
		expect(counts["check-one"] ?? 0).toBe(3);
		const notes = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "finish.acceptance-regressed");
		expect(notes).toHaveLength(1);
		const reopen = events.find((e) => e.type === "task.updated" && (e as { id?: string }).id === "inv1" && (e as { to?: string }).to === "in_progress" && !!(e as { reason?: string }).reason?.includes("acceptance regressed"));
		expect(reopen).toBeDefined();
		expect(outcome.status).toBe("completed");
		expect(loop.projection.ledger.tasks.inv1?.status).toBe("done");
	});

});

describe("step-signal normalization (reads never close implementation)", () => {
	const sketchJson = JSON.stringify({
		tasks: [{ id: "inv1", title: "Survey", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Read the reader implementation", signal: { tool: "read_file" } }] }],
	});
	// The inv2 shape from the solar streaming eval: implementation steps planned
	// with read_file signals auto-closed the board at zero writes.
	const implSteps = [
		{ id: "s1", text: "Implement streaming/event-based (XSSF SAX) read path", signal: { tool: "read_file" } },
		{ id: "s2", text: "Read cached formula results preserving numeric and string behavior", signal: { tool: "read_file" } },
		{ id: "s3", text: "Preserve existing output format and public read API", signal: { tool: "read_file" } },
		{ id: "s4", text: "Add/update tests covering multi-row input", signal: { tool: "read_file" } },
		{ id: "s5", text: "Run mvn compile and mvn test" },
	];
	const specs: ToolSpec[] = ["read_file", "write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} }));

	it("task_replace normalizes read-shaped implementation signals; only writes + the verify command close steps", async () => {
		const m = scripted([
			{ text: sketchJson, toolCalls: [] },
			acting(call("survey", "read_file", { path: "ExcelReader.java" })),
			acting(call("replace", "task_replace", { tasks: [{ id: "t1", title: "Rework read path for streaming xlsx", acceptance: { kind: "none" }, steps: implSteps }] })),
			// A read after the replace must NOT close the implementation steps.
			acting(call("probe-read", "read_file", { path: "ExcelReader.java" })),
			acting(call("w1", "write_file", { path: "a.java", content: "x" })),
			acting(call("w2", "write_file", { path: "b.java", content: "x" })),
			acting(call("w3", "write_file", { path: "c.java", content: "x" })),
			acting(call("w4", "write_file", { path: "ReaderTest.java", content: "x" })),
			acting(call("verify", "run_command", { command: "mvn -q test" })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const { tools } = fakeTools(specs);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		const outcome = await loop.run("stream the xlsx read path", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		const replaceFinished = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "replace") as { ok?: boolean; output?: string };
		expect(replaceFinished.ok).toBe(true);
		expect(replaceFinished.output).toContain("Normalized 5 step signal(s)");
		const steps = loop.projection.ledger.tasks.t1?.steps ?? [];
		expect(steps.slice(0, 4).map((s) => s.signal?.tool)).toEqual(["write_file", "write_file", "write_file", "write_file"]);
		expect(steps[4]?.signal).toEqual({ tool: "run_command", path: "mvn test" });
		expect(steps.every((s) => s.status === "done")).toBe(true);
		// A production write cannot prove test creation or preserved output.
		expect(steps.map((s) => s.callIds[0])).toEqual(["w1", "w2", "verify", "w4", "verify"]);
		expect(m.left()).toBe(0);
	});

	it("planner-emitted read signals on implementation steps are normalized before the board exists", async () => {
		const implPlan = JSON.stringify({
			tasks: [{ id: "inv1", title: "Rework read path for streaming xlsx", acceptance: { kind: "none" }, steps: implSteps }],
		});
		const m = scripted([
			{ text: implPlan, toolCalls: [] },
			acting(call("w1", "write_file", { path: "a.java", content: "x" })),
			acting(call("w2", "write_file", { path: "b.java", content: "x" })),
			acting(call("w3", "write_file", { path: "c.java", content: "x" })),
			acting(call("w4", "write_file", { path: "ReaderTest.java", content: "x" })),
			acting(call("verify", "run_command", { command: "mvn test" })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const { tools } = fakeTools(specs);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		const outcome = await loop.run("stream the xlsx read path", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "plan.signal-normalized")).toHaveLength(1);
		const steps = loop.projection.ledger.tasks.inv1?.steps ?? [];
		expect(steps.slice(0, 4).every((s) => s.signal?.tool === "write_file")).toBe(true);
		expect(steps[4]?.signal?.tool).toBe("run_command");
		expect(m.left()).toBe(0);
	});

	it("read-only runs keep the planner's signals untouched", async () => {
		const implPlan = JSON.stringify({
			tasks: [{ id: "inv1", title: "Investigate", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Read the reader implementation", signal: { tool: "read_file" } }] }],
		});
		const m = scripted([{ text: implPlan, toolCalls: [] }, acting(call("r", "read_file", { path: "a.java" })), finish("done")]);
		const log = new MemoryEventLog(() => 1);
		const { tools } = fakeTools([readSpec]);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass });
		const outcome = await loop.run("survey the reader", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "plan.signal-normalized")).toHaveLength(0);
		expect(loop.projection.ledger.tasks.inv1?.steps[0]?.signal?.tool).toBe("read_file");
	});
});

describe("step reopen after verification failure", () => {
	const sketchJson = JSON.stringify({
		tasks: [{ id: "inv1", title: "Survey", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Read the reader implementation", signal: { tool: "read_file" } }] }],
	});
	const implTask = [{ id: "t1", title: "Implement streaming", acceptance: { kind: "none" }, steps: [
		{ id: "s1", text: "Implement the streaming reader", signal: { tool: "write_file", path: "a.java" } },
		{ id: "s2", text: "Run mvn test" },
	] }];
	const specs: ToolSpec[] = ["read_file", "write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} }));

	it("done → in_progress is legal when a later verification failed, and a legal reopen does not churn", async () => {
		const failTools: ToolPort = {
			specs: () => specs,
			execute: async (name, _input) =>
				name === "run_command" ? { ok: false, output: "exit 1\nerror: cannot find symbol" } : { ok: true, output: "ok" },
		};
		const m = scripted([
			{ text: sketchJson, toolCalls: [] },
			acting(call("survey", "read_file", { path: "x.java" })),
			acting(call("replace", "task_replace", { tasks: implTask })),
			acting(call("w1", "write_file", { path: "a.java", content: "x" })),
			// Verification fails after s1 closed — reopen must be legal.
			acting(call("v1", "run_command", { command: "mvn test" })),
			acting(call("reopen", "task_step_update", { taskId: "t1", stepId: "s1", status: "in_progress" })),
			// More board-only turns after the reopen — a legal reopen reset the streak,
			// so three still-succeeding churn turns only reach the note threshold.
			acting(call("u1", "task_step_update", { taskId: "t1", stepId: "s1", status: "pending" })),
			acting(call("u2", "task_step_update", { taskId: "t1", stepId: "s1", status: "in_progress" })),
			acting(call("w2", "write_file", { path: "a.java", content: "y" })),
			acting(call("v2", "run_command", { command: "mvn test" })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools: failTools, verifier: pass, writable: true });
		const outcome = await loop.run("stream it", undefined, undefined, { plan: true });
		const events = await log.read();
		const reopenFinished = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "reopen") as { ok?: boolean; output?: string };
		expect(reopenFinished.ok).toBe(true);
		expect(reopenFinished.output).toContain("reopened");
		const reopenEvent = events.find((e) => e.type === "step.updated" && (e as { reason?: string }).reason?.startsWith("reopened:"));
		expect(reopenEvent).toBeTruthy();
		expect(outcome.status).not.toBe("paused");
	});

	it("reopen without a later failing verification is refused", async () => {
		const m = scripted([
			{ text: sketchJson, toolCalls: [] },
			acting(call("survey", "read_file", { path: "x.java" })),
			acting(call("replace", "task_replace", { tasks: implTask })),
			acting(call("w1", "write_file", { path: "a.java", content: "x" })),
			acting(call("reopen", "task_step_update", { taskId: "t1", stepId: "s1", status: "in_progress" })),
			acting(call("v1", "run_command", { command: "mvn test" })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const { tools } = fakeTools(specs);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		await loop.run("stream it", undefined, undefined, { plan: true });
		const events = await log.read();
		const reopenFinished = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "reopen") as { ok?: boolean; output?: string };
		expect(reopenFinished.ok).toBe(false);
		expect(reopenFinished.output).toContain("no verification has failed since it closed");
	});

	it("three refused board-only calls do not trigger board.churn", async () => {
		// task_step_update to an impossible transition is refused — the board never
		// changes, so the streak must not grow.
		const m = scripted([
			{ text: sketchJson, toolCalls: [] },
			acting(call("survey", "read_file", { path: "x.java" })),
			acting(call("replace", "task_replace", { tasks: implTask })),
			acting(call("w1", "write_file", { path: "a.java", content: "x" })),
			acting(call("bad1", "task_step_update", { taskId: "t1", stepId: "s1", status: "in_progress" })),
			acting(call("bad2", "task_step_update", { taskId: "t1", stepId: "s1", status: "in_progress" })),
			acting(call("bad3", "task_step_update", { taskId: "t1", stepId: "s1", status: "in_progress" })),
			acting(call("w2", "write_file", { path: "a.java", content: "y" })),
			acting(call("v1", "run_command", { command: "mvn test" })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const { tools } = fakeTools(specs);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		const outcome = await loop.run("stream it", undefined, undefined, { plan: true });
		const events = await log.read();
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "board.churn")).toHaveLength(0);
		expect(outcome.status).not.toBe("paused");
	});
});

describe("step-less replacement boards (run 7a84ceaf regression)", () => {
	const specs: ToolSpec[] = ["search_files", "write_file", "read_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} }));
	const signaledPlan = [{
		id: "t1", title: "Investigate the reader", acceptance: { kind: "none" },
		steps: [{ id: "s1", text: "Search for the reader", signal: { tool: "search_files" } }],
	}];
	const steplessPlan = [
		{ id: "s1", title: "Rewrite ExcelReader with streaming API", acceptance: { kind: "command", command: "mvn test" }, steps: [] },
		{ id: "s2", title: "Add formula tests", acceptance: { kind: "command", command: "mvn test" }, steps: [] },
	];

	it("task_replace synthesizes a step from the title for step-less tasks in a writable run", async () => {
		const m = scripted([
			acting(call("r1", "task_replace", { tasks: steplessPlan })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const { tools } = fakeTools(specs);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		await loop.run("stream the reader");
		const events = await log.read();
		const created = events.filter((e) => e.type === "task.created") as Array<{ task: { id: string; steps: Array<{ text: string }> } }>;
		const impl = created.find((e) => e.task.id !== "x1" && e.task.steps.length > 0);
		expect(impl).toBeDefined();
		// Every created plan task carries exactly the synthesized title step.
		const planTasks = created.filter((e) => !e.task.id.startsWith("x"));
		for (const t of planTasks) expect(t.task.steps).toHaveLength(1);
	});

	it("no divergence episodes open when the active plan is signal-less, even with a done signaled plan in history", async () => {
		const m = scripted([
			acting(call("r1", "task_replace", { tasks: signaledPlan })),
			acting(call("search", "search_files", { pattern: "excel" })),
			acting(call("r2", "task_replace", { tasks: steplessPlan })),
			// Off-plan write to a file no step names: under pre-fix activation the
			// done p1 signals kept tracking armed and every write diverged.
			acting(call("w1", "write_file", { path: "src/main/java/com/threadestimator/StreamingXlsxReader.java", content: "x" })),
			acting(call("w2", "write_file", { path: "src/main/java/com/threadestimator/StreamingXlsxReader.java", content: "y" })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const { tools } = fakeTools(specs);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		await loop.run("stream the reader");
		const events = await log.read();
		const episodes = events.filter((e) => e.type === "task.created" && (e as { task?: { origin?: string } }).task?.origin === "divergence");
		expect(episodes).toHaveLength(0);
	});

	it("divergence episodes still open when the ACTIVE plan carries signals and the write serves none", async () => {
		const activeSignaled = [
			{ id: "t1", title: "Implement streaming", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Edit the reader", signal: { tool: "edit_file", path: "src/main/java/com/threadestimator/ExcelReader.java" } }] },
		];
		const m = scripted([
			acting(call("r1", "task_replace", { tasks: activeSignaled })),
			acting(call("w1", "write_file", { path: "totally/unrelated/Orphan.java", content: "x" })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const { tools } = fakeTools(specs);
		const loop = new HarnessLoop({ runId: "r", log, model: m.model, tools, verifier: pass, writable: true });
		await loop.run("stream the reader");
		const events = await log.read();
		const episodes = events.filter((e) => e.type === "task.created" && (e as { task?: { origin?: string } }).task?.origin === "divergence");
		expect(episodes.length).toBeGreaterThan(0);
	});
});
