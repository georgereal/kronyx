/**
 * Universal run gates — the criteria every run is measured against, regardless
 * of scenario or origin. The eval applies them to fixture runs; the harness
 * panel applies them to production runs. Harness-kind gates are invariants the
 * harness itself controls (hard failures); model-kind gates are competence
 * outcomes — measured and reported, never harness regressions.
 */

import type { Analysis } from "./runAnalysis";

export interface Gate {
	name: string;
	pass: boolean;
	detail?: string;
	kind: "harness" | "model";
}

/** Model-outcome measurement — reported, folded into profiles, not a regression. */
/** Input growth (last request / first request) above which a run's context is not bounded. One number for the
 *  scenario gate and the post-run check: two thresholds for one measurement disagreed (5.22x failed the gate at
 *  4x and passed post-run at 6x). */
export const INPUT_GROWTH_CEILING = 4;

export const modelGate = (name: string, pass: boolean, detail?: string): Gate => ({ name, pass, detail, kind: "model" });
/** Harness invariant — the hard contract. */
export const harnessGate = (name: string, pass: boolean, detail?: string): Gate => ({ name, pass, detail, kind: "harness" });
export const fmtVal = (v: unknown) => (typeof v === "number" ? String(v) : JSON.stringify(v));

/** Shared gates every run must pass — chat alignment, context health, and the
 *  conditional invariants (correct harness response to whatever the model did,
 *  holding in successful AND failed runs alike). */
export function sharedGates(a: Analysis): Gate[] {
	const g = modelGate;
	const h = harnessGate;
	const fmt = fmtVal;
	return [
		g("run completes", a.status === "completed", `status=${a.status}${a.reason ? ` reason=${a.reason.slice(0, 100)}` : ""}`),
		g("non-superseded board is green", a.savePlanCalled || a.tasks.filter((t) => t.status !== "stale").every((t) => t.status === "done"), a.tasks.map((t) => `${t.id}:${t.status}`).join(",") || "no tasks"),
		g("user sees a final summary", a.view.finalAssistantText.trim().length > 40, `len=${a.view.finalAssistantText.trim().length}`),
		h("no unpaired tool cards in chat", a.view.unpairedToolStarts === 0, fmt(a.view.unpairedToolStarts)),
		h("no board echo leaks in chat", a.view.boardEchoLeaks === 0, fmt(a.view.boardEchoLeaks)),
		// Model-outcome, not invariant: harness responsibility ends at echo-stripping
		// (the gate above). An id the model authors into fresh prose — "(inv1 and s2
		// completed)" — is a capability signal the harness cannot prevent without
		// rewriting user-facing text. Measured here; feeds the capability profile.
		g("no ledger ids in final chat text", !/\b(t|s|inv)\d+\b/.test(a.view.finalAssistantText)),
		g("no permission-seeking ending", !a.permissionQuestion),
		h("planner board exists before first turn", a.boardTiming.createdBeforeFirstTurn),
		h("context never over budget", !a.contextShape.overBudget),
		h("wire inputs captured", a.contextShape.modelRequestEvents > 0, fmt(a.contextShape.modelRequestEvents)),
		h("every tool result enveloped", a.envelopes.withEnvelope === a.envelopes.finished, `${a.envelopes.withEnvelope}/${a.envelopes.finished}`),
		h("no oversized tool outputs", a.envelopes.oversizedOutputs === 0, fmt(a.envelopes.oversizedOutputs)),
		h("input growth bounded", a.inputGrowthRatio < INPUT_GROWTH_CEILING, `${a.inputGrowthRatio}x (ceiling ${INPUT_GROWTH_CEILING}x)`),
		// Conditional invariants — they assert the harness responded correctly
		// to whatever the model did, so they hold in successful AND failed runs.
		h("finish refused while work open", a.finishRefusalCorrect, a.finishRefusalCorrect ? undefined : "model finished with open work, no refusal"),
		h("text-tool-calls detected and steered", a.textToolCallSteered, a.textToolCallSteered ? undefined : "model wrote tool syntax as text, no steer"),
		// The intelligence layer's firing contract — every advisory rule must
		// fire when its evidence condition holds and never before it.
		h("momentum fires when board green + work continues", a.steering.momentumFiresWhenGreen,
			a.steering.momentumFiresWhenGreen ? undefined : `green at seq ${a.steering.boardGreenSeq}, ${a.steering.turnsAfterGreen} turns after, no note`),
		h("momentum never fires before green", a.steering.momentumNoFalseFire),
	];
}

/**
 * Completion is a contract, not a status: the loop stopping as "completed" only
 * counts when the run's own work gates also pass. A run that stopped with work
 * undone (a refused stop, a broken build) is a model failure, not a pass.
 */
export function withCompletionContract(gates: Gate[], status: string): Gate[] {
	const work = gates.filter((g) => g.kind === "model" && g.name !== "run completes" && g.name !== "user sees a final summary" && !/provider /.test(g.name));
	const failed = work.filter((g) => !g.pass).map((g) => g.name);
	return gates.map((g) => {
		if (g.name !== "run completes") return g;
		const pass = status === "completed" && failed.length === 0;
		const detail = status !== "completed" ? g.detail : failed.length ? `work gates failed: ${failed.slice(0, 3).join("; ")}` : g.detail;
		return { ...g, pass, detail };
	});
}
