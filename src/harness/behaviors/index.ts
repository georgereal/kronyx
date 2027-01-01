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
import { defaultPlanningPolicy } from "../defaults/planning";
import { defaultSteeringPolicy, continuousSteeringPolicy, fullContinuousSteeringPolicy, withRuleOptions } from "../defaults/steering";
import { continuousPlanningPolicy } from "../defaults/continuousPlanning";
import { autonomousPlanningPolicy } from "../defaults/autonomousPlanning";
import { resolveRunControl, type AutonomySource, type AutonomyTier } from "../control";
import type { WorkingFilesBudget } from "../control/types";

/** The tier's working-files cap, with its largeWindow caps when the model's window holds the whole working set. */
function workingFilesFor(budget: false | WorkingFilesBudget, windowTokens: number): HarnessBehavior["workingFiles"] {
	if (!budget) return undefined;
	const large = budget.largeWindow;
	if (large && windowTokens >= large.minTokens) {
		const { largeWindow: _large, ...base } = budget;
		// A large window may also pin the read files it holds (scope from the caps): the reference files a repair
		// depends on are then in Working files instead of compressed into pointers (csv-solar-v18: re-reads).
		return { ...base, maxFiles: large.maxFiles, maxChars: large.maxChars, maxFileChars: large.maxFileChars, ...(large.scope ? { scope: large.scope } : {}) };
	}
	const { largeWindow: _large, ...base } = budget;
	return { ...base };
}
import type { RunControl } from "../control/types";
import { selectBehaviorProfile, type CompiledBehaviorProfile } from "./profileConfig";
import { replyFilesFor } from "./modelLevels";
import { SEED_BEHAVIOR_PROFILES } from "./seed";

export type { CompiledBehaviorProfile, BehaviorProfileConfig } from "./profileConfig";
export { parseBehaviorProfiles, compileBehaviorProfile, selectBehaviorProfile } from "./profileConfig";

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
	/** Explicit behavior profile id (an eval flag or admin setting). Wins over the match; must exist in the active profile list. */
	behaviorProfile?: string;
	/** The active profile list: the loaded rule set's, or the bundled seed when absent. */
	behaviorProfiles?: readonly CompiledBehaviorProfile[];
	/** Canonical autonomy override (PLAN-025). Wins over executionMode and every
	 *  automatic model default. `autonomySource` records whether the explicit value
	 *  came from a run, eval job, or provider/model profile. */
	autonomy?: AutonomyTier;
	autonomySource?: AutonomySource;
	/** Host/build facts echoed into the durable harness.control event. */
	provenance?: Partial<RunControl["provenance"]>;
	/** Per-run context-scope override (eval jobs): wins over the matched profile's trait. */
	contextScope?: "task";
	/** How many files one reply is asked for, for this run: wins over the measured level. */
	replyFiles?: number;
	/** A/B experiment arm; see harness/core/arms.ts. */
	arm?: "minimal";
	/** Explicit planning/steering mode override (PLAN-025) — wins over whatever
	 *  a matched profile would otherwise set for `planner`/`steering`, so any
	 *  model can be A/B tested in either mode:
	 *  - "continuous": no blind planner call; the model owns the board from
	 *    turn one (task_replace/task_step_add/task_step_update) and the
	 *    weak-model-specific steering gates (verify-before-reconstruction,
	 *    verify-starvation, divergence-cap) are off — advisory notes stay.
	 *    Board-management invariants (auto-close, step grounding, finish gates)
	 *    remain active.
	 *  - "full-continuous": like continuous, but the harness has NO board control
	 *    — no step auto-close, no step.grounding refusals, no done→pending blocks,
	 *    no finish-open-work gates, no divergence tracking. The model owns the
	 *    board entirely; the harness provides tools and safety gates only.
	 *  - "scaffolded": today's blind investigation-sketch planner plus the
	 *    full steering gate set, regardless of what the model would default to.
	 *  Absent = model/provider-matched profile decides (see behaviors/profiles.ts). */
	executionMode?: "scaffolded" | "continuous" | "full-continuous";
}



/** The output reserve the run's profile sets, if any (read before the behaviour is resolved). */
export function profileOutputReserve(d: ModelDescriptor, profiles: readonly CompiledBehaviorProfile[] = SEED_BEHAVIOR_PROFILES): number | undefined {
	return selectBehaviorProfile(profiles, d)?.outputReserveTokens;
}



