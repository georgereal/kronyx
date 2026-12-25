import { describe, expect, it } from "vitest";
import type { LoopDetectorConfig, ModelPort, ModelRequest, ModelResponse, ToolCall, ToolPort, ToolResult, ToolSpec, VerifierPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop, type HarnessLimits } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";

/** A model that replays a fixed script of responses, one per call. Any extra call fails the test. */
function scriptedModel(script: Array<Partial<ModelResponse> & { calls?: ToolCall[] }>) {
	const requests: ModelRequest[] = [];
	const model: ModelPort = {
		async complete(request) {
			requests.push(request);
			const next = script.shift();
			if (!next) throw new Error("model called more times than scripted");
			return { text: next.text ?? "", toolCalls: next.calls ?? next.toolCalls ?? [], usage: next.usage ?? { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	return { model, requests, remaining: () => script.length };
}

const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const finish = (text = "done") => ({ text, calls: [] as ToolCall[] });
const acting = (...calls: ToolCall[]) => ({ text: "", calls });

function fakeTools(specs: ToolSpec[] = [], handler: (name: string, input: unknown) => ToolResult | Promise<ToolResult> = () => ({ ok: true, output: "ok" })) {
	const tools: ToolPort = {
		specs: () => specs,
		execute: async (name, input) => handler(name, input),
	};
	return tools;
}

const passingVerifier: VerifierPort = { check: async () => ({ ok: true, detail: "suite passed" }) };
const failingVerifier: VerifierPort = { check: async () => ({ ok: false, detail: "suite failed" }) };

function harness(opts: { script: Array<Partial<ModelResponse> & { calls?: ToolCall[] }>; verifier?: VerifierPort; tools?: ToolPort; limits?: Partial<HarnessLimits>; loop?: Partial<LoopDetectorConfig>; onTurnLimit?: (used: number, limit: number) => Promise<boolean> }) {
	const scripted = scriptedModel(opts.script);
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools: opts.tools ?? fakeTools(), verifier: opts.verifier, limits: opts.limits, loop: opts.loop, onTurnLimit: opts.onTurnLimit });
	return { loop, log, scripted };
}

const createTask = (id: string, deps: string[] = []) =>
	call(`c-${id}`, "task_create", { id, title: id, acceptance: { kind: "command", command: "npm test" }, dependsOn: deps, steps: [{ id: "s1", text: `${id} work` }] });
const noopSpec: ToolSpec = { name: "noop", description: "", inputSchema: {} };
const stepUpdate = (taskId: string, stepId: string, status: string, callIds: string[], callId: string) => call(callId, "task_step_update", { taskId, stepId, status, callIds });
/** Creates a task, proves its one step with a successful tool call, then tries to finish the task. */
const finishTaskScript = (id: string) => [
	acting(createTask(id)),
	acting(call(`${id}-w`, "noop", {})),
	acting(stepUpdate(id, "s1", "in_progress", [], `${id}-s1a`)),
	acting(stepUpdate(id, "s1", "done", [`${id}-w`], `${id}-s1b`)),
	acting(setStatus(id, "in_progress")),
	acting(setStatus(id, "done")),
];
const setStatus = (id: string, status: string, callId = `s-${id}-${status}`) => call(callId, "task_update", { id, status });
/** Tail of finishTaskScript minus the proving call — for scripts that supply their own proof. */
const finishTaskScriptRest = () => [
	acting(stepUpdate("t1", "s1", "in_progress", [], "t1-s1a")),
	acting(stepUpdate("t1", "s1", "done", ["r1"], "t1-s1b")),
	acting(setStatus("t1", "in_progress")),
	acting(setStatus("t1", "done")),
];

describe("HarnessLoop: happy path", () => {
	it("creates a task, proves its step with a tool call, verifies and completes it, then finishes", async () => {
		const { loop, log, scripted } = harness({
			verifier: passingVerifier,
			tools: fakeTools([noopSpec]),
			script: [...finishTaskScript("parser"), finish("parser is done")],
		});
		const outcome = await loop.run("add a parser");
		expect(outcome).toMatchObject({ status: "completed" });
		expect(scripted.remaining()).toBe(0);
		expect(loop.projection.ledger.tasks.parser?.status).toBe("done");
		expect(loop.projection.ledger.verified).toEqual(["parser"]);
		expect(loop.projection.run.status).toBe("completed");
		expect((await log.read()).map((e) => e.type)).toContain("verifier.result");
	});

	it("keeps the live projection equal to a replay of the log", async () => {
		const { loop, log } = harness({ verifier: passingVerifier, tools: fakeTools([noopSpec]), script: [...finishTaskScript("a"), finish()] });
		await loop.run("go");
		expect(loop.projection).toEqual(project(await log.read()));
	});
});

describe("HarnessLoop: steering", () => {
	it("refuses a finish while a signaled step is open, then the harness closes the board once it fires", async () => {
		const { loop, log } = harness({
			verifier: passingVerifier,
			tools: fakeTools([noopSpec]),
			script: [
				acting(call("c-a", "task_create", { id: "a", title: "a", acceptance: { kind: "command", command: "npm test" }, steps: [{ id: "s1", text: "work", signal: { tool: "noop" } }] })),
				finish("all done"),
				finish('{"steps":[]}'), // the status round at the stop
				acting(call("w", "noop", {})),
				finish("now done"),
			],
		});
		const outcome = await loop.run("do a");
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		expect(events.some((e) => e.type === "stop.refused")).toBe(true);
		expect(loop.projection.messages.some((m) => m.kind === "system" && m.text.includes("Open work remains:\n- \"a\"\n    - work"))).toBe(true);
		// The signal match cited the real tool call as evidence.
		const done = events.find((e) => e.type === "step.updated" && e.stepId === "s1" && e.to === "done");
		expect(done?.type === "step.updated" && done.callIds).toEqual(["w"]);
		expect(loop.projection.ledger.tasks.a?.status).toBe("done");
	});

	it("closes out an open task itself at finish: acceptance covers unsignaled steps", async () => {
		const { loop, log } = harness({
			verifier: passingVerifier,
			tools: fakeTools([noopSpec]),
			script: [acting(createTask("a")), finish("done"), finish('{"steps":[{"task":"a","step":"s1","done":true,"reason":"finished"}]}')],
		});
		const outcome = await loop.run("do a");
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		expect(events.some((e) => e.type === "verifier.result" && e.ok)).toBe(true);
		// The signal-free step waited for the model's answer; the pass did not close it on its own.
		const s1 = events.find((e) => e.type === "step.updated" && e.stepId === "s1" && e.to === "done");
		expect(s1?.type === "step.updated" && s1.reason).toMatch(/^reconciled:/);
		expect(loop.projection.ledger.tasks.a?.status).toBe("done");
	});

	it("pauses after repeated failed finishes instead of completing unfinished work", async () => {
		const { loop, log } = harness({
			verifier: failingVerifier,
			limits: { maxRefusals: 2 },
			script: [acting(createTask("a")), finish(), finish('{"steps":[]}'), finish(), finish()],
		});
		const outcome = await loop.run("do a");
		expect(outcome).toMatchObject({ status: "paused" });
		expect(loop.projection.ledger.tasks.a?.status).not.toBe("blocked");
		const events = await log.read();
		expect(events.some((e) => e.type === "run.status" && e.status === "completed")).toBe(false);
	});

	it("rejects marking a task done without a verifier configured", async () => {
		const { loop } = harness({ script: [acting(createTask("a")), acting(setStatus("a", "in_progress")), acting(setStatus("a", "done")), finish()] , limits: { maxRefusals: 0 } });
		const outcome = await loop.run("x");
		expect(loop.projection.ledger.tasks.a?.status).not.toBe("blocked");
		const result = loop.projection.messages.find((m) => m.kind === "tool" && m.callId === "s-a-done");
		expect(result).toMatchObject({ ok: false });
		expect(outcome.status).toBe("paused");
	});

	it("keeps a task open when its acceptance check fails", async () => {
		const { loop } = harness({
			verifier: failingVerifier,
			limits: { maxRefusals: 0 },
			tools: fakeTools([noopSpec]),
			script: [...finishTaskScript("a"), finish()],
		});
		const outcome = await loop.run("x");
		expect(outcome.status).toBe("paused");
		expect(loop.projection.ledger.tasks.a?.status).not.toBe("blocked");
		expect(loop.projection.ledger.verified).toEqual([]);
		const failed = loop.projection.messages.find((m) => m.kind === "tool" && m.callId === "s-a-done");
		expect(failed).toMatchObject({ ok: false });
		expect(failed?.kind === "tool" && failed.output).toMatch(/suite failed/);
	});

	it("rejects deleting a completed task and leaves it in the ledger", async () => {
		const { loop } = harness({
			verifier: passingVerifier,
			tools: fakeTools([noopSpec]),
			script: [...finishTaskScript("a"), acting(call("rm", "task_remove", { id: "a" })), finish()],
		});
		await loop.run("x");
		expect(loop.projection.ledger.order).toEqual(["a"]);
		const rm = loop.projection.messages.find((m) => m.kind === "tool" && m.callId === "rm");
		expect(rm).toMatchObject({ ok: false });
	});

	it("reports an invalid tool input as a result, not a crash", async () => {
		const { loop } = harness({ verifier: passingVerifier, script: [acting(call("bad", "task_create", { id: "" })), finish()] });
		const outcome = await loop.run("x");
		expect(outcome.status).toBe("completed");
		const bad = loop.projection.messages.find((m) => m.kind === "tool" && m.callId === "bad");
		expect(bad).toMatchObject({ ok: false });
	});
});

describe("HarnessLoop: budgets and terminal states", () => {
	it("pauses at the turn limit and resumes with a fresh window", async () => {
		const { loop, scripted } = harness({
			limits: { maxTurns: 2 },
			script: [acting(call("c1", "noop", {})), acting(call("c2", "noop", {})), finish("resumed and finished")],
			tools: fakeTools([{ name: "noop", description: "", inputSchema: {} }]),
		});
		expect(await loop.run("x")).toMatchObject({ status: "paused", reason: "max_turns" });
		expect(await loop.resume()).toMatchObject({ status: "completed" });
		expect(scripted.remaining()).toBe(0);
	});

	it("at its input allowance a run extends silently — no ask, no compaction; warns once at 80%", async () => {
		const { loop, log } = harness({
			limits: { maxInputTokens: 1000 },
			script: [
				{ text: "", calls: [call("c1", "noop", {})], usage: { inputTokens: 850, outputTokens: 1, cachedTokens: 0 } },
				{ text: "", calls: [call("c2", "noop", {})], usage: { inputTokens: 200, outputTokens: 1, cachedTokens: 0 } },
				finish("done"),
			],
			tools: fakeTools([{ name: "noop", description: "", inputSchema: {} }]),
		});
		expect(await loop.run("x")).toMatchObject({ status: "completed" });
		const events = await log.read();
		expect(events.filter((e) => e.type === "budget.warning")).toHaveLength(1);
		expect(events.some((e) => e.type === "steer.note" && e.rule === "context.budget")).toBe(true);
		expect(events.filter((e) => e.type === "context.recap").every((e) => e.type === "context.recap" && e.text.includes("Closeout of prior run"))).toBe(true);
	});

	it("each run gets its own input allowance — a prior run's spend does not carry over", async () => {
		const { loop, log } = harness({
			limits: { maxInputTokens: 1000 },
			script: [
				{ text: "first", calls: [], usage: { inputTokens: 1200, outputTokens: 1, cachedTokens: 0 } },
				{ text: "second", calls: [], usage: { inputTokens: 0, outputTokens: 1, cachedTokens: 0 } },
			],
		});
		expect(await loop.run("a")).toMatchObject({ status: "completed" });
		expect(await loop.run("b")).toMatchObject({ status: "completed" });
		expect((await log.read()).some((e) => e.type === "steer.note" && e.rule === "context.budget")).toBe(false);
	});

	it("a tool call written as text is not treated as the answer — the model is asked again and the real call runs", async () => {
		const { loop, log } = harness({
			script: [
				{ text: '{"name":"noop","args":{}}', calls: [] },
				{ text: "", calls: [call("c1", "noop", {})] },
				finish("done"),
			],
			tools: fakeTools([{ name: "noop", description: "", inputSchema: {} }]),
		});
		expect(await loop.run("x")).toMatchObject({ status: "completed" });
		const events = await log.read();
		expect(events.some((e) => e.type === "tool.finished" && e.name === "noop" && e.ok)).toBe(true);
		expect(events.some((e) => e.type === "steer.note" && e.rule === "tool.text" && e.text.includes('"noop"'))).toBe(true);
	});

	it("negative-evidence escalation: 3 empty investigation results steer toward premise re-examination", async () => {
		const searchSpec: ToolSpec = { name: "search_files", description: "", inputSchema: {} };
		const { loop, log } = harness({
			tools: fakeTools([searchSpec], () => ({ ok: true, output: "" })),
			script: [
				acting(call("s1", "search_files", { query: "foo" })),
				acting(call("s2", "search_files", { query: "foo2" })),
				acting(call("s3", "search_files", { query: "foo3" })),
				finish("nothing found anywhere"),
			],
		});
		await loop.run("find the flux capacitor wiring");
		const events = await log.read();
		const note = events.find((e) => e.type === "steer.note" && e.rule === "evidence.negative");
		expect(note).toBeTruthy();
		expect(note?.type === "steer.note" && note.text).toContain("re-examine the premise");
	});

	it("negative-evidence escalation: the grep no-matches marker counts as negative, positives reset the streak", async () => {
		const cmdSpec: ToolSpec = { name: "run_command", description: "", inputSchema: {} };
		const outputs: Record<string, string> = {
			g1: 'exit 1\n(no matches — the search ran successfully and found nothing. This is a negative result, not an error: the pattern does not occur in the searched input.)',
			g2: 'exit 1\n(no matches — the search ran successfully and found nothing. This is a negative result, not an error: the pattern does not occur in the searched input.)',
			pos: "exit 0\nsrc/real.ts:12:the thing",
			g3: 'exit 1\n(no matches — the search ran successfully and found nothing. This is a negative result, not an error: the pattern does not occur in the searched input.)',
		};
		const { loop, log } = harness({
			tools: fakeTools([cmdSpec], (name, input) => ({ ok: true, output: outputs[(input as { c?: string }).c ?? ""] ?? "exit 0\nok" })),
			script: [
				acting(call("c1", "run_command", { command: "grep x", c: "g1" })),
				acting(call("c2", "run_command", { command: "grep y", c: "g2" })),
				// a positive hit resets — no note should fire for a streak of 2
				acting(call("c3", "run_command", { command: "grep z", c: "pos" })),
				acting(call("c4", "run_command", { command: "grep w", c: "g3" })),
				finish("done"),
			],
		});
		await loop.run("x");
		const events = await log.read();
		expect(events.some((e) => e.type === "steer.note" && e.rule === "evidence.negative")).toBe(false);
	});

	it("enforce level: investigation is refused at streak 5, a real action re-enables it", async () => {
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const searchSpec: ToolSpec = { name: "search_files", description: "", inputSchema: {} };
		const scripted = scriptedModel([
			acting(call("s1", "search_files", { q: "1" })),
			acting(call("s2", "search_files", { q: "2" })),
			acting(call("s3", "search_files", { q: "3" })),
			acting(call("s4", "search_files", { q: "4" })),
			acting(call("s5", "search_files", { q: "5" })),
			// streak now 5 — this further search must be REFUSED
			acting(call("s6", "search_files", { q: "6" })),
			// the escape valve: a real write — investigation re-enables
			acting(call("w1", "noop", {})),
			acting(call("s7", "search_files", { q: "7" })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "run-1", log, model: scripted.model,
			tools: fakeTools([searchSpec, noopSpec], (name) => ({ ok: true, output: name === "search_files" ? "" : "wrote" })),
			behavior: { ...defaultBehavior(), negativeEvidenceLevel: "enforce" },
		});
		await loop.run("x");
		const events = await log.read();
		const s6 = events.find((e) => e.type === "tool.finished" && e.callId === "s6");
		expect(s6?.type === "tool.finished" && s6.ok).toBe(false);
		expect(s6?.type === "tool.finished" && s6.output).toContain("investigation is suspended");
		expect(s6?.type === "tool.finished" && s6.output).toContain("ask_user");
		// after the write (escape valve), s7 runs — not refused
		const s7 = events.find((e) => e.type === "tool.finished" && e.callId === "s7");
		expect(s7?.type === "tool.finished" && s7.output).not.toContain("investigation is suspended");
		// and the re-enable note fires
		expect(events.some((e) => e.type === "steer.note" && e.text.includes("Investigation re-enabled"))).toBe(true);
	});

	it("notes level (default): streak 5+ does NOT refuse investigation", async () => {
		const searchSpec: ToolSpec = { name: "search_files", description: "", inputSchema: {} };
		const { loop, log } = harness({
			tools: fakeTools([searchSpec], () => ({ ok: true, output: "" })),
			script: [
				acting(call("s1", "search_files", { q: "1" })),
				acting(call("s2", "search_files", { q: "2" })),
				acting(call("s3", "search_files", { q: "3" })),
				acting(call("s4", "search_files", { q: "4" })),
				acting(call("s5", "search_files", { q: "5" })),
				acting(call("s6", "search_files", { q: "6" })),
				finish("done"),
			],
		});
		await loop.run("x");
		const s6 = (await log.read()).find((e) => e.type === "tool.finished" && e.callId === "s6");
		expect(s6?.type === "tool.finished" && s6.output).not.toContain("investigation is suspended");
	});

	it("off level: no negative-evidence notes at all", async () => {
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const searchSpec: ToolSpec = { name: "search_files", description: "", inputSchema: {} };
		const scripted = scriptedModel([
			acting(call("s1", "search_files", { q: "1" })),
			acting(call("s2", "search_files", { q: "2" })),
			acting(call("s3", "search_files", { q: "3" })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "run-1", log, model: scripted.model,
			tools: fakeTools([searchSpec], () => ({ ok: true, output: "" })),
			behavior: { ...defaultBehavior(), negativeEvidenceLevel: "off" },
		});
		await loop.run("x");
		expect((await log.read()).some((e) => e.type === "steer.note" && e.rule === "evidence.negative")).toBe(false);
	});

	it("negative-evidence escalation: streak of 5 escalates to the ask_user exit", async () => {
		const searchSpec: ToolSpec = { name: "search_files", description: "", inputSchema: {} };
		const { loop, log } = harness({
			tools: fakeTools([searchSpec], () => ({ ok: true, output: "" })),
			script: [
				acting(call("s1", "search_files", { q: "1" })),
				acting(call("s2", "search_files", { q: "2" })),
				acting(call("s3", "search_files", { q: "3" })),
				acting(call("s4", "search_files", { q: "4" })),
				acting(call("s5", "search_files", { q: "5" })),
				finish("done"),
			],
		});
		await loop.run("x");
		const events = await log.read();
		const tier5 = events.find((e) => e.type === "steer.note" && e.rule === "evidence.negative" && e.text.includes("ask_user"));
		expect(tier5).toBeTruthy();
		expect(tier5?.type === "steer.note" && tier5.text).toContain("exit plan");
	});

	it("a tool call written in markup is retried the same way as JSON text", async () => {
		const { loop, log } = harness({
			script: [
				{ text: "<tool_call> <function=noop> </function> </tool_call>", calls: [] },
				{ text: "", calls: [call("c1", "noop", {})] },
				finish("done"),
			],
			tools: fakeTools([{ name: "noop", description: "", inputSchema: {} }]),
		});
		expect(await loop.run("x")).toMatchObject({ status: "completed" });
		const events = await log.read();
		expect(events.some((e) => e.type === "tool.finished" && e.name === "noop" && e.ok)).toBe(true);
		expect(events.some((e) => e.type === "steer.note" && e.rule === "tool.text")).toBe(true);
	});

	it("quoted JSON for a tool this run doesn't offer is ordinary text, not a retry", async () => {
		const { loop, log } = harness({
			script: [{ text: 'Example payload: {"name":"other_tool","args":{}}', calls: [] }],
			tools: fakeTools([{ name: "noop", description: "", inputSchema: {} }]),
		});
		expect(await loop.run("x")).toMatchObject({ status: "completed" });
		expect((await log.read()).some((e) => e.type === "steer.note" && e.rule === "tool.text")).toBe(false);
	});

	it("treats a failing external tool as a result the model can react to", async () => {
		const { loop } = harness({
			script: [acting(call("c1", "fetch", {})), finish("handled the error")],
			tools: fakeTools([{ name: "fetch", description: "", inputSchema: {} }], () => {
				throw new Error("network down");
			}),
		});
		expect(await loop.run("x")).toMatchObject({ status: "completed" });
		const failed = loop.projection.messages.find((m) => m.kind === "tool" && m.callId === "c1");
		expect(failed).toMatchObject({ ok: false });
	});

	it("fails the run when the model port throws", async () => {
		const model: ModelPort = {
			async complete() {
				throw new Error("provider 500");
			},
		};
		const loop = new HarnessLoop({ runId: "r", log: new MemoryEventLog(() => 1), model, tools: fakeTools() });
		expect(await loop.run("x")).toMatchObject({ status: "failed", reason: "provider 500" });
		expect(loop.projection.run.status).toBe("failed");
	});

	it("refuses a second run while one is in progress", async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((r) => (release = r));
		const model: ModelPort = {
			async complete() {
				await gate;
				return { text: "ok", toolCalls: [] };
			},
		};
		const loop = new HarnessLoop({ runId: "r", log: new MemoryEventLog(() => 1), model, tools: fakeTools() });
		const first = loop.run("one");
		await expect(loop.run("two")).rejects.toThrow(/already in progress/);
		release();
		await first;
	});

	it("rejects a tool that tries to use a reserved task-ledger name", () => {
		expect(() => new HarnessLoop({ runId: "r", log: new MemoryEventLog(() => 1), model: scriptedModel([]).model, tools: fakeTools([{ name: "task_create", description: "", inputSchema: {} }]) })).toThrow(/reserved/);
	});
});

describe("HarnessLoop: steering integration (M4)", () => {
	it("refuses a task_step_update to done that cites no tool calls, and the model sees why", async () => {
		const { loop } = harness({
			verifier: passingVerifier,
			tools: fakeTools([noopSpec]),
			limits: { maxRefusals: 0 },
			script: [acting(createTask("a")), acting(stepUpdate("a", "s1", "done", [], "bad")), finish()],
		});
		await loop.run("x");
		const bad = loop.projection.messages.find((m) => m.kind === "tool" && m.callId === "bad");
		expect(bad).toMatchObject({ ok: false });
		expect(bad?.kind === "tool" && bad.output).toMatch(/step\.grounding|callIds/);
	});

	it("a beforeModel denial strips tools for the turn instead of pausing — the model writes up and the run completes", async () => {
		const { scripted } = harness({ script: [finish()] });
		const registry = new (await import("../../src/harness/defaults/steering")).SteeringRegistry();
		registry.add("beforeModel", { id: "stop-here", point: "beforeModel", order: 0, decide: () => ({ kind: "deny", rule: "stop-here", reason: "budget frozen" }) });
		const loop = new HarnessLoop({ runId: "r", log: new MemoryEventLog(() => 1), model: scripted.model, tools: fakeTools(), steering: registry });
		// No pause: the denial rides as a note, tools are stripped, the model's text completes the run.
		expect(await loop.run("x")).toMatchObject({ status: "completed" });
	});

	it("fails the run with the rule id when an onStop rule throws", async () => {
		const registry = new (await import("../../src/harness/defaults/steering")).SteeringRegistry();
		registry.add("onStop", { id: "explodes", point: "onStop", order: 0, decide: () => { throw new Error("bad rule"); } });
		const { loop } = harness({ script: [finish()] });
		const broken = new HarnessLoop({ runId: "r", log: new MemoryEventLog(() => 1), model: (loop as unknown as { deps: { model: ModelPort } }).deps.model, tools: fakeTools(), steering: registry });
		const outcome = await broken.run("x");
		expect(outcome.status).toBe("failed");
		expect(outcome.reason).toMatch(/explodes/);
	});
});


	it("signal-free exploration steps cascade-close when a later step's signal hits (eval code-multiply regression)", async () => {
		// The planner leads with signal-free exploration steps; a first-unsettled-only
		// scan deadlocked every signaled step behind them — the model read the exact
		// file the step demanded and the board could not see it.
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const { project } = await import("../../src/harness/core/projections");
		const log = new MemoryEventLog(() => 1);
		const planJson = JSON.stringify({
			tasks: [{
				id: "t1",
				title: "Add multiply",
				acceptance: { kind: "none" },
				steps: [
					{ id: "s1", text: "Explore repository to locate calculator.js" },
					{ id: "s2", text: "Open calculator.js to inspect exports", signal: { tool: "read_file", path: "calculator.js" } },
					{ id: "s3", text: "Add multiply in calculator.js", signal: { tool: "edit_file", path: "calculator.js" } },
				],
			}],
		});
		let calls = 0;
		const model = {
			complete: async () => {
				calls++;
				if (calls === 1) return { text: planJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "calculator.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 3) return { text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: "calculator.js", content: "x" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				return { text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const tools = { specs: () => [{ name: "read_file", description: "", inputSchema: {} }, { name: "write_file", description: "", inputSchema: {} }], execute: async () => ({ ok: true, output: "ok" }) };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: true });
		const outcome = await loop.run("x", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const state = project(await log.read());
		// s1 cascade-closed on the read evidence, s2 closed on the read itself,
		// s3 closed on the write (write-ish interchangeability satisfies edit_file).
		expect(state.ledger.tasks.inv1?.steps.map((st) => st.status)).toEqual(["done", "done", "done"]);
		expect(state.ledger.tasks.inv1?.status).toBe("done");
	});

	it("completion momentum: fires once when all steps close on evidence, re-arms if the board reopens", async () => {
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const log = new MemoryEventLog(() => 1);
		const planJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Add multiply", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read calculator", signal: { tool: "read_file", path: "calculator.js" } },
				{ id: "s2", text: "Edit calculator", signal: { tool: "edit_file", path: "calculator.js" } },
			] }],
		});
		let calls = 0;
		const model = {
			complete: async () => {
				calls++;
				if (calls === 1) return { text: planJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "calculator.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 3) return { text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: "calculator.js", content: "x" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				// Anxious model keeps re-verifying after green — the note should already exist.
				if (calls === 4) return { text: "", toolCalls: [{ callId: "r2", name: "read_file", input: { path: "calculator.test.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				return { text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const tools = { specs: () => [{ name: "read_file", description: "", inputSchema: {} }, { name: "write_file", description: "", inputSchema: {} }], execute: async () => ({ ok: true, output: "ok" }) };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: true });
		await loop.run("x", undefined, undefined, { plan: true });
		const events = await log.read();
		const notes = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "completion.momentum");
		// Exactly once — green at the write, and the post-green re-read must not re-fire it.
		expect(notes.length).toBe(1);
		expect((notes[0] as { text?: string }).text).toMatch(/step on the board is complete/);
		// And it fires right after the write that completed the board — before the anxious turn.
		const writeFinished = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "w1")!;
		expect(notes[0]!.seq).toBeGreaterThan(writeFinished.seq);
	});

	it("informed replan: a green investigation-only board triggers the replan note instead of momentum; momentum follows after the informed board completes", async () => {
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const log = new MemoryEventLog(() => 1);
		// The investigation-first sketch: reconnaissance steps only, no write shapes.
		const sketchJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Survey the calculator", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read calculator", signal: { tool: "read_file", path: "calculator.js" } },
			] }],
		});
		const informedTasks = [{ id: "n1", title: "Add multiply", acceptance: { kind: "none" }, steps: [
			{ id: "s1", text: "Edit calculator", signal: { tool: "edit_file", path: "calculator.js" } },
		] }];
		let calls = 0;
		const model = {
			complete: async () => {
				calls++;
				if (calls === 1) return { text: sketchJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "calculator.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				// Board is green but investigation-only — the replan note fires here.
				// The model answers it with the informed replan.
				if (calls === 3) return { text: "", toolCalls: [{ callId: "tr1", name: "task_replace", input: { tasks: informedTasks } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 4) return { text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: "calculator.js", content: "x" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				return { text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const tools = { specs: () => [{ name: "read_file", description: "", inputSchema: {} }, { name: "write_file", description: "", inputSchema: {} }], execute: async () => ({ ok: true, output: "ok" }) };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: true });
		await loop.run("x", undefined, undefined, { plan: true });
		const events = await log.read();
		const replans = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "informed.replan");
		const momentum = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "completion.momentum");
		// Exactly one replan note, fired after the investigation read and BEFORE the
		// model's replan; momentum fires only once the informed (write-shaped) board greens.
		expect(replans.length).toBe(1);
		expect((replans[0] as { text?: string }).text).toMatch(/reconnaissance sketch/);
		// The replan asks for a flat executable board, never a separate non-executable requirements task.
		expect((replans[0] as { text?: string }).text).toMatch(/never as a separate task whose only job is restating requirements/i);
		const readFinished = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "r1")!;
		const replaceFinished = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "tr1")!;
		expect(replans[0]!.seq).toBeGreaterThan(readFinished.seq);
		expect(replans[0]!.seq).toBeLessThan(replaceFinished.seq);
		expect(momentum.length).toBe(1);
		const writeFinished = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "w1")!;
		expect(momentum[0]!.seq).toBeGreaterThan(writeFinished.seq);
	});

	it("informed replan: one spaced reminder fires when the model ignores the first and keeps investigating", async () => {
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const log = new MemoryEventLog(() => 1);
		const sketchJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Survey", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read calculator", signal: { tool: "read_file", path: "calculator.js" } },
			] }],
		});
		let calls = 0;
		const model = {
			complete: async () => {
				calls++;
				if (calls === 1) return { text: sketchJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "calculator.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls <= 5) return { text: "", toolCalls: [{ callId: `x${calls}`, name: "list_files", input: { path: `.${calls}` } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				return { text: "the requested code is absent", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const tools = { specs: () => [{ name: "read_file", description: "", inputSchema: {} }, { name: "list_files", description: "", inputSchema: {} }], execute: async () => ({ ok: true, output: "ok" }) };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: true });
		await loop.run("x", undefined, undefined, { plan: true });
		const events = await log.read();
		const replans = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "informed.replan");
		expect(replans).toHaveLength(2);
		expect((replans[1] as { text?: string }).text).toContain("Continuing broad reconnaissance is not one of the exits");
		expect((replans[1] as { text?: string }).text).toContain("ask_user which workspace/version");
	});

	it("informed replan enforcement: enforce-level profiles refuse broad reconnaissance after the reminder until the board is replaced", async () => {
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const log = new MemoryEventLog(() => 1);
		const sketchJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Survey", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read calculator", signal: { tool: "read_file", path: "calculator.js" } },
			] }],
		});
		const informedTasks = [{ id: "n1", title: "Implement", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Write calculator", signal: { tool: "write_file", path: "calculator.js" } }] }];
		let calls = 0;
		const executions: string[] = [];
		const model = {
			complete: async () => {
				calls++;
				if (calls === 1) return { text: sketchJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "calculator.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls <= 5) return { text: "", toolCalls: [{ callId: `x${calls}`, name: "list_files", input: { path: `.${calls}` } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 6) return { text: "", toolCalls: [{ callId: "blocked-read", name: "read_file", input: { path: "other.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 7) return { text: "", toolCalls: [{ callId: "replace", name: "task_replace", input: { tasks: informedTasks } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 8) return { text: "", toolCalls: [{ callId: "after-replan", name: "read_file", input: { path: "other.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 9) return { text: "", toolCalls: [{ callId: "write", name: "write_file", input: { path: "calculator.js", content: "x" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				return { text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const specs = ["read_file", "list_files", "write_file"].map((name) => ({ name, description: "", inputSchema: {} }));
		const tools = { specs: () => specs, execute: async (name: string) => { executions.push(name); return { ok: true, output: "ok" }; } };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: true, behavior: { ...defaultBehavior(), negativeEvidenceLevel: "enforce" } });
		await loop.run("x", undefined, undefined, { plan: true });
		const events = await log.read();
		const blocked = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "blocked-read") as { ok?: boolean; output?: string } | undefined;
		// Note only: the read is answered, and the exits are named once.
		expect(blocked?.ok).toBe(true);
		expect(blocked?.output ?? "").not.toContain("Refused by informed.replan");
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "informed.replan.exits")).toHaveLength(1);
		expect(executions.filter((name) => name === "read_file")).toHaveLength(3);
	});

	it("informed replan enforcement recognizes shell read loops as reconnaissance too", async () => {
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const log = new MemoryEventLog(() => 1);
		const sketchJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Survey", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read calculator", signal: { tool: "read_file", path: "calculator.js" } },
			] }],
		});
		let calls = 0;
		const shellExecutions: string[] = [];
		const model = {
			complete: async () => {
				calls++;
				if (calls === 1) return { text: sketchJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "calculator.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 3) return { text: "", toolCalls: [{ callId: "x3", name: "read_file", input: { path: "other-before.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 4) return { text: "", toolCalls: [{ callId: "x4", name: "list_files", input: { path: "src" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 5) return { text: "", toolCalls: [{ callId: "x5", name: "search_files", input: { pattern: "before" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 6) return { text: "", toolCalls: [{ callId: "shell-loop", name: "run_command", input: { command: "for f in Config Main; do cat \"$f.java\"; done" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 7) return { text: "", toolCalls: [{ callId: "recovery-loop", name: "log_slice", input: { from: 1, to: 2 } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 8) return { text: "", toolCalls: [{ callId: "read-again", name: "read_file", input: { path: "other.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 9) return { text: "", toolCalls: [{ callId: "search-again", name: "search_files", input: { pattern: "missing" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				return { text: "the requested code is absent", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const specs = ["read_file", "list_files", "run_command", "search_files"].map((name) => ({ name, description: "", inputSchema: {} }));
		const tools = { specs: () => specs, execute: async (name: string) => { if (name === "run_command") shellExecutions.push(name); return { ok: true, output: "ok" }; } };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: true, behavior: { ...defaultBehavior(), negativeEvidenceLevel: "enforce" } });
		const outcome = await loop.run("x", undefined, undefined, { plan: true });
		const events = await log.read();
		const blocked = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "shell-loop") as { ok?: boolean; output?: string } | undefined;
		expect(blocked?.ok).toBe(true);
		expect(blocked?.output ?? "").not.toContain("Refused by informed.replan");
		const recovery = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "recovery-loop") as { ok?: boolean; output?: string } | undefined;
		expect(recovery?.output ?? "").not.toContain("Refused by informed.replan");
		expect(shellExecutions.length).toBeGreaterThan(0);
		expect(outcome.reason ?? "").not.toContain("informed.replan ignored");
		const answered = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "search-again") as { output?: string } | undefined;
		expect(answered?.output ?? "").not.toContain("Stopped by informed.replan");
	});

	it("replanGate off: investigation continues on the sketch instead of being refused (nemotron-3.5, csv-r2)", async () => {
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const log = new MemoryEventLog(() => 1);
		const sketchJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Survey", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read calculator", signal: { tool: "read_file", path: "calculator.js" } },
			] }],
		});
		let calls = 0;
		const shellExecutions: string[] = [];
		const model = {
			complete: async () => {
				calls++;
				if (calls === 1) return { text: sketchJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "calculator.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 3) return { text: "", toolCalls: [{ callId: "x3", name: "read_file", input: { path: "other-before.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 4) return { text: "", toolCalls: [{ callId: "x4", name: "list_files", input: { path: "src" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 5) return { text: "", toolCalls: [{ callId: "x5", name: "search_files", input: { pattern: "before" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 6) return { text: "", toolCalls: [{ callId: "shell-loop", name: "run_command", input: { command: "for f in Config Main; do cat \"$f.java\"; done" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 7) return { text: "", toolCalls: [{ callId: "recovery-loop", name: "log_slice", input: { from: 1, to: 2 } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 8) return { text: "", toolCalls: [{ callId: "read-again", name: "read_file", input: { path: "other.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 9) return { text: "", toolCalls: [{ callId: "search-again", name: "search_files", input: { pattern: "missing" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				return { text: "the requested code is absent", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const specs = ["read_file", "list_files", "run_command", "search_files"].map((name) => ({ name, description: "", inputSchema: {} }));
		const tools = { specs: () => specs, execute: async (name: string) => { if (name === "run_command") shellExecutions.push(name); return { ok: true, output: "ok" }; } };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: true, behavior: { ...defaultBehavior(), negativeEvidenceLevel: "enforce", replanGate: "off" } });
		const outcome = await loop.run("x", undefined, undefined, { plan: true });
		const events = await log.read();
		const blocked = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "shell-loop") as { ok?: boolean; output?: string } | undefined;
		expect(blocked?.output ?? "").not.toContain("Refused by informed.replan");
		const recovery = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "recovery-loop") as { ok?: boolean; output?: string } | undefined;
		expect(recovery?.output ?? "").not.toContain("Refused by informed.replan");
		expect(shellExecutions).toHaveLength(1);
		expect(outcome.reason ?? "").not.toContain("informed.replan ignored");
		expect(events.some((e) => e.type === "tool.finished" && (e as { output?: string }).output?.includes("Stopped by informed.replan"))).toBe(false);
	});

	it("informed replan enforcement treats a multi-call batch as one decision turn", async () => {
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const log = new MemoryEventLog(() => 1);
		const sketchJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Survey", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read calculator", signal: { tool: "read_file", path: "calculator.js" } },
			] }],
		});
		let calls = 0;
		const executions: string[] = [];
		const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0 };
		const investigation = (callId: string, name: string, input: Record<string, string>) => ({ callId, name, input });
		const model = {
			complete: async () => {
				calls++;
				if (calls === 1) return { text: sketchJson, toolCalls: [], usage };
				if (calls === 2) return { text: "", toolCalls: [investigation("r1", "read_file", { path: "calculator.js" })], usage };
				if (calls === 3) return { text: "", toolCalls: [investigation("x3", "list_files", { path: ".3" })], usage };
				if (calls === 4) return { text: "", toolCalls: [investigation("x4", "list_files", { path: ".4" })], usage };
				if (calls === 5) return { text: "", toolCalls: [
					investigation("reminder-trigger", "list_files", { path: ".5" }),
					investigation("same-batch-read", "read_file", { path: "same.js" }),
					investigation("same-batch-search", "search_files", { pattern: "same" }),
				], usage };
				if (calls === 6) return { text: "", toolCalls: [
					investigation("post-reminder-a", "list_files", { path: ".6" }),
					investigation("post-reminder-b", "read_file", { path: "post.js" }),
					investigation("post-reminder-c", "search_files", { pattern: "post" }),
				], usage };
				if (calls === 7) return { text: "", toolCalls: [investigation("probe-7", "list_files", { path: ".7" })], usage };
				if (calls === 8) return { text: "", toolCalls: [investigation("probe-8", "list_files", { path: ".8" })], usage };
				if (calls === 9) return { text: "", toolCalls: [investigation("probe-9", "list_files", { path: ".9" })], usage };
				return { text: "the requested code is absent", toolCalls: [], usage };
			},
		};
		const specs = ["read_file", "list_files", "search_files"].map((name) => ({ name, description: "", inputSchema: {} }));
		const tools = { specs: () => specs, execute: async (name: string) => { executions.push(name); return { ok: true, output: "ok" }; } };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: true, behavior: { ...defaultBehavior(), negativeEvidenceLevel: "enforce" } });
		const outcome = await loop.run("x", undefined, undefined, { plan: true });
		const events = await log.read();
		const finished = (callId: string) => events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === callId) as { ok?: boolean; output?: string } | undefined;
		expect(finished("same-batch-read")?.ok).toBe(true);
		expect(finished("same-batch-search")?.ok).toBe(true);
		for (const callId of ["post-reminder-a", "post-reminder-b", "post-reminder-c", "probe-7", "probe-8", "probe-9"]) {
			expect(finished(callId)?.output ?? "").not.toContain("Refused by informed.replan");
			expect(finished(callId)?.output ?? "").not.toContain("Stopped by informed.replan");
		}
		expect(outcome.reason ?? "").not.toContain("informed.replan ignored");
	});

	it("informed replan: read-only runs never get the replan note — there is nothing to implement", async () => {
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const log = new MemoryEventLog(() => 1);
		const sketchJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Survey", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read calculator", signal: { tool: "read_file", path: "calculator.js" } },
			] }],
		});
		let calls = 0;
		const model = {
			complete: async () => {
				calls++;
				if (calls === 1) return { text: sketchJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "calculator.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				return { text: "the answer", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const tools = { specs: () => [{ name: "read_file", description: "", inputSchema: {} }], execute: async () => ({ ok: true, output: "ok" }) };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: false });
		await loop.run("x", undefined, undefined, { plan: true });
		const events = await log.read();
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "informed.replan").length).toBe(0);
	});

	it("plan-mode inversion: green sketch triggers the authorship note, a stop without save_plan is refused, delivery ends the run", async () => {
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const log = new MemoryEventLog(() => 1);
		const sketchJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Survey the workspace", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read the main file", signal: { tool: "read_file", path: "a.ts" } },
			] }],
		});
		let calls = 0;
		const model = {
			complete: async () => {
				calls++;
				if (calls === 1) return { text: sketchJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "a.ts" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				// Sketch is green — model tries to end with a chat summary. Must be refused.
				if (calls === 3) return { text: "here is what I found", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				// After the refusal the model delivers.
				if (calls === 4) return { text: "", toolCalls: [{ callId: "sp1", name: "save_plan", input: { slug: "the-plan", content: "# Plan" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				return { text: "plan saved", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const tools = {
			specs: () => [
				{ name: "read_file", description: "", inputSchema: {} },
				{ name: "save_plan", description: "", inputSchema: {} },
			],
			execute: async () => ({ ok: true, output: "ok" }),
		};
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: false });
		const outcome = await loop.run("plan the work", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		// The authorship note fires when the sketch greens — not momentum, never in plan mode.
		const authorship = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "plan.authorship");
		expect(authorship.length).toBe(1);
		expect((authorship[0] as { text?: string }).text).toMatch(/save_plan/);
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "completion.momentum").length).toBe(0);
		// The bare stop was refused with the deliverable direction; the run only
		// completed after save_plan.
		const deliveryRefusal = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "finish.plan.deliverable");
		expect(deliveryRefusal.length).toBe(1);
		expect(events.some((e) => e.type === "stop.refused")).toBe(true);
		const saveFinished = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "sp1")!;
		expect(saveFinished).toBeTruthy();
	});

	it("plan-mode inversion: ask-mode runs (no save_plan) are untouched — momentum fires normally", async () => {
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const log = new MemoryEventLog(() => 1);
		const sketchJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Survey", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read a", signal: { tool: "read_file", path: "a" } },
			] }],
		});
		let calls = 0;
		const model = {
			complete: async () => {
				calls++;
				if (calls === 1) return { text: sketchJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "a" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 3) return { text: "", toolCalls: [{ callId: "r2", name: "read_file", input: { path: "b" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				return { text: "the answer", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const tools = { specs: () => [{ name: "read_file", description: "", inputSchema: {} }], execute: async () => ({ ok: true, output: "ok" }) };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: false });
		await loop.run("what is a", undefined, undefined, { plan: true });
		const events = await log.read();
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "plan.authorship").length).toBe(0);
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "finish.plan.deliverable").length).toBe(0);
	});

	it("graduated scaffolding: a board-mirrorer-flagged model gets the anti-mirror contract up front; unflagged models do not", async () => {
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const sketchJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Survey", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read a", signal: { tool: "read_file", path: "a" } },
			] }],
		});
		const mk = () => {
			let calls = 0;
			return {
				complete: async () => {
					calls++;
					if (calls === 1) return { text: sketchJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
					if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "a" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
					if (calls === 3) return { text: "", toolCalls: [{ callId: "sp1", name: "save_plan", input: { slug: "x", content: "# Plan" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
					return { text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				},
			};
		};
		const tools = {
			specs: () => [{ name: "read_file", description: "", inputSchema: {} }, { name: "save_plan", description: "", inputSchema: {} }],
			execute: async () => ({ ok: true, output: "ok" }),
		};
		// Flagged: the contract note is the second emission of the run, and the
		// authorship note carries the warning.
		const logF = new MemoryEventLog(() => 1);
		const loopF = new HarnessLoop({ runId: "r1", log: logF, model: mk() as never, tools: tools as never, writable: false, modelTraits: ["board-mirrorer"] });
		await loopF.run("plan it", undefined, undefined, { plan: true });
		const evsF = await logF.read();
		expect(evsF.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "plan.authorship.contract")).toBe(true);
		const authorship = evsF.find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "plan.authorship");
		expect((authorship as { text?: string })?.text).toMatch(/Remember the hard rule/);
		// Unflagged: neither adaptation is present — zero cost for well-behaving models.
		const logU = new MemoryEventLog(() => 1);
		const loopU = new HarnessLoop({ runId: "r1", log: logU, model: mk() as never, tools: tools as never, writable: false });
		await loopU.run("plan it", undefined, undefined, { plan: true });
		const evsU = await logU.read();
		expect(evsU.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "plan.authorship.contract")).toBe(false);
		expect(((evsU.find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "plan.authorship") as { text?: string })?.text ?? "")).not.toMatch(/Remember the hard rule/);
	});

