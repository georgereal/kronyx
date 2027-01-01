/**
 * Classification of harness notes (vscode-free, shared by the IDE and the cloud worker).
 *
 * Every rule that can put a note in front of the model is classified here, once:
 *
 *  - fact:  a statement about the project that the harness derived from its files or tool output,
 *           that holds whatever the model does next, and that instructs nothing. It is ground truth:
 *           it goes to the Facts block and stays there for the whole run.
 *  - error: the output of a failing check (build, syntax, structure, acceptance). It stays in context,
 *           in full, until the work it concerns is complete, because dropping it lets the model
 *           re-derive it and re-run the failing check.
 *  - steer: an instruction, gate or process note. It is shown in full for a few turns, then a marker.
 *
 * A new rule id must be added to one of these lists. test/harness/noteKinds.test.ts scans the source and fails
 * when a rule is unclassified, so the eval and the harness always agree on what a fact is.
 */

export type NoteKind = "fact" | "error" | "steer";

const FACT_RULES_LIST = [
	"classpath.facts",
	"plan.names",
	"plan.libraries",
	"library.guide",
	"library.beside",
	"run.classpath",
	"implementation.symbol-facts",
	"implementation.unapplied-declaration",
	"research.facts",
	"behavior.contracts",
	"workspace.path-fact",
	"workspace.version-change",
	"implementation.existing-contract",
	"implementation.test-conflict",
	"implementation.signature-conflict",
	"requirements.conflict",
	"requirements.broken",
	"implementation.never-thrown",
	"implementation.caller-broken",
	"implementation.caller-broken.state",
	"implementation.checked-exceptions",
	"implementation.fixture-mapping",
	"implementation.assertion-source",
] as const;

const ERROR_RULES_LIST = [
	"implementation.build",
	"implementation.syntax",
	"implementation.structure",
	"acceptance.harness-check",
	"implementation.error-trend",
	"implementation.verify-failure-repair",
	"implementation.leftovers",
	"implementation.rollback",
	"task.restored",
	"implementation.fixed",
	"tool.unavailable",
] as const;

const STEER_RULES_LIST = [
	"acceptance.harness-final",
	"acceptance.normalized",
	"acceptance.requested-tests",
	"acceptance.test-recheck",
	"behavior.observe",
	"board.churn",
	"board.divergence-cap",
	"board.divergence-reconcile",
	"board.status",
	"budget.ceiling",
	"checkpoint.offer-rollback",
	"checkpoint.snapshot-on-green",
	"completion.momentum",
	"context.budget",
	"context.recap",
	"context.state_snapshot",
	"cross-file.citation",
	"edit.landed-record",
	"edit.reverts-landed",
	"edit.script-content",
	"edit.script-snapshot",
	"evidence.negative",
	"finish.acceptance-regressed",
	"finish.acceptance-unverified",
	"finish.blocked",
	"finish.evidence-unmatched",
	"finish.full-suite",
	"finish.integration-gap",
	"finish.no-evidence",
	"finish.open-paused",
	"finish.open-work",
	"finish.plan-owed",
	"finish.plan.deliverable",
	"finish.readonly",
	"finish.readonly.inmode",
	"finish.requirements",
	"finish.requirements-unmet",
	"finish.write-evidence",
	"force.edit-only",
	"force.no-revert",
	"force.loop-pause",
	"force.repeat",
	"force.repeat-pass",
	"force.requirement-stuck",
	"force.run-acceptance",
	"harness.step",
	"implementation.build-next-step",
	"implementation.done-criteria",
	"implementation.start",
	"implementation.symbol-grounding",
	"implementation.symbol-grounding.state",
	"implementation.verify-before-reconstruction",
	"implementation.verify-before-reconstruction.state",
	"implementation.verify-starvation",
	"implementation.verify-starvation.state",
	"implementation.verify-success-next-step",
	"informed.replan",
	"informed.replan.decision",
	"informed.replan.exits",
	"integration.first",
	"integration.first.state",
	"list.repeat",
	"loop.warn",
	"nudge.proceed",
	"plan.authorship",
	"plan.authorship.contract",
	"plan.delivered",
	"plan.discipline",
	"plan.doc-sync",
	"plan.fallback",
	"plan.first",
	"plan.returned",
	"finish.requirements-met",
	"plan.checks",
	"plan.cycle",
	"plan.owed",
	"plan.retire",
	"plan.reuse",
	"plan.saved",
	"plan.signal-normalized",
	"plan.start",
	"progress.idle",
	"progress.stalled",
	"task.stuck",
	"task.approach",
	"call.not-made",
	"provider.output-truncated",
	"provider.oversized-reply",
	"provider.repeated-output",
	"loop.repeated-reply",
	"implementation.stuck-error",
	"provider.refusal",
	"replan.needs-evidence",
	"replan.needs-evidence.state",
	"research.exhausted",
	"research.suggest",
	"save_plan.mirror",
	"solar.large-write-increments",
	"solar.rewrite-churn",
	"solar.shell-read",
	"steering.circuit-breaker",
	"step.closed-on-acceptance",
	"step.grounding",
	"tool.text",
	"tools.hidden-after-refusal",
	"tools.search-unavailable",
	"workspace.external-change",
	"write.binary-placeholder",
	"tests.removed",
] as const;

export const FACT_RULE_IDS: ReadonlySet<string> = new Set<string>(FACT_RULES_LIST);
export const ERROR_RULE_IDS: ReadonlySet<string> = new Set<string>(ERROR_RULES_LIST);
export const STEER_RULE_IDS: ReadonlySet<string> = new Set<string>(STEER_RULES_LIST);

/** The kind of a note by its rule id. A rule not in any list reads as steer, so a run never breaks on a new rule;
 *  the test fails until the rule is classified. */
export function noteKind(rule: string | undefined): NoteKind {
	if (!rule) return "steer";
	if (FACT_RULE_IDS.has(rule)) return "fact";
	if (ERROR_RULE_IDS.has(rule)) return "error";
	return "steer";
}
