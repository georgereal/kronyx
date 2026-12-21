/**
 * Checkpoint-recovery steering rules (vscode-free, PLAN-024 6.1). Opt-in:
 * composed by a profile that supplies a CheckpointProvider, never part of
 * `builtinRules`. Snapshots the workspace every time verification passes;
 * after a run of consecutively-worsening verification failures, restores the
 * last snapshot instead of letting the model keep building on a state that
 * is getting further from passing — the measured Nemotron/solar shape
 * (a hallucinated rewrite, or an overwrite of previously-verified code, that
 * the model never recovers from within its turn budget).
 */

import type { HookRule } from "../core/contracts";
import type { CheckpointProvider } from "../core/policies/checkpoint";
import type { RegisteredRule, SteerContext } from "./steering";
import { isVerificationCommand, verificationExitCanBeMasked } from "../tools/verification";

const SHELL_TOOLS = new Set(["run_command", "start_process"]);

const shellCommandOf = (call: { input?: unknown }): string => String(((call.input ?? {}) as { command?: unknown }).command ?? "");

const errorLineCount = (output: string | undefined): number =>
	(output ?? "").split(/\r?\n/).filter((line) => /\berror\b|\bfailed\b|cannot find symbol|expected|ERR!/i.test(line)).length;

export interface CheckpointRecoveryOptions {
	/** Consecutive worsening verification-to-verification transitions before a
	 *  rollback fires. 1 means the first time a failure is worse than the one
	 *  before it; the default (2) gives the model one more chance first. */
	growingFailureThreshold?: number;
}

export function checkpointRecoveryRules(checkpoint: CheckpointProvider, opts: CheckpointRecoveryOptions = {}): RegisteredRule[] {
	const threshold = Math.max(1, opts.growingFailureThreshold ?? 2);
	let lastGreenId: string | undefined;
	let prevLineCount = 0;
	let consecutiveWorse = 0;

	const snapshotOnGreen: HookRule<SteerContext["afterTool"]> = {
		id: "checkpoint.snapshot-on-green",
		point: "afterTool",
		order: 14,
		decide: async ({ call, ok }) => {
			const command = shellCommandOf(call);
			if (!ok || !SHELL_TOOLS.has(call.name) || !isVerificationCommand(command) || verificationExitCanBeMasked(command)) return { kind: "allow" };
			const id = await checkpoint.snapshot(`verified: ${command.slice(0, 80)}`);
			if (id) lastGreenId = id;
			prevLineCount = 0;
			consecutiveWorse = 0;
			return { kind: "allow" };
		},
	};

	const offerRollback: HookRule<SteerContext["afterTool"]> = {
		id: "checkpoint.offer-rollback",
		point: "afterTool",
		order: 15,
		decide: async ({ call, ok, output }) => {
			const command = shellCommandOf(call);
			if (ok || !SHELL_TOOLS.has(call.name) || !isVerificationCommand(command) || verificationExitCanBeMasked(command, output)) return { kind: "allow" };
			if (!lastGreenId) return { kind: "allow" };
			const lines = errorLineCount(output);
			const worse = prevLineCount > 0 && lines > prevLineCount;
			consecutiveWorse = worse ? consecutiveWorse + 1 : 0;
			prevLineCount = lines || prevLineCount;
			if (consecutiveWorse < threshold) return { kind: "allow" };
			const id = lastGreenId;
			consecutiveWorse = 0;
			const restored = await checkpoint.restore(id);
			return {
				kind: "note",
				text: restored
					? "The last several edits made this failure worse instead of better, so the workspace was restored to the last state that passed verification. Reapply only the specific change actually needed, as a small targeted edit — not another full rewrite."
					: "The last several edits made this failure worse instead of better. A rollback to the last passing state was attempted but is unavailable here — manually revert to a smaller, targeted edit instead of continuing to build on a worsening state.",
			};
		},
	};

	return [
		{ point: "afterTool", rule: snapshotOnGreen as HookRule<unknown> },
		{ point: "afterTool", rule: offerRollback as HookRule<unknown> },
	];
}
