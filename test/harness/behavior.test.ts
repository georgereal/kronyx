import { describe, expect, it } from "vitest";
import { compileBehaviorProfile, resolveBehaviorProfile } from "../../src/harness/behaviors";
import { parseBehaviorProfileConfig } from "../../src/harness/behaviors/profileConfig";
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
		expect(Object.keys(behavior).sort()).toEqual(["boardControl", "context", "contextWindow", "control", "evidence", "hideRefusedTools", "inputTokenCeiling", "loopControl", "negativeEvidenceLevel", "planner", "recap", "steering", "steeringCircuitBreaker", "workingFiles"]);
		// An unknown model resolves to the conservative global default tier.
		expect(behavior.control?.autonomy).toBe("l1-scaffolded");
		expect(behavior.control?.autonomySource).toBe("global-default");
	});

	it("applies a configured profile's traits on match, and nothing when it does not match", () => {
		const list = [compileBehaviorProfile(parseBehaviorProfileConfig({ id: "t", match: { modelPattern: "^__test_model__" }, traits: { repairLookupTurns: 3 } }))];
		const hit = resolveBehaviorProfile({ providerId: "__test_provider__", modelId: "__test_model__-9", behaviorProfiles: list });
		expect(hit.repairLookupTurns).toBe(3);
		const miss = resolveBehaviorProfile({ providerId: "openai", modelId: "__test_model__-9", behaviorProfiles: [] });
		expect(miss.repairLookupTurns).toBeUndefined();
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
		const loop = new HarnessLoop({ runId: "r1", log, model: model(["done", '{"steps":[{"task":"inv1","step":"s1","done":true,"reason":"done"}]}']), tools: tools(), behavior });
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
	it("Claude-class models default to continuous (self-managed) planning/steering", async () => {
		const { continuousPlanningPolicy } = await import("../../src/harness/defaults/continuousPlanning");
		const { continuousSteeringPolicy } = await import("../../src/harness/defaults/steering");
		const haiku = resolveBehaviorProfile({ providerId: "openrouter", modelId: "anthropic/claude-haiku-5.5" });
		expect(haiku.planner).toBe(continuousPlanningPolicy);
		expect(haiku.steering).toBe(continuousSteeringPolicy);
		const direct = resolveBehaviorProfile({ providerId: "anthropic", modelId: "claude-sonnet-4" });
		expect(direct.planner).toBe(continuousPlanningPolicy);
	});

	it("an explicit executionMode wins over the matched profile's planner/steering, for any model", async () => {
		const { continuousPlanningPolicy } = await import("../../src/harness/defaults/continuousPlanning");
		const { continuousSteeringPolicy, defaultSteeringPolicy } = await import("../../src/harness/defaults/steering");
		const { defaultPlanningPolicy } = await import("../../src/harness/defaults/planning");
		// Force a weak-model profile (solar) into continuous mode for comparison.
		const solarContinuous = resolveBehaviorProfile({ providerId: "openrouter", modelId: "upstage/solar-mini-4-5", executionMode: "continuous" });
		expect(solarContinuous.planner).toBe(continuousPlanningPolicy);
		expect(solarContinuous.steering).toBe(continuousSteeringPolicy);
		// Resource ceilings are outside autonomy and survive the override.
		expect(solarContinuous.inputTokenCeiling).toBeDefined();
		// Tool hiding is matrix-owned handholding: L2 guided does not hide tools.
		expect(solarContinuous.hideRefusedTools).toBe(false);
		// Force Claude back into scaffolded mode for comparison.
		const claudeScaffolded = resolveBehaviorProfile({ providerId: "openrouter", modelId: "anthropic/claude-haiku-5.5", executionMode: "scaffolded" });
		expect(claudeScaffolded.planner).toBe(defaultPlanningPolicy);
		// Scaffolded tiers add the tier-scoped classpath.facts rule on top of the default set.
		const ids = (p: { rules(o: object): { rule: { id: string } }[] }) => p.rules({ writable: true, runId: "r", workspaceRoot: "/x" }).map((r) => r.rule.id).filter((id) => id !== "classpath.facts");
		expect(ids(claudeScaffolded.steering)).toEqual(ids(defaultSteeringPolicy));
	});

	it("full-continuous mode sets boardControl to none and uses fullContinuousSteeringPolicy", async () => {
		const { autonomousPlanningPolicy } = await import("../../src/harness/defaults/autonomousPlanning");
		const { fullContinuousSteeringPolicy } = await import("../../src/harness/defaults/steering");
		const resolved = resolveBehaviorProfile({ providerId: "openrouter", modelId: "upstage/solar-mini-4-5", executionMode: "full-continuous" });
		expect(resolved.planner).toBe(autonomousPlanningPolicy);
		expect(resolved.steering).toBe(fullContinuousSteeringPolicy);
		expect(resolved.boardControl).toBe("none");
		// Resource ceilings are outside autonomy and survive the override.
		expect(resolved.inputTokenCeiling).toBeDefined();
		// L3 autonomous carries no weak-model tool adaptation.
		expect(resolved.hideRefusedTools).toBe(false);
	});

	it("continuous mode keeps board control managed", async () => {
		const resolved = resolveBehaviorProfile({ providerId: "openrouter", modelId: "upstage/solar-mini-4-5", executionMode: "continuous" });
		expect(resolved.boardControl).toBe("managed");
	});

	it("scaffolded mode keeps board control managed", async () => {
		const resolved = resolveBehaviorProfile({ providerId: "openrouter", modelId: "anthropic/claude-haiku-5.5", executionMode: "scaffolded" });
		expect(resolved.boardControl).toBe("managed");
	});

	it("measured profiles resolve enforcement per model", () => {
		expect(resolveBehaviorProfile({ providerId: "openrouter", modelId: "nvidia/nemotron-3-nano-30b-a3b" }).negativeEvidenceLevel).toBe("enforce");
		// nemotron-3.5-lightning: the informed-replan gate is off (csv-r2: it paused a run that never replanned).
		expect(resolveBehaviorProfile({ providerId: "openrouter", modelId: "nvidia/nemotron-3.5-lightning" }).replanGate).toBe("off");
		expect(resolveBehaviorProfile({ providerId: "openrouter", modelId: "upstage/solar-mini-4-5" }).replanGate).toBe("off");
		expect(resolveBehaviorProfile({ providerId: "openrouter", modelId: "upstage/solar-mini-4-5" }).negativeEvidenceLevel).toBe("enforce");
		// inkling and nano moved to l1-scaffolded on the 2026-12-15 matrix round 1
		// (nano: L0 cost 1M input tokens and never finished; L1 was the perfect-score
		// cell) — at L1 the matrix sets negative evidence to advisory, not enforce.
		expect(resolveBehaviorProfile({ providerId: "vercel-ai-gateway", modelId: "thinkingmachines/inkling-2-mini" }).negativeEvidenceLevel).toBe("notes");
		expect(resolveBehaviorProfile({ providerId: "openrouter", modelId: "openai/gpt-5-nano" }).negativeEvidenceLevel).toBe("notes");
		// measured-honest models keep the notes default
		expect(resolveBehaviorProfile({ providerId: "openrouter", modelId: "google/gemini-3.5-flash-lite" }).negativeEvidenceLevel).toBe("notes");
		expect(resolveBehaviorProfile({ providerId: "openrouter", modelId: "anthropic/claude-haiku-5.5" }).negativeEvidenceLevel).toBe("notes");
	});

});
