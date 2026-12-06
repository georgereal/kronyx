import { describe, expect, it } from "vitest";
import { maybeHarnessRecap } from "../../src/context/adapters/harnessRecap";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { initialState } from "../../src/harness/core/projections";
import type { RecapCtx } from "../../src/harness/core/policies/recap";

const filler = (i: number) => ({ kind: "assistant" as const, text: `turn ${i}`, seq: i + 1, toolCalls: [] });

const ctxFor = (over: Partial<RecapCtx>) => {
	const emitted: string[] = [];
	const state = { ...initialState(), messages: Array.from({ length: 30 }, (_, i) => filler(i)) };
	const ctx = {
		model: {
			complete: async () => ({ text: "RECAP TEXT the agent continued the implementation, edited files, and ran verification which still fails; open work remains. ".repeat(2), toolCalls: [], usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 0 } }),
		},
		emit: async (e: { type: string }) => { emitted.push(e.type); },
		state,
		runId: "r1",
		signal: new AbortController().signal,
		lastInputTokens: 30_000,
		taskDone: false,
		forced: false,
		context: { budgetTokens: 32_000, keepRecentMessages: 4, pushInteraction: async () => 0, ingestEvents: async () => undefined },
		eventLog: new MemoryEventLog(() => 1),
		...over,
	} as unknown as RecapCtx;
	return { ctx, emitted };
};

describe("behavior.recapEnabled", () => {
	it("false: pressure never emits context.recap", async () => {
		const { ctx, emitted } = ctxFor({ recapEnabled: false });
		await maybeHarnessRecap(ctx);
		expect(emitted).not.toContain("context.recap");
		expect(emitted).not.toContain("context.compaction");
	});
	it("default (absent): pressure recaps as before", async () => {
		const { ctx, emitted } = ctxFor({});
		await maybeHarnessRecap(ctx);
		expect(emitted).toContain("context.recap");
	});
	it("false + forced: manual Compact still applies", async () => {
		const { ctx, emitted } = ctxFor({ recapEnabled: false, forced: true });
		await maybeHarnessRecap(ctx);
		expect(emitted).toContain("context.recap");
	});
});
