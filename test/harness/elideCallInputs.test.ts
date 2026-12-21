import { describe, expect, it } from "vitest";
import { elideOldCallInputs, groupToolResults, type Message } from "../../src/harness/core/projections";

const big = "x".repeat(5000);
const turn = (i: number, name: string, input: unknown, args?: string): Message[] => [
	{ kind: "assistant", text: "", seq: i * 2, toolCalls: [{ callId: `c${i}`, name, input }], ...(args ? { providerItems: { providerId: "p", modelId: "m", items: [{ type: "function_call", call_id: `c${i}`, name, arguments: args }] } } : {}) } as Message,
	{ kind: "tool", callId: `c${i}`, name, ok: true, output: "ok", seq: i * 2 + 1 },
];

describe("elideOldCallInputs", () => {
	const msgs = [1, 2, 3, 4].flatMap((i) => turn(i, "write_file", { path: "a.java", content: big }, JSON.stringify({ path: "a.java", content: big })));

	it("elides bulky args of old write calls, keeps the newest turns verbatim, stays valid JSON", () => {
		const out = elideOldCallInputs(msgs);
		const a = out.filter((m) => m.kind === "assistant") as Extract<Message, { kind: "assistant" }>[];
		expect((a[0]!.toolCalls[0]!.input as { content: string }).content.length).toBeLessThan(300);
		expect((a[1]!.toolCalls[0]!.input as { content: string }).content.length).toBeLessThan(300);
		expect((a[2]!.toolCalls[0]!.input as { content: string }).content).toBe(big);
		expect((a[3]!.toolCalls[0]!.input as { content: string }).content).toBe(big);
		const item = a[0]!.providerItems!.items[0] as { arguments: string };
		expect(JSON.parse(item.arguments).path).toBe("a.java");
		expect(item.arguments.length).toBeLessThan(400);
		expect(item.arguments).toContain("elided-by-harness");
		expect(item.arguments).toContain("NOT file content");
		expect(item.arguments).not.toContain("package"); // no truncated prefix that reads as a partial write
		expect(JSON.parse((a[3]!.providerItems!.items[0] as { arguments: string }).arguments).content).toBe(big);
	});

	it("never touches non-write tools, and short strings survive", () => {
		const m = [...turn(1, "read_file", { path: big }), ...turn(2, "edit_file", { path: "a", edits: [{ old_text: "a", new_text: "b" }] }), ...turn(3, "run_command", { command: "ls" }), ...turn(4, "run_command", { command: "ls" })];
		expect(elideOldCallInputs(m)).toEqual(m);
	});

	it("groupToolResults collapses older write calls to a line of text (no call left to imitate), keeps recent ones, and leaves server-side deltas alone", () => {
		const stateless = groupToolResults(msgs);
		const a = stateless.filter((m) => m.kind === "assistant") as Extract<Message, { kind: "assistant" }>[];
		expect(a[0]!.toolCalls).toHaveLength(0);
		expect(a[0]!.text).toContain("[earlier: write_file a.java — 1 lines, ok]");
		expect(a[0]!.providerItems).toBeUndefined();
		expect((a[3]!.toolCalls[0]!.input as { content: string }).content).toBe(big);
		// Pairing: every remaining tool result answers a remaining call.
		const calls = new Set(a.flatMap((m) => m.toolCalls.map((c) => c.callId)));
		expect(stateless.filter((m) => m.kind === "tool").every((m) => calls.has((m as { callId: string }).callId))).toBe(true);
		const delta = groupToolResults(msgs, { serverSideHistory: true }).filter((m) => m.kind === "assistant") as Extract<Message, { kind: "assistant" }>[];
		expect((delta[0]!.toolCalls[0]!.input as { content: string }).content).toBe(big);
	});

	it("both wire formats stay paired after collapsing (responses items, chat messages)", async () => {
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
