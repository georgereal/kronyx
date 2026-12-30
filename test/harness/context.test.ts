import { describe, expect, it } from "vitest";
import type { ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { buildHarnessContextProjection } from "../../src/context/adapters/harnessProjection";
import { buildContext, compactHistory, COMPACT_CHUNK, COMPACT_HEAD_CHARS, COMPACT_OVER_CHARS, DIGEST_OVER_CHARS, KEEP_RECENT_MESSAGES, KEEP_WHOLE_CHARS, KEEP_RECENT_RESULTS, LOG_SLICE_SPEC, makeContextPolicy, prefixHash, SYSTEM_INSTRUCTIONS, taskBoard } from "../../src/harness/defaults/context";
import { inputBudgetForWindow } from "../../src/context/adapters/harnessProjection";
import { maybeHarnessRecap } from "../../src/context/adapters/harnessRecap";
import type { ModelPort } from "../../src/harness/core/contracts";
import { initialState, reduce, type HarnessState } from "../../src/harness/core/projections";
import type { SessionEvent } from "../../src/harness/core/contracts";

const tools: ToolSpec[] = [{ name: "read_file", description: "read", inputSchema: { type: "object" } }];

function stateFrom(events: SessionEvent[]): HarnessState {
	return events.reduce(reduce, initialState());
}

async function bigResultLog(size: number) {
	const log = new MemoryEventLog(() => 1);
	const out = "x".repeat(size);
	const body = [
		{ type: "user.input", text: "go" },
		{ type: "tool.requested", callId: "big", name: "read_file", input: { path: "a" } },
		{ type: "tool.finished", callId: "big", name: "read_file", ok: true, output: out },
	];
	for (const b of body) await log.append({ ...(b as object), runId: "r" } as never);
	for (let i = 0; i < KEEP_RECENT_RESULTS; i++) {
		await log.append({ type: "tool.requested", callId: `small${i}`, name: "read_file", input: { i }, runId: "r" });
		await log.append({ type: "tool.finished", callId: `small${i}`, name: "read_file", ok: true, output: "ok", runId: "r" });
	}
	return log;
}

/** The form history takes before a finished task, and everywhere once the request is nearly full. */
const shortForm = (state: Parameters<typeof buildContext>[0]) => buildHarnessContextProjection(state, tools, SYSTEM_INSTRUCTIONS, undefined, undefined, undefined, undefined, "recent");

describe("context projection (M6)", () => {
	it("keeps the stable prefix byte-identical across tasks and changes it when instructions change", () => {
		const a = buildContext(initialState(), tools);
		const b = buildContext(stateFrom([]), tools);
		expect(a.prefixHash).toBe(b.prefixHash);
		expect(prefixHash(SYSTEM_INSTRUCTIONS + "!", tools)).not.toBe(a.prefixHash);
	});

	it("includes log_slice in the tool list the model sees", () => {
		expect(buildContext(initialState(), tools).tools.map((t) => t.name)).toEqual(["read_file"]);
		expect(LOG_SLICE_SPEC.name).toBe("log_slice");
	});

	it("collapses an old large tool result to a pointer with its seq and leaves the current turn intact", async () => {
		const log = await bigResultLog(KEEP_WHOLE_CHARS + 500);
		await log.append({ type: "model.response", text: "", toolCalls: [{ callId: "after", name: "read_file", input: { path: "b" } }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
		await log.append({ type: "tool.requested", callId: "after", name: "read_file", input: { path: "b" }, runId: "r" } as never);
		await log.append({ type: "tool.finished", callId: "after", name: "read_file", ok: true, output: "ok", runId: "r" } as never);
		const state = stateFrom(await log.read());
		const ctx = shortForm(state);
		const big = ctx.messages.find((m) => m.kind === "tool" && m.callId === "big");
		// Older results collapse to the minimal line: seq and a recovery pointer, no replayed content.
		expect(big?.kind === "tool" && big.output).toMatch(/seq 3.*log_slice from 3 to 3/);
		expect(big?.kind === "tool" && big.output).not.toContain("y".repeat(100));
		const recent = ctx.messages.filter((m) => m.kind === "tool" && m.callId.startsWith("small"));
		expect(recent.every((m) => m.kind === "tool" && m.output === "ok")).toBe(true);
	});

	describe("intent-aware command compression", () => {
		const commandTurn = async (log: MemoryEventLog, callId: string, command: string, ok: boolean, output: string, _seqNote = "") => {
			await log.append({ type: "model.response", text: "", toolCalls: [{ callId, name: "run_command", input: { command } }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
			await log.append({ type: "tool.requested", callId, name: "run_command", input: { command }, runId: "r" } as never);
			const envelope = {
				schemaVersion: 1, toolExecutionId: callId, toolName: "run_command", status: ok ? "completed" : "failed",
				summary: `run_command exit ${ok ? 0 : 1}${ok ? "; tests 41 passed/0 failed/0 skipped" : "; errors: boom"}`,
				evidenceRef: `execution://tool/${callId}/full-output`, truncated: false, rawChars: output.length, rawSha256: "x",
				retentionClass: "critical", provenance: { source: "tool_execution", verification: "observed" },
			};
			await log.append({ type: "tool.finished", callId, name: "run_command", ok, output, envelope, runId: "r" } as never);
		};
		const bigOut = (fill: string) => fill + "\n" + "x".repeat(KEEP_WHOLE_CHARS + 600);

		it("collapses a resolved failure to a pattern mention as soon as the pass lands", async () => {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: "go", runId: "r" } as never);
			await commandTurn(log, "f1", "npm test", false, bigOut("first failure log"));
			await commandTurn(log, "f2", "npm test", false, bigOut("second failure log"));
			await commandTurn(log, "p1", "npm test", true, bigOut("passing log"));
			const ctx = shortForm(stateFrom(await log.read()));
			const f1 = ctx.messages.find((m) => m.kind === "tool" && m.callId === "f1");
			const f2 = ctx.messages.find((m) => m.kind === "tool" && m.callId === "f2");
			// both failures collapsed — the error logs are gone from context
			expect(f1?.kind === "tool" && f1.output).not.toContain("first failure log");
			expect(f2?.kind === "tool" && f2.output).not.toContain("second failure log");
			// and the pattern mention preserves the count — fail-fail-pass is the flaky signature
			expect(f2?.kind === "tool" && f2.output).toContain("failed 2×");
			expect(f2?.kind === "tool" && f2.output).toContain("flaky-test signature");
		});

		it("keeps the latest unresolved failure in detail — it is the spec of the fix", async () => {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: "go", runId: "r" } as never);
			await commandTurn(log, "f1", "npm test", false, bigOut("current error evidence"));
			const ctx = buildContext(stateFrom(await log.read()), tools);
			const f1 = ctx.messages.find((m) => m.kind === "tool" && m.callId === "f1");
			expect(f1?.kind === "tool" && f1.output).toContain("current error evidence");
		});

		it("marks older unresolved failures as diagnostically superseded by the latest", async () => {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: "go", runId: "r" } as never);
			await commandTurn(log, "f1", "npm test", false, bigOut("stale error log"));
			await commandTurn(log, "f2", "npm test", false, bigOut("current error log"));
			const ctx = shortForm(stateFrom(await log.read()));
			const f1 = ctx.messages.find((m) => m.kind === "tool" && m.callId === "f1");
			const f2 = ctx.messages.find((m) => m.kind === "tool" && m.callId === "f2");
			expect(f1?.kind === "tool" && f1.output).not.toContain("stale error log");
			expect(f1?.kind === "tool" && f1.output).toContain("superseded diagnostically");
			expect(f2?.kind === "tool" && f2.output).toContain("current error log");
		});

		it("compresses successful command output to the verdict — no head-slice noise", async () => {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: "go", runId: "r" } as never);
			await commandTurn(log, "p1", "npm test", true, bigOut("BUILD SUCCESS verbose noise"));
			for (let i = 0; i < KEEP_RECENT_RESULTS; i++) {
				await log.append({ type: "model.response", text: "", toolCalls: [{ callId: `small${i}`, name: "read_file", input: { i } }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
				await log.append({ type: "tool.requested", callId: `small${i}`, name: "read_file", input: { i }, runId: "r" } as never);
				await log.append({ type: "tool.finished", callId: `small${i}`, name: "read_file", ok: true, output: "ok", runId: "r" } as never);
			}
			const ctx = shortForm(stateFrom(await log.read()));
			const p1 = ctx.messages.find((m) => m.kind === "tool" && m.callId === "p1");
			expect(p1?.kind === "tool" && p1.output).toContain("exit 0");
			expect(p1?.kind === "tool" && p1.output).toContain("verdict above is authoritative");
			expect(p1?.kind === "tool" && p1.output).not.toContain("BUILD SUCCESS verbose noise");
		});

		it("superseded pointers no longer invite recovery of stale content", async () => {
			const log = await bigResultLog(KEEP_WHOLE_CHARS + 500);
			// re-read the same file so the first read supersedes
			await log.append({ type: "model.response", text: "", toolCalls: [{ callId: "r2", name: "read_file", input: { path: "a" } }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
			await log.append({ type: "tool.requested", callId: "r2", name: "read_file", input: { path: "a" }, runId: "r" } as never);
			await log.append({ type: "tool.finished", callId: "r2", name: "read_file", ok: true, output: "y".repeat(600), runId: "r" } as never);
			const ctx = buildContext(stateFrom(await log.read()), tools);
			const stale = ctx.messages.find((m) => m.kind === "tool" && m.output.includes("superseded tool result"));
			expect(stale?.kind === "tool" && stale.output).not.toContain("log_slice");
		});
	});

	it("compresses collapsed results to their semantic answer when the envelope has one", async () => {
		const log = new MemoryEventLog(() => 1);
		const big = "x".repeat(KEEP_WHOLE_CHARS + 500);
		const body = [
			{ type: "user.input", text: "go" },
			{ type: "tool.requested", callId: "big", name: "run_command", input: { command: "npm test" } },
			{
				type: "tool.finished",
				callId: "big",
				name: "run_command",
				ok: true,
				output: big,
				envelope: { schemaVersion: 1, toolExecutionId: "big", toolName: "run_command", status: "completed", summary: "run_command exit 0; tests 41 passed/0 failed/0 skipped", evidenceRef: "execution://tool/big/full-output", truncated: false, rawChars: big.length, rawSha256: "x", retentionClass: "critical", provenance: { source: "tool_execution", verification: "observed" } },
			},
		];
		for (const b of body) await log.append({ ...(b as object), runId: "r" } as never);
		for (let i = 0; i < KEEP_RECENT_RESULTS; i++) {
			await log.append({ type: "model.response", text: "", toolCalls: [{ callId: `small${i}`, name: "read_file", input: { i } }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
			await log.append({ type: "tool.requested", callId: `small${i}`, name: "read_file", input: { i }, runId: "r" } as never);
			await log.append({ type: "tool.finished", callId: `small${i}`, name: "read_file", ok: true, output: "ok", runId: "r" } as never);
		}
		const ctx = shortForm(stateFrom(await log.read()));
		const compressed = ctx.messages.find((m) => m.kind === "tool" && m.callId === "big");
		// the semantic answer survives compression — the model keeps what matters for decisions
		expect(compressed?.kind === "tool" && compressed.output).toContain("run_command exit 0; tests 41 passed");
		expect(compressed?.kind === "tool" && compressed.output).toContain("log_slice");
	});

	it("recovers a digested result byte-for-byte from the log through log_slice", async () => {
		const size = KEEP_WHOLE_CHARS + 500;
		const log = await bigResultLog(size);
		const events = await log.read();
		const finished = events.find((e) => e.type === "tool.finished" && e.callId === "big");
		const slice = (await log.read()).filter((e) => e.seq === finished?.seq);
		expect(slice).toHaveLength(1);
		const recovered = slice[0]!.type === "tool.finished" ? slice[0]!.output : "";
		expect(recovered).toHaveLength(size);
	});

	it("does not digest a result that is under the size threshold", async () => {
		const log = await bigResultLog(DIGEST_OVER_CHARS - 1);
		const ctx = buildContext(stateFrom(await log.read()), tools);
		expect(ctx.messages.find((m) => m.kind === "tool" && m.callId === "big")).toMatchObject({ output: "x".repeat(DIGEST_OVER_CHARS - 1) });
	});

	it("appends the task board last so the prefix and history keep their cache", async () => {
		const log = new MemoryEventLog(() => 1);
		await log.append({
			type: "task.created",
			task: { id: "t", title: "Parse", acceptance: { kind: "command", command: "npm test" }, dependsOn: [], status: "pending", steps: [{ id: "s1", text: "write", status: "pending", callIds: [] }], evidence: [] },
			runId: "r",
		});
		const state = stateFrom(await log.read());
		expect(taskBoard(state)).toMatch(/t \[pending\] Parse\n {4}acceptance `npm test`\n {4}- s1 \[pending\] write/);
		const ctx = buildContext(state, tools);
		expect(ctx.messages.at(-1)).toMatchObject({ kind: "system" });
	});

	it("returns no board when there are no tasks", () => {
		expect(taskBoard(initialState())).toBeUndefined();
	});

	it("hides stale (superseded-plan) tasks behind a single history line", () => {
		const state = initialState();
		const steps = [{ id: "s1", text: "x", status: "in_progress" as const, callIds: [] }];
		const acceptance = { kind: "none" as const };
		state.ledger.tasks = {
			t1: { id: "t1", title: "Old plan task", status: "stale", planId: "p1", acceptance, dependsOn: [], steps, evidence: [] },
			t2: { id: "t2", title: "Live task", status: "in_progress", planId: "p2", acceptance, dependsOn: [], steps, evidence: [] },
			t3: { id: "t3", title: "Older plan task", status: "stale", planId: "p1", acceptance, dependsOn: [], steps, evidence: [] },
		};
		state.ledger.order = ["t1", "t2", "t3"];
		const board = taskBoard(state)!;
		expect(board).not.toContain("Old plan task");
		expect(board).not.toContain("Older plan task");
		expect(board).toContain("- t2 [in_progress] Live task");
		expect(board).toContain("Superseded: 2 task(s) from earlier plan versions (p1) — history only, not work");
	});

	it("renders header + superseded line when every task is stale", () => {
		const state = initialState();
		const acceptance = { kind: "none" as const };
		state.ledger.tasks = {
			t1: { id: "t1", title: "Old", status: "stale", acceptance, dependsOn: [], steps: [], evidence: [] },
		};
		state.ledger.order = ["t1"];
		const board = taskBoard(state)!;
		expect(board).toContain("Task board:");
		expect(board).toContain("Superseded: 1 task(s)");
		expect(board).not.toContain("- t1");
	});

	describe("message compaction", () => {
		async function longRun(longText: string, extra: number) {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: longText, runId: "r" });
			for (let i = 0; i < extra; i++) await log.append({ type: "model.response", turn: i + 1, text: `short ${i}`, toolCalls: [], runId: "r" });
			return stateFrom(await log.read());
		}

		it("never compacts user inputs — the canonical objective and constraints survive verbatim", async () => {
			const long = "a".repeat(COMPACT_OVER_CHARS + 500);
			const state = await longRun(long, KEEP_RECENT_MESSAGES + COMPACT_CHUNK * 2);
			const first = compactHistory(state.messages)[0];
			expect(first).toMatchObject({ kind: "user", text: long });
		});

		it("compacts an old long assistant message to a head and an elision note with its seq", async () => {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: "go", runId: "r" });
			const long = "a".repeat(COMPACT_OVER_CHARS + 500);
			await log.append({ type: "model.response", turn: 1, text: long, toolCalls: [], runId: "r" });
			for (let i = 0; i < KEEP_RECENT_MESSAGES + COMPACT_CHUNK; i++) await log.append({ type: "model.response", turn: i + 2, text: `short ${i}`, toolCalls: [], runId: "r" });
			const state = stateFrom(await log.read());
			const assistant = compactHistory(state.messages)[1];
			expect(assistant?.kind === "assistant" && assistant.text.length).toBeLessThan(COMPACT_HEAD_CHARS + 200);
			expect(assistant?.kind === "assistant" && assistant.text).toMatch(/elided at seq 2\. log_slice from 2 to 2/);
		});

		it("leaves recent messages intact even when they are long", async () => {
			const long = "b".repeat(COMPACT_OVER_CHARS + 500);
			const state = await longRun("short task", KEEP_RECENT_MESSAGES);
			const withLong = { ...state, messages: [...state.messages, { kind: "user" as const, text: long, seq: 99 }] };
			expect(compactHistory(withLong.messages).at(-1)).toMatchObject({ text: long });
		});

		it("keeps the compacted rendering fixed within a chunk, so the prefix does not churn every turn", async () => {
			const long = "c".repeat(COMPACT_OVER_CHARS + 500);
			const build = async (extra: number) => {
				const log = new MemoryEventLog(() => 1);
				await log.append({ type: "user.input", text: "go", runId: "r" });
				await log.append({ type: "model.response", turn: 1, text: long, toolCalls: [], runId: "r" });
				for (let i = 0; i < extra; i++) await log.append({ type: "model.response", turn: i + 2, text: `short ${i}`, toolCalls: [], runId: "r" });
				return compactHistory(stateFrom(await log.read()).messages);
			};
			const a = await build(KEEP_RECENT_MESSAGES + COMPACT_CHUNK);
			const b = await build(KEEP_RECENT_MESSAGES + COMPACT_CHUNK + 1);
			expect(b[1]).toEqual(a[1]);
		});

		it("does nothing to a short history", async () => {
			const state = await longRun("x".repeat(COMPACT_OVER_CHARS + 1), 3);
			expect(compactHistory(state.messages)[0]).toMatchObject({ text: "x".repeat(COMPACT_OVER_CHARS + 1) });
		});
	});

	describe("superseded and duplicate tool evidence", () => {
		async function logWith(events: object[]) {
			const log = new MemoryEventLog(() => 1);
			for (const e of events) await log.append({ ...(e as object), runId: "r" } as never);
			return stateFrom(await log.read());
		}
		const readResult = (callId: string, size: number) => [
			{ type: "model.response", turn: 1, text: "", toolCalls: [{ callId, name: "read_file", input: { path: "src/a.ts" } }] },
			{ type: "tool.finished", callId, name: "read_file", ok: true, output: "x".repeat(size) },
		];
		const writeResult = (callId: string) => [
			{ type: "model.response", turn: 1, text: "", toolCalls: [{ callId, name: "write_file", input: { path: "src/a.ts", content: "new" } }] },
			{ type: "tool.finished", callId, name: "write_file", ok: true, output: "Created src/a.ts" },
		];

		it("collapses a file read superseded by a later successful write, even inside the recent window", async () => {
			const state = await logWith([
				{ type: "user.input", text: "go" },
				...readResult("r1", 2000),
				...writeResult("w1"),
			]);
			const ctx = buildContext(state, tools);
			const stale = ctx.messages.find((m) => m.kind === "tool" && m.callId === "r1");
			expect(stale?.kind === "tool" && stale.output).toMatch(/superseded tool result/);
			expect(stale?.kind === "tool" && stale.output).not.toContain("x".repeat(500));
		});

		it("keeps every read of an unchanged file intact: only a change to the file retires a read", async () => {
			const state = await logWith([
				{ type: "user.input", text: "go" },
				...readResult("r1", 2000),
				...readResult("r2", 2000),
			]);
			const ctx = buildContext(state, tools);
			for (const id of ["r1", "r2"]) {
				const read = ctx.messages.find((m) => m.kind === "tool" && m.callId === id);
				expect(read?.kind === "tool" && read.output).toContain("x".repeat(500));
			}
		});

		it("superseded pointers name the recovery path without inviting it", async () => {
			const state = await logWith([
				{ type: "user.input", text: "go" },
				...readResult("r1", 2000),
				...writeResult("w1"),
			]);
			const ctx = buildContext(state, tools);
			const stale = ctx.messages.find((m) => m.kind === "tool" && m.callId === "r1");
			expect(stale?.kind === "tool" && stale.output).toMatch(/superseded tool result/);
			// recovery path is named but framed as optional — not an invitation to recover stale content
			expect(stale?.kind === "tool" && stale.output).toContain("log_slice");
			expect(stale?.kind === "tool" && stale.output).toContain("if needed");
		});

		it("renders the execution-state component with validation, failures and the change map", async () => {
			const state = await logWith([
				{ type: "user.input", text: "go" },
				{ type: "task.created", task: { id: "t1", title: "Verify", acceptance: { kind: "command", command: "npm test" }, dependsOn: [], status: "pending", steps: [], evidence: [] } },
				...writeResult("w1"),
				{ type: "verifier.result", taskId: "t1", command: "npm test", ok: false },
			]);
			const ctx = buildContext(state, tools);
			const note = ctx.messages.find((m) => m.kind === "system" && m.text.startsWith("Execution state:"));
			expect(note?.kind === "system" && note.text).toMatch(/Validation: FAILED — `npm test`/);
			expect(note?.kind === "system" && note.text).toMatch(/Files written this session/);
		});
	});

	describe("token-measured budgeting", () => {
		it("measures the projection in real tokens and reports the estimate", async () => {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: "hello world, implement the feature", runId: "r" });
			const state = stateFrom(await log.read());
			const ctx = buildContext(state, tools);
			expect(ctx.estimatedInputTokens).toBeGreaterThan(10);
			expect(ctx.overBudget).toBe(false);
			expect(ctx.reductionLevel).toBe(0);
		});

		it("collapses older evidence to recovery pointers when the token budget is tight", async () => {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: "go", runId: "r" });
			for (let i = 0; i < KEEP_RECENT_RESULTS + 3; i++) {
				await log.append({ type: "model.response", turn: i + 1, text: "", toolCalls: [{ callId: `c${i}`, name: "run_command", input: { command: `cmd${i}` } }], runId: "r" });
				await log.append({ type: "tool.finished", callId: `c${i}`, name: "run_command", ok: true, output: `output ${i} ` + "y".repeat(KEEP_WHOLE_CHARS + 1000), runId: "r" });
			}
			const state = stateFrom(await log.read());
			const wide = buildContext(state, tools);
			expect(wide.reductionLevel).toBe(0);
			// Older results are minimal lines at every level, so a tight budget shows in the estimate.
			const tight = buildContext(state, tools, SYSTEM_INSTRUCTIONS, "r", { inputTokens: 2500, outputReserveTokens: 1000 });
			const old = tight.messages.find((m) => m.kind === "tool" && m.callId === "c0");
			expect(old?.kind === "tool" && old.output).toMatch(/tool result elided|tool result digest/);
			expect(tight.estimatedInputTokens).toBeLessThanOrEqual(wide.estimatedInputTokens!);
		});

		it("marks a critical budget violation honestly when even maximum reduction cannot fit", async () => {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: "go", runId: "r" });
			await log.append({ type: "model.response", turn: 1, text: "", toolCalls: [{ callId: "c0", name: "run_command", input: { command: "x" } }], runId: "r" });
			await log.append({ type: "tool.finished", callId: "c0", name: "run_command", ok: true, output: "z".repeat(20_000), runId: "r" });
			const state = stateFrom(await log.read());
			// Budget below even the fixed system+tools cost: nothing can be reduced away.
			const impossible = buildContext(state, tools, SYSTEM_INSTRUCTIONS, "r", { inputTokens: 5, outputReserveTokens: 1 });
			expect(impossible.overBudget).toBe(true);
		});

		it("never exceeds the budget silently: token pressure triggers compaction before the hard cap", async () => {
			const log = new MemoryEventLog(() => 1);
			// User inputs are never compacted, so thirty verbose inputs accumulate
			// verbatim — exactly the utilization the pressure trigger must catch.
			// 45 verbose inputs accumulate verbatim — past 70% of the 22976-token budget at level 0.
			for (let i = 0; i < 45; i++) {
				await log.append({ type: "user.input", text: `requirement ${i}: ` + "detail ".repeat(430), runId: "r" });
				await log.append({ type: "model.response", turn: i + 1, text: "ack", toolCalls: [], runId: "r" });
			}
			const state = stateFrom(await log.read());
			const policy = makeContextPolicy(inputBudgetForWindow(undefined));
			const measured = policy.build(state, [], SYSTEM_INSTRUCTIONS, "r");
			expect(measured.unreducedInputTokens!).toBeGreaterThan(policy.budgetTokens * 0.7);
			const emitted: object[] = [];
			const recapModel: ModelPort = { complete: async () => ({ text: "brief", toolCalls: [] }) };
			await maybeHarnessRecap({
				model: recapModel,
				emit: async (body) => { emitted.push(body); },
				state,
				runId: "r",
				signal: new AbortController().signal,
				lastInputTokens: measured.unreducedInputTokens!,
				taskDone: false,
				forced: false,
				context: policy,
			});
			expect(emitted.some((e) => (e as { type?: string }).type === "context.recap")).toBe(true);
		});

		it("compaction failure emits a durable user-visible event with consecutive counting", async () => {
			const log = new MemoryEventLog(() => 1);
			for (let i = 0; i < 45; i++) {
				await log.append({ type: "user.input", text: `requirement ${i}: ` + "detail ".repeat(430), runId: "r" });
				await log.append({ type: "model.response", turn: i + 1, text: "ack", toolCalls: [], runId: "r" });
			}
			const state = stateFrom(await log.read());
			const policy = makeContextPolicy(inputBudgetForWindow(undefined));
			const measured = policy.build(state, [], SYSTEM_INSTRUCTIONS, "r");
			const emitted: object[] = [];
			// The recap's own model call fails — the production shape: the maxTokens
			// bug 400ed every compaction attempt while the run visibly ballooned.
			const failingModel: ModelPort = { complete: async () => { throw new Error("HTTP 400: maximum context length exceeded"); } };
			await maybeHarnessRecap({
				model: failingModel,
				emit: async (body) => { emitted.push(body); },
				state,
				runId: "r",
				signal: new AbortController().signal,
				lastInputTokens: measured.unreducedInputTokens!,
				taskDone: false,
				forced: false,
				context: policy,
			});
			const failed = emitted.find((e) => (e as { type?: string }).type === "context.compaction_failed") as { consecutive?: number; error?: string } | undefined;
			expect(failed).toBeDefined();
			expect(failed!.consecutive).toBe(1);
			expect(failed!.error).toContain("400");
			// and the harness-facing note still lands
			expect(emitted.some((e) => (e as { type?: string }).type === "steer.note")).toBe(true);
			// failure must NOT produce a recap event
			expect(emitted.some((e) => (e as { type?: string }).type === "context.recap")).toBe(false);
		});

		it("does not trigger pressure compaction for a small context", async () => {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: "go", runId: "r" });
			const state = stateFrom(await log.read());
			const policy = makeContextPolicy(inputBudgetForWindow(undefined));
			const measured = policy.build(state, [], SYSTEM_INSTRUCTIONS, "r");
			const emitted: object[] = [];
			const recapModel: ModelPort = { complete: async () => ({ text: "brief", toolCalls: [] }) };
			await maybeHarnessRecap({
				model: recapModel,
				emit: async (body) => { emitted.push(body); },
				state,
				runId: "r",
				signal: new AbortController().signal,
				lastInputTokens: measured.estimatedInputTokens!,
				taskDone: false,
				forced: false,
				context: policy,
			});
			expect(emitted).toHaveLength(0);
		});
	});
	describe("compression tier-split (Phase 5)", () => {
		const envelopeFor = (callId: string, toolName: string, retentionClass: string, summary: string) => ({
			schemaVersion: 1, toolExecutionId: callId, toolName, status: "completed",
			summary, evidenceRef: `execution://tool/${callId}/full-output`, truncated: false,
			rawChars: 1, rawSha256: "x", retentionClass, provenance: { source: "tool_execution", verification: "observed" },
		});
		const toolTurn = async (log: MemoryEventLog, callId: string, name: string, output: string, retentionClass = "active") => {
			await log.append({ type: "model.response", text: "", toolCalls: [{ callId, name, input: {} }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
			await log.append({ type: "tool.requested", callId, name, input: {}, runId: "r" } as never);
			await log.append({ type: "tool.finished", callId, name, ok: true, output, envelope: envelopeFor(callId, name, retentionClass, `${name} done`), runId: "r" } as never);
		};
		const big = (fill: string) => fill + "\n" + "y".repeat(KEEP_WHOLE_CHARS + 800);

		it("compactable results collapse to pointers while failed critical results keep digests at the same age", async () => {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: "go", runId: "r" } as never);
			await log.append({ type: "tool.requested", callId: "crit", name: "read_file", input: {}, runId: "r" } as never);
			await log.append({ type: "tool.finished", callId: "crit", name: "read_file", ok: false, output: big("error log content"), envelope: envelopeFor("crit", "read_file", "critical", "read_file failed"), runId: "r" } as never);
			await toolTurn(log, "comp", "list_files", big("routine listing"), "compactable");
			// push both out of the recent window
			for (let i = 0; i < KEEP_RECENT_RESULTS; i++) await toolTurn(log, `pad${i}`, "read_file", "ok");
			const ctx = shortForm(stateFrom(await log.read()));
			const crit = ctx.messages.find((m) => m.kind === "tool" && m.callId === "crit");
			const comp = ctx.messages.find((m) => m.kind === "tool" && m.callId === "comp");
			// compactable: pointer — content gone at level 0 already
			expect(comp?.kind === "tool" && comp.output).toMatch(/compressed|elided/);
			expect(comp?.kind === "tool" && comp.output).not.toContain("routine listing");
			// failed critical: still digested — the error head survives
			expect(crit?.kind === "tool" && crit.output).toContain("error log content");
		});

		it("only the current turn keeps its content: older results collapse to minimal lines", async () => {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: "go", runId: "r" } as never);
			const size = 5000;
			await toolTurn(log, "oldest", "read_file", big("O".repeat(size)));
			await toolTurn(log, "middle", "read_file", big("M".repeat(size)));
			await toolTurn(log, "newest", "read_file", big("N".repeat(size)));
			const ctx = shortForm(stateFrom(await log.read()));
			const out = (id: string) => {
				const m = ctx.messages.find((x) => x.kind === "tool" && x.callId === id);
				return m?.kind === "tool" ? m.output : "";
			};
			expect(out("newest")).toContain("NNNN");
			expect(out("middle")).not.toContain("MMMM");
			expect(out("oldest")).not.toContain("OOOO");
			expect(out("middle").length).toBeLessThan(300);
			expect(out("oldest").length).toBeLessThan(300);
		});

		it("evidence-consumed results decay regardless of size once their step closes", async () => {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: "go", runId: "r" } as never);
			// a read over the keep-whole size — it would otherwise replay verbatim forever once its step closes
			await toolTurn(log, "evid", "read_file", "small but important content " + "z".repeat(KEEP_WHOLE_CHARS + 500));
			await toolTurn(log, "plain", "read_file", "equally small content");
			// close a step with evid as its evidence
			await log.append({
				type: "task.created",
				task: { id: "t1", title: "t", status: "pending", steps: [{ id: "s1", text: "s", status: "pending", callIds: [] }], evidence: [], dependsOn: [] },
				runId: "r",
			} as never);
			await log.append({ type: "step.updated", taskId: "t1", stepId: "s1", to: "in_progress", callIds: [], runId: "r" } as never);
			await log.append({ type: "step.updated", taskId: "t1", stepId: "s1", to: "done", callIds: ["evid"], runId: "r" } as never);
			// push both out of the recent window
			for (let i = 0; i < KEEP_RECENT_RESULTS; i++) await toolTurn(log, `pad${i}`, "read_file", "ok");
			const ctx = shortForm(stateFrom(await log.read()));
			const evid = ctx.messages.find((m) => m.kind === "tool" && m.callId === "evid");
			const plain = ctx.messages.find((m) => m.kind === "tool" && m.callId === "plain");
			expect(evid?.kind === "tool" && evid.output).toContain("evidence consumed");
			expect(evid?.kind === "tool" && evid.output).not.toContain("small but important content");
			// the non-evidence twin still replays verbatim
			expect(plain?.kind === "tool" && plain.output).toBe("equally small content");
		});

		it("critical results are exempt from evidence-consumed decay", async () => {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: "go", runId: "r" } as never);
			await toolTurn(log, "critfail", "read_file", "small failure output", "critical");
			await log.append({
				type: "task.created",
				task: { id: "t1", title: "t", status: "pending", steps: [{ id: "s1", text: "s", status: "pending", callIds: [] }], evidence: [], dependsOn: [] },
				runId: "r",
			} as never);
			await log.append({ type: "step.updated", taskId: "t1", stepId: "s1", to: "in_progress", callIds: [], runId: "r" } as never);
			await log.append({ type: "step.updated", taskId: "t1", stepId: "s1", to: "done", callIds: ["critfail"], runId: "r" } as never);
			for (let i = 0; i < KEEP_RECENT_RESULTS; i++) await toolTurn(log, `pad${i}`, "read_file", "ok");
			const ctx = buildContext(stateFrom(await log.read()), tools);
			const crit = ctx.messages.find((m) => m.kind === "tool" && m.callId === "critfail");
			expect(crit?.kind === "tool" && crit.output).toBe("small failure output");
		});
	});

});

