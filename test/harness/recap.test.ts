import { describe, expect, it } from "vitest";
import type { ModelPort, ModelRequest, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { buildContext, COMPACT_CHUNK, KEEP_RECENT_MESSAGES } from "../../src/harness/defaults/context";
import { makeRecap } from "../../src/harness/defaults/recap";
import { initialState } from "../../src/harness/core/projections";

const tools: ToolPort = { specs: () => [], execute: async () => ({ ok: true, output: "" }) };

/** Model that answers recap requests (no tools, system = RECAP) with a brief, and everything else with text. */
function recapModel(opts: { failRecap?: boolean } = {}) {
	const recapCalls: number[] = [];
	const model: ModelPort = {
		complete: async (req) => {
			if (req.tools.length === 0 && req.system.startsWith("You write a brief")) {
				recapCalls.push(1);
				if (opts.failRecap) throw new Error("recap call failed");
				return { text: `RECAP TEXT ${"the agent continued the implementation, edited files, and ran the verification which still fails on the first error cluster; open work remains in the live plan steps. ".repeat(2)}`, toolCalls: [], usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 0 } };
			}
			return { text: "step", toolCalls: [] };
		},
	};
	return { model, recapCalls };
}

async function longHistory(loop: HarnessLoop, n: number) {
	for (let i = 0; i < n; i++) await loop.run(`task ${i}`);
}

/**
 * Recap is manual-only: requestCompact during a run makes the next model call
 * write a recap of everything older than the recent window.
 */
async function historyThenCompact(opts: { failRecap?: boolean } = {}) {
	const { model, recapCalls } = recapModel(opts);
	const log = new MemoryEventLog(() => 1);
	const holder: { loop?: HarnessLoop } = {};
	// The wrapper requests compaction on the Nth main-loop call, mid-run.
	const compactAt = KEEP_RECENT_MESSAGES + COMPACT_CHUNK + 2;
	let calls = 0;
	const wrapped: ModelPort = {
		complete: async (req: ModelRequest) => {
			if (req.tools.length) {
				calls++;
				if (calls === compactAt) holder.loop?.requestCompact();
			}
			return model.complete(req);
		},
	};
	const loop = new HarnessLoop({ runId: "r", log, model: wrapped, tools });
	holder.loop = loop;
	await longHistory(loop, compactAt + 2);
	return { loop, log, recapCalls };
}

describe("recap compaction (step 6, manual only)", () => {
	it("writes one recap on manual compact and the projection then uses it", async () => {
		const { loop, log, recapCalls } = await historyThenCompact();
		const recaps = (await log.read()).filter((e) => e.type === "context.recap");
		expect(recaps.length).toBeGreaterThanOrEqual(1);
		expect(recaps.length).toBe(recapCalls.length);
		const compactions = (await log.read()).filter((e) => e.type === "context.compaction");
		expect(compactions).toHaveLength(recaps.length);
		expect(compactions[0]).toMatchObject({ record: { scope: "interaction_history", modelGenerated: true, version: 1 } });
		const ctx = buildContext(loop.projection, tools.specs());
		expect(ctx.messages[0]).toMatchObject({ kind: "system", text: expect.stringContaining("RECAP TEXT") });
	});

	it("a failed recap writes no event and leaves the older messages digested", async () => {
		const { loop, log } = await historyThenCompact({ failRecap: true });
		expect((await log.read()).some((e) => e.type === "context.recap")).toBe(false);
		expect(loop.projection.recap).toBeUndefined();
	});

	it("the recap's tokens count against the session counters", async () => {
		const { loop } = await historyThenCompact();
		expect(loop.projection.counters.inputTokens).toBeGreaterThanOrEqual(10);
	});

	it("does not recap automatically as the history grows", async () => {
		const { model } = recapModel();
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools });
		await longHistory(loop, KEEP_RECENT_MESSAGES + COMPACT_CHUNK + 8);
		expect((await log.read()).some((e) => e.type === "context.recap")).toBe(false);
	});

	it("makeRecap returns undefined for an empty model answer", async () => {
		const model: ModelPort = { complete: async () => ({ text: "   ", toolCalls: [] }) };
		expect(await makeRecap(model, undefined, [])).toBeUndefined();
	});

	it("the recap replaces covered messages in the request and keeps the rest", () => {
		const filler = (i: number) => ({ kind: "assistant" as const, text: `a${i}`, toolCalls: [], seq: i + 1 });
		const state = { ...initialState(), messages: Array.from({ length: 30 }, (_, i) => filler(i)), recap: { covers: 16, text: "R" } };
		const ctx = buildContext(state, []);
		expect(ctx.messages[0]).toMatchObject({ kind: "system", text: expect.stringContaining("R") });
		expect(ctx.messages[1]).toMatchObject({ kind: "assistant", text: "a16" });
	});

	it("an interaction recap never drops covered user inputs — the active objective and constraints are always retained", () => {
		const messages = [
			{ kind: "user" as const, text: "build the feature", seq: 1 },
			...Array.from({ length: 28 }, (_, i) => ({ kind: "assistant" as const, text: `a${i}`, toolCalls: [], seq: i + 2 })),
		];
		const state = { ...initialState(), messages, recap: { covers: 16, text: "R", scope: "interaction_history" as const } };
		const ctx = buildContext(state, []);
		expect(ctx.messages[0]).toMatchObject({ kind: "system", text: expect.stringContaining("R") });
		// The verbatim user input is re-injected right after the recap, before the uncovered tail.
		expect(ctx.messages[1]).toMatchObject({ kind: "user", text: "build the feature" });
		expect(ctx.messages[2]).toMatchObject({ kind: "assistant", text: "a15" });
	});

	it("a task-closeout recap supersedes prior user inputs — cross-task context stays compact", () => {
		const messages = [
			{ kind: "user" as const, text: "finished task objective", seq: 1 },
			...Array.from({ length: 28 }, (_, i) => ({ kind: "assistant" as const, text: `a${i}`, toolCalls: [], seq: i + 2 })),
			{ kind: "user" as const, text: "new objective", seq: 31 },
		];
		const state = {
			...initialState(),
			messages,
			recap: { covers: 29, text: "R", scope: "task_closeout" as const },
			closeoutCovers: 29,
		};
		const ctx = buildContext(state, []);
		expect(ctx.messages[0]).toMatchObject({ kind: "system", text: expect.stringContaining("R") });
		// The finished task's objective stays compacted; the uncovered tail begins with the new objective.
		expect(ctx.messages.some((m) => m.kind === "user" && m.text === "finished task objective")).toBe(false);
		expect(ctx.messages[1]).toMatchObject({ kind: "user", text: "new objective" });
	});
});

