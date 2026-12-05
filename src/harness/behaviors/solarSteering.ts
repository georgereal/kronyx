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
import { isVerificationCommand, verificationExitCanBeMasked } from "../tools/verification";

/** A run_command that reads source files instead of using the read and search tools. */
const SHELL_SOURCE_READ = /(^|[\s;&|])(cat|head|tail|tree|grep|rg|sed\s+-n|less|more)\b[^\n]*\.(java|js|jsx|ts|tsx|kt|py|go|rs|c|cc|cpp|h|cs|xml|gradle|properties|yml|yaml|json|md)\b/;
/** Writes that replace file content (edit_file and write_file rewrites included). */
const WRITE_TOOL = /^(file_editor|edit_file|write_file|append_file|insert_lines|apply_patch)$/;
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
export function solarSteeringRules(): RegisteredRule[] {
	let shellNotes = 0;
	let rewriteNotes = 0;
	const writesByPath = new Map<string, number>();
	const readPaths = new Set<string>();
	const rewriteCheckpointed = new Set<string>();
	const normalizePath = (path: string): string => path.replace(/\\/g, "/").replace(/^\.\//, "");
	const samePath = (a: string, b: string): boolean => {
		const left = normalizePath(a);
		const right = normalizePath(b);
		return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
	};
	const rememberReadPath = (path: unknown): void => {
		if (typeof path === "string" && path) readPaths.add(normalizePath(path));
	};
	/** Last line count the run has evidence for, per normalized path — from read outputs
	 *  ("lines 1-N of N") and write outputs ("Overwrote X (N lines)"). Drives the
	 *  shrinking-overwrite rule: without it a small empty placeholder passes every
	 *  size-based write check while deleting the whole implementation. */
	const knownLines = new Map<string, number>();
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
	/** Implementation paths whose current content a passing verification covers.
	 *  Overwriting verified working code from scratch is the measured endgame
	 *  catastrophe (Dec-5 v7 eval: a passing implementation destroyed at turn 68 by
	 *  a "write the complete file from scratch" with hallucinated internals, never
	 *  repaired). The rewrite checkpoint re-arms for these paths — once per verified
	 *  state — instead of being spent forever after its first firing. */
	const verifiedPaths = new Set<string>();
	const writtenImplPaths = new Set<string>();
	const checkpointArmedFor = new Set<string>();
	const IMPL_SOURCE = /\.(java|js|jsx|ts|tsx|kt|py|go|rs|c|cc|cpp|h|cs)$/i;
	const rewriteCheckpointState: RegisteredRule = {
		point: "afterTool",
		rule: {
			id: "solar.full-rewrite-checkpoint.state",
			point: "afterTool",
			order: 94,
			decide: ({ call, ok, output }: { call: ToolCall; ok: boolean; output?: string }): HookDecision => {
				if (!ok) return { kind: "allow" };
				const input = (call.input ?? {}) as { path?: unknown; files?: unknown };
				if (call.name === "read_file") {
					rememberReadPath(input.path);
					rememberReadSize(input.path, output);
				}
				if (call.name === "file_editor" && input && String((input as { command?: unknown }).command ?? "") === "view") {
					rememberReadPath(input.path);
					rememberReadSize(input.path, output);
				}
				if (call.name === "read_files" && Array.isArray(input.files)) {
					for (const file of input.files as Array<{ path?: unknown }>) rememberReadPath(file?.path);
				}
				if (WRITE_TOOL.test(call.name)) {
					rememberWriteSize(input.path, output);
					const written = normalizePath(String(input.path ?? ""));
					if (written && IMPL_SOURCE.test(written)) {
						writtenImplPaths.add(written);
						// The overwrite replaced the verified content — the file is unverified
						// again and the checkpoint re-arms for the next verified state.
						verifiedPaths.delete(written);
						checkpointArmedFor.delete(written);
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
			id: "solar.full-rewrite-checkpoint",
			point: "beforeTool",
			order: 94,
			decide: ({ call }: { call: ToolCall }): HookDecision => {
				if (call.name !== "write_file") return { kind: "allow" };
				const input = (call.input ?? {}) as { path?: unknown; content?: unknown };
				const path = normalizePath(String(input.path ?? ""));
				if (!path) return { kind: "allow" };
				// Verified-state re-arm: overwriting a file whose current content passes
				// compile/test is the endgame catastrophe shape — one hallucinated inner
				// class destroys working code. Checkpoint again per verified state, even
				// when this path was checkpointed before. A deliberate reissue still passes.
				const verified = [...verifiedPaths].some((v) => samePath(v, path));
				if (verified && !checkpointArmedFor.has(path)) {
					checkpointArmedFor.add(path);
					return {
						kind: "deny",
						reason: `${path} currently compiles/passes — this write_file replaces that verified working state wholesale from memory. Measured failure mode: one hallucinated symbol in the rewrite destroys the passing implementation and the repair never converges. Make the change as edit_file/file_editor str_replace against exact current lines instead. If a full rewrite is genuinely required, reissue this write_file deliberately — then compile immediately before anything else.`,
					};
				}
				if (rewriteCheckpointed.has(path)) return { kind: "allow" };
				if (![...readPaths].some((read) => samePath(read, path))) return { kind: "allow" };
				rewriteCheckpointed.add(path);
				return {
					kind: "deny",
					reason: `write_file replaces the entire existing ${path}. Whole-file rewrites from memory are the measured Solar failure mode: one omitted line or hallucinated symbol destroys working code. Prefer edit_file/file_editor str_replace against exact read lines. If a full rewrite is truly necessary, reissue this write_file deliberately — then run the project's compile/test command immediately before any further reconstruction.`,
				};
			},
		},
	};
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
	/** Overwriting a substantial implementation file with a fraction of its content is
	 *  deletion, not an increment. Measured eval shape: large rewrites refused, so the
	 *  model "complied" by overwriting 109 lines of working implementation with a
	 *  17-line empty placeholder shell — small enough to pass every size check while
	 *  destroying the artifact. edit_file targeted deletions stay open for intentional
	 *  restructuring, so this is not a deadlock. */
	const shrinkingOverwrite: RegisteredRule = {
		point: "beforeTool",
		rule: {
			id: "solar.shrinking-overwrite",
			point: "beforeTool",
			order: 96,
			decide: ({ call }: { call: ToolCall }): HookDecision => {
				if (call.name !== "write_file") return { kind: "allow" };
				const input = (call.input ?? {}) as { path?: unknown; content?: unknown };
				if (typeof input.content !== "string") return { kind: "allow" };
				const path = normalizePath(String(input.path ?? ""));
				if (!path) return { kind: "allow" };
				const known = [...knownLines.entries()].find(([p]) => samePath(p, path))?.[1];
				if (known === undefined || known < 40) return { kind: "allow" };
				const newLines = input.content.split("\n").length;
				if (newLines * 2 >= known) return { kind: "allow" };
				return {
					kind: "deny",
					reason: `This write_file overwrites ${path} with ${newLines} lines, down from ${known} — that deletes the implementation rather than incrementing it. Small increments means editing forward: use edit_file/file_editor str_replace against exact lines to change the parts that must change. If restructuring genuinely requires removing most of the file, delete it in reviewable targeted edits, not one blind overwrite.`,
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
	return [rewriteCheckpointState, fullRewriteCheckpoint, shellRead, largeWriteIncrements, shrinkingOverwrite, targetedEdit];
}

/** The built-in rules plus the solar rules, in the same order contract. */
export function solarSteeringPolicy(opts: { writable: boolean; runId: string }): RegisteredRule[] {
	return [...builtinRules(opts), ...solarSteeringRules()];
}
