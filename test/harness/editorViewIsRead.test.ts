import { describe, expect, it } from "vitest";
import type { ModelPort, ToolPort, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { initialState, reduce } from "../../src/harness/core/projections";
import { buildContext } from "../../src/harness/defaults/context";
import { callIsReadOnly } from "../../src/harness/defaults/steering";

describe("file_editor views are reads", () => {
	it("classifies view and symbols as read-only, and str_replace as a write", () => {
		expect(callIsReadOnly("file_editor", { command: "view", path: "a.java" })).toBe(true);
		expect(callIsReadOnly("file_editor", { command: "symbols", path: "a.java" })).toBe(true);
		expect(callIsReadOnly("file_editor", { command: "str_replace", path: "a.java" })).toBe(false);
	});

	it("a repeated file_editor view escalates to block, never to a pause, even after strikes built up", async () => {
		const specs: ToolSpec[] = [{ name: "file_editor", description: "", inputSchema: { type: "object" } }];
		const tools: ToolPort = { specs: () => specs, execute: async () => ({ ok: true, output: "same content" }) };
		let turn = 0;
		const model: ModelPort = {
			complete: async () => {
				turn++;
				if (turn <= 8) return { text: "", toolCalls: [{ callId: `v${turn}`, name: "file_editor", input: { command: "view", path: "a.java" } }] };
				return { text: "done", toolCalls: [] };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools });
		const outcome = await loop.run("look at a.java");
		const levels = (await log.read()).filter((e) => e.type === "loop.verdict").map((e) => (e as { level: string }).level);
		expect(levels).not.toContain("pause");
		expect(outcome.status).not.toBe("paused");
	});

	it("a view does not supersede the file read or appear as a write in execution state", async () => {
		const log = new MemoryEventLog(() => 1);
		const turn = async (callId: string, name: string, input: Record<string, unknown>, output: string) => {
			await log.append({ type: "model.response", text: "", toolCalls: [{ callId, name, input }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
			await log.append({ type: "tool.requested", callId, name, input, runId: "r" } as never);
			await log.append({ type: "tool.finished", callId, name, ok: true, output, runId: "r" } as never);
		};
		const lines = Array.from({ length: 40 }, (_, i) => `${i + 1}| line ${i + 1} ${"x".repeat(30)}`).join("\n");
		await log.append({ type: "user.input", text: "inspect", runId: "r" } as never);
		await turn("read", "read_file", { path: "F.java" }, `F.java (lines 1-40 of 40).\n${lines}`);
		await turn("view", "file_editor", { command: "view", path: "F.java" }, `F.java view\n${lines}`);
		const state = (await log.read()).reduce(reduce, initialState());
		const ctx = buildContext(state, []);
		const read = ctx.messages.find((m) => m.kind === "tool" && m.callId === "read");
		expect(read?.kind === "tool" && read.output).toContain("line 1 ");
		expect(ctx.messages.filter((m) => m.kind === "system").map((m) => m.text).join("\n")).not.toContain("Files written this session");
	});

	it("a mutating file_editor command still supersedes the read range it touched", async () => {
		const log = new MemoryEventLog(() => 1);
		const turn = async (callId: string, name: string, input: Record<string, unknown>, output: string) => {
			await log.append({ type: "model.response", text: "", toolCalls: [{ callId, name, input }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
			await log.append({ type: "tool.requested", callId, name, input, runId: "r" } as never);
			await log.append({ type: "tool.finished", callId, name, ok: true, output, runId: "r" } as never);
		};
		const lines = Array.from({ length: 40 }, (_, i) => `${i + 1}| line ${i + 1} ${"x".repeat(30)}`).join("\n");
		await log.append({ type: "user.input", text: "inspect", runId: "r" } as never);
		await turn("read", "read_file", { path: "F.java" }, `F.java (lines 1-40 of 40).\n${lines}`);
		await turn("edit", "file_editor", { command: "str_replace", path: "F.java" }, "Edited F.java.\nEdit 1: replaced 1 match(es) at line 20 (exact).");
		const state = (await log.read()).reduce(reduce, initialState());
		const ctx = buildContext(state, []);
		const read = ctx.messages.find((m) => m.kind === "tool" && m.callId === "read");
		expect(read?.kind === "tool" && read.output).not.toContain("line 1 ");
		expect(read?.kind === "tool" && read.output).toContain("superseded tool result");
	});
});
