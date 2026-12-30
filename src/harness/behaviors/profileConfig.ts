/**
 * Behavior profiles as configuration (vscode-free).
 *
 * A profile is data: which models it covers, the autonomy tier it measured best at, and the
 * behavior traits it changes. Profiles live in the rule-set document (the same `rule_sets`
 * collection as steering rule overrides; Mongo is the source of truth, each machine caches it).
 * A profile can name a code strategy (strategies.ts) but never carries code itself.
 *
 * Selection (selectBehaviorProfile): an explicit profile id (an eval flag, or an admin setting)
 * wins and must exist; otherwise the first profile whose match fits the model applies; otherwise
 * no profile and the default behavior runs.
 */

import type { AutonomyTier } from "../control";
import type { HarnessBehavior } from "../core/behavior";
import { isPlannerStrategy, isSteeringStrategy, isTextToolCallStrategy, strategyOverrides, type PlannerStrategy, type SteeringStrategy, type TextToolCallStrategy } from "./strategies";

/** Trait fields a profile may set directly (plain data, no code). */
export interface BehaviorTraits {
	negativeEvidenceLevel?: HarnessBehavior["negativeEvidenceLevel"];
	steeringCircuitBreaker?: HarnessBehavior["steeringCircuitBreaker"];
	hideRefusedTools?: boolean;
	contextScope?: "task";
	inputTokenCeiling?: number;
	repairLookupTurns?: number;
	maskedVerifyExit?: "enforce" | "notes";
	replanGate?: "enforce" | "off";
	workingFiles?: { maxFiles: number; maxChars: number; maxFileChars: number; smallReads?: boolean };
	thinking?: HarnessBehavior["thinking"];
}

export interface BehaviorProfileConfig {
	/** Stable name, the value an eval flag or admin setting selects by. */
	id: string;
	/** Why the profile exists: the measurement behind it. */
	reason?: string;
	/** Case-insensitive regexes. Matches when the model id matches modelPattern OR the provider id matches providerPattern. */
	match: { modelPattern?: string; providerPattern?: string };
	autonomy?: AutonomyTier;
	outputReserveTokens?: number;
	traits?: BehaviorTraits;
	strategies?: { planner?: PlannerStrategy; steering?: SteeringStrategy; textToolCalls?: TextToolCallStrategy };
}

/** What a run is, for selecting its profile. */
export interface ProfileDescriptor {
	providerId: string;
	modelId: string;
	/** Explicit profile id (eval flag, admin setting). Wins over the match. */
	behaviorProfile?: string;
}

/** A compiled profile: what resolveBehaviorProfile consumes. */
export interface CompiledBehaviorProfile {
	id: string;
	matches(d: { providerId: string; modelId: string }): boolean;
	overrides: Partial<HarnessBehavior>;
	autonomy?: AutonomyTier;
	outputReserveTokens?: number;
}

const AUTONOMY_TIERS: readonly string[] = ["l0-supervised", "l1-scaffolded", "l2-guided", "l3-autonomous"];
const NEGATIVE_LEVELS: readonly string[] = ["enforce", "notes", "off"];
const TRAIT_KEYS: readonly string[] = ["negativeEvidenceLevel", "steeringCircuitBreaker", "hideRefusedTools", "contextScope", "inputTokenCeiling", "repairLookupTurns", "maskedVerifyExit", "replanGate", "workingFiles", "thinking"];
const EFFORTS: readonly string[] = ["none", "minimal", "low", "medium", "high"];

function fail(profile: string, msg: string): never {
	throw new Error(`behavior profile ${profile}: ${msg}`);
}

function checkRegex(profile: string, field: string, pattern: unknown): string | undefined {
	if (pattern === undefined) return undefined;
	if (typeof pattern !== "string" || pattern === "") fail(profile, `${field} must be a non-empty string`);
	try {
		new RegExp(pattern, "i");
	} catch {
		fail(profile, `${field} is not a valid regular expression`);
	}
	return pattern;
}

