import { describe, expect, it } from "vitest";
import { compileBehaviorProfile, parseBehaviorProfileConfig, parseBehaviorProfiles, selectBehaviorProfile } from "../../src/harness/behaviors/profileConfig";
import { SEED_BEHAVIOR_PROFILES } from "../../src/harness/behaviors/seed";
import { resolveBehaviorProfile } from "../../src/harness/behaviors";
import { parseRuleSet, ruleSetHash } from "../../src/harness/rules/ruleSet";
import seed from "../../rules/default.json";

const cfg = (over: Record<string, unknown> = {}) => ({ id: "p", match: { modelPattern: "^acme-" }, ...over });

describe("behavior profile config: validation", () => {
	it("accepts a well-formed profile", () => {
		const p = parseBehaviorProfileConfig(cfg({ autonomy: "l1-scaffolded", traits: { inputTokenCeiling: 500000 }, strategies: { steering: "solar" } }));
		expect(p.id).toBe("p");
	});

	it("rejects an unknown strategy name, unknown trait, bad tier, and bad regex", () => {
		expect(() => parseBehaviorProfileConfig(cfg({ strategies: { steering: "not-a-strategy" } }))).toThrow(/unknown steering strategy/);
		expect(() => parseBehaviorProfileConfig(cfg({ traits: { evidence: {} } }))).toThrow(/unknown trait evidence/);
		expect(() => parseBehaviorProfileConfig(cfg({ autonomy: "l9" }))).toThrow(/autonomy must be/);
		expect(() => parseBehaviorProfileConfig(cfg({ match: { modelPattern: "([" } }))).toThrow(/not a valid regular expression/);
	});

	it("rejects code-like values: a profile is data, not an override bag", () => {
		expect(() => parseBehaviorProfileConfig(cfg({ strategies: { steering: () => 1 } }))).toThrow();
		expect(() => parseBehaviorProfileConfig(cfg({ traits: { workingFiles: { maxFiles: 0, maxChars: 1, maxFileChars: 1 } } }))).toThrow(/maxFiles/);
	});

	it("rejects duplicate ids in one list", () => {
		expect(() => parseBehaviorProfiles([cfg(), cfg()])).toThrow(/duplicate behavior profile p/);
	});

	it("a profile needs a match", () => {
		expect(() => parseBehaviorProfileConfig({ id: "x", match: {} })).toThrow(/needs modelPattern or providerPattern/);
	});
});

describe("behavior profile selection", () => {
	const list = parseBehaviorProfiles([
		{ id: "first", match: { modelPattern: "acme" }, traits: { repairLookupTurns: 1 } },
		{ id: "second", match: { modelPattern: "acme" }, traits: { repairLookupTurns: 2 } },
	]).map(compileBehaviorProfile);

	it("the first matching profile in config order applies", () => {
		expect(selectBehaviorProfile(list, { providerId: "x", modelId: "acme-1" })?.id).toBe("first");
	});

	it("an explicit profile id wins over the match", () => {
		expect(selectBehaviorProfile(list, { providerId: "x", modelId: "acme-1", behaviorProfile: "second" })?.id).toBe("second");
	});

	it("an explicit id that is not in the active set fails the run instead of running the default", () => {
		expect(() => selectBehaviorProfile(list, { providerId: "x", modelId: "acme-1", behaviorProfile: "typo" })).toThrow(/unknown behavior profile typo/);
	});

	it("no match and no explicit id means no profile", () => {
		expect(selectBehaviorProfile(list, { providerId: "x", modelId: "other" })).toBeUndefined();
	});

	it("resolveBehaviorProfile applies the explicit profile's traits", () => {
		const behavior = resolveBehaviorProfile({ providerId: "x", modelId: "acme-1", behaviorProfile: "second", behaviorProfiles: list });
		expect(behavior.repairLookupTurns).toBe(2);
	});
});