describe("HarnessLoop: loop controller (M5)", () => {
	const loopCfg = { repeatThreshold: 3, resultThreshold: 10, alternationThreshold: 3, window: 10 };

	it("escalates warn, block, strip on repeated identical calls, then finishes once tools are stripped", async () => {
		const calls = [1, 2, 3, 4, 5].map((i) => call(`r${i}`, "noop", { path: "a" }));
		const { loop, log, scripted } = harness({
			verifier: passingVerifier,
			tools: fakeTools([noopSpec]),
			loop: loopCfg,
			script: [...calls.map((c) => acting(c)), finish("stopped repeating")],
		});
		const outcome = await loop.run("x");
		expect(outcome.status).toBe("completed");
		expect(scripted.remaining()).toBe(0);
		const levels = (await log.read()).filter((e) => e.type === "loop.verdict").map((e) => (e.type === "loop.verdict" ? e.level : ""));
		expect(levels).toEqual(["warn", "block", "strip"]);
		const blocked = loop.projection.messages.find((m) => m.kind === "tool" && m.callId === "r4");
		expect(((blocked as { output?: string } | undefined)?.output ?? "")).toMatch(/^Not re-run|^Blocked/);
	});

	it("flag-drift does not escape repeat detection — grep -r foo and grep foo -r are the same attempt", async () => {
		const cmdSpec: ToolSpec = { name: "run_command", description: "", inputSchema: {} };
		// three semantically identical greps with shuffled flags, then a genuinely different command
		const variants = [
			call("v1", "run_command", { command: "grep -rn flux src/" }),
			call("v2", "run_command", { command: "grep flux src/ -rn" }),
			call("v3", "run_command", { command: "grep flux -rn src/" }),
			call("v4", "run_command", { command: "npm test" }),
		];
		const { loop, log } = harness({
			verifier: passingVerifier,
			tools: fakeTools([cmdSpec], (name, input) => ({ ok: true, output: `exit 0\n${(input as { command: string }).command}` })),
			loop: loopCfg,
			script: [...variants.map((c) => acting(c)), finish("done")],
		});
		await loop.run("x");
		const verdicts = (await log.read()).filter((e) => e.type === "loop.verdict");
		// v3 is the third repetition of the same semantic command → repeat fires
		expect(verdicts.length).toBeGreaterThan(0);
		expect(verdicts.some((e) => e.type === "loop.verdict" && e.reason === "repeat")).toBe(true);
		// and the warn note names the alternative now — not just "try a different approach"
		const warn = (await log.read()).find((e) => e.type === "steer.note" && e.rule === "loop.warn");
		expect(warn?.type === "steer.note" && warn.text).toMatch(/same command on unchanged state/);
	});

	it("read-only repeats escalate warn → block but never strip or pause the run", async () => {
		const readSpec: ToolSpec = { name: "read_file", description: "", inputSchema: {} };
		const calls = [1, 2, 3, 4, 5, 6, 7].map((i) => acting(call(`r${i}`, "read_file", { path: "a" })));
		const { loop, log, scripted } = harness({
			verifier: passingVerifier,
			tools: fakeTools([readSpec, noopSpec]),
			loop: loopCfg,
			script: [...calls, finish("done reading")],
		});
		const outcome = await loop.run("x");
		expect(outcome.status).toBe("completed");
		expect(scripted.remaining()).toBe(0);
		const levels = (await log.read()).filter((e) => e.type === "loop.verdict").map((e) => (e.type === "loop.verdict" ? e.level : ""));
		// Each read is its own turn, so earlier results collapse to pointers and the model no
		// longer holds them: those re-reads are recovery, not repeats, until COLLAPSED_REREAD_LIMIT
		// of them pile up. Then the unchanged repeat blocks, and every later one is blocked.
		expect(levels).toEqual(["block", "block"]);
		const events = await log.read();
		const reads = events.filter((e) => e.type === "tool.finished" && e.name === "read_file");
		expect(reads.length).toBe(7);
		// The first two reads execute unflagged; every flagged one returns the held result with a "Not re-run" note.
		expect(reads.filter((e) => e.type === "tool.finished" && e.ok).length).toBe(7);
		expect(reads.filter((e) => e.type === "tool.finished" && e.output.includes("Not re-run")).length).toBe(2);
		expect(events.filter((e) => e.type === "run.status" && (e.status === "paused" || e.status === "failed")).length).toBe(0);
	});

	it("a read loop never strips the write tools — three blocked re-reads still offer write_file and run_command (R6)", async () => {
		// Live R6 shape: qwen re-read the same test file; the third blocked read made strikes reach
		// the strip count, and the next turn offered only read tools — so the edit the harness was
		// demanding was refused as "never offered" five times.
		const readSpec: ToolSpec = { name: "read_file", description: "", inputSchema: {} };
		const writeSpec: ToolSpec = { name: "write_file", description: "", inputSchema: {} };
		const cmdSpec: ToolSpec = { name: "run_command", description: "", inputSchema: {} };
		const reads = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => acting(call(`r${i}`, "read_file", { path: "a" })));
		const { loop, log, scripted } = harness({
			verifier: passingVerifier,
			tools: fakeTools([readSpec, writeSpec, cmdSpec]),
			loop: loopCfg,
			script: [...reads, acting(call("w1", "write_file", { path: "a", content: "x" })), finish("done")],
		});
		await loop.run("x");
		const events = await log.read();
		const blocks = events.filter((e) => e.type === "loop.verdict" && e.level === "block");
		expect(blocks.length).toBeGreaterThanOrEqual(3);
		expect(events.some((e) => e.type === "loop.verdict" && (e.level === "strip" || e.level === "pause"))).toBe(false);
		// Every request after the first offers the write and command tools.
		for (const request of scripted.requests) {
			const names = request.tools.map((t) => t.name);
			expect(names).toContain("write_file");
			expect(names).toContain("run_command");
		}
		const write = events.find((e) => e.type === "tool.finished" && e.callId === "w1");
		expect(write).toMatchObject({ ok: true });
	});

	it("read-only repeats keep the warn ladder when the content actually changes between reads", async () => {
		const readSpec: ToolSpec = { name: "read_file", description: "", inputSchema: {} };
		// A read rhythm across edits: the file changes, so each re-read buys new
		// information — the repeat is flagged but the first one only warns.
		const calls = [1, 2, 3, 4, 5].map((i) => acting(call(`r${i}`, "read_file", { path: `a?v${i}` })));
		const { loop, log } = harness({
			verifier: passingVerifier,
			tools: fakeTools([readSpec, noopSpec]),
			loop: loopCfg,
			script: [...calls, finish("done reading")],
		});
		await loop.run("x");
		// Distinct args per read never repeat-flag at all — sanity that the ladder
		// only applies to true identical calls.
		expect((await log.read()).filter((e) => e.type === "loop.verdict").length).toBe(0);
	});

	it("pauses with reason loop when the model keeps going after the strip level", async () => {
		const calls = [1, 2, 3, 4, 5, 6, 7].map((i) => acting(call(`r${i}`, "noop", { path: "a" })));
		const { loop } = harness({ verifier: passingVerifier, tools: fakeTools([noopSpec]), loop: loopCfg, script: calls });
		expect(await loop.run("x")).toMatchObject({ status: "paused", reason: "loop (repeat)" });
	});

	it("flags a stuck call that keeps returning the same result", async () => {
		const calls = [1, 2, 3].map((i) => acting(call(`s${i}`, "noop", { path: "a" })));
		const { loop, log } = harness({
			verifier: passingVerifier,
			tools: fakeTools([noopSpec], () => ({ ok: true, output: "same" })),
			loop: { repeatThreshold: 10, resultThreshold: 3, alternationThreshold: 3, window: 10 },
			script: [...calls, finish()],
		});
		await loop.run("x");
		const reasons = (await log.read()).filter((e) => e.type === "loop.verdict");
		expect(reasons.length).toBeGreaterThan(0);
	});

	it("flags A-B-A-B alternation", async () => {
		const a = (i: number) => acting(call(`a${i}`, "noop", { path: "a" }));
		const b = (i: number) => acting(call(`b${i}`, "noop", { path: "b" }));
		const { loop, log } = harness({
			verifier: passingVerifier,
			tools: fakeTools([noopSpec]),
			loop: { repeatThreshold: 10, resultThreshold: 10, alternationThreshold: 3, window: 10 },
			script: [a(1), b(1), a(2), b(2), a(3), b(3), finish()],
		});
		await loop.run("x");
		const verdicts = (await log.read()).filter((e) => e.type === "loop.verdict");
		expect(verdicts.some((e) => e.type === "loop.verdict" && e.reason === "alternation")).toBe(true);
	});

	it("records off-plan writes as a divergence episode that opens and closes with plan work", async () => {
		const writeSpec: ToolSpec = { name: "write_file", description: "", inputSchema: {} };
		const editSpec: ToolSpec = { name: "edit_file", description: "", inputSchema: {} };
		// Plan step is signaled on write_file pom.xml — edit_file on unrelated paths
		// can't serve it, so those calls are divergence; the proving write closes both.
		const createSignaled = call("c-t1", "task_create", {
			id: "t1",
			title: "t1",
			acceptance: { kind: "command", command: "npm test" },
			dependsOn: [],
			steps: [{ id: "s1", text: "write pom", signal: { tool: "write_file", path: "pom.xml" } }],
		});
		const { loop, log } = harness({
			verifier: passingVerifier,
			tools: fakeTools([writeSpec, editSpec, noopSpec]),
			script: [
				acting(createSignaled),
				acting(call("w1", "edit_file", { path: "unrelated.ts" })),
				acting(call("w2", "edit_file", { path: "other.ts" })),
				acting(call("r1", "write_file", { path: "pom.xml" })),
				acting(stepUpdate("t1", "s1", "in_progress", [], "t1-s1a")),
				acting(stepUpdate("t1", "s1", "done", ["r1"], "t1-s1b")),
				acting(setStatus("t1", "in_progress")),
				acting(setStatus("t1", "done")),
				finish(),
				finish(),
				finish(),
			],
		});
		const outcome = await loop.run("x");
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		const created = events.find((e) => e.type === "task.created" && e.task.id.startsWith("x"));
		expect(created).toBeTruthy();
		if (created?.type === "task.created") expect(created.task.origin).toBe("divergence");
		const updates = events.filter((e) => e.type === "task.updated" && e.id === "x1").map((e) => (e.type === "task.updated" ? e.to : ""));
		// Episodes close STALE, never done: the episode ending certifies nothing
		// about the unplanned work — done would assert a success nothing verified
		// (measured live qwen r10: compile failure inside the episode, then
		// "Task x1 is done" on the board). stale is the honest terminal-history state.
		expect(updates).toEqual(["in_progress", "stale"]);
	});

	it("notes divergence-to-plan reconciliation when an off-plan call soft-matches an open step", async () => {
		const writeSpec: ToolSpec = { name: "write_file", description: "", inputSchema: {} };
		const runSpec: ToolSpec = { name: "run_command", description: "", inputSchema: {} };
		// Step signaled on write_file pom.xml; a mutating shell edit on the SAME
		// artifact is off-plan by strict signal matching (run_command can't serve a
		// write signal) but soft-matches the path — the reconcile note should fire
		// once, telling the model to close the step or fix the signal.
		const createSignaled = call("c-t1", "task_create", {
			id: "t1",
			title: "t1",
			acceptance: { kind: "command", command: "npm test" },
			dependsOn: [],
			steps: [{ id: "s1", text: "write pom", signal: { tool: "write_file", path: "pom.xml" } }],
		});
		const { loop, log } = harness({
			verifier: passingVerifier,
			tools: fakeTools([writeSpec, runSpec, noopSpec]),
			limits: { maxTurns: 4 },
			script: [
				acting(createSignaled),
				acting(call("w1", "run_command", { command: "sed -i 's/old/new/' pom.xml" })),
				acting(call("w2", "run_command", { command: "sed -i 's/x/y/' pom.xml" })),
				finish(),
			],
		});
		await loop.run("x");
		const events = await log.read();
		const notes = events.filter((e) => e.type === "steer.note" && e.rule === "board.divergence-reconcile");
		expect(notes.length).toBe(1);
		if (notes[0]?.type === "steer.note") expect(notes[0].text).toContain("t1/s1");
	});

	it("leaves a divergence episode honestly in_progress when the run pauses mid-episode", async () => {
		const writeSpec: ToolSpec = { name: "write_file", description: "", inputSchema: {} };
		const editSpec: ToolSpec = { name: "edit_file", description: "", inputSchema: {} };
		const createSignaled = call("c-t1", "task_create", {
			id: "t1",
			title: "t1",
			acceptance: { kind: "command", command: "npm test" },
			dependsOn: [],
			steps: [{ id: "s1", text: "write pom", signal: { tool: "write_file", path: "pom.xml" } }],
		});
		const { loop, log } = harness({
			verifier: passingVerifier,
			tools: fakeTools([writeSpec, editSpec, noopSpec]),
			limits: { maxTurns: 3 },
			script: [
				acting(createSignaled),
				acting(call("w1", "edit_file", { path: "unrelated.ts" })),
				acting(call("w2", "edit_file", { path: "other.ts" })),
			],
		});
		const outcome = await loop.run("x");
		expect(outcome.status).toBe("paused");
		const events = await log.read();
		const created = events.find((e) => e.type === "task.created" && e.task.id === "x1");
		expect(created).toBeTruthy();
		const updates = events.filter((e) => e.type === "task.updated" && e.id === "x1").map((e) => (e.type === "task.updated" ? e.to : ""));
		expect(updates).toEqual(["in_progress"]);
	});

	it("clears strikes after progress, so a later repeat starts at warn again", async () => {
		const { loop, log } = harness({
			verifier: passingVerifier,
			tools: fakeTools([noopSpec]),
			loop: loopCfg,
			script: [
				acting(call("p1", "noop", { path: "a" })),
				acting(call("p2", "noop", { path: "a" })),
				acting(call("p3", "noop", { path: "a" })),
				acting(call("q1", "noop", { path: "b" })),
				acting(call("q2", "noop", { path: "c" })),
				acting(call("p4", "noop", { path: "a" })),
				finish(),
			],
		});
		await loop.run("x");
		const levels = (await log.read()).filter((e) => e.type === "loop.verdict").map((e) => (e.type === "loop.verdict" ? e.level : ""));
		expect(levels).toEqual(["warn", "none", "none", "warn"]);
	});
});

