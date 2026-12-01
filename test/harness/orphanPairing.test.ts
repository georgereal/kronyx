import { describe, expect, it } from "vitest";
import { groupToolResults, type Message } from "../../src/harness/core/projections";

const asst = (callIds: string[]): Message => ({ kind: "assistant", text: "", seq: 1, toolCalls: callIds.map((callId) => ({ callId, name: "read_file", input: {} })) } as never);
const tool = (callId: string): Message => ({ kind: "tool", callId, name: "read_file", ok: true, output: "x", seq: 2 } as never);

describe("groupToolResults orphan handling", () => {
	it("drops results whose assistant message was compacted away — the wire can never carry them", () => {
		// The compaction-split shape from solar's 400: orphaned results, then a live pair.
		const grouped = groupToolResults([tool("dead1"), tool("dead2"), asst(["c1"]), tool("c1")]);
		expect(grouped.filter((m) => m.kind === "tool").length).toBe(1);
		expect(grouped.some((m) => m.kind === "tool" && (m as { callId: string }).callId === "c1")).toBe(true);
	});
	it("keeps orphans for server-side history — the conversation holds the assistant message", () => {
		const grouped = groupToolResults([tool("dead1"), asst(["c1"]), tool("c1")], { serverSideHistory: true });
		expect(grouped.filter((m) => m.kind === "tool").length).toBe(2);
	});
});
