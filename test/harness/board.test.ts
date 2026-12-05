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
		const m = scripted([{ text: PLAN_JSON, toolCalls: [] }, acting(call("r", "read_file", { path: "a.ts" })), finish("done")]);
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
		const m = scripted([{ text: DEP_PLAN, toolCalls: [] }, finish("can't write"), finish("still blocked"), finish("still blocked"), finish("still blocked")]);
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

	it("a read_files batch satisfies a read_file signal", async () => {
		const m = scripted([
			{ text: PLAN_JSON, toolCalls: [] },
			acting(call("rb", "read_files", { files: [{ path: "a.ts" }, { path: "b.ts" }] })),
			finish(),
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

	it("does not infer an unrelated write as step evidence, and repeated finishes pause instead of completing blocked work", async () => {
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
		expect(outcome.status).toBe("paused");
		expect(loop.projection.ledger.tasks.inv1?.status).not.toBe("blocked");
		expect(loop.projection.ledger.tasks.inv1?.steps[0]?.status).not.toBe("done");
		const events = await log.read();
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "finish.evidence-unmatched")).toBe(true);
		expect(events.some((e) => e.type === "run.status" && (e as { status?: string }).status === "completed")).toBe(false);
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
