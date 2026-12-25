/**
 * Output-reserve clamp (PLAN-022 production 400s). With the catalog missing a
 * model's window, the reserve used to pass through unclamped: the provider then
 * computed available input as window − requested output = 0 and rejected every
 * request. The reserve and the input budget must share one effective window.
 */
import { describe, expect, it } from "vitest";
import { clampOutputTokens, FALLBACK_WINDOW_TOKENS, inputBudgetForWindow } from "../../src/context/budget/allocate";
import { DEFAULT_OUTPUT_RESERVE } from "../../src/context/contracts/model";
import type { ModelPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";

describe("output-reserve clamp", () => {
	it("clamps against the fallback window when the catalog does not know the model", () => {
		// alibaba/qwen-3-30b via Vercel: window unknown, maxTokens 40960 — the production failure.
		expect(clampOutputTokens(40_960, undefined)).toBe(Math.floor(FALLBACK_WINDOW_TOKENS / 4));
	});

	it("clamps against a known window the same way", () => {
		expect(clampOutputTokens(40_960, 40_960)).toBe(10_240);
		expect(clampOutputTokens(4_000, 40_960)).toBe(4_000);
	});

	it("never reserves the whole window, and the budget agrees with the reserve sent", () => {
		for (const window of [undefined, 40_960, 128_000]) {
			const reserve = clampOutputTokens(40_960, window)!;
			expect(reserve).toBeLessThan((window ?? FALLBACK_WINDOW_TOKENS) / 2);
			expect(inputBudgetForWindow(window, reserve).outputReserveTokens).toBe(reserve);
		}
	});

	it("the default reserve always fits the clamp, so an unset maxTokens is still capped (gemini 402 regression)", () => {
		expect(clampOutputTokens(DEFAULT_OUTPUT_RESERVE, undefined)).toBe(DEFAULT_OUTPUT_RESERVE);
		expect(clampOutputTokens(DEFAULT_OUTPUT_RESERVE, 32_000)).toBe(DEFAULT_OUTPUT_RESERVE);
	});

	it("leaves an unset maxTokens unset", () => {
		expect(clampOutputTokens(undefined, 40_960)).toBeUndefined();
	});

	it("a silent response at the exact output cap is named as provider truncation and retried immediately", async () => {
		const log = new MemoryEventLog(() => 1);
		let calls = 0;
		const model: ModelPort = {
			async complete() {
				calls++;
				if (calls === 1) return { text: "", toolCalls: [], usage: { inputTokens: 100, outputTokens: DEFAULT_OUTPUT_RESERVE, cachedTokens: 0 } };
				return { text: "done", toolCalls: [] };
			},
		};
		const loop = new HarnessLoop({
			runId: "r",
			log,
			model,
			writable: false,
			tools: { specs: () => [], execute: async () => ({ ok: true, output: "ok" }) },
		});
		const outcome = await loop.run("answer");
		expect(outcome.status).toBe("completed");
		expect(calls).toBe(2);
		const events = await log.read();
		const note = events.find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "provider.output-truncated") as { text?: string } | undefined;
		expect(note?.text).toContain("on hidden reasoning and produced no text or tool call, so nothing ran");
	});
});
