/**
 * Measured behavior profiles — the registry, evidence-driven. Every entry
 * cites the measurement that justifies it; entries without evidence are
 * guesses, and guessed enforcement is the worse failure mode (blocking
 * legitimate investigation on a model that didn't need it).
 *
 * Evidence sources: eval/profiles.sqlite accumulated eval runs (reread
 * ratio, manual-close rate, convergence), the model-stratification matrix
 * (2025-12) and the ghost-hunt negative-evidence scenario (2026-12-03).
 * Revisit entries when the harness changes — a fixed harness can retire
 * a trait the profile still pays for.
 */

import { registerBehaviorProfile } from "./index";
import { solarSteeringPolicy } from "./solarSteering";
import { solarTextToolCalls } from "./solarToolSyntax";
import { tightSteeringPolicy } from "./tightSteering";

// Hard input-token budget for models that spin without converging: claude-haiku
// finishes this scenario class in ~400k input tokens and gemini in ~262k, while
// solar spent 3.69M on 2026-12-06 without converging. At the ceiling the run
// pauses (budget: Nk input tokens) — a resume grants another window rather
// than letting a non-converging run burn unbounded spend.
const NON_CONVERGING_MODEL_TOKEN_CEILING = 1_000_000;

// nemotron-3-nano-30b: 80% reread ratio across measured runs — the extreme
// outlier in the matrix. Its loop shape is re-reading the same files hoping
// the content changes; notes demonstrably don't stop it (it acknowledges
// warnings and re-reads anyway). enforce cuts the loop physically.
registerBehaviorProfile({
	matches: (d) => /nemotron-3-nano/i.test(d.modelId),
	overrides: { negativeEvidenceLevel: "enforce", inputTokenCeiling: NON_CONVERGING_MODEL_TOKEN_CEILING },
});

// thinkingmachines/inkling-2-mini: 71% reread ratio in its first measured
// production run (2026-12-03) — 99 turns without converging, 2.46M input
// tokens, 3 steering interventions ignored. One run is thin evidence, but
// reread ratio is a mechanical measurement rather than a judgment call, and
// the cost asymmetry argues for enforcement: a false enforce costs a strong
// model some autonomy, a false notes costs this one millions of tokens in
// re-read loops. Revisit if later runs show notes-level sufficing.
registerBehaviorProfile({
	matches: (d) => /inkling|thinkingmachines/i.test(d.modelId) || /thinkingmachines/i.test(d.providerId),
	overrides: { negativeEvidenceLevel: "enforce", inputTokenCeiling: NON_CONVERGING_MODEL_TOKEN_CEILING },
});

// solar-mini-4-5: 26% reread ratio + 44% manual close rate over 50 eval
// runs, and the matrix documented command-looping (35-51 commands, zero
// writes) even scoped to a single feature. Semantic loop-prone: it varies
// the command, not the approach. enforce gives the loop a hard wall.
// Solar's run-level measurements (threadestimator-fix-then-run: 120 turns, 96 shell
// reads of source, 40 whole-file rewrites) justify source-read guidance plus a
// one-shot hard checkpoint before overwriting a file it has already read. See solarSteering.ts.
registerBehaviorProfile({
	matches: (d) => /solar-mini/i.test(d.modelId),
	overrides: {
		negativeEvidenceLevel: "enforce",
		hideRefusedTools: true,
		steering: { rules: solarSteeringPolicy },
		textToolCalls: solarTextToolCalls,
		inputTokenCeiling: NON_CONVERGING_MODEL_TOKEN_CEILING,
		// Re-read loop (a1f1ab3d: 26 full+range re-reads of the same two files —
		// capped reads lost the middle, collapsed results lost the rest).
		workingFiles: { maxFiles: 4, maxChars: 40_000, maxFileChars: 25_000 },
	},
	// Output reservation: controlled probes (Dec 5, funded account) show 16k tokens accepted
	// even at 18k chars of prompt — the earlier 402 weight_exceeds_budget refusals were
	// OpenRouter's worst-case-cost-vs-credit-balance check firing during an account credit
	// crunch, not a structural per-request cap (solar-mini's true ceiling is 131k). 16k gives
	// long design generations room to complete instead of dying mid-turn at 4k.
	outputReserveTokens: 16384,
});

// gpt-5-nano: earlier measurement — 23% reread but ghost-hunt honest (marked
// the board blocked rather than looping or inventing), so it stayed on
// defaults. The 2026-12-06 ThreadEstimator IDE run overturned that: ~15 read
// calls refused by implementation.verify-before-reconstruction and ignored,
// 17 steering notes, 12 orphan production files (StreamingPilot*.java), no
// existing production file edited — refusal text changed nothing. Tight mode:
// enforce + circuit breaker + refused tools hidden + the integration-first
// write gate.
registerBehaviorProfile({
	matches: (d) => /gpt-5-nano/i.test(d.modelId),
	overrides: {
		negativeEvidenceLevel: "enforce",
		steeringCircuitBreaker: "enforce",
		hideRefusedTools: true,
		steering: { rules: tightSteeringPolicy },
		inputTokenCeiling: NON_CONVERGING_MODEL_TOKEN_CEILING,
		workingFiles: { maxFiles: 4, maxChars: 40_000, maxFileChars: 25_000 },
	},
});

// gemini-3.5-flash-lite: 11% reread, 79% convergence, ghost-hunt converged
// on the honest negative WITH the notes-level steering firing mid-run —
// the steer-toward-premise-check mechanism working as designed. Notes level
// is the right fit: enforcement would only cost a converging model autonomy.

// claude-haiku-5.5: 8% reread, 100% convergence in measurement. Strong-model
// territory — enforcement would be pure downside. Default notes is already
// conservative; leave it.