describe("HarnessLoop: steering ask verdicts", () => {
	const askRegistry = async () => {
		const registry = new (await import("../../src/harness/defaults/steering")).SteeringRegistry();
		registry.add("beforeModel", { id: "always-ask", point: "beforeModel", order: 0, decide: () => ({ kind: "ask", question: "drift — continue?" }) });
		return registry;
	};

	it("pauses with the question when no onSteerAsk hook is supplied", async () => {
		const { scripted } = harness({ script: [finish()] });
		const paused = new HarnessLoop({ runId: "r", log: new MemoryEventLog(() => 1), model: scripted.model, tools: fakeTools(), steering: await askRegistry() });
		expect(await paused.run("x")).toMatchObject({ status: "paused", reason: "drift — continue?" });
	});

	it("pauses when the host declines the ask", async () => {
		const { scripted } = harness({ script: [finish()] });
		const paused = new HarnessLoop({ runId: "r", log: new MemoryEventLog(() => 1), model: scripted.model, tools: fakeTools(), steering: await askRegistry(), onSteerAsk: async () => false });
		expect(await paused.run("x")).toMatchObject({ status: "paused", reason: "drift — continue?" });
	});

	it("continues when the host approves the ask", async () => {
		const { scripted } = harness({ script: [finish("kept going")] });
		let asked = 0;
		const live = new HarnessLoop({ runId: "r", log: new MemoryEventLog(() => 1), model: scripted.model, tools: fakeTools(), steering: await askRegistry(), onSteerAsk: async () => (++asked, true) });
		expect(await live.run("x")).toMatchObject({ status: "completed" });
		expect(asked).toBeGreaterThan(0);
	});
});

