import { describe, expect, it } from "vitest";
import type { SessionEvent, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { initialState, reduce, type HarnessState } from "../../src/harness/core/projections";
import { buildContext } from "../../src/harness/defaults/context";

const tools: ToolSpec[] = [{ name: "read_file", description: "read", inputSchema: { type: "object" } }];
const stateFrom = (events: SessionEvent[]): HarnessState => events.reduce(reduce, initialState());
const body = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}| line ${from + i} ${"x".repeat(60)}`).join("\n");

/** One model turn per read, as real runs log them. */
async function reads(log: MemoryEventLog, calls: Array<{ callId: string; input: Record<string, unknown>; output: string }>) {
	for (const c of calls) {
		await log.append({ type: "model.response", text: "", toolCalls: [{ callId: c.callId, name: "read_file", input: c.input }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
		await log.append({ type: "tool.requested", callId: c.callId, name: "read_file", input: c.input, runId: "r" } as never);
		await log.append({ type: "tool.finished", callId: c.callId, name: "read_file", ok: true, output: c.output, runId: "r" } as never);
	}
}

describe("partial reads keep the content the model still needs", () => {
	it("a later read of a different line range does not collapse an earlier range", async () => {
		const log = new MemoryEventLog(() => 1);
		await log.append({ type: "user.input", text: "go", runId: "r" } as never);
		await reads(log, [
			{ callId: "a", input: { path: "F.java", start_line: 1 }, output: `F.java (lines 1-40 of 300).\n${body(1, 40)}` },
			{ callId: "b", input: { path: "F.java", start_line: 200 }, output: `F.java (lines 200-240 of 300).\n${body(200, 240)}` },
			{ callId: "c", input: { path: "G.java" }, output: "ok" },
		]);
		const ctx = buildContext(stateFrom(await log.read()), tools);
		const first = ctx.messages.find((m) => m.kind === "tool" && m.callId === "a");
		expect(first?.kind === "tool" && first.output).toContain("line 1 ");
	});

	it("a later read that covers an earlier range leaves it whole: the file has not changed", async () => {
		const log = new MemoryEventLog(() => 1);
		await log.append({ type: "user.input", text: "go", runId: "r" } as never);
		await reads(log, [
			{ callId: "a", input: { path: "F.java", start_line: 10 }, output: `F.java (lines 10-40 of 40).\n${body(10, 40)}` },
			{ callId: "b", input: { path: "F.java" }, output: `F.java (lines 1-40 of 40).\n${body(1, 40)}` },
			{ callId: "c", input: { path: "G.java" }, output: "ok" },
		]);
		const ctx = buildContext(stateFrom(await log.read()), tools);
		const first = ctx.messages.find((m) => m.kind === "tool" && m.callId === "a");
		// Rewriting an earlier read into a pointer would change history the cached prefix already holds.
		expect(first?.kind === "tool" && first.output).toContain("line 10 ");
	});

	it("a legacy contentless dedupe stub does not collapse the real read it points at", async () => {
		const log = new MemoryEventLog(() => 1);
		await log.append({ type: "user.input", text: "go", runId: "r" } as never);
		const stub = 'F.java (lines 1-40 of 40) is unchanged since your earlier read_file (toolCallId "a") — you already have the full content in context. Do not re-read it: act on what you have. If it was elided, recall_context with that toolCallId returns the full text.';
		await reads(log, [
			{ callId: "a", input: { path: "F.java" }, output: `F.java (lines 1-40 of 40).\n${body(1, 40)}` },
			{ callId: "b", input: { path: "F.java" }, output: stub },
			{ callId: "c", input: { path: "G.java" }, output: "ok" },
		]);
		const ctx = buildContext(stateFrom(await log.read()), tools);
		const first = ctx.messages.find((m) => m.kind === "tool" && m.callId === "a");
		expect(first?.kind === "tool" && first.output).toContain("line 1 ");
		expect(first?.kind === "tool" && first.output).not.toContain("superseded tool result");
	});

	it("a collapsed read's pointer names the file and the lines it returned", async () => {
		const log = new MemoryEventLog(() => 1);
		await log.append({ type: "user.input", text: "go", runId: "r" } as never);
		await reads(log, [
			{ callId: "a", input: { path: "F.java", start_line: 200 }, output: `F.java (lines 200-240 of 300).\n${body(200, 240)}` },
			{ callId: "c", input: { path: "G.java" }, output: "ok" },
			{ callId: "d", input: { path: "H.java" }, output: "ok" },
		]);
		const ctx = buildContext(stateFrom(await log.read()), tools);
		const a = ctx.messages.find((m) => m.kind === "tool" && m.callId === "a");
		expect(a?.kind === "tool" && a.output).toMatch(/F\.java.*lines 200-240/);
	});
});

describe("an edit invalidates only the reads whose lines it touched", () => {
	const editTurn = async (log: MemoryEventLog, callId: string, path: string, output: string) => {
		await log.append({ type: "model.response", text: "", toolCalls: [{ callId, name: "edit_file", input: { path, edits: [{ old_text: "a", new_text: "b" }] } }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
		await log.append({ type: "tool.requested", callId, name: "edit_file", input: { path, edits: [{ old_text: "a", new_text: "b" }] }, runId: "r" } as never);
		await log.append({ type: "tool.finished", callId, name: "edit_file", ok: true, output, runId: "r" } as never);
	};

	it("an edit below a read's last line keeps that read", async () => {
		const log = new MemoryEventLog(() => 1);
		await log.append({ type: "user.input", text: "go", runId: "r" } as never);
		await reads(log, [{ callId: "a", input: { path: "F.java", start_line: 1 }, output: `F.java (lines 1-40 of 300).\n${body(1, 40)}` }]);
		await editTurn(log, "e", "F.java", "Edited F.java.\nEdit 1: replaced 1 match(es) at line 200 (exact).");
		await reads(log, [{ callId: "c", input: { path: "G.java" }, output: "ok" }]);
		const ctx = buildContext(stateFrom(await log.read()), tools);
		const first = ctx.messages.find((m) => m.kind === "tool" && m.callId === "a");
		expect(first?.kind === "tool" && first.output).toContain("line 1 ");
	});

	it("an edit inside a read's lines supersedes that read", async () => {
		const log = new MemoryEventLog(() => 1);
		await log.append({ type: "user.input", text: "go", runId: "r" } as never);
		await reads(log, [{ callId: "a", input: { path: "F.java", start_line: 1 }, output: `F.java (lines 1-40 of 300).\n${body(1, 40)}` }]);
		await editTurn(log, "e", "F.java", "Edited F.java.\nEdit 1: replaced 1 match(es) at line 20 (exact).");
		await reads(log, [{ callId: "c", input: { path: "G.java" }, output: "ok" }]);
		const ctx = buildContext(stateFrom(await log.read()), tools);
		const first = ctx.messages.find((m) => m.kind === "tool" && m.callId === "a");
		expect(first?.kind === "tool" && first.output).not.toContain("line 1 ");
	});
});