function checkTraits(profile: string, raw: unknown): BehaviorTraits {
	if (raw === undefined) return {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(profile, "traits must be an object");
	const t = raw as Record<string, unknown>;
	for (const key of Object.keys(t)) if (!TRAIT_KEYS.includes(key)) fail(profile, `unknown trait ${key}`);
	const out: BehaviorTraits = {};
	if (t.negativeEvidenceLevel !== undefined) {
		if (!NEGATIVE_LEVELS.includes(t.negativeEvidenceLevel as string)) fail(profile, "negativeEvidenceLevel must be enforce, notes or off");
		out.negativeEvidenceLevel = t.negativeEvidenceLevel as BehaviorTraits["negativeEvidenceLevel"];
	}
	if (t.steeringCircuitBreaker !== undefined) {
		if (!NEGATIVE_LEVELS.includes(t.steeringCircuitBreaker as string)) fail(profile, "steeringCircuitBreaker must be enforce, notes or off");
		out.steeringCircuitBreaker = t.steeringCircuitBreaker as BehaviorTraits["steeringCircuitBreaker"];
	}
	if (t.hideRefusedTools !== undefined) {
		if (typeof t.hideRefusedTools !== "boolean") fail(profile, "hideRefusedTools must be a boolean");
		out.hideRefusedTools = t.hideRefusedTools;
	}
	if (t.contextScope !== undefined) {
		if (t.contextScope !== "task") fail(profile, "contextScope must be \"task\"");
		out.contextScope = "task";
	}
	if (t.inputTokenCeiling !== undefined) {
		if (!Number.isInteger(t.inputTokenCeiling) || (t.inputTokenCeiling as number) < 1) fail(profile, "inputTokenCeiling must be a positive integer");
		out.inputTokenCeiling = t.inputTokenCeiling as number;
	}
	if (t.thinking !== undefined) {
		if (!t.thinking || typeof t.thinking !== "object" || Array.isArray(t.thinking)) fail(profile, "thinking must be an object");
		const th = t.thinking as Record<string, unknown>;
		for (const [k, v] of Object.entries(th)) {
			if (k === "planOutputTokens" || k === "stuckOutputTokens") {
				if (!Number.isInteger(v) || (v as number) < 256) fail(profile, `thinking.${k} must be an integer of at least 256`);
				continue;
			}
			if (!["plan", "firstWrite", "afterEmpty", "default", "stuck"].includes(k)) fail(profile, `unknown thinking phase ${k}`);
			if (!EFFORTS.includes(v as string)) fail(profile, `thinking.${k} must be one of ${EFFORTS.join(", ")}`);
		}
		out.thinking = th as BehaviorTraits["thinking"];
	}
	if (t.repairLookupTurns !== undefined) {
		if (!Number.isInteger(t.repairLookupTurns) || (t.repairLookupTurns as number) < 0) fail(profile, "repairLookupTurns must be a non-negative integer");
		out.repairLookupTurns = t.repairLookupTurns as number;
	}
	if (t.maskedVerifyExit !== undefined) {
		if (t.maskedVerifyExit !== "enforce" && t.maskedVerifyExit !== "notes") fail(profile, "maskedVerifyExit must be enforce or notes");
		out.maskedVerifyExit = t.maskedVerifyExit;
	}
	if (t.replanGate !== undefined) {
		if (t.replanGate !== "enforce" && t.replanGate !== "off") fail(profile, "replanGate must be enforce or off");
		out.replanGate = t.replanGate;
	}
	if (t.workingFiles !== undefined) {
		const w = t.workingFiles as Record<string, unknown>;
		if (!w || typeof w !== "object") fail(profile, "workingFiles must be an object");
		for (const k of ["maxFiles", "maxChars", "maxFileChars"]) if (!Number.isInteger(w[k]) || (w[k] as number) < 1) fail(profile, `workingFiles.${k} must be a positive integer`);
		if (w.smallReads !== undefined && typeof w.smallReads !== "boolean") fail(profile, "workingFiles.smallReads must be a boolean");
		out.workingFiles = { maxFiles: w.maxFiles as number, maxChars: w.maxChars as number, maxFileChars: w.maxFileChars as number, ...(w.smallReads !== undefined ? { smallReads: w.smallReads as boolean } : {}) };
	}
	return out;
}

/** Validates an untrusted object (rule-set document, cache row, seed file) into a profile config. Throws with the first problem. */
export function parseBehaviorProfileConfig(input: unknown): BehaviorProfileConfig {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("behavior profile must be an object");
	const p = input as Record<string, unknown>;
	const id = typeof p.id === "string" && p.id !== "" ? p.id : undefined;
	if (!id) throw new Error("behavior profile needs an id");
	if (!p.match || typeof p.match !== "object") fail(id, "needs a match object");
	const m = p.match as Record<string, unknown>;
	const modelPattern = checkRegex(id, "match.modelPattern", m.modelPattern);
	const providerPattern = checkRegex(id, "match.providerPattern", m.providerPattern);
	if (!modelPattern && !providerPattern) fail(id, "match needs modelPattern or providerPattern");
	if (p.autonomy !== undefined && !AUTONOMY_TIERS.includes(p.autonomy as string)) fail(id, `autonomy must be one of ${AUTONOMY_TIERS.join(", ")}`);
	if (p.outputReserveTokens !== undefined && (!Number.isInteger(p.outputReserveTokens) || (p.outputReserveTokens as number) < 1)) fail(id, "outputReserveTokens must be a positive integer");
	const traits = checkTraits(id, p.traits);
	let strategies: BehaviorProfileConfig["strategies"];
	if (p.strategies !== undefined) {
		const s = p.strategies as Record<string, unknown>;
		if (!s || typeof s !== "object") fail(id, "strategies must be an object");
		for (const key of Object.keys(s)) if (!["planner", "steering", "textToolCalls"].includes(key)) fail(id, `unknown strategy slot ${key}`);
		if (s.planner !== undefined && !isPlannerStrategy(s.planner)) fail(id, `unknown planner strategy ${String(s.planner)}`);
		if (s.steering !== undefined && !isSteeringStrategy(s.steering)) fail(id, `unknown steering strategy ${String(s.steering)}`);
		if (s.textToolCalls !== undefined && !isTextToolCallStrategy(s.textToolCalls)) fail(id, `unknown textToolCalls strategy ${String(s.textToolCalls)}`);
		strategies = { ...(s.planner !== undefined ? { planner: s.planner as PlannerStrategy } : {}), ...(s.steering !== undefined ? { steering: s.steering as SteeringStrategy } : {}), ...(s.textToolCalls !== undefined ? { textToolCalls: s.textToolCalls as TextToolCallStrategy } : {}) };
	}
	return {
		id,
		...(typeof p.reason === "string" ? { reason: p.reason } : {}),
		match: { ...(modelPattern ? { modelPattern } : {}), ...(providerPattern ? { providerPattern } : {}) },
		...(p.autonomy !== undefined ? { autonomy: p.autonomy as AutonomyTier } : {}),
		...(p.outputReserveTokens !== undefined ? { outputReserveTokens: p.outputReserveTokens as number } : {}),
		traits,
		...(strategies ? { strategies } : {}),
	};
}

/** Validates a list: unique ids, every entry valid. */
export function parseBehaviorProfiles(input: unknown): BehaviorProfileConfig[] {
	if (input === undefined) return [];
	if (!Array.isArray(input)) throw new Error("behaviorProfiles must be an array");
	const seen = new Set<string>();
	return input.map((raw) => {
		const cfg = parseBehaviorProfileConfig(raw);
		if (seen.has(cfg.id)) throw new Error(`duplicate behavior profile ${cfg.id}`);
		seen.add(cfg.id);
		return cfg;
	});
}

/** Turns a validated config into the runtime profile: data traits plus named strategies, nothing else. */
export function compileBehaviorProfile(cfg: BehaviorProfileConfig): CompiledBehaviorProfile {
	const modelRe = cfg.match.modelPattern ? new RegExp(cfg.match.modelPattern, "i") : undefined;
	const providerRe = cfg.match.providerPattern ? new RegExp(cfg.match.providerPattern, "i") : undefined;
	return {
		id: cfg.id,
		matches: (d) => Boolean((modelRe && modelRe.test(d.modelId)) || (providerRe && providerRe.test(d.providerId))),
		overrides: { ...(cfg.traits ?? {}), ...strategyOverrides(cfg.strategies ?? {}) } as Partial<HarnessBehavior>,
		...(cfg.autonomy ? { autonomy: cfg.autonomy } : {}),
		...(cfg.outputReserveTokens !== undefined ? { outputReserveTokens: cfg.outputReserveTokens } : {}),
	};
}

/**
 * The profile a run uses. An explicit id must exist (a typo fails the run instead of silently
 * running the default); otherwise the first match in config order applies.
 */
export function selectBehaviorProfile(profiles: readonly CompiledBehaviorProfile[], d: ProfileDescriptor): CompiledBehaviorProfile | undefined {
	if (d.behaviorProfile !== undefined) {
		const found = profiles.find((p) => p.id === d.behaviorProfile);
		if (!found) throw new Error(`unknown behavior profile ${d.behaviorProfile} (not in the active rule set)`);
		return found;
	}
	return profiles.find((p) => p.matches(d));
}

export { TRAIT_KEYS };