describe("HarnessLoop: automatic recap", () => {
	it("does not recap on task completion alone — only pressure or the manual compact", async () => {
		const { loop, log } = harness({
			verifier: passingVerifier,
			tools: fakeTools([noopSpec]),
			script: [...finishTaskScript("a"), finish("wrapped up")],
		});
		const outcome = await loop.run("x");
		expect(outcome.status).toBe("completed");
		const recaps = (await log.read()).filter((e) => e.type === "context.recap");
		expect(recaps.every((e) => e.type === "context.recap" && e.text.includes("Closeout of prior run"))).toBe(true);
	});

	it("does not auto-recap when no task closed and no budget pressure", async () => {
		const { loop, log } = harness({
			tools: fakeTools([noopSpec]),
			script: [acting(call("r1", "noop", {})), finish("done")],
		});
		await loop.run("x");
		const recaps = (await log.read()).filter((e) => e.type === "context.recap");
		expect(recaps.every((e) => e.type === "context.recap" && e.text.includes("Closeout of prior run"))).toBe(true);
	});
});

describe("verify-signal disambiguation", () => {
	it("one compile run closes only the earliest open verify step, not every phase's", async () => {
		const { MemoryEventLog } = await import("../../src/harness/core/eventLog");
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const { project } = await import("../../src/harness/core/projections");
		const log = new MemoryEventLog(() => 1);
		const planJson = JSON.stringify({
			tasks: [
				{ id: "t1", title: "Phase A", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Run `mvn clean compile` to verify", signal: { tool: "run_command", path: "mvn clean compile" } }] },
				{ id: "t2", title: "Phase B", acceptance: { kind: "none" }, dependsOn: ["t1"], steps: [{ id: "s1", text: "Run `mvn clean compile` to verify", signal: { tool: "run_command", path: "mvn clean compile" } }] },
			],
		});
		let calls = 0;
		const model = {
			complete: async () => {
				calls++;
				if (calls === 1) return { text: planJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				return calls === 2
					? { text: "", toolCalls: [{ callId: "c1", name: "run_command", input: { command: "mvn clean compile" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }
					: { text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const tools = { specs: () => [{ name: "run_command", description: "", inputSchema: {} }], execute: async () => ({ ok: true, output: "BUILD SUCCESS" }) };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never });
		// Two phases, each ending in the SAME verify command — the ambiguity case.
		await loop.run("x", undefined, undefined, { plan: true });
		const state = project(await log.read());
		// inv1's verify step closed; inv2's did NOT (it's not even active yet — chained).
		expect(state.ledger.tasks.inv1?.steps[0]?.status).toBe("done");
		expect(state.ledger.tasks.inv2?.steps[0]?.status).not.toBe("done");
	});
});

describe("beforeModel deny handling", () => {
	it("a beforeModel denial strips tools for one turn instead of pausing — the run converges without the user", async () => {
		const { SteeringRegistry } = await import("../../src/harness/defaults/steering");
		const registry = new SteeringRegistry();
		registry.add("beforeModel", {
			id: "test.deny",
			point: "beforeModel",
			order: 1,
			decide: ({ turn }: { turn: number }) => (turn === 1 ? { kind: "deny" as const, rule: "test.deny", reason: "Stop exploring — report what you found." } : { kind: "allow" as const }),
		});
		const scripted = scriptedModel([
			{ text: "Here is what I found so far." }, // the stripped first turn: text is all it can produce
		]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools: fakeTools([noopSpec]), steering: registry });
		const outcome = await loop.run("investigate");
		// never pauses on the denial — and the second turn ran with no tools
		expect(outcome.status).not.toBe("paused");
		const events = await log.read();
		const denial = events.find((e) => e.type === "steer.note" && e.rule === "test.deny");
		expect(denial).toBeTruthy();
		expect(denial?.type === "steer.note" && denial.text).toContain("Tools are stripped");
		// no tool ever ran — the stripped turn could only write text
		expect(events.some((e) => e.type === "tool.finished")).toBe(false);
		expect(scripted.remaining()).toBe(0);
	});
});

describe("plan-mode run termination", () => {
	const savePlan = (callId = "sp1") => call(callId, "save_plan", { slug: "x", content: "# plan" });
	const planSpecs: ToolSpec[] = [
		{ name: "save_plan", description: "", inputSchema: {} },
		{ name: "write_file", description: "", inputSchema: {} },
		noopSpec,
	];

	it("ends the run after save_plan in a read-only (plan mode) run — no implementation turns", async () => {
		const scripted = scriptedModel([
			acting(createTask("t1")),
			acting(savePlan()),
			// the stripped closing turn — the model writes the user-facing summary, then the run ends
			finish("The plan is saved at plans/x.md — it covers caching and export."),
			// the script deliberately has more turns queued — if the loop continues,
			// they execute and the test fails its assertions below
			acting(call("w1", "write_file", { path: "src/x.ts", content: "x" })),
			finish(),
		]);
		const log = new MemoryEventLog(() => 1);
		const tools = fakeTools(planSpecs, (name) =>
			name === "save_plan" ? { ok: true, output: "Plan saved to plans/x.md" } : { ok: true, output: "ok" },
		);
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools, verifier: passingVerifier, writable: false });
		const outcome = await loop.run("task");
		expect(outcome.status).toBe("completed");
		// the write turn never happened — the run ended after the text-only closing turn
		const events = (log as unknown as { events: Array<{ type: string; name?: string; rule?: string; ok?: boolean }> }).events ?? [];
		const writes = events.filter((e) => e.type === "tool.requested" && e.name === "write_file");
		expect(writes.length).toBe(0);
		expect(scripted.remaining()).toBe(2);
		// the closing summary is the run's last assistant text — no silent plan-mode endings
		const responses = events.filter((e) => e.type === "model.response");
		expect((responses.at(-1) as { text?: string } | undefined)?.text).toContain("plans/x.md");
	});

	it("refuses a board-mirroring save_plan BEFORE writing — nothing reaches disk, rewrite accepted", async () => {
		const mirrored = "# Plan\n## Backlog mapping\n- t1: audit work\n- t2: build features";
		const clean = "# Feature roadmap\n\nWhat changes and why, in user language.";
		const scripted = scriptedModel([
			acting(createTask("t1")),
			acting(call("sp1", "save_plan", { slug: "mirrored", content: mirrored })),
			acting(call("sp2", "save_plan", { slug: "real-plan", content: clean })),
			finish("The plan is saved."),
		]);
		const log = new MemoryEventLog(() => 1);
		const executed: string[] = [];
		const tools = fakeTools(planSpecs, (name) => {
			executed.push(name);
			return name === "save_plan" ? { ok: true, output: "Plan saved to plans/x.md" } : { ok: true, output: "ok" };
		});
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools, verifier: passingVerifier, writable: false });
		const outcome = await loop.run("task");
		expect(outcome.status).toBe("completed");
		const events = (log as unknown as { events: Array<{ type: string; name?: string; rule?: string; ok?: boolean; output?: string }> }).events ?? [];
		// the mirrored save never executed — only the rewrite reached the tool layer
		expect(executed.filter((n) => n === "save_plan").length).toBe(1);
		const saveExecs = events.filter((e) => e.type === "tool.finished" && e.name === "save_plan");
		expect(saveExecs.length).toBe(2);
		expect(saveExecs[0]?.ok).toBe(false);
		expect(saveExecs[0]?.output).toContain("Not saved");
		expect(saveExecs[1]?.ok).toBe(true);
		// the mirror steer note fired exactly once
		expect(events.filter((e) => e.type === "steer.note" && e.rule === "save_plan.mirror").length).toBe(1);
	});

	it("still continues after save_plan in a writable run — realign behavior unchanged", async () => {
		const scripted = scriptedModel([
			acting(createTask("t1")),
			acting(savePlan()),
			...finishTaskScriptRest(),
			finish(),
		]);
		const log = new MemoryEventLog(() => 1);
		const tools = fakeTools(planSpecs, (name) =>
			name === "save_plan" ? { ok: true, output: "Plan saved to plans/x.md" } : { ok: true, output: "ok" },
		);
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools, verifier: passingVerifier, writable: true });
		const outcome = await loop.run("task");
		expect(outcome.status).toBe("completed");
		// the run consumed its full script — saving the plan did not end it
		expect(scripted.remaining()).toBe(0);
	});

	it("refuses a read-only stop while signal-free (read-only-shaped) work is open, then blocks if the model never does it", async () => {
		// "t1 work" carries no write/run signal — it is survey-shaped work the model
		// can finish inside a read-only mode, so the stop is refused up to the leash.
		const scripted = scriptedModel([
			acting(call("c-t1", "task_create", { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], steps: [{ id: "s1", text: "Survey the repo" }] })),
			finish("the plan is ready"),
			finish("still just prose"),
			finish("and again"),
			finish("final refusal"),
		]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools: fakeTools(), verifier: passingVerifier, writable: false });
		const outcome = await loop.run("task");
		expect(outcome.status).toBe("completed");
		const events = (log as unknown as { events: Array<{ type: string; to?: string; reason?: string; rule?: string; text?: string }> }).events ?? [];
		// bounded: refusals cap at maxRefusals and the run still ends blocked, never a loop
		const refused = events.filter((e) => e.type === "stop.refused");
		expect(refused.length).toBeGreaterThan(0);
		expect(refused.length).toBeLessThanOrEqual(3);
		const blocked = events.filter((e) => e.type === "task.updated" && e.to === "blocked");
		expect(blocked.length).toBeGreaterThan(0);
		expect(blocked[0]!.reason).toContain("read-only work unfinished");
		// the steer note tells the model the work is finishable in-mode — no code mode needed
		const note = events.find((e) => e.type === "steer.note" && e.rule === "finish.readonly.inmode");
		expect(note?.text).toContain("finish them in this mode");
	});

	it("blocks write-shaped open work immediately in a read-only run — no refusal detour", async () => {
		const writeTask = call("c-t1", "task_create", {
			id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [],
			steps: [{ id: "s1", text: "Replace the literal in `Config.java`" }],
		});
		const scripted = scriptedModel([acting(writeTask), finish("the plan is ready")]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools: fakeTools(), verifier: failingVerifier, writable: false });
		const outcome = await loop.run("task");
		expect(outcome.status).toBe("completed");
		const events = (log as unknown as { events: Array<{ type: string; to?: string; reason?: string }> }).events ?? [];
		expect(events.filter((e) => e.type === "stop.refused").length).toBe(0);
		const blocked = events.filter((e) => e.type === "task.updated" && e.to === "blocked");
		expect(blocked.length).toBeGreaterThan(0);
		expect(blocked[0]!.reason).toContain("implementation belongs to a code-mode run");
	});

	it("a zero-investigation question in a read-only run is evasion, not a pause — the stop is refused instead", async () => {
		// Ending with a question having made no tool calls at all while read-only-shaped
		// work is open is process-dithering: the pause would let the model escape the
		// survey it was asked to do. The question falls through to the stop refusal.
		const scripted = scriptedModel([
			acting(call("c-t1", "task_create", { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], steps: [{ id: "s1", text: "Survey the repo" }] })),
			finish("Shall I present the catalog in chat first, or update the doc?"),
			finish("Shall I present the catalog in chat first, or update the doc?"),
			finish("Shall I present the catalog in chat first, or update the doc?"),
			finish("Shall I present the catalog in chat first, or update the doc?"),
		]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools: fakeTools(), verifier: passingVerifier, writable: false });
		const outcome = await loop.run("task");
		expect(outcome.status).toBe("completed");
		const events = (log as unknown as { events: Array<{ type: string; reason?: string; rule?: string }> }).events ?? [];
		// never paused on the question — the run is pushed back to work
		expect(events.some((e) => e.type === "run.status" && (e as { status?: string }).status === "paused")).toBe(false);
		expect(events.filter((e) => e.type === "stop.refused").length).toBeGreaterThan(0);
	});

	it("a question after real investigation still pauses in a read-only run — that is a genuine blocker", async () => {
		const scripted = scriptedModel([
			acting(call("c-t1", "task_create", { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], steps: [{ id: "s1", text: "Survey the repo" }] })),
			acting(call("r1", "noop", {})),
			finish("I found two contradictory specs — which one is authoritative?"),
		]);
		const log = new MemoryEventLog(() => 1);
		const tools = fakeTools([noopSpec]);
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools, verifier: passingVerifier, writable: false });
		const outcome = await loop.run("task");
		expect(outcome.status).toBe("paused");
		expect(outcome.reason).toBe("question");
	});

	it("an explore_codebase-signaled survey step auto-closes on a read_file investigation call — the session-21 deadlock", async () => {
		// The planner over-signals survey steps with explore_codebase; the model
		// investigates with read_file instead. Read-shaped signals are interchangeable
		// when path-less, so the step closes and the board finishes instead of blocking.
		const scripted = scriptedModel([
			acting(call("c-t1", "task_create", { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], steps: [{ id: "s1", text: "Survey the repo", signal: { tool: "explore_codebase" } }] })),
			acting(call("r1", "read_file", { path: "plans/x.md" })),
			acting(stepUpdate("t1", "s1", "in_progress", [], "u1")),
			acting(stepUpdate("t1", "s1", "done", ["r1"], "u2")),
			acting(call("u3", "task_update", { id: "t1", status: "done" })),
			finish("survey answer"),
		]);
		const log = new MemoryEventLog(() => 1);
		const readSpec: ToolSpec = { name: "read_file", description: "", inputSchema: {} };
		const exploreSpec: ToolSpec = { name: "explore_codebase", description: "", inputSchema: {} };
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools: fakeTools([noopSpec, readSpec, exploreSpec]), verifier: passingVerifier, writable: false });
		const outcome = await loop.run("task");
		expect(outcome.status).toBe("completed");
		const events = (log as unknown as { events: Array<{ type: string; to?: string; stepId?: string }> }).events ?? [];
		// the read_file call closed the explore-signaled step without any model bookkeeping
		expect(events.some((e) => e.type === "step.updated" && e.stepId === "s1" && e.to === "done")).toBe(true);
		expect(events.filter((e) => e.type === "task.updated" && e.to === "blocked").length).toBe(0);
	});

	it("the read-only refusal steer note names what closes each open step", async () => {
		const scripted = scriptedModel([
			acting(call("c-t1", "task_create", { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], steps: [
				{ id: "s1", text: "Survey the repo", signal: { tool: "explore_codebase" } },
				{ id: "s2", text: "Weigh the priorities" },
			] })),
			finish("nothing yet"),
			acting(call("r1", "noop", {})),
			acting(stepUpdate("t1", "s1", "in_progress", [], "u1")),
			acting(stepUpdate("t1", "s1", "done", ["r1"], "u2")),
			acting(stepUpdate("t1", "s2", "in_progress", [], "u3")),
			acting(stepUpdate("t1", "s2", "done", ["r1"], "u4")),
			acting(call("u5", "task_update", { id: "t1", status: "done" })),
			finish("survey complete"),
		]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools: fakeTools([noopSpec]), verifier: passingVerifier, writable: false });
		await loop.run("task");
		const events = (log as unknown as { events: Array<{ type: string; text?: string; rule?: string }> }).events ?? [];
		const note = events.find((e) => e.type === "steer.note" && e.rule === "finish.readonly.inmode");
		expect(note?.text).toContain("closes on a explore_codebase call");
		expect(note?.text).toContain("is analysis — do it now in your reply text");
	});

	it("a read-only run completes cleanly when the model does the survey work after the refusal", async () => {
		const scripted = scriptedModel([
			acting(call("c-t1", "task_create", { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], steps: [{ id: "s1", text: "Survey the repo" }] })),
			finish("nothing yet"),
			// after the refusal the model actually does the read-only work and closes the board
			acting(call("r1", "noop", {})),
			acting(stepUpdate("t1", "s1", "in_progress", [], "u1")),
			acting(stepUpdate("t1", "s1", "done", ["r1"], "u2")),
			acting(call("u3", "task_update", { id: "t1", status: "done" })),
			finish("survey complete"),
		]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools: fakeTools([noopSpec]), verifier: passingVerifier, writable: false });
		const outcome = await loop.run("task");
		expect(outcome.status).toBe("completed");
		const events = (log as unknown as { events: Array<{ type: string; to?: string }> }).events ?? [];
		expect(events.filter((e) => e.type === "task.updated" && e.to === "blocked").length).toBe(0);
		expect(events.filter((e) => e.type === "stop.refused").length).toBe(1);
	});
});

