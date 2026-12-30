import { describe, expect, it } from "vitest";
import { groupToolResults, type Message } from "../../src/harness/core/projections";

const big = "x".repeat(5000);
const turn = (i: number, name: string, input: unknown, args?: string): Message[] => [
	{ kind: "assistant", text: "", seq: i * 2, toolCalls: [{ callId: `c${i}`, name, input }], ...(args ? { providerItems: { providerId: "p", modelId: "m", items: [{ type: "function_call", call_id: `c${i}`, name, arguments: args }] } } : {}) } as Message,
	{ kind: "tool", callId: `c${i}`, name, ok: true, output: "ok", seq: i * 2 + 1 },
];

describe("older write calls on the wire", () => {
	const msgs = [1, 2, 3, 4].flatMap((i) => turn(i, "write_file", { path: "a.java", content: big }, JSON.stringify({ path: "a.java", content: big })));

	it("groupToolResults keeps older write calls as real calls (no harness text in the model's reply), and leaves server-side deltas alone", () => {
		const stateless = groupToolResults(msgs);
		const a = stateless.filter((m) => m.kind === "assistant") as Extract<Message, { kind: "assistant" }>[];
		expect(a[0]!.toolCalls).toHaveLength(1);
		expect(a[0]!.text).toBe("");
		expect((a[3]!.toolCalls[0]!.input as { content: string }).content).toBe(big);
		// Pairing: every remaining tool result answers a remaining call.
		const calls = new Set(a.flatMap((m) => m.toolCalls.map((c) => c.callId)));
		expect(stateless.filter((m) => m.kind === "tool").every((m) => calls.has((m as { callId: string }).callId))).toBe(true);
		const delta = groupToolResults(msgs, { serverSideHistory: true }).filter((m) => m.kind === "assistant") as Extract<Message, { kind: "assistant" }>[];
		expect((delta[0]!.toolCalls[0]!.input as { content: string }).content).toBe(big);
	});

	it("both wire formats stay paired (responses items, chat messages)", async () => {
		const { toResponsesItems } = await import("../../src/harness/adapters/openai/items");
		const items = toResponsesItems(msgs, { providerId: "p", modelId: "m" });
		const callIds = new Set(items.filter((i) => i.type === "function_call").map((i) => i.call_id));
		const outputIds = items.filter((i) => i.type === "function_call_output").map((i) => i.call_id);
		expect(outputIds.every((id) => callIds.has(id))).toBe(true);
		expect([...callIds].every((id) => outputIds.includes(id))).toBe(true);
		expect(JSON.stringify(items)).not.toContain("elided-by-harness");
		const { toAgentMessages } = await import("../../src/harness/adapters/openai/chat/messages");
		const chat = toAgentMessages(msgs);
		const chatCalls = new Set(chat.flatMap((m) => (m.content as { type: string; toolCallId?: string }[]).filter((c) => c.type === "tool-call").map((c) => c.toolCallId)));
		const chatResults = chat.flatMap((m) => (m.content as { type: string; toolCallId?: string }[]).filter((c) => c.type === "tool-result").map((c) => c.toolCallId));
		expect(chatResults.every((id) => chatCalls.has(id))).toBe(true);
	});
});
