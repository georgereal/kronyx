/**
 * Canonical run-control plane (PLAN-025, vscode-free). One object is resolved
 * at run start, frozen, and logged before planning. Autonomy controls how much
 * the harness scaffolds the model; provider compatibility, safety permissions,
 * audit invariants, and resource ceilings are deliberately outside this type's
 * tier meaning.
 */

import type { LoopDetectorConfig } from "../core/contracts/ports";
import { DEFAULT_LOOP_DETECTOR } from "../core/contracts/ports";
import { expectBoolean, expectInteger, expectObject, expectOneOf, expectString, SchemaError } from "../core/contracts/parse";

export const AUTONOMY_TIERS = ["l0-supervised", "l1-scaffolded", "l2-guided", "l3-autonomous"] as const;
export type AutonomyTier = (typeof AUTONOMY_TIERS)[number];

export const AUTONOMY_SOURCES = ["run", "job", "model-profile", "measured-profile", "model-class", "global-default"] as const;
export type AutonomySource = (typeof AUTONOMY_SOURCES)[number];

export type ControlMode = "off" | "observe" | "advise" | "enforce";
export type PlanningOwner = "harness" | "model";
export type BoardAuthority = "harness-enforced" | "harness-managed" | "model-owned";
export type LoopControlMode = "off" | "observe" | "advise" | "enforce" | "limited";

export interface WorkingFilesBudget {
	maxFiles: number;
	maxChars: number;
	maxFileChars: number;
	/** "written": pin only files this run changed; "all" also pins read files. Default "all". */
	scope?: "written" | "all";
	/** Larger caps for models whose window holds the whole working set (the cap exists to protect small windows). */
	largeWindow?: { minTokens: number; maxFiles: number; maxChars: number; maxFileChars: number; scope?: "written" | "all" };
}

export interface RunControl {
	schemaVersion: 1;
	/** Steering rule set this run used: its id, version and content hash (rules/ruleSet.ts). */
	ruleSet?: { id: string; version: number; hash: string; overrides: number };
	/** Behavior profile the run used (rule-set document), or absent when no profile matched. */
	behaviorProfile?: string;
	/** A/B experiment arm the run used ("minimal": the rules named in src/harness/core/arms.ts are off). Absent = default. */
	arm?: "minimal";
	autonomy: AutonomyTier;
	autonomySource: AutonomySource;
	/** How many files one reply is asked for, and what says so (behaviors/modelLevels.ts). Absent in older logs = 1. */
	reply?: { files: number; source: "run" | "measured" | "default" };
	/** requirementChecks (PLAN-026): "enforce" judges each requirement from the checks of the tasks that cover it
	 *  and refuses a stop while one is not met; "off" leaves completion to the board. Absent in older logs = off. */
	/** factsFirst (PLAN-026 phase 4): "on" reads the project before the first turn and puts the facts in the request in
	 *  place of the planner's investigation sketch; the model's first job is the plan. Absent in older logs means off. */
	planning: { owner: PlanningOwner; bootstrapBoard: boolean; requirementChecks?: "enforce" | "off"; factsFirst?: "on" | "off" };
	board: { authority: BoardAuthority };
	steering: Record<string, ControlMode>;
	loopControl: {
		mode: LoopControlMode;
		thresholds: LoopDetectorConfig;
	};
	contextAids: {
		workingFiles: false | WorkingFilesBudget;
		recapMode: "auto" | "manual";
	};
	toolAdaptation: {
		hideRefusedTools: boolean;
		textToolCallRecovery: boolean;
		/** Offer one edit path (edit_file + write_file), hiding file_editor/insert_lines/append_file. */
		singleEditor: boolean;
		/** Keep rarely-used tool schemas out of every request; they stay callable by name (deferredTools.ts). */
		deferUnusedTools: boolean;
	};
	/** Positive-guidance ladder: how fast the harness escalates from watching a
	 *  repeated failure to researching the answer itself (local classpath/LS
	 *  facts first, then harness-side web research, then pausing with a specific
	 *  question for the user — the cheapest oracle). researchAfterFailures is the
	 *  number of consecutive same-signature verification failures before harness-
	 *  side research fires; researchPerRun caps invocations so injection cost
	 *  stays negligible against loop burn. askAfterTurns is the cost side of the
	 *  same ladder: model turns spent inside one unresolved failure episode. Weak
	 *  models verify rarely and their errors morph, so identical-failure counts
	 *  alone never reach the question rung (measured: 1 user question in 484
	 *  logs; qwen 2m-r2 sat ~40 turns / 900k tokens on one failing suite with 4
	 *  verifications). Rungs fire at 1/3, 2/3 and all of it, or on their failure
	 *  count, whichever comes first. */
	guidance: {
		researchAfterFailures: number;
		researchPerRun: number;
		askAfterTurns: number;
	};
	provenance: {
		extensionVersion?: string;
		buildId?: string;
		bundleHash?: string;
		gitSha?: string;
		gitDirty?: boolean;
		providerId: string;
		modelId: string;
		profile?: string;
		contextWindow?: number;
		contextWindowSource?: string;
	};
}

