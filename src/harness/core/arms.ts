/** A/B experiment arms (eval only). An arm names what it changes; the default run has no arm and is unchanged.
 *
 *  "minimal" (nemotron adv-r17 review): keep the rules that report what the harness measured (build errors, the
 *  request's example, the plan's checks) and the rollback of a change that breaks the build twice; switch off the rules
 *  that push edits or next steps the harness has not measured: the forced edit-only lock, the "advance the board"
 *  note, the placeholder/structure notes, the verify-before-reconstruction notes and the rewrite checkpoint.
 *
 *  Measured by eval/ideJob.ts `--arm=minimal` against the same scenario and model with the arm absent. */
export const MINIMAL_OFF_RULES: ReadonlySet<string> = new Set([
	"force.edit-only",
	"implementation.verify-success-next-step",
	"implementation.leftovers",
	"implementation.structure",
	"implementation.verify-before-reconstruction",
	"rewrite.checkpoint",
	"board.divergence-reconcile",
]);

/** Whether a rule is switched off for this arm. */
export function ruleOffInArm(arm: "minimal" | undefined, rule: string): boolean {
	return arm === "minimal" && MINIMAL_OFF_RULES.has(rule);
}