describe("factual recap (transient refusals, third person)", () => {
	it("rewrites a refused tool line as a transient rule refusal with no body", async () => {
		const { transcriptOf } = await import("../../src/context/adapters/harnessRecap");
		const text = transcriptOf(undefined, [
			{ kind: "tool", name: "read_file", ok: false, output: "Refused by implementation.verify-before-reconstruction: read after evidence", seq: 42, callId: "c1" },
			{ kind: "tool", name: "run_command", ok: false, output: "exit 1\nsome real error", seq: 43, callId: "c2" },
		]);
		expect(text).toContain("tool read_file refused by harness rule implementation.verify-before-reconstruction (seq 42) — transient, not a capability limit");
		expect(text).not.toContain("read after evidence");
		expect(text).toContain("tool run_command failed (seq 43): exit 1");
	});

	it("RECAP_SYSTEM instructs third-person facts and transient-refusal handling", async () => {
		const { RECAP_SYSTEM } = await import("../../src/context/adapters/harnessRecap");
		expect(RECAP_SYSTEM).toContain("third person");
		expect(RECAP_SYSTEM).toContain("transient");
		expect(RECAP_SYSTEM).toContain("pass/fail");
		expect(RECAP_SYSTEM).toContain("300 words");
	});
});

describe("recap sanitation", () => {
	const toolCallReply = (text: string) => ({
		complete: async () => ({ text, toolCalls: [], usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 0 } }),
	}) as ModelPort;
	const stateWith = (messages: import("../../src/harness/core/projections").Message[]) => ({ ...initialState(), messages });

	it("a reply that is only leaked tool-call syntax falls back to the deterministic recap", async () => {
		const model = toolCallReply("Let me read the file.<|tool_call:start|>name: read_file<|tool_arg:start|>name: path: x.ts<|tool_arg:end|><|tool_call:end|>");
		const state = stateWith([
			{ kind: "user", text: "stream the xlsx reader", seq: 1 },
			{ kind: "assistant", text: "writing", toolCalls: [{ callId: "w", name: "write_file", input: { path: "a.java" } }], seq: 2 },
			{ kind: "tool", callId: "w", name: "write_file", ok: true, output: "Created", seq: 3 },
			{ kind: "assistant", text: "verifying", toolCalls: [{ callId: "v", name: "run_command", input: { command: "mvn test" } }], seq: 4 },
			{ kind: "tool", callId: "v", name: "run_command", ok: false, output: "exit 1\nFoo.java:12 error: cannot find symbol", seq: 5 },
		]);
		const recap = await makeRecap(model, undefined, [], undefined, undefined, state);
		expect(recap?.modelGenerated).toBe(false);
		expect(recap?.text).toContain("Objective: stream the xlsx reader");
		expect(recap?.text).toContain("a.java ×1");
		expect(recap?.text).toContain("`mvn test` → fail");
		expect(recap?.text).toContain("cannot find symbol");
		expect(recap?.text).not.toContain("<|tool_");
	});

	it("a clean long brief is kept", async () => {
		const model = toolCallReply(`The agent replaced the xlsx read path with a streaming XSSF reader in src/main/java/com/threadestimator/ExcelReader.java. ` +
			`mvn test last failed with "constructor ExcelReader cannot be applied to given types" at ThreadEstimator.java:25. ` +
			`Open work: wire the streaming reader into the public read API and add multi-row and formula tests, then re-verify.`);
		const recap = await makeRecap(model, undefined, [], undefined, undefined, stateWith([]));
		expect(recap?.modelGenerated).toBe(true);
		expect(recap?.text).toContain("streaming XSSF reader");
	});

	it("a mixed reply is stripped and kept when enough real text remains", async () => {
		const model = toolCallReply(`The agent is mid-implementation of the streaming xlsx reader in ExcelReader.java; the last mvn compile failed on the event API signatures.<|tool_call:start|>name: read_file<|tool_call:end|> Next it must fix the imports, then recompile and extend the formula tests.`);
		const recap = await makeRecap(model, undefined, [], undefined, undefined, stateWith([]));
		expect(recap?.modelGenerated).toBe(true);
		expect(recap?.text).not.toContain("<|tool_");
		expect(recap?.text).toContain("streaming xlsx reader");
	});
});
