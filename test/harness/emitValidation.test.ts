import { describe, expect, it } from "vitest";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import type { ModelPort, ToolPort } from "../../src/harness/core/contracts";

describe("ledger-rejected events are never persisted", () => {
	it("a step close the ledger refuses leaves the log untouched and the run's state intact", async () => {
		const log = new MemoryEventLog(() => 1);
		const model: ModelPort = { async complete() { return { text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools: ToolPort = { specs: () => [], execute: async () => ({ ok: true, output: "" }) };
		const loop = new HarnessLoop({ runId: "r", log, model, tools, writable: true } as never) as unknown as {
			emit: (body: object) => Promise<void>;
			state: { lastSeq: number };
		};
		await loop.emit({ type: "user.input", text: "go" });
		const before = (await log.read()).length;
		const seqBefore = loop.state.lastSeq;
		await expect(loop.emit({ type: "step.updated", taskId: "missing", stepId: "s1", to: "done", callIds: ["nope"] })).rejects.toThrow();
		expect((await log.read()).length).toBe(before);
		expect(loop.state.lastSeq).toBe(seqBefore);
		// The next valid event still applies at the expected sequence.
		await loop.emit({ type: "user.input", text: "again" });
		expect(loop.state.lastSeq).toBe(seqBefore + 1);
	});
});
