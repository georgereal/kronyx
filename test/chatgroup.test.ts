import { describe, expect, it } from "vitest";
import { toAgentMessages } from "../src/harness/adapters/openai/chat/messages";
import type { Message } from "../src/harness/core/projections";

describe("chat wire conversion: tool result grouping", () => {
	it("pulls tool results contiguously under their assistant even when harness notes interleave", () => {
		const msgs: Message[] = [
			{ kind: "user", text: "do it", seq: 1 },
			{ kind: "assistant", text: "", seq: 2, toolCalls: [
				{ callId: "c1", name: "edit_file", input: {} },
				{ callId: "c2", name: "edit_file", input: {} },
			] },
			{ kind: "tool", callId: "c1", name: "edit_file", ok: true, output: "edit 1", seq: 3 },
			{ kind: "system", text: "Acceptance check passed", seq: 4 },
			{ kind: "tool", callId: "c2", name: "edit_file", ok: true, output: "edit 2", seq: 5 },
		];
		const out = toAgentMessages(msgs);
		const roles = out.map((m) => m.role);
		// assistant must be immediately followed by its two tool messages; the
		// system note (converted to user) falls after the group.
		const aIdx = roles.indexOf("assistant");
		expect(roles[aIdx + 1]).toBe("tool");
		expect(roles[aIdx + 2]).toBe("tool");
		expect(roles[aIdx + 3]).toBe("user");
		// nothing lost, nothing duplicated
		expect(out.filter((m) => m.role === "tool").length).toBe(2);
		expect(out.length).toBe(5);
	});

	it("leaves single-call well-formed sequences untouched", () => {
		const msgs: Message[] = [
			{ kind: "assistant", text: "", seq: 1, toolCalls: [{ callId: "c1", name: "read_file", input: {} }] },
			{ kind: "tool", callId: "c1", name: "read_file", ok: true, output: "x", seq: 2 },
		];
		const out = toAgentMessages(msgs);
		expect(out.map((m) => m.role)).toEqual(["assistant", "tool"]);
	});
});
