import { describe, expect, it } from "vitest";
import { buildTrace, renderTraceMarkdown } from "../../src/harness/report/trace";
import type { SessionEvent } from "../../src/harness/core/contracts/events";

let seq = 0;
const RUN = "r1";
function ev(body: any): SessionEvent {
	return { ...body, seq: ++seq, at: seq, runId: RUN } as SessionEvent;
}

const board = (tasks: [string, string][]) => `Task board:\n${tasks.map(([id, s]) => `- ${id} [${s}] title`).join("\n")}`;

function request(turn: number, extra: Partial<Extract<SessionEvent, { type: "model.request" }>> = {}): SessionEvent {
	return ev({
		type: "model.request",
		turn,
		payloadMode: "full",
		messages: [
			{ kind: "system", text: board([["t1", "in_progress"], ["t2", "stale"]]) },
			{ kind: "system", text: "Execution state: x" },
			{ kind: "user", text: "IDE state: open files" },
			{ kind: "user", text: "do the thing" },
			{ kind: "system", text: "note: keep going" },
			{ kind: "assistant", text: "earlier reply" },
			{ kind: "tool", name: "read_file", callId: "c0", ok: true, output: "file contents" },
			{ kind: "tool", name: "run_command", callId: "c1", ok: true, output: "[tool result compressed] exit 0" },
			{ kind: "tool", name: "read_file", callId: "c2", ok: true, output: "[tool result elided]" },
			{ kind: "tool", name: "recall_context", callId: "c3", ok: true, output: "[evidence consumed] ctx" },
			{ kind: "tool", name: "task_update", callId: "c4", ok: true, output: "[plan admin] ok" },
		],
		tools: ["read_file", "write_file", "run_command", "task_replace", "ask_user"],
		...extra,
	});
}

const manifest = (turn: number, tokens = 1000) =>
	ev({
		type: "context.manifest",
		manifest: {
			schemaVersion: 1, invocationId: `i${turn}`, sessionId: "s", turn,
			purpose: "implementation", providerId: "test", modelId: "m1", payloadMode: "full",
			contextVersion: 1, componentVersions: {}, includedEvents: [], includedToolResults: [],
			retrievedRepositoryItems: [], compactionApplied: false, compactionAuthority: "none",
			compactionRecords: [], inputTokenCount: tokens, effectiveInputTokenCount: tokens,
			wireInputTokenCount: tokens, tokenBreakdown: { totalInput: tokens, effectiveInput: tokens, wireInput: tokens, outputReserve: 0, byComponent: {}, estimationMethod: "chars-estimate" },
			outputTokenReservation: 0, estimationMethod: "chars-estimate", omittedContent: [], truncationApplied: false, createdAt: "t",
		},
	});

const response = (turn: number, calls: { callId: string; name: string; input: unknown }[], usage = { inputTokens: 1000, outputTokens: 50, cachedTokens: 0 }) =>
	ev({ type: "model.response", turn, text: "ok then", toolCalls: calls, usage });

const log = () => [
	ev({ type: "user.input", text: "task", prompt: "task" }),
	request(1),
	manifest(1),
	response(1, [
		{ callId: "a", name: "write_file", input: { path: "src/x.ts", content: "x" } },
		{ callId: "b", name: "read_file", input: { path: "y" } },
		{ callId: "c", name: "task_replace", input: { tasks: [] } },
	]),
	ev({ type: "tool.requested", callId: "a", name: "write_file", input: { path: "src/x.ts" } }),
	ev({ type: "tool.finished", callId: "a", name: "write_file", ok: true, output: "Created src/x.ts" }),
	ev({ type: "tool.requested", callId: "b", name: "read_file", input: { path: "y" } }),
	ev({ type: "tool.finished", callId: "b", name: "read_file", ok: false, output: "Refused by grounding.off-screen: no" }),
	ev({ type: "tool.requested", callId: "c", name: "task_replace", input: { tasks: [] } }),
	ev({ type: "tool.finished", callId: "c", name: "task_replace", ok: true, output: "Replaced plan." }),
	ev({ type: "task.created", task: { id: "t3", title: "new", status: "pending", steps: [], evidence: [], planId: "p2" } as never }),
	ev({ type: "task.updated", id: "t1", to: "stale" }),
	ev({ type: "steer.note", rule: "implementation.caller-broken", text: "broke caller" }),
	request(2, {
		messages: [
			{ kind: "system", text: `${board([["t3", "pending"]])}\nSuperseded: 2 task(s) from earlier plan versions (p1) — history only, not work; do not try to reconcile or clean them up.` },
			{ kind: "tool", name: "read_file", callId: "c9", ok: false, output: "Blocked: loop" },
		],
		tools: ["read_file", "run_command", "ask_user"],
		hiddenTools: ["search_files"],
		stripped: false,
		implementationStartLocked: true,
	}),
	manifest(2, 2000),
	response(2, [{ callId: "d", name: "run_command", input: { command: "mvn test" } }], { inputTokens: 2000, outputTokens: 30, cachedTokens: 0 }),
	ev({ type: "tool.requested", callId: "d", name: "run_command", input: { command: "mvn test" } }),
	ev({ type: "tool.finished", callId: "d", name: "run_command", ok: false, output: "exit 1\nFAIL FooTest.bar" }),
	ev({ type: "verifier.result", taskId: "t3", ok: false, detail: "fail", command: "mvn test" }),
	ev({ type: "harness.error", site: "model.network-retry", message: "fetch failed" }),
	ev({ type: "user.input", text: "auto answer", prompt: "auto answer" }),
	ev({ type: "run.status", status: "paused", reason: "question" }),
];