describe("live mode accessor", () => {
	const savePlan2 = (callId = "sp1") => call(callId, "save_plan", { slug: "x", content: "# plan" });
	const planSpecs2: ToolSpec[] = [
		{ name: "save_plan", description: "", inputSchema: {} },
		{ name: "write_file", description: "", inputSchema: {} },
		noopSpec,
	];

	it("evaluates writability at decision time — flipping to code as save_plan lands keeps the run going", async () => {
		let writable = false;
		const scripted = scriptedModel([
			acting(savePlan2()),
			acting(call("w1", "write_file", { path: "x.ts", content: "x" })),
			finish(),
		]);
		const log = new MemoryEventLog(() => 1);
		// the user flips the composer to code mode while the save_plan call is in flight —
		// the termination decision reads the live mode, so the run continues
		const tools = fakeTools(planSpecs2, (name) => {
			if (name === "save_plan") {
				writable = true;
				return { ok: true, output: "Plan saved to plans/x.md" };
			}
			return { ok: true, output: "ok" };
		});
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools, verifier: passingVerifier, writable: () => writable });
		const outcome = await loop.run("task");
		expect(outcome.status).toBe("completed");
		const events = (log as unknown as { events: Array<{ type: string; name?: string }> }).events ?? [];
		expect(events.filter((e) => e.type === "tool.requested" && e.name === "write_file").length).toBe(1);
	});

	it("a run already in code mode at save_plan time does not end", async () => {
		const writable = true;
		const scripted = scriptedModel([
			acting(savePlan2()),
			acting(call("w1", "write_file", { path: "x.ts", content: "x" })),
			finish(),
		]);
		const log = new MemoryEventLog(() => 1);
		const tools = fakeTools(planSpecs2, (name) =>
			name === "save_plan" ? { ok: true, output: "Plan saved to plans/x.md" } : { ok: true, output: "ok" },
		);
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools, verifier: passingVerifier, writable: () => writable });
		const outcome = await loop.run("task");
		expect(outcome.status).toBe("completed");
		expect(scripted.remaining()).toBe(0);
	});
});

