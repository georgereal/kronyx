/**
 * Externally managed steering rule sets (vscode-free).
 *
 * A rule set is data: per-rule overrides that change how a built-in steering rule behaves for a
 * given class of run. The code still owns the rule logic; the set owns whether that logic is
 * enforced, noted, or off, and for which models, profiles and autonomy tiers. Mongo is the source
 * of truth (`rule_sets` collection, published globally); each machine keeps a SQLite cache synced
 * from it (`src/harness/rules/ruleCache.ts`). Every run records the set id and content hash in its
 * `harness.control` event so a run can be reproduced against the exact rules it used.
 */
import { createHash } from "node:crypto";
import { parseBehaviorProfiles, type BehaviorProfileConfig } from "../behaviors/profileConfig";
import { parseShellPatterns, type ShellPattern } from "../tools/shellPlan";

/** enforce: the rule runs as coded. note: its denials become notes (advice, never a refusal). off: it does not run. */
export type RuleMode = "enforce" | "note" | "off";

export interface RuleScope {
	/** Matches the run's behavior profile name (e.g. "solar-mini"). Omitted = any profile. */
	profiles?: string[];
	/** Autonomy tiers (l0-supervised … l3-autonomous). Omitted = any tier. */
	autonomy?: string[];
	/** Model ids or model-id prefixes (matched with startsWith). Omitted = any model. */
	models?: string[];
}

export interface RuleOverride {
	ruleId: string;
	mode: RuleMode;
	scope?: RuleScope;
	/** Why the override exists: the eval evidence or the cost finding behind it. Required so the set stays auditable. */
	reason: string;
}

export interface RuleSet {
	/** Stable name of the set, e.g. "default" or "solar-tight". */
	id: string;
	/** Monotonic version published by whoever changed it. */
	version: number;
	overrides: RuleOverride[];
	/** Behavior profiles (data): which models get which traits and strategies. See behaviors/profileConfig.ts. */
	behaviorProfiles: BehaviorProfileConfig[];
	/** Shell command recognisers (tools/shellPlan.ts). Omitted = the built-in table; an empty list recognises nothing. */
	shellPatterns?: ShellPattern[];
}

/** What the run is, for matching a set's scopes. */
export interface RuleDescriptor {
	profile?: string;
	autonomy?: string;
	model?: string;
}

export const RULE_MODES: readonly RuleMode[] = ["enforce", "note", "off"];

/** Validates an untrusted object (Mongo document, cache row, or file) into a RuleSet. Throws with the first problem. */
export function parseRuleSet(input: unknown): RuleSet {
	if (!input || typeof input !== "object") throw new Error("rule set must be an object");
	const set = input as Record<string, unknown>;
	if (typeof set.id !== "string" || set.id === "") throw new Error("rule set needs an id");
	if (!Number.isInteger(set.version) || (set.version as number) < 1) throw new Error(`rule set ${set.id} needs a positive integer version`);
	if (!Array.isArray(set.overrides)) throw new Error(`rule set ${set.id} needs an overrides array`);
	const seen = new Set<string>();
	const overrides = set.overrides.map((raw, i): RuleOverride => {
		const o = raw as Record<string, unknown>;
		if (!o || typeof o !== "object") throw new Error(`override ${i} must be an object`);
		if (typeof o.ruleId !== "string" || o.ruleId === "") throw new Error(`override ${i} needs a ruleId`);
		if (!RULE_MODES.includes(o.mode as RuleMode)) throw new Error(`override ${o.ruleId}: mode must be enforce, note or off`);
		if (typeof o.reason !== "string" || o.reason.trim() === "") throw new Error(`override ${o.ruleId} needs a reason (the evidence behind it)`);
		if (seen.has(o.ruleId)) throw new Error(`rule set ${set.id} overrides ${o.ruleId} twice`);
		seen.add(o.ruleId);
		const scope = o.scope === undefined ? undefined : parseScope(o.ruleId, o.scope);
		return { ruleId: o.ruleId, mode: o.mode as RuleMode, reason: o.reason, ...(scope ? { scope } : {}) };
	});
	const shellPatterns = set.shellPatterns === undefined ? undefined : parseShellPatterns(set.shellPatterns);
	return { id: set.id, version: set.version as number, overrides, behaviorProfiles: parseBehaviorProfiles(set.behaviorProfiles), ...(shellPatterns ? { shellPatterns } : {}) };
}

function parseScope(ruleId: string, raw: unknown): RuleScope {
	const s = raw as Record<string, unknown>;
	const list = (key: keyof RuleScope): string[] | undefined => {
		const v = s[key];
		if (v === undefined) return undefined;
		if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x !== "")) throw new Error(`override ${ruleId}: scope.${key} must be a list of strings`);
		return v as string[];
	};
	return { ...(list("profiles") ? { profiles: list("profiles") } : {}), ...(list("autonomy") ? { autonomy: list("autonomy") } : {}), ...(list("models") ? { models: list("models") } : {}) };
}

const scopeMatches = (scope: RuleScope | undefined, d: RuleDescriptor): boolean => {
	if (!scope) return true;
	if (scope.profiles && !(d.profile !== undefined && scope.profiles.includes(d.profile))) return false;
	if (scope.autonomy && !(d.autonomy !== undefined && scope.autonomy.includes(d.autonomy))) return false;
	if (scope.models && !(d.model !== undefined && scope.models.some((m) => d.model!.startsWith(m)))) return false;
	return true;
};

/** The rule modes that apply to this run: rule id → mode. Later overrides for the same id never exist (parse rejects duplicates). */
export function resolveRuleModes(set: RuleSet | undefined, d: RuleDescriptor): Map<string, RuleMode> {
	const modes = new Map<string, RuleMode>();
	for (const o of set?.overrides ?? []) if (scopeMatches(o.scope, d)) modes.set(o.ruleId, o.mode);
	return modes;
}

/**
 * Stable content hash of a set: the same rules always hash the same, regardless of key order.
 * Recorded in the run's control event as `ruleSet: { id, version, hash }`.
 */
export function ruleSetHash(set: RuleSet): string {
	const canonical = {
		id: set.id,
		version: set.version,
		behaviorProfiles: set.behaviorProfiles,
		shellPatterns: set.shellPatterns ?? null,
		overrides: [...set.overrides]
			.sort((a, b) => a.ruleId.localeCompare(b.ruleId))
			.map((o) => ({
				ruleId: o.ruleId,
				mode: o.mode,
				reason: o.reason,
				scope: o.scope
					? {
							...(o.scope.profiles ? { profiles: [...o.scope.profiles].sort() } : {}),
							...(o.scope.autonomy ? { autonomy: [...o.scope.autonomy].sort() } : {}),
							...(o.scope.models ? { models: [...o.scope.models].sort() } : {}),
						}
					: undefined,
			})),
	};
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
}

/** Where a run gets its rule set. Implementations: the SQLite cache (local) and the Mongo-backed source (cloud). */
export interface RuleSetSource {
	load(): Promise<RuleSet | undefined>;
}