export type RunControlInput = Omit<RunControl, "schemaVersion"> & { schemaVersion?: 1 };

export function freezeRunControl(control: RunControl): RunControl {
	Object.freeze(control.planning);
	Object.freeze(control.board);
	Object.freeze(control.steering);
	Object.freeze(control.loopControl.thresholds);
	Object.freeze(control.loopControl);
	Object.freeze(control.contextAids);
	if (control.contextAids.workingFiles) Object.freeze(control.contextAids.workingFiles);
	Object.freeze(control.toolAdaptation);
	Object.freeze(control.guidance);
	Object.freeze(control.provenance);
	return Object.freeze(control);
}

function expectMode(value: unknown, path: string): ControlMode {
	return expectOneOf(value, ["off", "observe", "advise", "enforce"] as const, path);
}

/** Validate the durable harness.control payload. Unknown steering keys are
 *  allowed (the matrix evolves), but every value must be a known mode. */
function parseRuleSetRef(value: unknown, path: string): NonNullable<RunControl["ruleSet"]> {
	const o = expectObject(value, path);
	return {
		id: expectString(o.id, `${path}.id`),
		version: expectInteger(o.version, `${path}.version`),
		hash: expectString(o.hash, `${path}.hash`),
		overrides: expectInteger(o.overrides, `${path}.overrides`),
	};
}

