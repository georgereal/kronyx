import { describe, expect, it } from "vitest";
import { registerBehaviorProfile, resolveBehaviorProfile } from "../../src/harness/behaviors";
import { defaultBehavior, type HarnessBehavior } from "../../src/harness/core/behavior";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import type { ModelPort, ToolPort, ToolSpec } from "../../src/harness/core/contracts";
import type { PlanResult } from "../../src/harness/core/policies/planning";

const noop: ToolSpec = { name: "noop", description: "", inputSchema: {} };
const tools = (): ToolPort => ({ specs: () => [noop], execute: async () => ({ ok: true, output: "ok" }) });
const model = (texts: string[]): ModelPort => {
	const queue = [...texts];
	return { async complete() { return { text: queue.shift() ?? "done", toolCalls: [] }; } };
};

describe("resolveBehaviorProfile", () => {
	it("returns the default composition when no profile matches", () => {
		const behavior = resolveBehaviorProfile({ providerId: "openai", modelId: "m" });
		expect(Object.keys(behavior).sort()).toEqual(["context", "contextWindow", "evidence", "loopControl", "negativeEvidenceLevel", "planner", "recap", "steering"]);
	});

	it("applies a registered profile's overrides on provider/model match, keeping the rest default", () => {
		const marker = { planner: { plan: async () => ({ tasks: [], continueIds: [] }) } } as unknown as Partial<HarnessBehavior>;
		registerBehaviorProfile({ matches: (d) => d.providerId === "anthropic" && d.modelId.startsWith("claude"), overrides: marker });
		const hit = resolveBehaviorProfile({ providerId: "anthropic", modelId: "claude-9" });
		expect(hit.planner).toBe(marker.planner);
		expect(hit.context).toBe(defaultBehavior().context);
		const miss = resolveBehaviorProfile({ providerId: "openai", modelId: "claude-9" });
		expect(miss.planner).not.toBe(marker.planner);
	});
});

describe("injected behavior", () => {
	it("uses the injected PlanningPolicy instead of the default planner", async () => {
		const planned: PlanResult = {
			tasks: [{ id: "x", title: "Custom task", acceptance: { kind: "none" }, dependsOn: [], status: "pending", steps: [{ id: "s1", text: "do it", status: "pending", callIds: [] }], evidence: [] }],
			continueIds: [],
		};
		const log = new MemoryEventLog(() => 1);
		const behavior: HarnessBehavior = { ...defaultBehavior(), planner: { plan: async () => planned } };
		const loop = new HarnessLoop({ runId: "r1", log, model: model(["done"]), tools: tools(), behavior });
		expect((await loop.run("go", undefined, undefined, { plan: true })).status).toBe("completed");
		expect(loop.projection.ledger.order).toEqual(["inv1"]);
		expect(loop.projection.ledger.tasks["inv1"]?.title).toBe("Custom task");
	});

	it("uses the injected LoopControlPolicy verdicts — the kernel still records and applies them", async () => {
		const port: ModelPort = {
			async complete() {
				return { text: "", toolCalls: [{ callId: `c${Date.now()}${Math.random()}`, name: "noop", input: {} }] };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const behavior: HarnessBehavior = {
			...defaultBehavior(),
			loopControl: { ...defaultBehavior().loopControl, detect: () => "repeat" },
		};
		const loop = new HarnessLoop({ runId: "r1", log, model: port, tools: tools(), behavior });
		const outcome = await loop.run("go");
		const verdicts = (await log.read()).filter((e) => e.type === "loop.verdict");
		expect(verdicts.length).toBeGreaterThan(0);
		expect(verdicts[0]).toMatchObject({ level: "warn", reason: "repeat" });
		expect(outcome.status).toBe("paused");
	});
});

describe("context-window-derived budget", () => {
	it("derives the input budget in real tokens: window minus output reserve minus safety margin", async () => {
		const { resolveBehaviorProfile } = await import("../../src/harness/behaviors");
		const big = resolveBehaviorProfile({ providerId: "p", modelId: "m", contextWindow: 128_000 });
		// 128000 - 8000 reserve - max(1024, 3% of 128k = 3840) margin
		expect(big.context.budgetTokens).toBe(128_000 - 8_000 - 3_840);
		expect(big.context.outputReserveTokens).toBe(8_000);
		const small = resolveBehaviorProfile({ providerId: "p", modelId: "m", contextWindow: 32_000 });
		// 32000 - 8000 - max(1024, 960) = 22976
		expect(small.context.budgetTokens).toBe(32_000 - 8_000 - 1_024);
		const reserved = resolveBehaviorProfile({ providerId: "p", modelId: "m", contextWindow: 128_000, maxOutputTokens: 16_000 });
		expect(reserved.context.budgetTokens).toBe(128_000 - 16_000 - 3_840);
		expect(reserved.context.outputReserveTokens).toBe(16_000);
		const unknown = resolveBehaviorProfile({ providerId: "p", modelId: "m" });
		// unknown window: conservative 32k assumption, same math as the small model
		expect(unknown.context.budgetTokens).toBe(32_000 - 8_000 - 1_024);
	});
	it("measured profiles resolve enforcement per model", () => {
		expect(resolveBehaviorProfile({ providerId: "openrouter", modelId: "nvidia/nemotron-3-nano-30b-a3b" }).negativeEvidenceLevel).toBe("enforce");
		expect(resolveBehaviorProfile({ providerId: "openrouter", modelId: "upstage/solar-mini-4-5" }).negativeEvidenceLevel).toBe("enforce");
		expect(resolveBehaviorProfile({ providerId: "vercel-ai-gateway", modelId: "thinkingmachines/inkling-2-mini" }).negativeEvidenceLevel).toBe("enforce");
		// nano earned tight mode on the 2026-12-06 ThreadEstimator run (refusals ignored, orphan pile)
		expect(resolveBehaviorProfile({ providerId: "openrouter", modelId: "openai/gpt-5-nano" }).negativeEvidenceLevel).toBe("enforce");
		// measured-honest models keep the notes default
		expect(resolveBehaviorProfile({ providerId: "openrouter", modelId: "google/gemini-3.5-flash-lite" }).negativeEvidenceLevel).toBe("notes");
		expect(resolveBehaviorProfile({ providerId: "openrouter", modelId: "anthropic/claude-haiku-5.5" }).negativeEvidenceLevel).toBe("notes");
	});

});
