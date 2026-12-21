/** Autonomous planning policy (PLAN-025): no harness-authored bootstrap board.
 *  The model may create/replace its own board from the first turn; the harness
 *  keeps ledger validation and durable bookkeeping only. */

import type { PlanningPolicy } from "../core/policies/planning";

export const autonomousPlanningPolicy: PlanningPolicy = {
	plan: async () => ({ tasks: [], continueIds: [] }),
};