describe("buildTrace", () => {
	it("classifies wire sections by marker", () => {
		const t = buildTrace(log());
		const s = t.turns[0]!.sections;
		expect(s.board.count).toBe(1);
		expect(s.executionState.count).toBe(1);
		expect(s.ideState.count).toBe(1);
		expect(s.userInput.count).toBe(1);
		expect(s.harnessNotes.count).toBe(1);
		expect(s.assistantHistory.count).toBe(1);
		expect(s.toolResults.full.count).toBe(1);
		expect(s.toolResults.compressed.count).toBe(1);
		expect(s.toolResults.elided.count).toBe(1);
		expect(s.toolResults.consumed.count).toBe(1);
		expect(s.toolResults.planAdmin.count).toBe(1);
	});

	it("parses board, stale lines, superseded, and diffs across turns", () => {
		const t = buildTrace(log());
		expect(t.turns[0]!.board.staleLines).toBe(1);
		expect(t.turns[0]!.board.superseded).toBe(false);
		expect(t.turns[1]!.board.superseded).toBe(true);
		expect(t.turns[1]!.boardDiff!.added).toEqual(["t3"]);
		expect(t.turns[1]!.boardDiff!.removed).toEqual(["t1", "t2"]);
	});

	it("records offered/hidden tools and diffs", () => {
		const t = buildTrace(log());
		expect(t.turns[0]!.tools.offered).toContain("write_file");
		expect(t.turns[1]!.tools.hidden).toEqual(["search_files"]);
		expect(t.turns[1]!.tools.implementationStartLocked).toBe(true);
		expect(t.turns[1]!.toolsDiff!.removed).toContain("write_file");
	});

	it("tolerates old logs without tool fields", () => {
		const events = [
			ev({ type: "user.input", text: "x", prompt: "x" }),
			ev({ type: "model.request", turn: 1, payloadMode: "full", messages: [{ kind: "system", text: "Task board:\n- t1 [pending] x" }] }),
			ev({ type: "model.response", turn: 1, text: "t", toolCalls: [] }),
		];
		const t = buildTrace(events);
		expect(t.turns[0]!.tools.offered).toBeNull();
		expect(t.turns[0]!.tools.hidden).toBeNull();
	});

	it("skips auxiliary requests with their own system prompt", () => {
		const events = [
			ev({ type: "user.input", text: "x", prompt: "x" }),
			request(1),
			ev({ type: "model.request", turn: 1, payloadMode: "full", purpose: "planning", system: "plan sys", messages: [] }),
		];
		expect(buildTrace(events).turns.length).toBe(1);
	});

	it("classifies outcomes and aggregates the summary", () => {
		const t = buildTrace(log());
		const t0 = t.turns[0]!;
		expect(t0.outcomes[0]!.status).toBe("ok");
		expect(t0.outcomes[1]!.status).toBe("refused(grounding.off-screen)");
		const t1 = t.turns[1]!;
		expect(t1.outcomes[0]!.status.startsWith("error(")).toBe(true);
		const s = t.summary;
		expect(s.model).toBe("test/m1");
		expect(s.status).toBe("paused");
		expect(s.turns).toBe(2);
		expect(s.inputTokens.total).toBe(3000);
		expect(s.providerUsage.input).toEqual({ total: 3000, main: 3000, aux: 0 });
		expect(s.providerUsage.output).toBe(80);
		expect(s.writesOk).toBe(1);
		expect(s.filesWritten["src/x.ts"]).toBe(1);
		expect(s.turnsPerWrite).toBe(2);
		expect(s.inputTokensPerWrite).toBe(3000);
		expect(s.replaces.count).toBe(1);
		expect(s.replaces.perWrite).toBe(1);
		expect(s.calls.total).toBe(4);
		expect(s.calls.ok).toBe(2);
		expect(s.calls.refused).toBe(1);
		expect(s.calls.errored).toBe(1);
		expect(s.refusalsByRule["grounding.off-screen"]).toBe(1);
		expect(s.errorsByTool.run_command).toBe(1);
		expect(s.verification.harnessVerifier.fail).toBe(1);
		expect(s.questionPauses).toBe(1);
		expect(s.autoAnswers).toBe(1);
		expect(s.networkRetries).toBe(1);
		expect(s.turnsWithHiddenTools).toBe(1);
	});

	it("counts repeated identical calls", () => {
		const events = [
			ev({ type: "user.input", text: "x", prompt: "x" }),
			request(1), manifest(1),
			response(1, [
				{ callId: "a", name: "read_file", input: { path: "y" } },
				{ callId: "b", name: "read_file", input: { path: "y" } },
				{ callId: "c", name: "read_file", input: { path: "z" } },
			]),
			ev({ type: "tool.requested", callId: "a", name: "read_file", input: { path: "y" } }),
			ev({ type: "tool.finished", callId: "a", name: "read_file", ok: true, output: "o" }),
			ev({ type: "tool.requested", callId: "b", name: "read_file", input: { path: "y" } }),
			ev({ type: "tool.finished", callId: "b", name: "read_file", ok: true, output: "o" }),
			ev({ type: "tool.requested", callId: "c", name: "read_file", input: { path: "z" } }),
			ev({ type: "tool.finished", callId: "c", name: "read_file", ok: true, output: "o" }),
		];
		const s = buildTrace(events).summary;
		expect(s.repeatedCalls.count).toBe(1);
		expect(s.repeatedCalls.top[0]!.count).toBe(2);
	});

	it("renders markdown with summary, table, and detail blocks", () => {
		const md = renderTraceMarkdown(buildTrace(log()));
		expect(md).toContain("## Summary");
		expect(md).toContain("## Turns");
		expect(md).toContain("<details><summary>Turn 1");
		expect(md).toContain("refused(grounding.off-screen)");
	});
});

