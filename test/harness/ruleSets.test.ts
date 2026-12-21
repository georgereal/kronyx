import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { HookRule } from "../../src/harness/core/contracts/ports";
import { applyRuleMode } from "../../src/harness/rules/applyMode";
import { cacheRuleSet, cachedRuleSetSource, ensureRuleCacheSchema, readActiveRuleSet, syncRuleSets } from "../../src/harness/rules/ruleCache";
import { parseRuleSet, resolveRuleModes, ruleSetHash, type RuleSet } from "../../src/harness/rules/ruleSet";

const base = (overrides: RuleSet["overrides"], version = 1): RuleSet => ({ id: "default", version, overrides, behaviorProfiles: [] });

describe("rule set parsing", () => {
	it("rejects an override without a reason — the evidence behind it must be recorded", () => {
		expect(() => parseRuleSet(base([{ ruleId: "x", mode: "off", reason: " " } as never]))).toThrow(/reason/);
	});
	it("rejects unknown modes and duplicate overrides", () => {
		expect(() => parseRuleSet(base([{ ruleId: "x", mode: "maybe" as never, reason: "r" }]))).toThrow(/enforce, note or off/);
		expect(() => parseRuleSet(base([{ ruleId: "x", mode: "off", reason: "r" }, { ruleId: "x", mode: "note", reason: "r" }]))).toThrow(/twice/);
	});
	it("rejects a non-positive version", () => {
		expect(() => parseRuleSet({ id: "d", version: 0, overrides: [] })).toThrow(/version/);
	});
});

describe("resolveRuleModes", () => {
	const set = base([
		{ ruleId: "all.rule", mode: "off", reason: "cost" },
		{ ruleId: "solar.only", mode: "note", reason: "r", scope: { profiles: ["solar-mini"] } },
		{ ruleId: "l0.only", mode: "off", reason: "r", scope: { autonomy: ["l0-supervised"], models: ["nvidia/"] } },
	]);
	it("applies unscoped overrides to every run", () => {
		expect(resolveRuleModes(set, {}).get("all.rule")).toBe("off");
	});
	it("applies profile-scoped overrides only to that profile", () => {
		expect(resolveRuleModes(set, { profile: "solar-mini" }).get("solar.only")).toBe("note");
		expect(resolveRuleModes(set, { profile: "qwen" }).has("solar.only")).toBe(false);
	});
	it("requires every scope axis that is set to match", () => {
		expect(resolveRuleModes(set, { autonomy: "l0-supervised", model: "nvidia/nemotron" }).get("l0.only")).toBe("off");
		expect(resolveRuleModes(set, { autonomy: "l0-supervised", model: "openai/gpt" }).has("l0.only")).toBe(false);
		expect(resolveRuleModes(set, { autonomy: "l1-scaffolded", model: "nvidia/nemotron" }).has("l0.only")).toBe(false);
	});
	it("returns nothing when there is no set", () => {
		expect(resolveRuleModes(undefined, {}).size).toBe(0);
	});
});

describe("ruleSetHash", () => {
	it("is stable across override order and changes when a rule changes", () => {
		const a = base([{ ruleId: "a", mode: "off", reason: "r" }, { ruleId: "b", mode: "note", reason: "r" }]);
		const b = base([{ ruleId: "b", mode: "note", reason: "r" }, { ruleId: "a", mode: "off", reason: "r" }]);
		expect(ruleSetHash(a)).toBe(ruleSetHash(b));
		const c = base([{ ruleId: "a", mode: "enforce", reason: "r" }, { ruleId: "b", mode: "note", reason: "r" }]);
		expect(ruleSetHash(c)).not.toBe(ruleSetHash(a));
	});
});

describe("applyRuleMode", () => {
	const denying: HookRule<{ n: number }> = {
		id: "test.rule",
		point: "beforeTool",
		order: 0,
		decide: () => ({ kind: "deny", reason: "too strict" }),
	};
	it("enforce leaves the rule untouched", async () => {
		expect(applyRuleMode(denying, "enforce")).toBe(denying);
		expect(applyRuleMode(denying, undefined)).toBe(denying);
	});
	it("note turns a refusal into advice that names the rule", async () => {
		const out = await applyRuleMode(denying, "note").decide({ n: 1 });
		expect(out).toEqual({ kind: "note", text: "[test.rule is advisory in this run] too strict" });
	});
	it("off never decides", async () => {
		expect(await applyRuleMode(denying, "off").decide({ n: 1 })).toEqual({ kind: "allow" });
	});
});

describe("SQLite cache", () => {
	const open = () => {
		const db = new Database(":memory:");
		ensureRuleCacheSchema(db);
		return db;
	};
	it("stores and reads back the active set with its hash", () => {
		const db = open();
		const set = base([{ ruleId: "a", mode: "off", reason: "r" }], 3);
		expect(cacheRuleSet(db, set)).toBe("stored");
		const read = readActiveRuleSet(db)!;
		expect(read.set).toEqual(set);
		expect(read.hash).toBe(ruleSetHash(set));
	});
	it("never replaces a newer cached version with an older one", () => {
		const db = open();
		cacheRuleSet(db, base([{ ruleId: "a", mode: "off", reason: "new" }], 5));
		expect(cacheRuleSet(db, base([{ ruleId: "a", mode: "enforce", reason: "old" }], 4))).toBe("kept-newer");
		expect(readActiveRuleSet(db)!.set.version).toBe(5);
	});
	it("sync pulls the remote set, skips an identical one, and keeps the cache when remote is absent", async () => {
		const db = open();
		const remote: RuleSet = base([{ ruleId: "a", mode: "note", reason: "r" }], 2);
		expect(await syncRuleSets(db, { load: async () => remote })).toBe("stored");
		expect(await syncRuleSets(db, { load: async () => remote })).toBe("unchanged");
		expect(await syncRuleSets(db, { load: async () => undefined })).toBe("no-remote");
		expect(readActiveRuleSet(db)!.set).toEqual(remote);
	});
	it("a local run reads the cache through the same source port", async () => {
		const db = open();
		expect(await cachedRuleSetSource(db).load()).toBeUndefined();
		cacheRuleSet(db, base([{ ruleId: "a", mode: "off", reason: "r" }], 1));
		expect((await cachedRuleSetSource(db).load())?.overrides[0]?.mode).toBe("off");
	});
});