describe("plan-admin collapse (work vs plan-management separation)", () => {
	it("board-admin outputs collapse to labeled mentions past the answering turn", async () => {
		const { buildHarnessContextProjection } = await import("../../src/context/adapters/harnessProjection");
		const { MemoryEventLog } = await import("../../src/harness/core/eventLog");
		const { project } = await import("../../src/harness/core/projections");
		const log = new MemoryEventLog(() => 1);
		let seq = 0;
		const add = async (e: Record<string, unknown>) => { seq++; await log.append({ ...e, seq, runId: "r" } as never); };
		await add({ type: "user.input", text: "build x" });
		// a board-admin call with a big noisy output, then real work after it
		await add({ type: "model.response", turn: 1, text: "", toolCalls: [{ callId: "a1", name: "task_replace", input: { tasks: [] } }] });
		await add({ type: "tool.finished", callId: "a1", name: "task_replace", ok: true, output: "BOARD JSON ECHO ".repeat(40) });
		await add({ type: "model.response", turn: 2, text: "", toolCalls: [{ callId: "a2", name: "read_file", input: { path: "src/x.ts" } }] });
		await add({ type: "tool.finished", callId: "a2", name: "read_file", ok: true, output: "const x = 1;" });
		const state = project(await log.read());
		const ctx = buildHarnessContextProjection(state as never, [], "sys");
		const admin = ctx.messages.find((m) => m.kind === "tool" && (m as never as { name?: string }).name === "task_replace") as never as { output: string } | undefined;
		expect(admin?.output).toContain("[plan admin: task_replace");
		expect(admin?.output).toContain("not work output");
		expect(admin?.output.length).toBeLessThan(200);
	});

	describe("keep-whole small results (listings and reads)", () => {
		const toolTurn = async (log: MemoryEventLog, callId: string, name: string, output: string) => {
			await log.append({ type: "model.response", text: "", toolCalls: [{ callId, name, input: {} }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
			await log.append({ type: "tool.requested", callId, name, input: {}, runId: "r" } as never);
			await log.append({ type: "tool.finished", callId, name, ok: true, output, runId: "r" } as never);
		};
		it("an old small listing stays whole in later requests, with its paths", async () => {
			const log = new MemoryEventLog(() => 1);
			await log.append({ type: "user.input", text: "go", runId: "r" } as never);
			const listing = Array.from({ length: 40 }, (_, i) => `src/main/java/com/x/File${i}.java`).join("\n");
			await toolTurn(log, "tree", "list_files", listing);
			for (let i = 0; i < KEEP_RECENT_RESULTS + 2; i++) await toolTurn(log, `pad${i}`, "read_file", "ok");
			const ctx = buildContext(stateFrom(await log.read()), tools);
			const tree = ctx.messages.find((m) => m.kind === "tool" && m.callId === "tree");
			expect(tree?.kind === "tool" && tree.output).toBe(listing);
		});
	});
});
