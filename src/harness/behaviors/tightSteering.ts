/**
 * Tight-mode steering (vscode-free): the shared rules plus the
 * integration-first write gate, for small models whose measured failure is
 * the parallel-universe artifact — new production files nothing calls, zero
 * edits to the code that implements the behavior today. Paired with
 * `hideRefusedTools` on the same profiles: refusal text doesn't change these
 * models' behavior, so the tool and the write both get taken away.
 */

import { builtinRules, type RegisteredRule } from "../defaults/steering";
import { integrationFirstRules } from "../defaults/integrationFirst";
import { checkpointRecoveryRules } from "../defaults/checkpointRecovery";
import { replanEvidenceRules } from "../defaults/replanEvidence";
import type { SteeringRuleOpts } from "../core/policies/steering";

export function tightSteeringPolicy(opts: SteeringRuleOpts): RegisteredRule[] {
	return [
		...builtinRules(opts),
		...integrationFirstRules(),
		...replanEvidenceRules(),
		...(opts.checkpoint ? checkpointRecoveryRules(opts.checkpoint) : []),
	];
}
