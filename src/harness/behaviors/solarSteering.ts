/**
 * Solar-specific steering (vscode-free). Measured on threadestimator-fix-then-run:
 * 120 turns, 234 calls, 96 of them shell reads (cat/grep/tree on source) and 40
 * whole-file rewrites of three files, most of them repeats of earlier writes.
 * Most rules only guide. The one hard checkpoint is full-file replacement of a
 * file Solar has already read: the first such write_file is refused once with
 * targeted-edit instructions, because measured runs overwrite existing source
 * from memory and then spend dozens of turns reconstructing what was lost.
 */

import type { ToolCall } from "../core/contracts";
import type { HookDecision } from "../core/contracts/ports";
import { builtinRules, type RegisteredRule } from "../defaults/steering";
import { rewriteCheckpointRules } from "../defaults/rewriteCheckpoint";
import { checkpointRecoveryRules } from "../defaults/checkpointRecovery";
import { integrationFirstRules } from "../defaults/integrationFirst";
import { replanEvidenceRules } from "../defaults/replanEvidence";
import type { SteeringRuleOpts } from "../core/policies/steering";

/** A run_command that reads source files instead of using the read and search tools. */
const SHELL_SOURCE_READ = /(^|[\s;&|])(cat|head|tail|tree|grep|rg|sed\s+-n|less|more)\b[^\n]*\.(java|js|jsx|ts|tsx|kt|py|go|rs|c|cc|cpp|h|cs|xml|gradle|properties|yml|yaml|json|md)\b/;
/** Writes that replace file content (edit_file and write_file rewrites included). */
const WRITE_TOOL = /^(file_editor|edit_file|write_file|append_file|insert_lines|replace_lines|apply_patch)$/;
/** After this many writes to one file, a targeted edit is what the next change needs. */
const REWRITE_NOTE_AT = 4;
/** Whole-file payloads beyond this size are larger than Solar can reliably hold together with its small output allowance; implementation must be assembled in compiling increments instead. */
// Calibrated to the output budget: at the old 4096-token reserve a 6k-char write
// already risked truncated/corrupted generation, and mega-writes measurably destroyed
// compiling state. With the reserve at 16k, integration-scale rewrites (~10k chars)
// generate reliably — and blocking them cornered the model into board churn (the
// Dec-5 eval: compile-repair demanded edits, the only integration write the model
// could produce was 10k chars, refused → task_replace churn → honest stop). What
// still guards the failure mode: shrinking-overwrite (no gutting), the rewrite
// checkpoint (no blind first overwrite), and the compile-repair loop itself.
const LARGE_WRITE_CHARS = 12000;
/** Notes per run per rule, so guidance never becomes the dominant message. */
const MAX_NOTES_PER_RULE = 3;

/** The solar steering rules. State is created per call of this factory, so each run starts clean. */
export function solarSteeringRules(opts: { workingFiles?: boolean } = {}): RegisteredRule[] {
	let shellNotes = 0;
	let rewriteNotes = 0;
	const writesByPath = new Map<string, number>();
	const shellRead: RegisteredRule = {
		point: "beforeTool",
		rule: {
			id: "solar.shell-read",
			point: "beforeTool",
			order: 95,
			decide: ({ call }: { call: ToolCall }): HookDecision => {
				if (call.name !== "run_command" || shellNotes >= MAX_NOTES_PER_RULE) return { kind: "allow" };
				const command = String(((call.input ?? {}) as { command?: unknown }).command ?? "");
				if (!SHELL_SOURCE_READ.test(command)) return { kind: "allow" };
				shellNotes++;
				return { kind: "note", text: "You read source files through the shell. read_file shows numbered lines and search_files finds matches across the tree, and both are cheaper to re-use than a fresh shell dump. Use them for source; keep the shell for building and testing." };
			},
		},
	};
	const largeWriteIncrements: RegisteredRule = {
		point: "beforeTool",
		rule: {
			id: "solar.large-write-increments",
			point: "beforeTool",
			order: 96,
			decide: ({ call }: { call: ToolCall }): HookDecision => {
				if (!WRITE_TOOL.test(call.name)) return { kind: "allow" };
				const input = (call.input ?? {}) as Record<string, unknown>;
				const mutationKeys = ["content", "new_text", "new_str", "insert_text", "text", "patch"];
				const chars = Math.max(0, ...mutationKeys.map((key) => typeof input[key] === "string" ? input[key].length : 0));
				if (chars < LARGE_WRITE_CHARS) return { kind: "allow" };
				const path = String(input.path ?? "the target file");
				return {
					kind: "deny",
					reason: `This ${call.name} mutation for ${path} inserts ${chars} characters — too large for one reliable Solar generation. Split it into compiling increments: first write a small skeleton (imports, class/API shape, minimal return), then extend it with small targeted edits, compiling after each structural increment. Do not reissue this same large payload through a different write tool.`,
				};
			},
		},
	};
	const targetedEdit: RegisteredRule = {
		point: "beforeTool",
		rule: {
			id: "solar.rewrite-churn",
			point: "beforeTool",
			order: 96,
			decide: ({ call }: { call: ToolCall }): HookDecision => {
				if (!WRITE_TOOL.test(call.name) || rewriteNotes >= MAX_NOTES_PER_RULE) return { kind: "allow" };
				const path = String(((call.input ?? {}) as { path?: unknown }).path ?? "");
				if (!path) return { kind: "allow" };
				const prior = writesByPath.get(path) ?? 0;
				writesByPath.set(path, prior + 1);
				if (prior + 1 < REWRITE_NOTE_AT) return { kind: "allow" };
				rewriteNotes++;
				return { kind: "note", text: `This file has been written ${prior + 1} times in this run. Make the next change a targeted edit on the exact lines that need it: re-read just that range with read_file, then edit_file with old_text and new_text. Rewriting whole files again is what makes the build drift.` };
			},
		},
	};
	return [
		// Enforced (deny) rewrite-checkpoint guard — measured solar failure mode;
		// other profiles get the shared notes-level variant from builtinRules().
		...rewriteCheckpointRules({ enforce: true, idPrefix: "solar.", workingFiles: opts.workingFiles }),
		shellRead,
		largeWriteIncrements,
		targetedEdit,
	];
}

/** Shared rewrite-checkpoint rule ids (rewriteCheckpoint.ts) — solar swaps in its
 *  own enforce:true instances above, so the shared notes-level ones from
 *  builtinRules() must be excluded to avoid a duplicate-id registration. */
const REWRITE_CHECKPOINT_IDS = new Set(["rewrite.checkpoint.state", "rewrite.checkpoint", "rewrite.shrinking-overwrite"]);

/** The built-in rules plus the solar rules, in the same order contract. Solar
 *  enforces (denies) the shared rewrite-checkpoint guard instead of the shared
 *  notes-level default — measured on threadestimator-fix-then-run (40 whole-file
 *  rewrites, several destroying passing implementations). The solar. prefix
 *  keeps analytics attribution on the profile-scoped ids the evals track. */
export function solarSteeringPolicy(opts: SteeringRuleOpts): RegisteredRule[] {
	const base = builtinRules({ ...opts, buildPacing: true }).filter((r) => !REWRITE_CHECKPOINT_IDS.has(r.rule.id));
	return [
		...base,
		...solarSteeringRules({ workingFiles: opts.workingFiles }),
		...integrationFirstRules(),
		...replanEvidenceRules(),
		...(opts.checkpoint ? checkpointRecoveryRules(opts.checkpoint) : []),
	];
}