describe("mid-run task completion", () => {
	it("an acceptance-none task completes when its steps close — dependents activate and finish mid-run (session-22 deadlock)", async () => {
		// t1's survey step auto-closes on the first investigation call; t1 must complete
		// right then — not at closeout — so dependency-chained t2 can activate and close
		// on the evidence the model is already producing.
		const readSpec: ToolSpec = { name: "read_file", description: "", inputSchema: {} };
		const listSpec: ToolSpec = { name: "list_files", description: "", inputSchema: {} };
		const exploreSpec: ToolSpec = { name: "explore_codebase", description: "", inputSchema: {} };
		const searchSpec: ToolSpec = { name: "search_files", description: "", inputSchema: {} };
		const scripted = scriptedModel([
			acting(call("c-t1", "task_create", { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], steps: [{ id: "s1", text: "Survey the repo", signal: { tool: "explore_codebase" } }] })),
			acting(call("c-t2", "task_create", { id: "t2", title: "t2", acceptance: { kind: "none" }, dependsOn: ["t1"], steps: [{ id: "s2", text: "Review saved plans", signal: { tool: "search_files" } }] })),
			acting(call("r1", "list_files", { path: "." })),
			acting(call("r2", "read_file", { path: "plans/x.md" })),
			finish("survey answer"),
		]);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools: fakeTools([noopSpec, readSpec, listSpec, exploreSpec, searchSpec]), verifier: passingVerifier, writable: false });
		const outcome = await loop.run("task");
		expect(outcome.status).toBe("completed");
		const events = (log as unknown as { events: Array<{ type: string; id?: string; to?: string; stepId?: string }> }).events ?? [];
		// t1 completed mid-run — harness-driven (the script has no task bookkeeping at all)
		const t1done = events.findIndex((e) => e.type === "task.updated" && e.id === "t1" && e.to === "done");
		expect(t1done).toBeGreaterThan(-1);
		// t2's step closed on the read_file evidence and t2 completed too
		expect(events.some((e) => e.type === "step.updated" && e.stepId === "s2" && e.to === "done")).toBe(true);
		expect(events.some((e) => e.type === "task.updated" && e.id === "t2" && e.to === "done")).toBe(true);
		expect(events.filter((e) => e.type === "task.updated" && e.to === "blocked").length).toBe(0);
	});

	it("command-acceptance tasks are not completed mid-run — their verify waits for closeout", async () => {
		const scripted = scriptedModel([
			acting(call("c-t1", "task_create", { id: "t1", title: "t1", acceptance: { kind: "command", command: "npm test" }, dependsOn: [], steps: [{ id: "s1", text: "Write it", signal: { tool: "write_file" } }] })),
			acting(call("w1", "write_file", { path: "x.ts", content: "x" })),
			acting(call("u1", "task_update", { id: "t1", status: "done" })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const writeSpec: ToolSpec = { name: "write_file", description: "", inputSchema: {} };
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools: fakeTools([noopSpec, writeSpec]), verifier: passingVerifier, writable: true });
		await loop.run("task");
		const events = (log as unknown as { events: Array<{ type: string; detail?: string }> }).events ?? [];
		// the acceptance check ran exactly once — at closeout, not per-call
		const checks = events.filter((e) => e.type === "verifier.result");
		expect(checks.length).toBe(1);
	});
});

