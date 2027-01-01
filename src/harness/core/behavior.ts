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
import type { RunControl } from "../control/types";

import type { RuleMode } from "../rules/ruleSet";
import type { ReasoningEffort } from "./contracts/ports";

export interface HarnessBehavior {
	/** Reasoning effort per phase, for models whose hidden reasoning can fill the output allowance before any call
	 *  (nemotron adv-v10-plan-r6: 3 of 6 turns hit the 8000-token cap, two with nothing emitted). `plan`: turns while
	 *  the facts-first plan is owed; `firstWrite`: turns after the plan until the first write lands; `afterEmpty`: the
	 *  turn after one that emitted nothing at the cap, which also requires a tool call. Absent = the provider default. */
	thinking?: { plan?: ReasoningEffort; firstWrite?: ReasoningEffort; afterEmpty?: ReasoningEffort; default?: ReasoningEffort; planOutputTokens?: number; stuck?: ReasoningEffort; stuckOutputTokens?: number };
	// stuck: a turn after three failed tries at one build error (default low, capped at stuckOutputTokens, 6000); "none" turns it off.
	// default: every other turn (after the first write). Without it the shape's own default goes out (OpenRouter Responses: medium).
	// planOutputTokens: the output cap while the plan is owed. A plan names the work, about 1-3k tokens; effort alone
	// did not bound it (nemotron adv-v10-plan-r9 T1: effort low, the whole 32k on reasoning, nothing sent).
	/** The externally managed rule set this run uses (rules/ruleSet.ts), resolved at assembly. Absent = every rule as coded. */
	ruleSet?: { id: string; version: number; hash: string; modes: ReadonlyMap<string, RuleMode> };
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
	/** The informed-replan gate: after the investigation sketch has gone green and the replan reminder
	 *  was ignored twice, investigation calls are refused and the run pauses after four refused turns.
	 *  "off" lets investigation continue on the sketch (nemotron-3.5-lightning, csv-r2: the model read
	 *  and searched for 31 turns, never replanned, and the gate paused the run). Default "enforce". */
	replanGate?: "enforce" | "off";
	/** A first plan that is one task for many requirements, leaves one out or does not say what a dependency is for goes
	 *  back once (planning/planRequest.ts). "off" takes it as sent: a replay's recorded plan cannot answer. Default on. */
	planReview?: "off";
	/** What the harness looks up by itself after a failed command (languages/looks.ts: commands that only read). "off" for
	 *  replays, whose machine and files are not the recorded ones. Default on. */
	looks?: "off";
	/** The first plan as a task_replace call instead of plain text the harness turns into one (planning/planText.ts). For a
	 *  model that writes nested JSON well, and to compare the two with plan-score. */
	planForm?: "json";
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
	/** Hard per-run input-token budget (tokens the provider reused from its
	 *  cache count a fifth): when spend since this loop instance
	 *  started reaches it, the run pauses (reason `budget: …`) with a
	 *  budget.ceiling note instead of auto-extending. A resume re-baselines the
	 *  meter, granting another ceiling. For models that spin without converging
	 *  — absent = the maxInputTokens auto-extension behavior stays. */
	inputTokenCeiling?: number;
	/** Post-failure lookup budget (decision turns): after a failed verification,
	 *  how many turns of read/language-intel/recon-shell lookups the repair may
	 *  spend before the next action must be an edit (or a board/user exit). The
	 *  failed output is the edit spec; lookups exist only as a short bridge.
	 *  Absent = 5. Profiles tighten it for models measured re-researching facts
	 *  the failure output or injected classpath facts already carried. */
	repairLookupTurns?: number;
	/** Masked-exit verification (`cmd; …`, `cmd || …`): "enforce" refuses the call; "notes" runs it and says why it can hide failure. Default enforce. */
	maskedVerifyExit?: "enforce" | "notes";
	/** Working files (opt-in): pin the freshest full copy of the run's hottest
	 *  files as a trailing system section, kept current after every edit (edit
	 *  results echo the new content for small files), and collapse every result
	 *  a pinned path produced to a pointer — the model never re-reads what it
	 *  already holds. For models whose measured loop is re-reading the same
	 *  file (solar range-reads a capped full read; nano re-reads to feel safe).
	 *  Absent = off, no projection change. */
	workingFiles?: { maxFiles: number; maxChars: number; maxFileChars: number; smallReads?: boolean };
	/** Task-scoped context (solar, qwen): each request carries the active task's own turns behind a
	 *  handoff of facts, older in-task turns as ledger lines, and one "Next step" line last —
	 *  not the run's whole history. Absent = the full projection (frontier models). */
	contextScope?: "task";
	/** A/B experiment arm (eval only). "minimal": the rules in harness/core/arms.ts are off. Absent = the full rule set. */
	experimentArm?: "minimal";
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
	/** Frozen run-control object this behavior was derived from. Observability +
	 *  enforcement-mode metadata only — the kernel must not branch on tier names. */
	control?: RunControl;
	/** Board-control level: how much the harness manages the task board.
	 *  - "managed" (default): step auto-close on signals, step.grounding refusals,
	 *    done→pending reopen blocks, finish-open-work gates, divergence tracking.
	 *  - "none": the harness has NO board control — the model owns the board
	 *    entirely. No auto-close, no grounding refusals, no reopen blocks, no
	 *    finish gates, no divergence tracking. Tools and safety gates remain. */
	boardControl?: "managed" | "none";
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
		// Universal backstop, not a per-model judgment (measured 2026-12-16: qwen's
		// unceilinged L2 spiral burned 6.85M input tokens and delivered nothing; the
		// best completion on record cost 143k). Generous by design — gpt-6.2's only-
		// perfect-score run used 776k — and a pause, not a kill: resume grants another
		// window. Profiles may raise or lower the number; every model gets one.
		inputTokenCeiling: 1_000_000,
	};
}