describe("unchanged re-reads", () => {
	it("counts reads of a path with no successful write since the previous read", () => {
		const events = [
			ev({ type: "user.input", text: "task", prompt: "task" }),
			request(1), manifest(1), response(1, []),
			ev({ type: "tool.requested", callId: "r1", name: "read_file", input: { path: "a.ts" } }),
			ev({ type: "tool.finished", callId: "r1", name: "read_file", ok: true, output: "x" }),
			ev({ type: "tool.requested", callId: "r2", name: "read_file", input: { path: "a.ts" } }),
			ev({ type: "tool.finished", callId: "r2", name: "read_file", ok: true, output: "x" }),
			ev({ type: "tool.requested", callId: "w1", name: "write_file", input: { path: "a.ts", content: "y" } }),
			ev({ type: "tool.finished", callId: "w1", name: "write_file", ok: true, output: "ok" }),
			ev({ type: "tool.requested", callId: "r3", name: "read_file", input: { path: "a.ts" } }),
			ev({ type: "tool.finished", callId: "r3", name: "read_file", ok: true, output: "y" }),
			ev({ type: "tool.requested", callId: "r4", name: "read_file", input: { path: "a.ts" } }),
			ev({ type: "tool.finished", callId: "r4", name: "read_file", ok: true, output: "y" }),
		];
		const s = buildTrace(events).summary;
		// r2 is unchanged (no write since r1); r3 sees the write; r4 is unchanged.
		expect(s.unchangedReReads.count).toBe(2);
		expect(s.unchangedReReads.top[0]).toEqual({ path: "a.ts", count: 2 });
	});
});