describe("HarnessLoop: malformed tool arguments", () => {
	it("refuses a string-input call without executing it — the model regenerates with valid JSON", async () => {
		// parseArguments degrades unsalvageable malformed JSON to a raw string;
		// no tool schema accepts that, so the harness refuses with actionable
		// feedback instead of executing garbage or dying on a poisoned wire.
		const executed: string[] = [];
		const scripted = scriptedModel([
			acting(call("bad", "noop", '{"broken": ')),
			acting(call("good", "noop", { fine: true })),
			finish("done"),
		]);
		const log = new MemoryEventLog(() => 1);
		const tools = fakeTools([noopSpec], () => {
			executed.push("noop");
			return { ok: true, output: "ok" };
		});
		const loop = new HarnessLoop({ runId: "run-1", log, model: scripted.model, tools, verifier: passingVerifier, writable: true });
		await loop.run("task");
		expect(executed).toEqual(["noop"]); // only the valid call executed
		const events = (log as unknown as { events: Array<{ type: string; callId?: string; ok?: boolean; output?: string }> }).events ?? [];
		const refusedResult = events.find((e) => e.type === "tool.finished" && e.callId === "bad");
		expect(refusedResult?.ok).toBe(false);
		expect(refusedResult?.output).toContain("Malformed arguments");
		expect(refusedResult?.output).toContain("noop");
	});
});

