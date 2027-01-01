/**
 * Functional evals: what the finished project must do, per test case. Common post-run checks (rules,
 * tools, context, memory, commands) apply to every run; these vary with the scenario. Each entry reads the
 * finished workspace, so it judges the code the run left behind, not the transcript.
 *
 * A scenario with no entry here has no functional checks yet — the post-run eval says so rather than passing.
 * Register a new scenario by adding one line; reuse the scenario's own check function so the in-run gate and
 * the post-run check can't disagree.
 */
import { excelStream } from "./excelStream";
import { PROJECTS, projectChecks } from "./projects";
import { advancedCsvChecks, csvInputChecks } from "./scenarios";

export interface FunctionalCheck {
	name: string;
	pass: boolean;
	detail?: string;
}

export const FUNCTIONAL_CHECKS: Readonly<Record<string, (root: string) => FunctionalCheck[]>> = {
	"threadestimator-csv-input": csvInputChecks,
	"threadestimator-csv-advanced": advancedCsvChecks,
	"threadestimator-excel-streaming": (root) => projectChecks(excelStream()!, root),
	...Object.fromEntries(PROJECTS.map((p) => [p.id, (root: string) => projectChecks(p, root)])),
};

export function functionalChecksFor(scenarioId: string | undefined, root: string): FunctionalCheck[] | undefined {
	if (!scenarioId) return undefined;
	const check = FUNCTIONAL_CHECKS[scenarioId];
	return check ? check(root) : undefined;
}
