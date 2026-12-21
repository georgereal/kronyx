/**
 * Steering policy (vscode-free). Supplies the ordered hook rules the kernel
 * runs at beforeModel/beforeTool/afterTool/onStop/onError. Shared safety and
 * permission checks stay in the kernel and the host — a profile can add or
 * tune rules, never remove the mandatory ones.
 */

import type { RegisteredRule } from "../../defaults/steering";
import type { CheckpointProvider } from "./checkpoint";
import type { ReferenceProbe } from "./references";

export interface SteeringRuleOpts {
	writable: boolean;
	runId: string;
	/** Tier-scoped classpath facts (control matrix `steering.classpathFacts` ≠ off). */
	classpathFacts?: boolean;
	/** Workspace root for classpath resolution (Maven projects only). */
	workspaceRoot?: string;
	/** Opt-in loop-recovery seam (PLAN-024 6.1): hosts that can snapshot and
	 *  restore the workspace (eval copies, throwaway checkouts) supply a
	 *  provider; profiles then append checkpoint-recovery rules. Absent = the
	 *  capability is off and no profile pays for it. */
	checkpoint?: CheckpointProvider;
	/** Workspace reference probe — rules that verify a symbol's presence in the
	 *  production tree (done-criteria) run only when the host supplies one. */
	referenceProbe?: ReferenceProbe;
	/** True when the run's behavior carries a Working-files pin — rules that
	 *  gate whole-file rewrites consult the pin (a pinned write is not a
	 *  from-memory reconstruction). */
	workingFiles?: boolean;
	/** Post-failure lookup budget in decision turns (behavior.repairLookupTurns). */
	repairLookupTurns?: number;
	/** Masked-exit verification mode (behavior.maskedVerifyExit). */
	maskedVerifyExit?: "enforce" | "notes";
}

export interface SteeringPolicy {
	rules(opts: SteeringRuleOpts): RegisteredRule[];
}
