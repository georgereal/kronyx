/**
 * Rewrite-checkpoint steering (vscode-free, PLAN-024 6.3): guards against the
 * measured destructive-rewrite failure shape — a full write_file replacing a
 * file the model has already read (or one whose current content just passed
 * verification) with reconstructed/hallucinated content, destroying working
 * code the model cannot reliably reproduce from memory.
 *
 * Originally solar-specific (measured on threadestimator-fix-then-run: 40
 * whole-file rewrites, several destroying passing implementations), but
 * Nemotron's 150-turn compile-error catastrophe was the same shape on a
 * different model — the guard itself is general, so it is shared here; only
 * the enforcement severity stays profile-tuned.
 *
 * `enforce: false` (shared default, every model): a note. `enforce: true`
 * (profiles measured to need the hard wall, e.g. solar): a refusal — the
 * exact behavior solar had before this rule was shared.
 */

import type { ToolCall } from "../core/contracts";
import type { HookDecision } from "../core/contracts/ports";
import type { RegisteredRule } from "./steering";
import { normWorkspacePath, shellWriteTargets } from "../core/canonical";
import { declarationNames } from "./callerBroken";
import { fullFileBlocks } from "../../context/adapters/harnessProjection";
import { isVerificationCommand, verificationExitCanBeMasked } from "../tools/verification";

const WRITE_TOOL = /^(file_editor|edit_file|write_file|append_file|insert_lines|replace_lines|undo_edit|apply_patch)$/;
const IMPL_SOURCE = /\.(java|js|jsx|ts|tsx|kt|py|go|rs|c|cc|cpp|h|cs)$/i;
const READ_OR_VIEW = (name: string, input: { command?: unknown }): boolean =>
	/^(read_file|read_files|open_file)$/.test(name) || (name === "file_editor" && String(input.command ?? "") === "view");

export interface RewriteCheckpointOptions {
	/** Deny (true) instead of note (false, the shared default) — profile-tuned. */
	enforce: boolean;
	/** Set when the run carries a Working-files pin (behavior.workingFiles):
	 *  a pinned-and-current file is written from exact content, so the whole-file
	 *  checkpoint stands down for it and shrinking-overwrite gets declaration
	 *  checking against the pin. */
	workingFiles?: boolean;
	/** Rule-id namespace (e.g. "solar.") — keeps profile analytics attribution
	 *  stable when a shared rule runs under a profile's enforcement. */
	idPrefix?: string;
}

