/** Autonomy resolution (PLAN-025). Precedence: explicit run/job, provider
 *  profile, reviewed measured profile, coarse model class, global default. */

import { matrixRow } from "./matrix";
import { freezeRunControl, type AutonomySource, type AutonomyTier, type RunControl } from "./types";

export type ExecutionModeAlias = "scaffolded" | "continuous" | "full-continuous";

export function tierFromExecutionMode(mode: ExecutionModeAlias): AutonomyTier {
	switch (mode) {
		case "scaffolded":
			return "l1-scaffolded";
		case "continuous":
			return "l2-guided";
		case "full-continuous":
			return "l3-autonomous";
	}
}

/** Coarse default before measured evidence says otherwise. This is deliberately
 *  conservative: unknown/cheap models get scaffolding; only unambiguous frontier
 *  classes start guided. */
export function modelClassAutonomy(modelId: string, providerId: string): AutonomyTier | undefined {
	const id = `${providerId}/${modelId}`.toLowerCase();
	if (/claude-(sonnet|opus)|gpt-6|gpt-5(?:\.\d+)?-(?:pro|sol)/.test(id)) return "l2-guided";
	if (/nemotron-3-nano|inkling|solar-mini|gpt-5-nano/.test(id)) return "l0-supervised";
	return undefined;
}

export interface ResolveRunControlArgs {
	providerId: string;
	modelId: string;
	profile?: string;
	contextWindow?: number;
	contextWindowSource?: string;
	/** Canonical explicit tier. `autonomySource` disambiguates run/job/profile. */
	autonomy?: AutonomyTier;
	autonomySource?: AutonomySource;
	/** Backward-compatible prototype alias. */
	executionMode?: ExecutionModeAlias;
	/** Reviewed measured mapping carried by the registered behavior profile. */
	measuredAutonomy?: AutonomyTier;
	provenance?: Partial<RunControl["provenance"]>;
}

export function resolveRunControl(args: ResolveRunControlArgs): RunControl {
	let autonomy: AutonomyTier = "l1-scaffolded";
	let autonomySource: AutonomySource = "global-default";
	if (args.autonomy) {
		autonomy = args.autonomy;
		autonomySource = args.autonomySource ?? "run";
	} else if (args.executionMode) {
		autonomy = tierFromExecutionMode(args.executionMode);
		autonomySource = args.autonomySource ?? "run";
	} else if (args.measuredAutonomy) {
		autonomy = args.measuredAutonomy;
		autonomySource = "measured-profile";
	} else {
		const coarse = modelClassAutonomy(args.modelId, args.providerId);
		if (coarse) {
			autonomy = coarse;
			autonomySource = "model-class";
		}
	}
	const row = matrixRow(autonomy);
	return freezeRunControl({
		schemaVersion: 1,
		autonomy,
		autonomySource,
		...row,
		provenance: {
			...args.provenance,
			providerId: args.providerId,
			modelId: args.modelId,
			...(args.profile ? { profile: args.profile } : {}),
			...(args.contextWindow !== undefined ? { contextWindow: args.contextWindow } : {}),
			...(args.contextWindowSource ? { contextWindowSource: args.contextWindowSource } : {}),
		},
	});
}