export function parseRunControl(value: unknown, path = "control"): RunControl {
	const o = expectObject(value, path);
	if (o.schemaVersion !== 1) throw new SchemaError(`${path}.schemaVersion: expected 1`);
	const planning = expectObject(o.planning, `${path}.planning`);
	const board = expectObject(o.board, `${path}.board`);
	const steeringValue = expectObject(o.steering, `${path}.steering`);
	const steering: Record<string, ControlMode> = {};
	for (const [key, mode] of Object.entries(steeringValue)) steering[key] = expectMode(mode, `${path}.steering.${key}`);
	const loop = expectObject(o.loopControl, `${path}.loopControl`);
	const thresholds = expectObject(loop.thresholds, `${path}.loopControl.thresholds`);
	const contextAids = expectObject(o.contextAids, `${path}.contextAids`);
	const wf = contextAids.workingFiles;
	let workingFiles: false | WorkingFilesBudget = false;
	if (wf !== false) {
		const w = expectObject(wf, `${path}.contextAids.workingFiles`);
		workingFiles = {
			maxFiles: expectInteger(w.maxFiles, `${path}.contextAids.workingFiles.maxFiles`, 1),
			maxChars: expectInteger(w.maxChars, `${path}.contextAids.workingFiles.maxChars`, 1),
			maxFileChars: expectInteger(w.maxFileChars, `${path}.contextAids.workingFiles.maxFileChars`, 1),
			...(w.scope === "written" || w.scope === "all" ? { scope: w.scope } : {}),
			...(w.largeWindow && typeof w.largeWindow === "object"
				? {
						largeWindow: {
							minTokens: expectInteger(expectObject(w.largeWindow, `${path}.contextAids.workingFiles.largeWindow`).minTokens, `${path}.contextAids.workingFiles.largeWindow.minTokens`, 1),
							maxFiles: expectInteger(expectObject(w.largeWindow, `${path}.contextAids.workingFiles.largeWindow`).maxFiles, `${path}.contextAids.workingFiles.largeWindow.maxFiles`, 1),
							maxChars: expectInteger(expectObject(w.largeWindow, `${path}.contextAids.workingFiles.largeWindow`).maxChars, `${path}.contextAids.workingFiles.largeWindow.maxChars`, 1),
							maxFileChars: expectInteger(expectObject(w.largeWindow, `${path}.contextAids.workingFiles.largeWindow`).maxFileChars, `${path}.contextAids.workingFiles.largeWindow.maxFileChars`, 1),
							...((w.largeWindow as { scope?: unknown }).scope === "written" || (w.largeWindow as { scope?: unknown }).scope === "all" ? { scope: (w.largeWindow as { scope: "written" | "all" }).scope } : {}),
						},
					}
				: {}),
		};
	}
	const adaptation = expectObject(o.toolAdaptation, `${path}.toolAdaptation`);
	const guidance = expectObject(o.guidance, `${path}.guidance`);
	const provenance = expectObject(o.provenance, `${path}.provenance`);
	return {
		schemaVersion: 1,
		// The steering rule set the run used (rules/ruleSet.ts). Dropping it here left the field out of every recorded control event.
		...(o.ruleSet === undefined ? {} : { ruleSet: parseRuleSetRef(o.ruleSet, `${path}.ruleSet`) }),
		...(typeof o.behaviorProfile === "string" ? { behaviorProfile: o.behaviorProfile } : {}),
		...(o.reply === undefined ? {} : { reply: { files: expectInteger(expectObject(o.reply, `${path}.reply`).files, `${path}.reply.files`, 1), source: expectOneOf(expectObject(o.reply, `${path}.reply`).source, ["run", "measured", "default"] as const, `${path}.reply.source`) } }),
		autonomy: expectOneOf(o.autonomy, AUTONOMY_TIERS, `${path}.autonomy`),
		autonomySource: expectOneOf(o.autonomySource, AUTONOMY_SOURCES, `${path}.autonomySource`),
		planning: {
			owner: expectOneOf(planning.owner, ["harness", "model"] as const, `${path}.planning.owner`),
			bootstrapBoard: expectBoolean(planning.bootstrapBoard, `${path}.planning.bootstrapBoard`),
			...(planning.requirementChecks === undefined ? {} : { requirementChecks: expectOneOf(planning.requirementChecks, ["enforce", "off"] as const, `${path}.planning.requirementChecks`) }),
			...(planning.factsFirst === undefined ? {} : { factsFirst: expectOneOf(planning.factsFirst, ["on", "off"] as const, `${path}.planning.factsFirst`) }),
		},
		board: { authority: expectOneOf(board.authority, ["harness-enforced", "harness-managed", "model-owned"] as const, `${path}.board.authority`) },
		steering,
		loopControl: {
			mode: expectOneOf(loop.mode, ["off", "observe", "advise", "enforce", "limited"] as const, `${path}.loopControl.mode`),
			thresholds: {
				window: expectInteger(thresholds.window, `${path}.loopControl.thresholds.window`, 1),
				repeatThreshold: expectInteger(thresholds.repeatThreshold, `${path}.loopControl.thresholds.repeatThreshold`, 1),
				resultThreshold: expectInteger(thresholds.resultThreshold, `${path}.loopControl.thresholds.resultThreshold`, 1),
				alternationThreshold: expectInteger(thresholds.alternationThreshold, `${path}.loopControl.thresholds.alternationThreshold`, 1),
			},
		},
		contextAids: {
			workingFiles,
			recapMode: expectOneOf(contextAids.recapMode, ["auto", "manual"] as const, `${path}.contextAids.recapMode`),
		},
		toolAdaptation: {
			hideRefusedTools: expectBoolean(adaptation.hideRefusedTools, `${path}.toolAdaptation.hideRefusedTools`),
			textToolCallRecovery: expectBoolean(adaptation.textToolCallRecovery, `${path}.toolAdaptation.textToolCallRecovery`),
			// Absent in control events logged before the field existed.
			singleEditor: adaptation.singleEditor === undefined ? false : expectBoolean(adaptation.singleEditor, `${path}.toolAdaptation.singleEditor`),
			deferUnusedTools: adaptation.deferUnusedTools === undefined ? false : expectBoolean(adaptation.deferUnusedTools, `${path}.toolAdaptation.deferUnusedTools`),
		},
		guidance: {
			researchAfterFailures: expectInteger(guidance.researchAfterFailures, `${path}.guidance.researchAfterFailures`, 1),
			researchPerRun: expectInteger(guidance.researchPerRun, `${path}.guidance.researchPerRun`, 0),
			// Absent in control events logged before the field existed: the l1 default.
			askAfterTurns: guidance.askAfterTurns === undefined ? 24 : expectInteger(guidance.askAfterTurns, `${path}.guidance.askAfterTurns`, 3),
		},
		provenance: {
			...(provenance.extensionVersion === undefined ? {} : { extensionVersion: expectString(provenance.extensionVersion, `${path}.provenance.extensionVersion`) }),
			...(provenance.buildId === undefined ? {} : { buildId: expectString(provenance.buildId, `${path}.provenance.buildId`) }),
			...(provenance.bundleHash === undefined ? {} : { bundleHash: expectString(provenance.bundleHash, `${path}.provenance.bundleHash`) }),
			...(provenance.gitSha === undefined ? {} : { gitSha: expectString(provenance.gitSha, `${path}.provenance.gitSha`) }),
			...(provenance.gitDirty === undefined ? {} : { gitDirty: expectBoolean(provenance.gitDirty, `${path}.provenance.gitDirty`) }),
			providerId: expectString(provenance.providerId, `${path}.provenance.providerId`),
			modelId: expectString(provenance.modelId, `${path}.provenance.modelId`),
			...(provenance.profile === undefined ? {} : { profile: expectString(provenance.profile, `${path}.provenance.profile`) }),
			...(provenance.contextWindow === undefined ? {} : { contextWindow: expectInteger(provenance.contextWindow, `${path}.provenance.contextWindow`, 1) }),
			...(provenance.contextWindowSource === undefined ? {} : { contextWindowSource: expectString(provenance.contextWindowSource, `${path}.provenance.contextWindowSource`) }),
		},
	};
}

export const DEFAULT_CONTROL_THRESHOLDS: LoopDetectorConfig = DEFAULT_LOOP_DETECTOR;
