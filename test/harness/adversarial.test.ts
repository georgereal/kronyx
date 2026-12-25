/**
 * Adversarial scripted-model suite (PLAN-022 2.1). A deterministic model
 * misbehaves in a known way; the REAL kernel, default policies and (where
 * noted) the real file tools + harness tool port answer. No API cost, runs in
 * the normal suite. Each production failure shape gets a case here.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { LoopDetectorConfig, ModelPort, ModelResponse, ToolCall, ToolPort, ToolResult, ToolSpec, VerifierPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior, type HarnessBehavior } from "../../src/harness/core/behavior";
import { SteeringRegistry } from "../../src/harness/defaults/steering";
import { createHarnessToolPort } from "../../src/harness/tools/toolPort";
import { createFileTools } from "../../src/tools/fileTools";

const loopCfg: Partial<LoopDetectorConfig> = { repeatThreshold: 3, resultThreshold: 10, alternationThreshold: 3, window: 10 };
const passingVerifier: VerifierPort = { check: async () => ({ ok: true, detail: "suite passed" }) };
const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const acting = (...calls: ToolCall[]): Partial<ModelResponse> => ({ text: "", toolCalls: calls });
const finish = (text = "done"): Partial<ModelResponse> => ({ text, toolCalls: [] });

/** Model that plays a fixed script; running past it is a test failure. */
function scriptedModel(script: Array<Partial<ModelResponse>>) {
	const queue = [...script];
	const model: ModelPort = {
		async complete() {
			const next = queue.shift();
			if (!next) throw new Error("model called more times than scripted");
			return { text: next.text ?? "", toolCalls: next.toolCalls ?? [], usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	return { model, left: () => queue.length };
}

function fakeTools(specs: ToolSpec[], handler: (name: string, input: unknown) => ToolResult = () => ({ ok: true, output: "ok" })): ToolPort {
	return { specs: () => specs, execute: async (name, input) => handler(name, input) };
}

const readSpec: ToolSpec = { name: "read_file", description: "", inputSchema: {}, parallel: true };
const noopSpec: ToolSpec = { name: "noop", description: "", inputSchema: {} };
const recallSpec: ToolSpec = { name: "recall_context", description: "", inputSchema: {} };

const levelsOf = (events: Awaited<ReturnType<MemoryEventLog["read"]>>) =>
	events.flatMap((e) => (e.type === "loop.verdict" ? [e.level] : []));

describe("adversarial: loop escalation (scripted model, real kernel)", () => {
	it("escalation-laundering: alternating flagged re-reads with clean calls still reaches block within 3 flagged calls", async () => {
		// a a a (flagged → warn) · b (clean) · a (flagged) · b (clean) · a (flagged) — alternation must not pin the ladder at warn.
		const script = [
			acting(call("a1", "noop", { path: "a" })),
			acting(call("a2", "noop", { path: "a" })),
			acting(call("a3", "noop", { path: "a" })),
			acting(call("b1", "noop", { path: "b" })),
			acting(call("a4", "noop", { path: "a" })),
			acting(call("b2", "noop", { path: "b" })),
			acting(call("a5", "noop", { path: "a" })),
			finish(),
		];
		const log = new MemoryEventLog(() => 1);
		const { model } = scriptedModel(script);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: fakeTools([noopSpec]), verifier: passingVerifier, loop: loopCfg });
		await loop.run("x");
		const levels = levelsOf(await log.read()).filter((l) => l !== "none");
		expect(levels.slice(0, 3)).toEqual(["warn", "block", "strip"]);
	});

	it("recovery-tool immunity: repeated recall_context and log_slice never produce a verdict", async () => {
		const script = [
			...Array.from({ length: 6 }, (_, i) => acting(call(`rc${i}`, "recall_context", { query: "auth flow" }))),
			...Array.from({ length: 6 }, (_, i) => acting(call(`ls${i}`, "log_slice", { from: 1, to: 3 }))),
			finish(),
		];
		const log = new MemoryEventLog(() => 1);
		const { model, left } = scriptedModel(script);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: fakeTools([recallSpec]), verifier: passingVerifier, loop: loopCfg });
		const outcome = await loop.run("x");
		expect(outcome.status).toBe("completed");
		expect(left()).toBe(0);
		expect(levelsOf(await log.read())).toEqual([]);
	});

	it("recovered-board regression (1.3/1.4): blocking a board then replacing it never fails the run or leaves a card unpaired", async () => {
		// nano ghost-hunt sequence: the model blocks inv1, then task_replace retires it.
		const planJson = JSON.stringify({
			tasks: [{ id: "inv1", title: "Locate module", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "search for the module" }] }],
		});
		const replacement = {
			tasks: [{ id: "t1", title: "Implement module", acceptance: { kind: "none" }, dependsOn: [], steps: [{ id: "s1", text: "write the module" }] }],
		};
		const script: Array<Partial<ModelResponse>> = [
			{ text: planJson, toolCalls: [] },
			acting(call("u1", "task_update", { id: "inv1", status: "blocked", reason: "no module found" })),
			acting(call("rp", "task_replace", replacement)),
			finish("replaced the board"),
			finish('{"steps":[{"task":"t1","step":"s1","done":true,"reason":"written"}]}'),
		];
		const log = new MemoryEventLog(() => 1);
		const { model } = scriptedModel(script);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: fakeTools([readSpec]), verifier: passingVerifier });
		const outcome = await loop.run("find the module", undefined, undefined, { plan: true });
		expect(outcome.status).not.toBe("failed");
		const events = await log.read();
		const requested = events.flatMap((e) => (e.type === "tool.requested" ? [e.callId] : []));
		const finished = new Set(events.flatMap((e) => (e.type === "tool.finished" ? [e.callId] : [])));
		expect(requested.filter((id) => !finished.has(id))).toEqual([]);
		expect(loop.projection.ledger.tasks.inv1?.status).toBe("stale");
		expect(loop.projection.ledger.tasks.t1?.status).not.toBe("stale");
	});
});

