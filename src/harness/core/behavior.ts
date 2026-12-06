/**
 * Harness behavior (vscode-free): the narrow policy seams a provider/model
 * profile may override, plus the default composition. Common features stay in
 * `defaults/`; a profile overrides only what diverges. The kernel keeps all
 * invariants — policies return normalized proposals/verdicts only.
 */

import type { ContextPolicy } from "./policies/context";
import type { RecapPolicy } from "./policies/recap";
import type { PlanningPolicy } from "./policies/planning";
import type { LoopControlPolicy } from "./policies/loopControl";
import type { SteeringPolicy } from "./policies/steering";
import type { RecallProvider } from "./policies/recall";
import type { EvidencePolicy } from "./policies/evidence";
import type { TextToolCallRecovery } from "./policies/textToolCalls";
import { defaultContextPolicy } from "../defaults/context";
import { defaultRecapPolicy } from "../defaults/recap";
import { defaultPlanningPolicy } from "../defaults/planning";
import { defaultLoopControlPolicy } from "../defaults/loopControl";
import { defaultSteeringPolicy } from "../defaults/steering";
import { defaultEvidencePolicy } from "../defaults/evidence";

export interface HarnessBehavior {
	context: ContextPolicy;
	recap: RecapPolicy;
	planner: PlanningPolicy;
	loopControl: LoopControlPolicy;
	steering: SteeringPolicy;
	/** Step-evidence rules: model-facing step spec + which calls prove a done step. */
	evidence: EvidencePolicy;
	/** Optional model-aware recall ranking; the tool wrapper stays common. */
	recall?: RecallProvider;
	/** Negative-evidence enforcement level — how hard the harness pushes when a
	 *  run loops on empty investigation results:
	 *  - "off": no notes, no blocks (maximum autonomy, loop risk);
	 *  - "notes" (default): steer notes at streak 3/5 — guidance, enforcement-free;
	 *  - "enforce": notes plus hard refusals of further investigation calls while
	 *    the streak stands. The escape valve: any non-investigation action (write,
	 *    command, ask_user) resets the budget — the model must change behavior,
	 *    not just phrasing. Profiles tune per model: strong models rarely need
	 *    the hard gate; small models loop semantically and do. */
	negativeEvidenceLevel: "off" | "notes" | "enforce";
	/** Ignored-steering circuit breaker (PLAN-024 6.6): counts notes per rule
	 *  and escalates when a rule intervenes repeatedly with no change of
	 *  approach —
	 *  - "off": notes pass through untouched;
	 *  - "notes" (default): one escalation note per hot rule;
	 *  - "enforce": additionally refuses non-escape calls (anything that is not
	 *    a write-ish call, ask_user, a task tool, or a verification command)
	 *    until the model changes category. Profiles opt into "enforce" only
	 *    where ignored-steering was measured. */
	steeringCircuitBreaker?: "off" | "notes" | "enforce";
	/** Remove read-only tools the model keeps calling despite repeated harness
	 *  refusals (2+ "Refused by" results): taking the tool away changes behavior
	 *  where refusal text does not. A successful escape call (write, task tool,
	 *  verification command) restores them. Opt-in per profile. */
	hideRefusedTools?: boolean;
	/** Hard per-run input-token budget: when spend since this loop instance
	 *  started reaches it, the run pauses (reason `budget: …`) with a
	 *  budget.ceiling note instead of auto-extending. A resume re-baselines the
	 *  meter, granting another ceiling. For models that spin without converging
	 *  — absent = the maxInputTokens auto-extension behavior stays. */
	inputTokenCeiling?: number;
	/** Working files (opt-in): pin the freshest full copy of the run's hottest
	 *  files as a trailing system section, kept current after every edit (edit
	 *  results echo the new content for small files), and collapse every result
	 *  a pinned path produced to a pointer — the model never re-reads what it
	 *  already holds. For models whose measured loop is re-reading the same
	 *  file (solar range-reads a capped full read; nano re-reads to feel safe).
	 *  Absent = off, no projection change. */
	workingFiles?: { maxFiles: number; maxChars: number; maxFileChars: number };
	/** Set false to disable model-generated interaction recaps entirely —
	 *  neither pressure-triggered nor task-closeout-triggered recaps fire;
	 *  manual Compact (forced) still works. Tool-result digesting, superseded
	 *  collapse and the hard budget enforcement stay as the overflow safety. */
	recapEnabled?: boolean;
	/** Resolved context window + provenance (observability): resolveBehaviorProfile
	 *  stamps the window the budget was derived from and whether it came from
	 *  settings, a catalog lookup, or the 32k fallback — echoed into every
	 *  context.manifest so a fallback run is never silent. */
	contextWindow?: { tokens: number; source: "settings" | "catalog" | "fallback" };
	/** Recovers tool calls a model wrote in its text channel in its own syntax. Absent by default: a call is only a call when the provider parsed it. */
	textToolCalls?: TextToolCallRecovery;
}

/** Every stage defaults to today's behavior. */
export function defaultBehavior(): HarnessBehavior {
	return {
		context: defaultContextPolicy,
		recap: defaultRecapPolicy,
		planner: defaultPlanningPolicy,
		loopControl: defaultLoopControlPolicy,
		steering: defaultSteeringPolicy,
		evidence: defaultEvidencePolicy,
		negativeEvidenceLevel: "notes",
	};
}