/** State is created per call of this factory, so each run starts clean. */
export function rewriteCheckpointRules(opts: RewriteCheckpointOptions): RegisteredRule[] {
	const readPaths = new Set<string>();
	const rewriteCheckpointed = new Set<string>();
	/** Last line count the run has evidence for, per normalized path — from read
	 *  outputs ("lines 1-N of N") and write outputs ("Overwrote X (N lines)").
	 *  Drives shrinking-overwrite: without it a small empty placeholder passes
	 *  every size-based write check while deleting the whole implementation. */
	const idp = opts.idPrefix ?? "";
	const knownLines = new Map<string, number>();
	/** Implementation paths whose current content a passing verification covers.
	 *  Overwriting verified working code from scratch is the measured endgame
	 *  catastrophe — the checkpoint re-arms for these paths once per verified
	 *  state instead of being spent forever after its first firing. */
	const verifiedPaths = new Set<string>();
	const writtenImplPaths = new Set<string>();
	const checkpointArmedFor = new Set<string>();
	/** Working-files mirror (active only with opts.workingFiles): paths whose
	 *  current full content the run provably holds — from a full read result or
	 *  an edit output carrying the whole updated file. A write whose resulting
	 *  content isn't known drops the pin; shell writes do too. */
	const pinnedContent = new Map<string, string[]>();
	const pinFromBlocks = (output: string | undefined): void => {
		if (!output) return;
		for (const [path, lines] of fullFileBlocks(output)) pinnedContent.set(path, lines);
	};
	const pinnedLinesFor = (path: string): string[] | undefined =>
		[...pinnedContent.entries()].find(([p]) => samePath(p, path))?.[1];

	const normalizePath = normWorkspacePath;
	const samePath = (a: string, b: string): boolean => {
		const left = normalizePath(a);
		const right = normalizePath(b);
		return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
	};
	const rememberReadPath = (path: unknown): void => {
		if (typeof path === "string" && path) readPaths.add(normalizePath(path));
	};
	const rememberReadSize = (path: unknown, output: string | undefined): void => {
		if (typeof path !== "string" || !path || !output) return;
		const match = /\(lines \d+-\d+ of (\d+)\)/.exec(output);
		if (match) knownLines.set(normalizePath(path), Number(match[1]));
	};
	const rememberWriteSize = (path: unknown, output: string | undefined): void => {
		if (typeof path !== "string" || !path || !output) return;
		const direct = /(?:Overwrote|Created)\s+.+?\((\d+) lines\)/.exec(output);
		const lines = direct ? Number(direct[1]) : undefined;
		if (lines) knownLines.set(normalizePath(path), lines);
	};
	/** Shared severity switch: the same guidance, deny or note depending on the profile. */
	// Enforced, the write is refused and the reason asks for a deliberate reissue. As a note the write has already
	// run, so the note says what happened and what to do next — never "reissue" a write that succeeded (r13 T3).
	const decision = (text: string, done: string): HookDecision => (opts.enforce ? { kind: "deny", reason: text } : { kind: "note", text: done });

	const state: RegisteredRule = {
		point: "afterTool",
		rule: {
			id: `${idp}rewrite.checkpoint.state`,
			point: "afterTool",
			order: 94,
			decide: ({ call, ok, output }: { call: ToolCall; ok: boolean; output?: string }): HookDecision => {
				if (!ok) return { kind: "allow" };
				const input = (call.input ?? {}) as { path?: unknown; files?: unknown; command?: unknown };
				if (call.name === "read_file") {
					rememberReadPath(input.path);
					rememberReadSize(input.path, output);
				}
				if (call.name === "file_editor" && String(input.command ?? "") === "view") {
					rememberReadPath(input.path);
					rememberReadSize(input.path, output);
				}
				if (call.name === "read_files" && Array.isArray(input.files)) {
					for (const file of input.files as Array<{ path?: unknown }>) rememberReadPath(file?.path);
				}
				if (READ_OR_VIEW(call.name, input)) pinFromBlocks(output);
				if (WRITE_TOOL.test(call.name)) {
					rememberWriteSize(input.path, output);
					const written = normalizePath(String(input.path ?? ""));
					if (written) {
						// A write carrying the whole resulting file keeps the pin
						// (write_file input content, edit outputs that echo it);
						// anything else invalidates — the copy may now be stale.
						const before = [...pinnedContent.keys()].find((p) => samePath(p, written));
						pinnedContent.delete(before ?? written);
						const content = (call.input ?? {}) as { content?: unknown; file_text?: unknown };
						const direct = typeof content.content === "string" ? content.content : typeof content.file_text === "string" ? content.file_text : undefined;
						if (direct !== undefined) {
							const lines = direct.split("\n");
							if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
							pinnedContent.set(written, lines);
						} else pinFromBlocks(output);
					}
					if (written && IMPL_SOURCE.test(written)) {
						writtenImplPaths.add(written);
						// The overwrite replaced the verified content — the file is unverified
						// again and the checkpoint re-arms for the next verified state.
						verifiedPaths.delete(written);
						checkpointArmedFor.delete(written);
					}
				}
				if ((call.name === "run_command" || call.name === "start_process") && typeof input.command === "string") {
					for (const t of shellWriteTargets(input.command)) {
						const key = [...pinnedContent.keys()].find((p) => samePath(p, t));
						pinnedContent.delete(key ?? t);
					}
				}
				if (call.name === "run_command" && !/^(Refused by|Blocked:)/.test(output ?? "")) {
					const command = String(((call.input ?? {}) as { command?: unknown }).command ?? "");
					if (isVerificationCommand(command) && !verificationExitCanBeMasked(command)) {
						for (const written of writtenImplPaths) verifiedPaths.add(written);
					}
				}
				return { kind: "allow" };
			},
		},
	};

	const fullRewriteCheckpoint: RegisteredRule = {
		point: "beforeTool",
		rule: {
			id: `${idp}rewrite.checkpoint`,
			point: "beforeTool",
			order: 94,
			decide: ({ call }: { call: ToolCall }): HookDecision => {
				if (call.name !== "write_file") return { kind: "allow" };
				const input = (call.input ?? {}) as { path?: unknown };
				const path = normalizePath(String(input.path ?? ""));
				if (!path) return { kind: "allow" };
				// A pinned-and-current file is written from exact content — the
				// Working files section carries the truth the model writes from,
				// so this is not a from-memory reconstruction.
				if (opts.workingFiles && pinnedLinesFor(path)) return { kind: "allow" };
				// Verified-state re-arm: overwriting a file whose current content passes
				// compile/test is the endgame catastrophe shape — one hallucinated inner
				// class destroys working code. Checkpoint again per verified state, even
				// when this path was checkpointed before. A deliberate reissue still passes.
				const verified = [...verifiedPaths].some((v) => samePath(v, path));
				if (verified && !checkpointArmedFor.has(path)) {
					checkpointArmedFor.add(path);
					return decision(
						`${path} currently compiles/passes — this write_file replaces that verified working state wholesale from memory. Measured failure mode: one hallucinated symbol in the rewrite destroys the passing implementation and the repair never converges. Make the change as edit_file/file_editor str_replace against exact current lines instead. If a full rewrite is genuinely required, reissue this write_file deliberately — then compile immediately before anything else.`,
						`This write_file replaced the whole of ${path}, which compiled before it. Make later changes as edits to the exact lines (edit_file or replace_lines), not another whole-file write.`,
					);
				}
				if (rewriteCheckpointed.has(path)) return { kind: "allow" };
				if (![...readPaths].some((read) => samePath(read, path))) return { kind: "allow" };
				rewriteCheckpointed.add(path);
				return decision(
					`write_file replaces the entire existing ${path}. Whole-file rewrites from memory are a measured failure mode: one omitted line or hallucinated symbol destroys working code. Prefer edit_file/file_editor str_replace against exact read lines. If a full rewrite is truly necessary, reissue this write_file deliberately — then run the project's compile/test command immediately before any further reconstruction.`,
					`This write_file replaced the whole of ${path}. Make later changes as edits to the exact lines (edit_file or replace_lines), not another whole-file write.`,
				);
			},
		},
	};

	/** Overwriting a substantial implementation file with a fraction of its content is
	 *  deletion, not an increment. Measured eval shape: large rewrites refused, so the
	 *  model "complied" by overwriting 109 lines of working implementation with a
	 *  17-line empty placeholder shell — small enough to pass every size check while
	 *  destroying the artifact. edit_file targeted deletions stay open for intentional
	 *  restructuring, so this is not a deadlock. */
	const shrinkingOverwrite: RegisteredRule = {
		point: "beforeTool",
		rule: {
			id: `${idp}rewrite.shrinking-overwrite`,
			point: "beforeTool",
			order: 96,
			decide: ({ call }: { call: ToolCall }): HookDecision => {
				if (call.name !== "write_file") return { kind: "allow" };
				const input = (call.input ?? {}) as { path?: unknown; content?: unknown };
				if (typeof input.content !== "string") return { kind: "allow" };
				const path = normalizePath(String(input.path ?? ""));
				if (!path) return { kind: "allow" };
				const pinned = opts.workingFiles ? pinnedLinesFor(path) : undefined;
				if (pinned) {
					const dropped = declarationNames(pinned.join("\n")).filter((name) => !new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(input.content as string));
					if (dropped.length)
						return decision(
							`This write_file to ${path} drops public declaration(s) callers depend on: ${dropped.slice(0, 5).join(", ")} — the current file declares them and nothing removed the callers. A rewrite that loses API is deletion, not an increment. Restore the declarations (edit_file against the pinned current content) or the callers that need them will break.`,
							`This write_file to ${path} dropped public declaration(s) callers depend on: ${dropped.slice(0, 5).join(", ")}. Restore them with an edit (edit_file or replace_lines), or the callers that need them break.`,
						);
					return { kind: "allow" };
				}
				const known = [...knownLines.entries()].find(([p]) => samePath(p, path))?.[1];
				if (known === undefined || known < 40) return { kind: "allow" };
				const newLines = input.content.split("\n").length;
				if (newLines * 2 >= known) return { kind: "allow" };
				return decision(
					`This write_file overwrites ${path} with ${newLines} lines, down from ${known} — that deletes the implementation rather than incrementing it. Small increments means editing forward: use edit_file/file_editor str_replace against exact lines to change the parts that must change. If restructuring genuinely requires removing most of the file, delete it in reviewable targeted edits, not one blind overwrite.`,
					`This write_file cut ${path} from ${known} lines to ${newLines}. If that removed working code, put it back with an edit (edit_file or replace_lines); change files by editing the parts that must change.`,
				);
			},
		},
	};

	return [state, fullRewriteCheckpoint, shrinkingOverwrite];
}