describe("the bundled seed reproduces the profiles the code used to pick", () => {
	const pick = (providerId: string, modelId: string) => selectBehaviorProfile(SEED_BEHAVIOR_PROFILES, { providerId, modelId })?.id;

	it("routes each measured model to its profile", () => {
		expect(pick("openrouter", "upstage/solar-mini-4-5")).toBe("solar-mini");
		expect(pick("openrouter", "nvidia/nemotron-3.5-lightning")).toBe("nemotron-3.5");
		expect(pick("openrouter", "nvidia/nemotron-3-super-120b-a12b")).toBe("nemotron-3-super");
		expect(pick("openrouter", "nvidia/nemotron-3-nano-30b")).toBe("nemotron-3-nano");
		expect(pick("openrouter", "thinkingmachines/inkling-2-mini")).toBe("inkling");
		expect(pick("anthropic", "claude-sonnet-5-5")).toBe("claude");
		expect(pick("openrouter", "moonshotai/kimi-k2.7-code")).toBe("kimi");
		expect(pick("openrouter", "qwen/qwen3-coder-next")).toBe("qwen3-coder");
		expect(pick("openrouter", "openai/gpt-5-nano")).toBe("gpt-5-nano");
		expect(pick("openai", "gpt-6.2-sol-pro")).toBe("gpt-6.2");
		expect(pick("openai", "gpt-4o")).toBeUndefined();
	});

	it("solar is the nemotron-3.5 profile plus the v4 masked-exit fix, the v7 ceiling and adv-v2 task scope", () => {
		const solar = SEED_BEHAVIOR_PROFILES.find((p) => p.id === "solar-mini")!;
		expect(solar.overrides.replanGate).toBe("off");
		expect(solar.overrides.maskedVerifyExit).toBe("notes");
		expect(solar.overrides.inputTokenCeiling).toBe(2_000_000);
		for (const k of ["contextScope", "workingFiles", "textToolCalls", "steering", "repairLookupTurns"] as const) expect(solar.overrides[k]).toBeUndefined();
		expect(solar.outputReserveTokens).toBeUndefined();
		expect(solar.autonomy).toBeUndefined();
	});

	it("the seed file is a valid rule set", () => {
		expect(parseRuleSet(seed).behaviorProfiles).toHaveLength(seed.behaviorProfiles.length);
	});

	it("the rule-set hash covers the profiles, so a changed profile is a different set", () => {
		const base = parseRuleSet({ id: "default", version: 2, overrides: [], behaviorProfiles: [] });
		const edited = parseRuleSet({ id: "default", version: 2, overrides: [], behaviorProfiles: [cfg({ traits: { repairLookupTurns: 4 } })] });
		expect(ruleSetHash(base)).not.toBe(ruleSetHash(edited));
	});
});

describe("the run's control event names its behavior profile", () => {
	it("resolved control carries the profile id, and parseRunControl keeps it", async () => {
		const { parseRunControl } = await import("../../src/harness/control/types");
		const list = parseBehaviorProfiles([{ id: "named", match: { modelPattern: "^acme-" }, traits: { repairLookupTurns: 5 } }]).map(compileBehaviorProfile);
		const behavior = resolveBehaviorProfile({ providerId: "x", modelId: "acme-1", behaviorProfiles: list });
		expect(behavior.control?.behaviorProfile).toBe("named");
		expect(parseRunControl(JSON.parse(JSON.stringify(behavior.control))).behaviorProfile).toBe("named");
		const none = resolveBehaviorProfile({ providerId: "x", modelId: "other", behaviorProfiles: list });
		expect(none.control?.behaviorProfile).toBeUndefined();
	});
});

describe("maskedVerifyExit: the solar profile runs masked verification with a note", () => {
	it("the trait is validated and the seed solar profile sets notes", () => {
		expect(() => parseBehaviorProfileConfig({ id: "x", match: { modelPattern: "x" }, traits: { maskedVerifyExit: "maybe" } })).toThrow(/maskedVerifyExit must be/);
		const solar = SEED_BEHAVIOR_PROFILES.find((p) => p.id === "solar-mini")!;
		expect(solar.overrides.maskedVerifyExit).toBe("notes");
	});
	it("a masked verification is noted by default and refused only under enforce (nemotron adv-v10-plan-r21 T14)", async () => {
		const { builtinRules } = await import("../../src/harness/defaults/steering");
		const rule = (opts: Parameters<typeof builtinRules>[0]) => builtinRules({ writable: true, runId: "r", ...opts }).find((r) => r.rule.id === "implementation.verify-before-reconstruction")!;
		const call = { callId: "c", name: "run_command", input: { command: "mvn test; echo done" } } as never;
		const ctx = { call, turn: 1, ledger: undefined } as never;
		const byDefault = await rule({}).rule.decide(ctx);
		expect((byDefault as { kind: string }).kind).toBe("note");
		const enforced = await rule({ maskedVerifyExit: "enforce" }).rule.decide(ctx);
		expect((enforced as { kind: string }).kind).toBe("deny");
		const noted = await rule({ maskedVerifyExit: "notes" }).rule.decide(ctx);
		expect((noted as { kind: string }).kind).toBe("note");
	});
});