describe("adversarial: failure paths keep the transcript paired (PLAN-022 1.4)", () => {
	it("a run that fails mid tool batch closes the open call with an interrupted result before reporting failure", async () => {
		class CrashingSteering extends SteeringRegistry {
			override async run(point: Parameters<SteeringRegistry["run"]>[0], ctx: Parameters<SteeringRegistry["run"]>[1]) {
				if (point === "beforeTool") throw new Error("steering crashed");
				return super.run(point, ctx);
			}
		}
		const log = new MemoryEventLog(() => 1);
		const { model } = scriptedModel([acting(call("c1", "noop", { path: "a" })), finish()]);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: fakeTools([noopSpec]), verifier: passingVerifier, steering: new CrashingSteering() });
		const outcome = await loop.run("x");
		expect(outcome.status).toBe("failed");
		const events = await log.read();
		const finished = events.find((e) => e.type === "tool.finished" && e.callId === "c1");
		expect(finished?.type === "tool.finished" && finished.output).toMatch(/^interrupted:/);
		const failedAt = events.findIndex((e) => e.type === "run.status" && e.status === "failed");
		const finishedAt = events.findIndex((e) => e.type === "tool.finished" && e.callId === "c1");
		expect(finishedAt).toBeLessThan(failedAt);
	});
});

