/**
 * Behavior profiles (vscode-free). resolveBehaviorProfile starts from the
 * default composition and applies a registered profile's overrides, selected
 * on provider/model identity and adapter capabilities — never on transport
 * kind alone (the same provider can ride different transports, and one
 * transport can serve many providers). Profiles ship only real differences;
 * an absent profile means the default behavior is the provider's behavior.
 */

import { defaultBehavior, type HarnessBehavior } from "../core/behavior";
import { makeContextPolicy } from "../defaults/context";
import { inputBudgetForWindow } from "../../context/adapters/harnessProjection";
import { effectiveWindow } from "../../context/budget/allocate";
import type { AdapterCapabilities } from "../core/contracts";

/** Normalized descriptor for profile selection. */
export interface ModelDescriptor {
	providerId: string;
	modelId: string;
	profile?: string;
	contextWindow?: number;
	/** Where contextWindow came from — "settings" when the caller's settings
	 *  carried it, "catalog" when a model-catalog lookup resolved it. Absent
	 *  alongside contextWindow means the run budgets on FALLBACK_WINDOW_TOKENS
	 *  and the manifest says so (a silent fallback compacted eval runs at 32k
	 *  while the catalog knew 131k). */
	contextWindowSource?: "settings" | "catalog";
	maxOutputTokens?: number;
	capabilities?: AdapterCapabilities;
}

export interface BehaviorProfile {
	matches(d: ModelDescriptor): boolean;
	/** Only the stages that differ from the defaults. */
	overrides: Partial<HarnessBehavior>;
	/** Output reserve (tokens) this model's requests should carry, when the default is wrong for its provider's per-request budget. */
	outputReserveTokens?: number;
}

/** The output reserve a matching profile sets, if any (read before the behaviour is resolved). */
export function profileOutputReserve(d: ModelDescriptor): number | undefined {
	return registeredProfiles().find((p) => p.matches(d))?.outputReserveTokens;
}

export { registerBehaviorProfile } from "./registry";
import { registeredProfiles } from "./registry";

/** Defaults merged under the first matching profile's overrides. */
export function resolveBehaviorProfile(descriptor: ModelDescriptor): HarnessBehavior {
	const base = defaultBehavior();
	// The input budget is derived in real tokens: window minus the model's
	// output reserve minus the provider/tokenizer safety margin. A fixed budget
	// compacts a large-window model needlessly (amnesia loops) and a small-window
	// one far too late; chars-based heuristics miscount code by 20-40%.
	// The reserve the budget subtracts must be the one the wire actually carries:
	// descriptor override first, then the profile's — otherwise the input budget and
	// the loop's truncation detection measure against a reserve the request never
	// had (the eval shape: wire at the profile's 16k, detection still firing at the
	// 8k default and mislabeling naturally-ending empty responses as truncations).
	const profile = registeredProfiles().find((p) => p.matches(descriptor));
	const budget = inputBudgetForWindow(descriptor.contextWindow, descriptor.maxOutputTokens ?? profile?.outputReserveTokens);
	if (budget.inputTokens !== base.context.budgetTokens) base.context = makeContextPolicy(budget);
	const resolved = profile ? { ...base, ...profile.overrides } : base;
	if (resolved.workingFiles) resolved.context = makeContextPolicy(budget, resolved.workingFiles);
	resolved.contextWindow = {
		tokens: effectiveWindow(descriptor.contextWindow),
		source: descriptor.contextWindow !== undefined ? (descriptor.contextWindowSource ?? "settings") : "fallback",
	};
	return resolved;
}

// Profile registrations are side effects — importing them here means every
// resolveBehaviorProfile caller (IDE, cloud, evals) sees the same registry.
import "./profiles";
