/**
 * Loop controller (vscode-free). Pure over the tool-call history held in the
 * projection, so the same log always produces the same verdicts.
 *
 * Detectors, all over the last `window` calls:
 * - repeat: the same call (tool + canonical args) `repeatThreshold` times.
 * - stuck: the same call returning the same result `resultThreshold` times (no progress).
 * - alternation: A-B-A-B for `alternationThreshold` cycles.
 *
 * Escalation is driven by strikes (consecutive flagged calls since the last
 * unflagged one): warn → block → strip tools → pause. See `levelForStrikes`.
 */

import { DEFAULT_LOOP_DETECTOR, type LoopDetectorConfig, type LoopLevel } from "../core/contracts";

import { shellWriteTargets } from "../core/canonical";
import { isReadOnlyCommand } from "../tools/shellReadOnly";

import type { CallRecord, LoopReason, LoopControlPolicy } from "../core/policies/loopControl";

export type { CallRecord, LoopReason };

/** Write-ish tools: a state change. The fingerprint prefix is "tool:". */
const WRITE_PREFIXES = ["write_file", "edit_file", "file_editor", "append_file", "insert_lines", "replace_lines", "undo_edit", "apply_patch", "rename_symbol"];

/** Write detection over a fingerprint, shell-aware: `sed -i`/`>`/`cp` edits are
 * writes exactly like write-tool edits — re-running tests or re-reading the file
 * after them is iteration/verification, not looping. */
const fingerprintWritesPath = (fp: string, path?: string): boolean => {
	const colon = fp.indexOf(":");
	const tool = fp.slice(0, colon);
	if (WRITE_PREFIXES.some((w) => tool === w)) return path === undefined || fp.includes(path);
	if (tool !== "run_command" && tool !== "start_process") return false;
	const targets = shellWriteTargets(fp.slice(colon + 1));
	return path === undefined ? targets.length > 0 : targets.includes(path);
};

/** Recovery tools are the harness's own prescribed path for compressed content
 * (the system prompt and the repeat prescription both direct the model to them).
 * Flagging them as repeats is self-defeating: the model does exactly what it was
 * taught, gets blocked, and falls back to re-running cat/sed — the loop the block
 * was meant to prevent. They still record in history; they just never verdict. */
const RECOVERY_TOOLS = /^(log_slice|recall_context):/;

/**
 * Read-target extraction from a fingerprint, for the file-reread detector.
 * The production loop shape: the same file read over and over with the commands
 * never identical — sed ranges drift, cat vs sed vs head alternate, compound
 * echo separators decorate them — so exact-fingerprint repeat is blind to it.
 * Returns the normalized file path when the call is purely a read of one file.
 */
export function readTargetOf(fingerprint: string): string | undefined {
	const colon = fingerprint.indexOf(":");
	const tool = fingerprint.slice(0, colon);
	const rest = fingerprint.slice(colon + 1);
	if (tool === "read_file" || tool === "open_file") {
		return rest.match(/"path":"([^"]+)"/)?.[1];
	}
	if (tool === "file_editor") {
		if (!/"command":"(view|read)"/.test(rest)) return undefined;
		return rest.match(/"path":"([^"]+)"/)?.[1];
	}
	if (tool !== "run_command" && tool !== "start_process") return undefined;
	// Shell reads: every segment must be a plain read of the same file (echo
	// separators tolerated — models use them as visual dividers constantly).
	const segments = rest.split(/(\|\||&&|;|\|)/).filter((s) => !/^(\|\||&&|;|\|)$/.test(s));
	let target: string | undefined;
	for (const seg of segments) {
		const tokens = seg.trim().split(/\s+/).filter(Boolean);
		if (!tokens.length) continue;
		if (tokens[0] === "echo") continue;
		if (!/^(cat|sed|head|tail|less|more)$/.test(tokens[0]!)) return undefined;
		const positional = tokens.slice(1).filter((t) => !t.startsWith("-") && !/^\d+,\d+p?$|^\d+p$|^'.*'$|^\+?\d+$/.test(t));
		const file = positional.at(-1)?.replace(/^'|'$/g, "");
		// sed scripts count as positional args too; the file is the last one.
		if (!file || file.includes("/dev/null")) return undefined;
		if (positional.length > 2) return undefined; // multiple files — not a single-file read
		if (target === undefined) target = file;
		else if (target !== file) return undefined;
	}
	return target;
}