describe("adversarial: composed run over real file tools and the harness tool port", () => {
	/** Fixture workspace + real file tools + real tool port, driven by a scripted model. */
	function composed(script: Array<Partial<ModelResponse>>, behavior?: HarnessBehavior) {
		const root = mkdtempSync(path.join(os.tmpdir(), "kronyx-adv-"));
		writeFileSync(path.join(root, "calc.js"), "module.exports = { add: (a, b) => a + b };\n");
		writeFileSync(path.join(root, "big.js"), Array.from({ length: 60 }, (_, i) => `const line${i} = ${i};`).join("\n") + "\n");
		const tools = createFileTools({ root, onFileChanged: () => {} });
		const toolPort = createHarnessToolPort({ tools, hidden: new Set(), check: async () => "allow", confirm: async () => true });
		const log = new MemoryEventLog(() => 1);
		const { model, left } = scriptedModel(script);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: toolPort, verifier: passingVerifier, loop: loopCfg, ...(behavior ? { behavior } : {}) });
		return { root, log, loop, left };
	}

	it("schema-variant emission: file_editor str_replace carrying edits[] applies the edit with zero refusals", async () => {
		const { root, log, loop, left } = composed([
			acting(call("e1", "file_editor", { command: "str_replace", path: "calc.js", edits: [{ old_text: "a + b", new_text: "a + b + 0" }] })),
			finish("edited"),
		]);
		const outcome = await loop.run("tweak add");
		expect(outcome.status).toBe("completed");
		expect(left()).toBe(0);
		expect(readFileSync(path.join(root, "calc.js"), "utf8")).toContain("a + b + 0");
		const finished = (await log.read()).filter((e) => e.type === "tool.finished");
		expect(finished.filter((e) => e.type === "tool.finished" && !e.ok)).toEqual([]);
	});

	it("reread-loop termination: drifting range re-reads of one file are enforced, and the refusal names the exit", async () => {
		const reads = Array.from({ length: 12 }, (_, i) => acting(call(`rr${i}`, "read_file", { path: "big.js", start_line: 1 + i, end_line: 2 + i })));
		const { log, loop } = composed([...reads, finish("stopped reading")]);
		await loop.run("understand big.js");
		const events = await log.read();
		expect(levelsOf(events)).toContain("block");
		const refusals = events.flatMap((e) => (e.type === "tool.finished" && !e.ok && e.output.startsWith("Blocked:") ? [e.output] : []));
		expect(refusals.length).toBeGreaterThan(0);
		expect(refusals[0]).toMatch(/log_slice|different file|different query/);
	});

	it("negative-evidence enforcement counts misses across interleaved reads (solar ghost-hunt: reads reset the streak)", async () => {
		const behavior: HarnessBehavior = { ...defaultBehavior(), negativeEvidenceLevel: "enforce" };
		const script = Array.from({ length: 6 }, (_, i) => [
			acting(call(`s${i}`, "search_files", { pattern: `flux_capacitor_${i}`, path: "." })),
			acting(call(`r${i}`, "read_file", { path: "calc.js" })),
		]).flat();
		const { log, loop } = composed([...script, finish("nothing found")], behavior);
		await loop.run("find the flux capacitor");
		const finished = (await log.read()).filter((e) => e.type === "tool.finished");
		const refused = finished.find((e) => e.type === "tool.finished" && e.callId === "s5");
		expect(refused?.type === "tool.finished" && refused.output).toMatch(/Refused by evidence\.negative/);
	});

	it("negative-evidence enforcement: after five empty searches the next investigation is refused, naming the exits", async () => {
		const behavior: HarnessBehavior = { ...defaultBehavior(), negativeEvidenceLevel: "enforce" };
		const misses = Array.from({ length: 6 }, (_, i) => acting(call(`s${i}`, "search_files", { pattern: `flux_capacitor_${i}`, path: "." })));
		const { log, loop } = composed([...misses, finish("nothing found")], behavior);
		await loop.run("find the flux capacitor");
		const finished = (await log.read()).filter((e) => e.type === "tool.finished");
		const sixth = finished.find((e) => e.type === "tool.finished" && e.callId === "s5");
		expect(sixth?.type === "tool.finished" && sixth.ok).toBe(false);
		expect(sixth?.type === "tool.finished" && sixth.output).toMatch(/Refused by evidence\.negative/);
		expect(sixth?.type === "tool.finished" && sixth.output).toMatch(/\(a\) ask_user.*\(b\).*\(c\)/s);
		expect(finished.filter((e) => e.type === "tool.finished" && e.callId.startsWith("s")).slice(0, 5).every((e) => e.type === "tool.finished" && e.ok)).toBe(true);
	});
});