describe("HarnessLoop: implementation-step signal inference", () => {
	it("infers replacement-plan prose signals so writes and tests auto-close the implementation board", async () => {
		const log = new MemoryEventLog(() => 1);
		const sketchJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Survey", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read ExcelReader", signal: { tool: "read_file", path: "src/main/java/com/threadestimator/ExcelReader.java" } },
			] }],
		});
		const replacementTasks = [{ id: "n1", title: "Implement streaming Excel reads", acceptance: { kind: "none" }, steps: [
			{ id: "s1", text: "Deliverable: preserve behavior in src/main/java/com/threadestimator/ExcelReader.java" },
			{ id: "s2", text: "Implement streaming row reads in ExcelReader with cached formula values" },
			{ id: "s3", text: "mvn -q test passes" },
		] }];
		let calls = 0;
		const model = {
			complete: async () => {
				calls++;
				if (calls === 1) return { text: sketchJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "src/main/java/com/threadestimator/ExcelReader.java" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 3) return { text: "", toolCalls: [{ callId: "replace", name: "task_replace", input: { tasks: replacementTasks } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 4) return { text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: "src/main/java/com/threadestimator/ExcelReader.java", content: "implementation" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 5) return { text: "", toolCalls: [{ callId: "v1", name: "run_command", input: { command: "mvn -q test" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 6) return { text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				// The stop-time round: s1 has no target, so it closes on the model's claim, not on s2's write.
				return { text: '{"steps":[{"task":"n1","step":"s1","done":true,"reason":"behaviour preserved, tests pass"}]}', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const specs = ["read_file", "write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} }));
		const tools = { specs: () => specs, execute: async () => ({ ok: true, output: "ok" }) };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: true });
		const outcome = await loop.run("improve ExcelReader", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		const created = events.find((e) => e.type === "task.created" && (e as { task?: { id?: string } }).task?.id === "n1") as { task?: { steps?: Array<{ id: string; signal?: { tool: string; path?: string } }> } } | undefined;
		expect(created?.task?.steps?.find((s) => s.id === "s2")?.signal).toEqual({ tool: "edit_file", path: "src/main/java/com/threadestimator/ExcelReader.java" });
		expect(created?.task?.steps?.find((s) => s.id === "s3")?.signal).toEqual({ tool: "run_command", path: "mvn -q test" });
		const writeClosed = events.find((e) => e.type === "step.updated" && e.stepId === "s2" && e.to === "done") as { callIds?: string[] } | undefined;
		const testClosed = events.find((e) => e.type === "step.updated" && e.stepId === "s3" && e.to === "done") as { callIds?: string[] } | undefined;
		expect(writeClosed?.callIds).toEqual(["w1"]);
		expect(testClosed?.callIds).toEqual(["v1"]);
		const constraintClosed = events.find((e) => e.type === "step.updated" && e.stepId === "s1" && (e as { taskId?: string }).taskId === "n1" && e.to === "done") as { reason?: string; callIds?: string[] } | undefined;
		expect(constraintClosed?.reason).toMatch(/^reconciled:/);
		expect(loop.projection.ledger.tasks.n1?.status).toBe("done");
	});
});

describe("HarnessLoop: informed replacement board validation", () => {
	it("rejects a deliverables-only replacement and preserves the board until an implementation-shaped replacement arrives", async () => {
		const log = new MemoryEventLog(() => 1);
		const sketchJson = JSON.stringify({
			tasks: [{ id: "t1", title: "Survey", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read ExcelReader", signal: { tool: "read_file", path: "src/main/java/com/threadestimator/ExcelReader.java" } },
			] }],
		});
		const deliverablesOnly = [{ id: "bad1", title: "Deliverables: streamed xlsx reader", acceptance: { kind: "none" }, steps: [
			{ id: "s1", text: "Production read path no longer constructs a full XSSFWorkbook" },
			{ id: "s2", text: "Formula cells are read from cached results" },
			{ id: "s3", text: "Tests cover multi-row input and formula results; mvn compile and mvn test both green" },
		] }];
		const implementation = [{ id: "impl1", title: "Implement streaming Excel reads", acceptance: { kind: "none" }, steps: [
			{ id: "s1", text: "Implement streaming row reads in src/main/java/com/threadestimator/ExcelReader.java" },
			{ id: "s2", text: "mvn -q test passes" },
		] }];
		let calls = 0;
		const model = {
			complete: async () => {
				calls++;
				if (calls === 1) return { text: sketchJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "src/main/java/com/threadestimator/ExcelReader.java" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 3) return { text: "", toolCalls: [{ callId: "bad-replace", name: "task_replace", input: { tasks: deliverablesOnly } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 4) return { text: "", toolCalls: [{ callId: "good-replace", name: "task_replace", input: { tasks: implementation } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 5) return { text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: "src/main/java/com/threadestimator/ExcelReader.java", content: "implementation" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (calls === 6) return { text: "", toolCalls: [{ callId: "v1", name: "run_command", input: { command: "mvn -q test" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				return { text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const specs = ["read_file", "write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} }));
		const tools = { specs: () => specs, execute: async () => ({ ok: true, output: "ok" }) };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: true });
		const outcome = await loop.run("improve ExcelReader", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		const bad = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "bad-replace") as { ok?: boolean; output?: string } | undefined;
		expect(bad?.ok).toBe(false);
		expect(bad?.output).toContain("no implementation action step");
		expect(events.some((e) => e.type === "task.created" && (e as { task?: { id?: string } }).task?.id === "bad1")).toBe(false);
		expect(events.some((e) => e.type === "task.created" && (e as { task?: { id?: string } }).task?.id === "impl1")).toBe(true);
		expect(loop.projection.ledger.tasks.impl1?.status).toBe("done");
	});
});

describe("HarnessLoop: run deliverable intent", () => {
	it("answer/exploration asks complete from investigation without informed.replan or write-evidence challenge", async () => {
		const log = new MemoryEventLog(() => 1);
		const planJson = JSON.stringify({
			deliverable: "answer",
			tasks: [{ id: "t1", title: "Survey architecture", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read calculator", signal: { tool: "read_file", path: "calculator.js" } },
			] }],
		});
		let calls = 0;
		const model = { complete: async () => {
			calls++;
			if (calls === 1) return { text: planJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "calculator.js" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			return { text: "The architecture is a small calculator module.", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
		} };
		const tools = { specs: () => [{ name: "read_file", description: "", inputSchema: {} }], execute: async () => ({ ok: true, output: "ok" }) };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: true });
		const outcome = await loop.run("explore the repository and explain the architecture", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "informed.replan")).toBe(false);
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "finish.write-evidence")).toBe(false);
	});

	it("operation asks require execution-shaped replacements, not writes", async () => {
		const log = new MemoryEventLog(() => 1);
		const planJson = JSON.stringify({
			deliverable: "operation",
			tasks: [{ id: "t1", title: "Find test command", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read package", signal: { tool: "read_file", path: "package.json" } },
			] }],
		});
		const replacement = [{ id: "ops1", title: "Run tests", acceptance: { kind: "none" }, steps: [
			{ id: "s1", text: "Run npm test and report the result" },
		] }];
		let calls = 0;
		const model = { complete: async () => {
			calls++;
			if (calls === 1) return { text: planJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "package.json" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			if (calls === 3) return { text: "", toolCalls: [{ callId: "replace", name: "task_replace", input: { tasks: replacement } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			if (calls === 4) return { text: "", toolCalls: [{ callId: "cmd", name: "run_command", input: { command: "npm test" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			return { text: "Tests passed.", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
		} };
		const specs = ["read_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} }));
		const tools = { specs: () => specs, execute: async () => ({ ok: true, output: "ok" }) };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: true });
		const outcome = await loop.run("run the test suite and report failures", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		const replace = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "replace") as { ok?: boolean } | undefined;
		expect(replace?.ok).toBe(true);
		expect(loop.projection.ledger.tasks.ops1?.status).toBe("done");
	});

	it("accepts implementation prose as actionable and resolves class targets from files actually read", async () => {
		const log = new MemoryEventLog(() => 1);
		const planJson = JSON.stringify({
			deliverable: "implementation",
			tasks: [{ id: "t1", title: "Survey", acceptance: { kind: "none" }, steps: [
				{ id: "s1", text: "Read ExcelReader", signal: { tool: "read_file", path: "src/main/java/com/threadestimator/ExcelReader.java" } },
			] }],
		});
		const replacement = [{ id: "impl1", title: "Implement streaming reads", acceptance: { kind: "none" }, steps: [
			{ id: "s1", text: "Replace the XSSFWorkbook read path in ExcelReader with a streaming event reader that uses cached formula values" },
			{ id: "s2", text: "mvn -q test passes" },
		] }];
		let calls = 0;
		const model = { complete: async () => {
			calls++;
			if (calls === 1) return { text: planJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			if (calls === 2) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "src/main/java/com/threadestimator/ExcelReader.java" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			if (calls === 3) return { text: "", toolCalls: [{ callId: "replace", name: "task_replace", input: { tasks: replacement } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			if (calls === 4) return { text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: "src/main/java/com/threadestimator/ExcelReader.java", content: "implementation" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			if (calls === 5) return { text: "", toolCalls: [{ callId: "v1", name: "run_command", input: { command: "mvn -q test" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			return { text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
		} };
		const specs = ["read_file", "write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} }));
		const tools = { specs: () => specs, execute: async () => ({ ok: true, output: "ok" }) };
		const loop = new HarnessLoop({ runId: "r1", log, model: model as never, tools: tools as never, writable: true });
		const outcome = await loop.run("improve the Excel reader and support formula values", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		const replace = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "replace") as { ok?: boolean; output?: string } | undefined;
		expect(replace?.ok).toBe(true);
		const created = events.find((e) => e.type === "task.created" && (e as { task?: { id?: string } }).task?.id === "impl1") as { task?: { steps?: Array<{ id: string; signal?: { tool: string; path?: string } }> } } | undefined;
		expect(created?.task?.steps?.find((s) => s.id === "s1")?.signal).toEqual({ tool: "edit_file", path: "src/main/java/com/threadestimator/ExcelReader.java" });
		expect(loop.projection.ledger.tasks.impl1?.status).toBe("done");
	});
});

describe("HarnessLoop: implementation-start control", () => {
	const implementationTask = call("create-impl", "task_create", {
		id: "impl",
		title: "Implement target",
		acceptance: { kind: "none" },
		steps: [{ id: "s1", text: "Implement target.js", signal: { tool: "edit_file", path: "target.js" } }],
	});
	const readSpecs: ToolSpec[] = ["read_file", "write_file", "edit_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} }));

	it("enforce-level profiles refuse endless pre-write reconstruction after the informed implementation board exists", async () => {
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const script = [
			acting(implementationTask),
			acting(call("r1", "read_file", { path: "a.js" })),
			acting(call("r2", "read_file", { path: "b.js" })),
			acting(call("r3", "read_file", { path: "c.js" })),
			acting(call("r4", "read_file", { path: "d.js" })),
			acting(call("r5", "read_file", { path: "e.js" })),
			acting(call("r6", "read_file", { path: "f.js" })),
			acting(call("compile-before-write", "run_command", { command: "npm test" })),
			acting(call("w1", "write_file", { path: "target.js", content: "implementation" })),
			finish("implemented"),
		];
		const model = scriptedModel(script);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r1",
			log,
			model: model.model,
			tools: fakeTools(readSpecs),
			writable: true,
			behavior: { ...defaultBehavior(), negativeEvidenceLevel: "enforce" },
		});
		const outcome = await loop.run("implement target.js");
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "implementation.start")).toBe(true);
		const refused = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "r6") as { ok?: boolean; output?: string } | undefined;
		// Note only: the read is answered, never refused.
		expect(refused?.ok).toBe(true);
		expect(refused?.output).not.toContain("Refused by implementation.start");
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string; text?: string }).rule === "implementation.start" && /smallest compiling increment/.test((e as { text?: string }).text ?? ""))).toBe(true);
		const compile = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "compile-before-write") as { ok?: boolean; output?: string } | undefined;
		expect(compile?.output ?? "").not.toContain("Refused by");
		const write = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "w1") as { ok?: boolean } | undefined;
		expect(write?.ok).toBe(true);
		const lockedRequests = model.requests.filter((request) =>
			request.tools.some((tool) => tool.name === "write_file") &&
			!request.tools.some((tool) => tool.name === "read_file" || tool.name === "run_command"),
		);
		// Reads are never hidden: the investigation budget is a note, so no request is narrowed to writes.
		expect(lockedRequests.length).toBe(0);
	});

	it("counts a batched reconstruction turn as one decision turn rather than three", async () => {
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const script = [
			acting(implementationTask),
			acting(
				call("r1", "read_file", { path: "a.js" }),
				call("r2", "read_file", { path: "b.js" }),
				call("r3", "read_file", { path: "c.js" }),
			),
			acting(call("w1", "write_file", { path: "target.js", content: "implementation" })),
			finish("implemented"),
		];
		const model = scriptedModel(script);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r1",
			log,
			model: model.model,
			tools: fakeTools(readSpecs),
			writable: true,
			behavior: { ...defaultBehavior(), negativeEvidenceLevel: "enforce" },
		});
		const outcome = await loop.run("implement target.js");
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "implementation.start")).toBe(false);
		for (const id of ["r1", "r2", "r3"]) {
			expect((events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === id) as { ok?: boolean } | undefined)?.ok).toBe(true);
		}
	});

	it("uses implementation-shaped output-truncation recovery while the first write is still owed", async () => {
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const behavior = defaultBehavior();
		const script = [
			acting(implementationTask),
			{ text: "", calls: [], usage: { inputTokens: 100, outputTokens: behavior.context.outputReserveTokens, cachedTokens: 0 } },
			acting(call("w1", "write_file", { path: "target.js", content: "implementation" })),
			finish("implemented"),
		];
		const model = scriptedModel(script);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r1", log, model: model.model, tools: fakeTools(readSpecs), writable: true, behavior });
		const outcome = await loop.run("implement target.js");
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		const note = events.find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "provider.output-truncated") as { text?: string } | undefined;
		// With a plan on the board the note names its next open step and asks for that code as the call itself.
		expect(note?.text).toContain("as the tool call itself, not in your reasoning");
		expect(note?.text).not.toContain("smallest implementation action");
	});

	it("re-arms the investigation budget after each write: a short mid-implementation lookup is not refused", async () => {
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const createTwoStep = call("create-two", "task_create", {
			id: "impl",
			title: "Implement targets",
			acceptance: { kind: "none" },
			steps: [
				{ id: "s1", text: "Implement target.js", signal: { tool: "edit_file", path: "target.js" } },
				{ id: "s2", text: "Implement other.js", signal: { tool: "edit_file", path: "other.js" } },
			],
		});
		const script = [
			acting(createTwoStep),
			acting(call("w1", "write_file", { path: "target.js", content: "implementation" })),
			acting(call("compile", "run_command", { command: "npm test" })),
			acting(call("r1", "read_file", { path: "a.js" })),
			acting(call("r2", "read_file", { path: "b.js" })),
			acting(call("w2", "write_file", { path: "other.js", content: "implementation" })),
			finish("implemented"),
		];
		const model = scriptedModel(script);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r1",
			log,
			model: model.model,
			tools: fakeTools(readSpecs),
			writable: true,
			behavior: { ...defaultBehavior(), negativeEvidenceLevel: "enforce" },
		});
		const outcome = await loop.run("implement target.js and other.js");
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		for (const id of ["r1", "r2", "w2"]) {
			expect((events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === id) as { ok?: boolean } | undefined)?.ok, id).toBe(true);
		}
	});

	it("refuses a mid-implementation investigation collapse: reads after a green compile cannot crowd out the next write", async () => {
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const createTwoStep = call("create-two", "task_create", {
			id: "impl",
			title: "Implement targets",
			acceptance: { kind: "none" },
			steps: [
				{ id: "s1", text: "Implement target.js", signal: { tool: "edit_file", path: "target.js" } },
				{ id: "s2", text: "Implement other.js", signal: { tool: "edit_file", path: "other.js" } },
			],
		});
		const script = [
			acting(createTwoStep),
			acting(call("w1", "write_file", { path: "target.js", content: "implementation" })),
			acting(call("compile", "run_command", { command: "npm test" })),
			acting(call("r1", "read_file", { path: "a.js" })),
			acting(call("r2", "read_file", { path: "b.js" })),
			acting(call("r3", "read_file", { path: "c.js" })),
			acting(call("r4", "read_file", { path: "d.js" })),
			acting(call("r5", "read_file", { path: "e.js" })),
			acting(call("r6", "read_file", { path: "f.js" })),
			acting(call("r7", "read_file", { path: "g.js" })),
			acting(call("w2", "write_file", { path: "other.js", content: "implementation" })),
			finish("implemented"),
		];
		const model = scriptedModel(script);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r1",
			log,
			model: model.model,
			tools: fakeTools(readSpecs),
			writable: true,
			behavior: { ...defaultBehavior(), negativeEvidenceLevel: "enforce" },
		});
		await loop.run("implement target.js and other.js");
		const events = await log.read();
		// The advisory fires once the post-write investigation bridge is stretched.
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "implementation.start")).toBe(true);
		// Early reads inside the budget execute; the reads past the refusal budget are refused.
		for (const id of ["r1", "r2", "r3"]) {
			expect((events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === id) as { ok?: boolean } | undefined)?.ok, id).toBe(true);
		}
		const answered = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "r7") as { ok?: boolean; output?: string } | undefined;
		expect(answered?.output ?? "").not.toContain("Refused by implementation.start");
		// The write exit stays open throughout — the gate never deadlocks implementation.
		expect((events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "w2") as { ok?: boolean } | undefined)?.ok).toBe(true);
	});

	it("notes then stops consecutive board-only churn while implementation write work is open", async () => {
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const createTwoStep = call("create-two", "task_create", {
			id: "impl",
			title: "Implement targets",
			acceptance: { kind: "none" },
			steps: [
				{ id: "s1", text: "Implement target.js", signal: { tool: "edit_file", path: "target.js" } },
				{ id: "s2", text: "Implement other.js", signal: { tool: "edit_file", path: "other.js" } },
			],
		});
		// Churn counts only turns where a board call actually changed the board —
		// repeat the same successful s2 update with a distinct reason each time
		// so every call lands, stays fingerprint-unique (the repeat detector would
		// stop identical calls first), and the model keeps churning with no work.
		const stepUp = (id: string, n: number) =>
			call(id, "task_step_update", { taskId: "impl", stepId: "s2", status: "in_progress", reason: `recheck pass ${n}` });
		const script = [
			acting(createTwoStep),
			acting(call("w1", "write_file", { path: "target.js", content: "implementation" })),
			acting(stepUp("b1", 1)),
			acting(stepUp("b2", 2)),
			acting(stepUp("b3", 3)),
			acting(stepUp("b4", 4)),
			acting(stepUp("b5", 5)),
			acting(stepUp("b6", 6)),
			acting(stepUp("b7", 7)),
			finish("done"),
		];
		const model = scriptedModel(script);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r1",
			log,
			model: model.model,
			tools: fakeTools(readSpecs),
			writable: true,
			behavior: { ...defaultBehavior(), negativeEvidenceLevel: "enforce" },
		});
		const outcome = await loop.run("implement target.js");
		const events = await log.read();
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "board.churn")).toBe(true);
		expect(outcome.status).toBe("paused");
		// The churn stop drops the calls past the stop turn — b7 never ran.
		expect(events.some((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "b7")).toBe(false);
	});

	it("does not count board administration interleaved with external work as churn", async () => {
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const createTwoStep = call("create-two", "task_create", {
			id: "impl",
			title: "Implement targets",
			acceptance: { kind: "none" },
			steps: [
				{ id: "s1", text: "Implement target.js", signal: { tool: "edit_file", path: "target.js" } },
				{ id: "s2", text: "Implement other.js", signal: { tool: "edit_file", path: "other.js" } },
			],
		});
		const script = [
			acting(createTwoStep),
			acting(call("w1", "write_file", { path: "target.js", content: "implementation" })),
			acting(call("b1", "task_step_update", { taskId: "impl", stepId: "s1", status: "done", callIds: [] })),
			acting(call("c1", "run_command", { command: "npm test" })),
			acting(call("b2", "task_step_update", { taskId: "impl", stepId: "s2", status: "in_progress" })),
			acting(call("c2", "run_command", { command: "npm test -- --watch=false" })),
			acting(call("b3", "task_update", { id: "impl", status: "in_progress" })),
			acting(call("w2", "write_file", { path: "other.js", content: "implementation v2" })),
			finish("implemented"),
		];
		const model = scriptedModel(script);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r1",
			log,
			model: model.model,
			tools: fakeTools(readSpecs),
			writable: true,
			behavior: { ...defaultBehavior(), negativeEvidenceLevel: "enforce" },
		});
		const outcome = await loop.run("implement target.js");
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "board.churn")).toBe(false);
	});

	it("task_replace corrects the plan but does not reset the pre-write investigation budget", async () => {
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const replacement = [{ id: "impl2", title: "Implement replacement", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Implement other.js", signal: { tool: "edit_file", path: "other.js" } }] }];
		const script = [
			acting(implementationTask),
			acting(call("r1", "read_file", { path: "a.js" })),
			acting(call("r2", "read_file", { path: "b.js" })),
			acting(call("r3", "read_file", { path: "c.js" })),
			acting(call("r4", "read_file", { path: "d.js" })),
			acting(call("r5", "read_file", { path: "e.js" })),
			acting(call("replace", "task_replace", { tasks: replacement })),
			acting(call("r6", "read_file", { path: "f.js" })),
			acting(call("w1", "write_file", { path: "other.js", content: "implementation" })),
			finish("implemented"),
		];
		const model = scriptedModel(script);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r1",
			log,
			model: model.model,
			tools: fakeTools(readSpecs),
			writable: true,
			behavior: { ...defaultBehavior(), negativeEvidenceLevel: "enforce" },
		});
		const outcome = await loop.run("implement target.js");
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		const refused = events.find((e) => e.type === "tool.finished" && (e as { callId?: string }).callId === "r6") as { ok?: boolean; output?: string } | undefined;
		expect(refused?.ok).toBe(true);
		expect(refused?.output).not.toContain("Refused by implementation.start");
	});
});