export function detect(history: readonly CallRecord[], next: string, cfg: LoopDetectorConfig): LoopReason | undefined {
	if (RECOVERY_TOOLS.test(next)) return undefined;
	const recent = history.slice(-(cfg.window - 1));
	// Repetitions only count since the last write: re-running the same test or
	// build after editing files is iteration — a new experiment on changed
	// state — not a loop. For commands, any write resets the window. For a file
	// read, only a write to that same file does: re-reading X after editing X
	// sees new content, so the repeat count restarts (ThreadEstimator run: an
	// ExcelReader.java edit was followed by a read flagged as a repeat). Writes
	// never reset detection of write-loop fingerprints themselves.
	const isCommand = next.startsWith("run_command:");
	const editedTarget = readTargetOf(next);
	const lastWriteIn = (match: (fp: string) => boolean) => recent.map((r, i) => (match(r.fingerprint) ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
	const writesFile = fingerprintWritesPath(next);
	// An identical write repeats only when nothing has written its target since the earlier identical
	// call: the same input against the same file state. Identity is the full canonical input, not a
	// result hash — a different write to the same file in between changes what this one would do
	// (R8: the model re-sent an edit after a different edit to the same file had landed).
	const writeTarget = writesFile ? (next.match(/"(?:path|file)":"([^"]+)"/)?.[1]) : undefined;
	const lastWrite = isCommand
		? lastWriteIn((fp) => fingerprintWritesPath(fp))
		: editedTarget
			? lastWriteIn((fp) => fingerprintWritesPath(fp, editedTarget))
			: writeTarget
				? recent.map((r, i) => (r.fingerprint !== next && r.resultHash !== undefined && r.failSig === undefined && !r.refused && fingerprintWritesPath(r.fingerprint, writeTarget) ? i : -1)).reduce((a, b) => Math.max(a, b), -1)
				: -1;
	const sinceWrite = recent.slice(lastWrite + 1);
	const sameCalls = sinceWrite.filter((r) => r.fingerprint === next);
	if (sameCalls.length + 1 >= cfg.repeatThreshold) return "repeat";

	const withResults = sameCalls.filter((r) => r.resultHash !== undefined);
	const last = withResults.at(-1)?.resultHash;
	if (last !== undefined && withResults.length + 1 >= cfg.resultThreshold && withResults.slice(-(cfg.resultThreshold - 1)).every((r) => r.resultHash === last)) {
		return "stuck";
	}

	// Failure streak: this tool failing over and over with no success in
	// between — regardless of interspersed reads or drifting arguments. The
	// exact-fingerprint detectors miss this because the model varies inputs and
	// flushes the window with exploratory calls; a streak survives both, since
	// only a success (not unrelated activity) breaks it.
	const tool = next.slice(0, next.indexOf(":"));
	// Only failures in the same error class count: iteration produces a
	// different error each step (compile error → next compile error → test
	// failure), a loop produces the same one. The streak therefore keys on the
	// most recent failure's signature and breaks on success or a different error.
	let streak = 0;
	let sig: string | undefined;
	// A read-only shell command (sed -n, cat, wc, grep) is investigation, not another attempt at the failing build:
	// keyed on the tool name alone, the streak blocked v21-r1's first `sed -n '45,52p' CsvReader.java` because
	// `mvn compile` had failed twice before it.
	const readOnlyCommand = isCommand && isReadOnlyCommand(next.slice(next.indexOf(":") + 1));
	// An edit not sent before is a new attempt, and gets three times the room: the edit tool checks it and writes nothing
	// that breaks the file (nemotron adv-focus-r1 T25: the right fix, `}` for lines 312-315, was blocked for four earlier
	// refusals of other ranges).
	const newEdit = writesFile && !isCommand && sameCalls.length === 0;
	for (let i = readOnlyCommand ? -1 : history.length - 1; i >= 0; i--) {
		const r = history[i]!;
		// A successful write changes the state a command runs against: re-running after it is a new
		// experiment, the same rule the repeat detector applies above.
		if (isCommand && r.resultHash !== undefined && r.failSig === undefined && fingerprintWritesPath(r.fingerprint)) break;
		if (r.fingerprint.slice(0, r.fingerprint.indexOf(":")) !== tool) continue;
		if (r.refused) continue; // never ran — the harness answered it
		if (r.resultHash === undefined) continue; // still in flight — no verdict yet
		if (r.failSig === undefined) break; // a real success breaks the streak
		if (r.refreshed) break; // fresh file content since: the state the next attempt runs against changed
		if (sig === undefined) sig = r.failSig;
		if (r.failSig !== sig) break; // a different error is progress, not looping
		streak++;
	}
	if (streak + 1 >= cfg.resultThreshold * (newEdit ? 3 : 1)) return "stuck";

	const need = cfg.alternationThreshold * 2;
	const tail = [...history.slice(-(need - 1)).map((r) => r.fingerprint), next];
	if (tail.length === need && tail[0] !== tail[1] && tail.every((fp, i) => i < 2 || fp === tail[i - 2])) return "alternation";

	// File reread: the same file read over and over across read_file / file_editor
	// view / cat / sed / head / tail, with the invocations never identical (ranges
	// drift, tools alternate) — invisible to every fingerprint detector above, and
	// the dominant production loop shape. Counted since the last write to that file:
	// re-reading after your own edit is legitimate verification. The threshold is
	// looser than exact-repeat because progressive chunk-reading of a large file is
	// legitimate — but by repeatThreshold+2 reads the content is in the log and
	// recoverable via log_slice, so further reads are amnesia, not investigation.
	const target = readTargetOf(next);
	if (target) {
		let reads = 0;
		for (let i = history.length - 1; i >= 0; i--) {
			const fp = history[i]!.fingerprint;
			if (fingerprintWritesPath(fp, target)) break;
			if (readTargetOf(fp) === target) reads++;
		}
		if (reads + 1 >= cfg.repeatThreshold + 2) return "repeat";
	}
	return undefined;
}

const LADDER: readonly LoopLevel[] = ["warn", "block", "strip", "pause"];

/** Level for the next flagged call, given how many flagged calls came before it in a row. */
export function levelForStrikes(strikes: number): LoopLevel {
	return LADDER[Math.min(strikes, LADDER.length - 1)]!;
}

/** Today's detectors and strike ladder as the default LoopControlPolicy. */
export const defaultLoopControlPolicy: LoopControlPolicy = {
	config: (overrides) => ({ ...DEFAULT_LOOP_DETECTOR, ...overrides }),
	detect,
	levelForStrikes,
};

/**
 * The verdict that names the alternative. "Try a different approach" is noise —
 * a looping model already thinks it IS trying different approaches (it varies
 * flags, paths, phrasing). The prescription says what "different" actually means
 * for this failure shape: where the answer already lives, what state must change
 * before re-running, or which behavior replaces the loop entirely.
 */
export function prescriptionFor(reason: LoopReason | undefined, toolName: string, exactRepeat = true): string {
	const investigation = /^(read_file|read_files|open_file|search_files|search_symbols|list_files|glob|find_files|log_slice|recall_context)$/.test(toolName);
	const command = /^(run_command|start_process)$/.test(toolName);
	switch (reason) {
		case "repeat":
			if (!exactRepeat) {
				return "You have already fetched this same file or target several times through different read tools, commands, or ranges. Use the clearest result you already have, or recover the exact earlier output with log_slice. Re-fetch it only after the file changes; otherwise choose the actually missing target — or say that the target may not exist instead of scanning it again.";
			}
			if (investigation) {
				return "You already have this exact result in context — use it. If it was compressed or elided, recover the full text with log_slice; do not re-fetch what you already fetched. If it did not answer your question, the answer is somewhere else: a different file, a different query — not this one again.";
			}
			if (command) {
				return "Re-running the same command on unchanged state produces the same output. If it failed: the problem is in the code or configuration, not the command — change something first, then re-run to verify. If it succeeded: you already know the answer — act on it instead of asking again.";
			}
			return "This exact call already ran with the same input — repeating it changes nothing. Either act on the result you have, or change what you're doing, not just how you phrase it.";
		case "stuck":
			return "Same call, same result, repeatedly — the approach itself is exhausted, not its parameters. Stop and state what you are actually trying to learn or achieve, then pick a different mechanism. If the answer may not exist in this codebase, say so or ask the user rather than searching forever.";
		case "alternation":
			return "You are oscillating between two actions — each one re-checking or undoing the other. Commit to one direction and carry it through; if you genuinely cannot tell which, that uncertainty is the thing to surface — ask the user.";
		default:
			return "Try a different approach.";
	}
}
