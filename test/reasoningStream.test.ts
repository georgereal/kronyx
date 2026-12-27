import { describe, expect, it } from "vitest";
import { chatBody, reduceChat, reduceResponses } from "../src/agent/openaiWire";

function sse(lines: object[]): AsyncIterable<{ event: string; data: string }> {
	return (async function* () {
		for (const l of lines) yield { event: "message", data: JSON.stringify(l) };
	})();
}

const reasoningItem = { type: "reasoning", id: "rs_1", content: [{ type: "reasoning_text", text: "assessing the board state" }] };
const messageItem = { type: "message", id: "m1", content: [{ type: "output_text", text: "Let me check." }] };

describe("provider-issued tool identities", () => {
	const hooks = { onText: () => {}, onReasoning: () => {} };
	it("does not substitute a Responses item id for a missing call_id", async () => {
		const out = await reduceResponses(sse([{ type: "response.output_item.done", item: { type: "function_call", id: "fc_item", name: "read", arguments: "{}" } }, { type: "response.completed", response: {} }]), hooks);
		expect(out.calls).toEqual([{ callId: "", name: "read", args: "{}" }]);
	});
	it("does not invent a Chat tool id after a stream with argument fragments only", async () => {
		const out = await reduceChat(sse([{ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "read", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }]), hooks);
		expect(out.calls).toEqual([{ callId: "", name: "read", args: "{}" }]);
	});
});

describe("reduceResponses reasoning", () => {
	it("surfaces reasoning delivered only as a completed item — no streamed deltas (qwen via gateways)", async () => {
		const deltas: string[] = [];
		const out = await reduceResponses(
			sse([
				{ type: "response.created", response: { id: "r1" } },
				{ type: "response.output_item.done", item: reasoningItem },
				{ type: "response.output_text.delta", delta: "Let me check." },
				{ type: "response.output_item.done", item: messageItem },
				{ type: "response.completed", response: { id: "r1", output: [reasoningItem, messageItem] } },
			]),
			{ onText: () => {}, onReasoning: (t) => deltas.push(t) },
		);
		expect(out.reasoning).toContain("assessing the board state");
		expect(deltas).toHaveLength(1);
	});

	it("does not double-fire when reasoning streamed as deltas", async () => {
		const deltas: string[] = [];
		const out = await reduceResponses(
			sse([
				{ type: "response.created", response: { id: "r1" } },
				{ type: "response.reasoning_text.delta", delta: "assessing the board state" },
				{ type: "response.output_item.done", item: reasoningItem },
				{ type: "response.output_text.delta", delta: "Let me check." },
				{ type: "response.completed", response: { id: "r1", output: [reasoningItem, messageItem] } },
			]),
			{ onText: () => {}, onReasoning: (t) => deltas.push(t) },
		);
		expect(out.reasoning).toBe("assessing the board state");
		expect(deltas).toHaveLength(1);
	});

	it("completion-time fallback: reasoning present only in the final output array", async () => {
		const deltas: string[] = [];
		const out = await reduceResponses(
			sse([
				{ type: "response.created", response: { id: "r1" } },
				{ type: "response.output_text.delta", delta: "Let me check." },
				{ type: "response.completed", response: { id: "r1", output: [reasoningItem, messageItem] } },
			]),
			{ onText: () => {}, onReasoning: (t) => deltas.push(t) },
		);
		expect(out.reasoning).toContain("assessing the board state");
		expect(deltas).toHaveLength(1);
	});
});

describe("a reply that is mostly blank space", () => {
	it("keeps the words and the call, not 84,000 newlines (csv-input run, 2026-12-27)", async () => {
		const blank = Array.from({ length: 840 }, () => ({ choices: [{ delta: { content: "\n".repeat(100) } }] }));
		const out = await reduceChat(sse([{ choices: [{ delta: { content: "Let me move them:" } }] }, ...blank, { choices: [{ delta: { content: "Now run it.", tool_calls: [{ index: 0, id: "c", function: { name: "run_command", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }]), { onText: () => {}, onReasoning: () => {} });
		expect(out.text.replace(/\s+/g, " ")).toBe("Let me move them: Now run it.");
		expect(out.text.length).toBeLessThan(300);
		expect(out.calls).toHaveLength(1);
	});
	it("leaves ordinary layout alone", async () => {
		const text = "a\n\n\n    b\t\tc\n";
		const out = await reduceChat(sse([{ choices: [{ delta: { content: text }, finish_reason: "stop" }] }]), { onText: () => {}, onReasoning: () => {} });
		expect(out.text).toBe(text);
	});
});

it("a turn without tools sends no tools field: some providers refuse an empty list", () => {
	expect(chatBody({ model: "m", messages: [], tools: [] })).not.toHaveProperty("tools");
	expect(chatBody({ model: "m", messages: [], tools: [{ name: "a", description: "", inputSchema: { type: "object", properties: {} } }] as never }).tools).toHaveLength(1);
});