/** Defaults merged under the run's profile overrides. The profile list is the active rule set's (or the bundled seed when none is loaded). */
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
	const profile = selectBehaviorProfile(descriptor.behaviorProfiles ?? SEED_BEHAVIOR_PROFILES, descriptor);
	const budget = inputBudgetForWindow(descriptor.contextWindow, descriptor.maxOutputTokens ?? profile?.outputReserveTokens);
	if (budget.inputTokens !== base.context.budgetTokens) base.context = makeContextPolicy(budget);
	const resolved = profile ? { ...base, ...profile.overrides } : base;

	// Canonical autonomy control plane. The matrix owns handholding; profile
	// overrides that remain after this point are compatibility facts (tool-call
	// syntax recovery, output reserve) or resource ceilings, both deliberately
	// outside autonomy. executionMode is a backward-compatible alias only.
	const control = resolveRunControl({
		providerId: descriptor.providerId,
		modelId: descriptor.modelId,
		...(descriptor.profile ? { profile: descriptor.profile } : {}),
		...(descriptor.contextWindow !== undefined ? { contextWindow: descriptor.contextWindow } : {}),
		...(descriptor.contextWindowSource ? { contextWindowSource: descriptor.contextWindowSource } : {}),
		...(descriptor.autonomy ? { autonomy: descriptor.autonomy } : {}),
		...(descriptor.autonomySource ? { autonomySource: descriptor.autonomySource } : {}),
		...(descriptor.executionMode ? { executionMode: descriptor.executionMode } : {}),
		...(profile?.autonomy ? { measuredAutonomy: profile.autonomy } : {}),
		...(descriptor.provenance ? { provenance: descriptor.provenance } : {}),
	});
	resolved.control = { ...control, ...(profile ? { behaviorProfile: profile.id } : {}), reply: replyFilesFor(descriptor.modelId, descriptor.replyFiles) };

	if (control.autonomy === "l3-autonomous") {
		resolved.planner = autonomousPlanningPolicy;
		resolved.steering = fullContinuousSteeringPolicy;
		resolved.boardControl = "none";
	} else if (control.autonomy === "l2-guided") {
		resolved.planner = continuousPlanningPolicy;
		resolved.steering = continuousSteeringPolicy;
		resolved.boardControl = "managed";
	} else {
		resolved.planner = defaultPlanningPolicy;
		resolved.boardControl = "managed";
		if (control.autonomy === "l0-supervised") {
			// L0 is the maximum-handholding tier: measured weak-model steering
			// overrides may tighten it further. A continuous/full-continuous profile
			// override is lower handholding, so it never survives an L0 resolution.
			const profileSteering = profile?.overrides.steering;
			resolved.steering = profileSteering && profileSteering !== continuousSteeringPolicy && profileSteering !== fullContinuousSteeringPolicy ? profileSteering : defaultSteeringPolicy;
		} else {
			resolved.steering = defaultSteeringPolicy;
		}
	}

	// Classpath facts are tier-scoped by the matrix (advise for small-model tiers, off for frontier).
	// KRONYX_ABLATE_CLASSPATH_FACTS=1 is the A/B switch for measuring the rule's cost-per-green.
	const classpathOn = control.steering.classpathFacts !== undefined && control.steering.classpathFacts !== "off" && process.env.KRONYX_ABLATE_CLASSPATH_FACTS !== "1";
	if (classpathOn) resolved.steering = withRuleOptions(resolved.steering, { classpathFacts: true });

	const negative = control.steering.negativeEvidence;
	resolved.negativeEvidenceLevel = negative === "enforce" ? "enforce" : negative === "advise" ? "notes" : "off";
	const breaker = control.steering.steeringCircuitBreaker;
	resolved.steeringCircuitBreaker = breaker === "enforce" ? "enforce" : breaker === "advise" ? "notes" : "off";
	resolved.hideRefusedTools = control.toolAdaptation.hideRefusedTools;
	resolved.workingFiles = workingFilesFor(control.contextAids.workingFiles, effectiveWindow(descriptor.contextWindow));
	if (control.contextAids.recapMode === "manual") resolved.recapEnabled = false;
	if (!control.toolAdaptation.textToolCallRecovery) resolved.textToolCalls = undefined;

	if (descriptor.contextScope) resolved.contextScope = descriptor.contextScope;
	if (descriptor.arm) resolved.experimentArm = descriptor.arm;
	if (resolved.workingFiles || resolved.contextScope) resolved.context = makeContextPolicy(budget, resolved.workingFiles, resolved.contextScope ? { mode: resolved.contextScope } : undefined);
	resolved.contextWindow = {
		tokens: effectiveWindow(descriptor.contextWindow),
		source: descriptor.contextWindow !== undefined ? (descriptor.contextWindowSource ?? "settings") : "fallback",
	};
	return resolved;
}
