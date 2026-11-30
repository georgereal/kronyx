import { describe, expect, it } from "vitest";
import type { ModelPort, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";

describe("wire capture", () => {
	it("emits model.request with the exact messages before each call", async () => {
		const requests: unknown[] = [];
		const model: ModelPort = {
			async complete(request) {
				requests.push(request.messages);
				return { text: "all done", toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 } };
			},
		};
		const tools: ToolPort = { specs: () => [], execute: async () => ({ ok: true, output: "ok" }) };
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "run-1", log, model, tools });
		await loop.run("build the thing");
		const events = await log.read();
		const caps = events.filter((e) => e.type === "model.request");
		expect(caps.length).toBeGreaterThanOrEqual(1);
		const cap = caps[0]!;
		if (cap.type !== "model.request") throw new Error("unreachable");
		expect(cap.payloadMode).toBe("full");
		const msgs = cap.messages as { kind: string; text?: string }[];
		expect(msgs.some((m) => m.kind === "user" && (m.text ?? "").includes("build the thing"))).toBe(true);
		// the capture precedes its model.response in the log
		const firstResponse = events.findIndex((e) => e.type === "model.response");
		expect(events.findIndex((e) => e.type === "model.request")).toBeLessThan(firstResponse);
		// and the projection never includes it
		const userInputs = events.filter((e) => e.type === "user.input");
		expect(userInputs.length).toBe(1);
	});
});
