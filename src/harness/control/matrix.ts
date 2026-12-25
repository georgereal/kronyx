/** Canonical autonomy tier matrix (PLAN-025). Data, not kernel logic: changing
 *  handholding means changing this table and its snapshot test, never adding a
 *  tier-specific constant to the loop. */

import { DEFAULT_CONTROL_THRESHOLDS, type AutonomyTier, type RunControl } from "./types";

export type ControlMatrixRow = Omit<RunControl, "schemaVersion" | "autonomy" | "autonomySource" | "provenance">;

// The four-file cap protects small windows. A model whose window holds the whole working set (solar: 524k)
// gets the largeWindow caps instead; measured csv-solar-v6-r1: 25 re-reads of files evicted by the four-file cap.
// Read files stay pinned too; a write replaces the pinned copy (or drops it when the new content is unknown), so a pin
// is never stale. The block sits before history in first-pinned order, so it changes only when a pinned file changes.
// Replay of v15/v16 with these caps: uncached tokens -22% / -37% against the old tail placement in recency order.
const LARGE_WINDOW_CAPS = { minTokens: 200_000, maxFiles: 24, maxChars: 200_000, maxFileChars: 60_000 };
const AGGRESSIVE_WORKING_FILES = { maxFiles: 4, maxChars: 40_000, maxFileChars: 25_000, largeWindow: LARGE_WINDOW_CAPS };
/** l1: only files the run is changing. Pinning reads too (the 300-line spec file) cost ~40% more
 *  message tokens on qwen's r3 replay; reads stay in the recent window and are re-readable. */
// maxFileChars 40k: measured 2026-12-16 the main file reached 20,132 chars (494 lines) and fell out of a
// 20k cap while the model was mid-repair; without its copy it looped on refused reads until the budget ran out.
// largeWindow pins reads too: a model that holds the whole working set should not lose reference files to pointers.
const WRITTEN_WORKING_FILES = { maxFiles: 3, maxChars: 50_000, maxFileChars: 40_000, scope: "written" as const, largeWindow: { ...LARGE_WINDOW_CAPS, scope: "all" as const } };

export const AUTONOMY_MATRIX: Record<AutonomyTier, ControlMatrixRow> = {
	"l0-supervised": {
		planning: { owner: "harness", bootstrapBoard: true, requirementChecks: "enforce", factsFirst: "on" },
		board: { authority: "harness-enforced" },
		steering: {
			safety: "enforce",
			correctness: "enforce",
			implementationForcingGates: "enforce",
			negativeEvidence: "enforce",
			steeringCircuitBreaker: "enforce",
			finishBoardInvariants: "enforce",
			compatibility: "enforce",
			classpathFacts: "advise",
			forcing: "enforce",
			observability: "observe",
		},
		loopControl: { mode: "enforce", thresholds: { ...DEFAULT_CONTROL_THRESHOLDS } },
		contextAids: { workingFiles: AGGRESSIVE_WORKING_FILES, recapMode: "auto" },
		toolAdaptation: { hideRefusedTools: true, textToolCallRecovery: true, singleEditor: true, deferUnusedTools: true },
		guidance: { researchAfterFailures: 2, researchPerRun: 4, askAfterTurns: 18 },
	},
	"l1-scaffolded": {
		planning: { owner: "harness", bootstrapBoard: true, requirementChecks: "enforce", factsFirst: "on" },
		board: { authority: "harness-managed" },
		steering: {
			safety: "enforce",
			correctness: "enforce",
			implementationForcingGates: "enforce",
			negativeEvidence: "advise",
			steeringCircuitBreaker: "advise",
			finishBoardInvariants: "enforce",
			compatibility: "enforce",
			classpathFacts: "advise",
			forcing: "enforce",
			observability: "observe",
		},
		loopControl: { mode: "enforce", thresholds: { ...DEFAULT_CONTROL_THRESHOLDS } },
		// Pinned at l1 too (measured 2026-12-16, qwen): the edit echo was compressed two turns later, the model rebuilt the file from memory, its edit missed, and repair-gates refused the re-read.
		contextAids: { workingFiles: WRITTEN_WORKING_FILES, recapMode: "auto" },
		toolAdaptation: { hideRefusedTools: false, textToolCallRecovery: true, singleEditor: true, deferUnusedTools: true },
		guidance: { researchAfterFailures: 3, researchPerRun: 3, askAfterTurns: 24 },
	},
	"l2-guided": {
		planning: { owner: "model", bootstrapBoard: true, requirementChecks: "off", factsFirst: "off" },
		board: { authority: "harness-managed" },
		steering: {
			safety: "enforce",
			correctness: "enforce",
			implementationForcingGates: "advise",
			negativeEvidence: "advise",
			steeringCircuitBreaker: "advise",
			finishBoardInvariants: "enforce",
			compatibility: "enforce",
			classpathFacts: "off",
			forcing: "advise",
			observability: "observe",
		},
		loopControl: { mode: "limited", thresholds: { ...DEFAULT_CONTROL_THRESHOLDS } },
		contextAids: { workingFiles: false, recapMode: "auto" },
		toolAdaptation: { hideRefusedTools: false, textToolCallRecovery: true, singleEditor: false, deferUnusedTools: false },
		guidance: { researchAfterFailures: 3, researchPerRun: 3, askAfterTurns: 30 },
	},
	"l3-autonomous": {
		planning: { owner: "model", bootstrapBoard: false, requirementChecks: "off", factsFirst: "off" },
		board: { authority: "model-owned" },
		steering: {
			safety: "enforce",
			correctness: "enforce",
			implementationForcingGates: "observe",
			negativeEvidence: "off",
			steeringCircuitBreaker: "observe",
			finishBoardInvariants: "off",
			compatibility: "enforce",
			classpathFacts: "off",
			forcing: "off",
			observability: "observe",
		},
		loopControl: { mode: "observe", thresholds: { ...DEFAULT_CONTROL_THRESHOLDS } },
		contextAids: { workingFiles: false, recapMode: "auto" },
		toolAdaptation: { hideRefusedTools: false, textToolCallRecovery: true, singleEditor: false, deferUnusedTools: false },
		guidance: { researchAfterFailures: 4, researchPerRun: 2, askAfterTurns: 40 },
	},
};

export function matrixRow(tier: AutonomyTier): ControlMatrixRow {
	const row = AUTONOMY_MATRIX[tier];
	return {
		planning: { ...row.planning },
		board: { ...row.board },
		steering: { ...row.steering },
		loopControl: { mode: row.loopControl.mode, thresholds: { ...row.loopControl.thresholds } },
		contextAids: {
			workingFiles: row.contextAids.workingFiles ? { ...row.contextAids.workingFiles } : false,
			recapMode: row.contextAids.recapMode,
		},
		toolAdaptation: { ...row.toolAdaptation },
		guidance: { ...row.guidance },
	};
}
