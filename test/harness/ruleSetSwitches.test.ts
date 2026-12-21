/**
 * The loop's own refusals obey the rule set: off silences a detector, note turns its intervention into
 * an advisory warn (never a block, strip or pause). Real kernel, scripted model.
 */
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { LoopDetectorConfig, ModelPort, ModelResponse, ToolCall, ToolPort, ToolSpec, VerifierPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior, type HarnessBehavior } from "../../src/harness/core/behavior";
import { httpRuleSetSource } from "../../src/harness/rules/httpRuleSource";
import { cacheRuleSet, ensureRuleCacheSchema } from "../../src/harness/rules/ruleCache";
import { parseRuleSet, ruleSetHash, type RuleMode } from "../../src/harness/rules/ruleSet";
import { ideRuleSetSource } from "../../src/ui/ruleSync";

const loopCfg: Partial<LoopDetectorConfig> = { repeatThreshold: 3, resultThreshold: 10, alternationThreshold: 3, window: 10 };
const passing: VerifierPort = { check: async () => ({ ok: true, detail: "ok" }) };
const noopSpec: ToolSpec = { name: "noop", description: "", inputSchema: {} };
const call = (callId: string, input: unknown): ToolCall => ({ callId, name: "noop", input });

/** Three identical calls (the repeat detector fires on the third), then a finish. */
function repeatingModel(): ModelPort {
	const turns: Array<Partial<ModelResponse>> = [
		{ text: "", toolCalls: [call("a1", { p: 1 })] },
		{ text: "", toolCalls: [call("a2", { p: 1 })] },
		{ text: "", toolCalls: [call("a3", { p: 1 })] },
		{ text: "", toolCalls: [call("a4", { p: 1 })] },
		{ text: "done", toolCalls: [] },
	];
	const queue = [...turns];
	return {
		async complete() {
			const next = queue.shift() ?? { text: "done", toolCalls: [] };
			return { text: next.text ?? "", toolCalls: next.toolCalls ?? [], usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
}

const behaviorWith = (modes: Record<string, RuleMode>): HarnessBehavior => ({
	...defaultBehavior(),
	ruleSet: { id: "default", version: 1, hash: "test", modes: new Map(Object.entries(modes)) },
});

async function levelsFor(modes: Record<string, RuleMode>): Promise<string[]> {
	const log = new MemoryEventLog(() => 1);
	const tools: ToolPort = { specs: () => [noopSpec], execute: async () => ({ ok: true, output: "ok" }) };
	const loop = new HarnessLoop({ runId: "r", log, model: repeatingModel(), tools, verifier: passing, loop: loopCfg, behavior: behaviorWith(modes) });
	await loop.run("x");
	return (await log.read()).flatMap((e) => (e.type === "loop.verdict" && e.level !== "none" ? [e.level] : []));
}

describe("rule set switches on the loop's own refusals", () => {
	it("enforce (default) escalates a repeat to a refusal", async () => {
		expect(await levelsFor({})).toContain("block");
	});
	it("off silences the repeat detector entirely", async () => {
		expect(await levelsFor({ "loop.repeat": "off" })).toEqual([]);
	});
	it("note keeps the detector advisory: warnings only, never a block", async () => {
		const levels = await levelsFor({ "loop.repeat": "note" });
		expect(levels.length).toBeGreaterThan(0);
		expect(levels.every((l) => l === "warn")).toBe(true);
	});
});

describe("rule set sources", () => {
	const set = parseRuleSet({ id: "default", version: 2, overrides: [{ ruleId: "loop.repeat", mode: "note", reason: "cost" }] });

	it("the HTTP source parses a published set and sends the token", async () => {
		let seenAuth = "";
		const fetchStub = (async (url: string, init: RequestInit) => {
			seenAuth = (init.headers as Record<string, string>).Authorization ?? "";
			expect(url).toBe("https://kronyx.example/api/rule-sets/default");
			return new Response(JSON.stringify(set), { status: 200 });
		}) as unknown as typeof fetch;
		const loaded = await httpRuleSetSource("https://kronyx.example/", "tok", "default", 1000, fetchStub).load();
		expect(loaded).toEqual(set);
		expect(seenAuth).toBe("Bearer tok");
	});

	it("the HTTP source yields nothing on errors, not exceptions", async () => {
		const down = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
		expect(await httpRuleSetSource("https://x", "t", "default", 1000, down).load()).toBeUndefined();
		const notFound = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
		expect(await httpRuleSetSource("https://x", "t", "default", 1000, notFound).load()).toBeUndefined();
	});

	it("the IDE source serves the cache when no sync URL is set, and nothing without a database", async () => {
		expect(await ideRuleSetSource(undefined, async () => undefined).load()).toBeUndefined();
		const db = new Database(":memory:");
		ensureRuleCacheSchema(db);
		cacheRuleSet(db, set);
		const loaded = await ideRuleSetSource(db, async () => undefined).load();
		expect(loaded?.version).toBe(2);
		expect(ruleSetHash(loaded!)).toBe(ruleSetHash(set));
	});
});

describe("control event carries the rule set", () => {
	it("parseRunControl keeps the ruleSet reference (it was dropped during validation)", async () => {
		const { parseRunControl } = await import("../../src/harness/control/types");
		const control = {
			schemaVersion: 1,
			ruleSet: { id: "default", version: 1, hash: "abc", overrides: 0 },
			autonomy: "l0-supervised",
			autonomySource: "job",
			planning: { owner: "harness", bootstrapBoard: true },
			board: { authority: "harness-enforced" },
			steering: { safety: "enforce", correctness: "enforce", implementationForcingGates: "enforce", negativeEvidence: "enforce", steeringCircuitBreaker: "enforce", finishBoardInvariants: "enforce", compatibility: "enforce", classpathFacts: "advise", forcing: "enforce", observability: "observe" },
			loopControl: { mode: "enforce", thresholds: { window: 10, repeatThreshold: 3, resultThreshold: 3, alternationThreshold: 3 } },
			contextAids: { workingFiles: false, recapMode: "auto" },
			toolAdaptation: { hideRefusedTools: false, textToolCallRecovery: false, singleEditor: false, deferUnusedTools: false },
			guidance: { researchAfterFailures: 2, researchPerRun: 4, askAfterTurns: 18 },
			provenance: { extensionVersion: "0.0.1", buildId: "b", bundleHash: "h", gitSha: "g", gitDirty: false, providerId: "p", modelId: "m" },
		};
		expect(parseRunControl(control).ruleSet).toEqual({ id: "default", version: 1, hash: "abc", overrides: 0 });
	});
});
