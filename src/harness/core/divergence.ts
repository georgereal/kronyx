/**
 * Divergence classification (vscode-free, PLAN-024 6.5). The kernel's
 * trackDivergence and the board.divergence-cap steering rule must agree on
 * exactly what counts as off-plan work — this module is that single definition.
 *
 * `callServesPlan` is the strict on-plan test (signal hits, verification
 * serving a command acceptance/verify step, writes serving a verify step).
 * `softSignalMatch` is the deliberately looser artifact/path overlap used only
 * for reconciliation notes — it never changes classification, it just tells
 * the model "this off-plan call looks like it may be step X's work."
 */

import type { ToolCall } from "./contracts";
import { isVerificationCommand } from "../tools/verification";
import { callIsReadOnly } from "../tools/readOnly";
import { isLikelyReconnaissanceCommand } from "../tools/shellReadOnly";
import { TASK_TOOL_SET, plausibleSignalHits, tasksOfRun, type Ledger } from "./taskLedger";

/** Write/run tools that count as work for divergence purposes — reads never do. */
export const DIVERGENCE_WRITE_TOOLS = new Set(["write_file", "edit_file", "file_editor", "append_file", "insert_lines", "replace_lines", "undo_edit", "apply_patch", "rename_symbol", "apply_code_action", "format_document", "run_command", "start_process"]);

const normalizePath = (path: string): string => path.replace(/\\/g, "/").replace(/^\.\//, "");

const pathMatches = (a: string, b: string): boolean => {
	const left = normalizePath(a);
	const right = normalizePath(b);
	return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
};

const callPath = (call: ToolCall): string | undefined => {
	const p = ((call.input ?? {}) as { path?: unknown }).path;
	return typeof p === "string" && p ? p : undefined;
};

interface OpenSignaledStep {
	taskId: string;
	step: { id: string; text: string; signal?: { tool: string; path?: string } };
}

/** Open, unsettled, signaled steps across the run's non-divergence plan tasks. */
export const openSignaledSteps = (ledger: Ledger, runId: string): OpenSignaledStep[] =>
	tasksOfRun(ledger, runId)
		.filter((id) => {
			const t = ledger.tasks[id];
			return !!t && t.origin !== "divergence" && t.status !== "stale" && t.status !== "done";
		})
		.flatMap((id) =>
			(ledger.tasks[id]?.steps ?? [])
				.filter((s) => s.status !== "done" && s.status !== "failed" && s.status !== "blocked" && s.signal)
				.map((s) => ({ taskId: id, step: s })),
		);

/**
 * The strict on-plan test — identical to what trackDivergence applies before
 * recording an episode. True means the call plausibly serves an open signaled
 * step, a command acceptance, or a verify step's fixup loop.
 */
export function callServesPlan(ledger: Ledger, runId: string, call: ToolCall, observedWrites: readonly string[] = []): boolean {
	const open = openSignaledSteps(ledger, runId);
	const shellCommand = String(((call.input ?? {}) as { command?: unknown }).command ?? "");
	const planTasks = tasksOfRun(ledger, runId).filter((id) => {
		const t = ledger.tasks[id];
		return !!t && t.origin !== "divergence" && t.status !== "stale";
	});
	const verificationServesPlan = (call.name === "run_command" || call.name === "start_process") && isVerificationCommand(shellCommand) && planTasks.some((id) => {
		const task = ledger.tasks[id];
		return task?.acceptance.kind === "command" || (task?.steps ?? []).some((step) => step.signal?.tool === "run_command");
	});
	return (
		open.some((o) => plausibleSignalHits(o.step.signal!, o.step.text, call)) ||
		// Files the call was observed to write serve the plan like a write tool on them would.
		observedWrites.some((path) => open.some((o) => plausibleSignalHits(o.step.signal!, o.step.text, { name: "write_file", input: { path } }))) ||
		verificationServesPlan ||
		(DIVERGENCE_WRITE_TOOLS.has(call.name) && call.name !== "run_command" && call.name !== "start_process" && open.some((o) => o.step.signal!.tool === "run_command"))
	);
}

/**
 * Loose artifact/path overlap for reconciliation notes (PLAN-024 6.5a). An
 * off-plan call that strict matching rejected may still BE an open step's work
 * — the planner's signal just didn't predict this exact invocation. Matches on
 * the touched path vs the signal's path, the step text naming the touched
 * file's basename, or an exact tool match when the signal carries no path.
 * Advisory only — never feeds back into classification.
 */
export function softSignalMatch(step: { text: string; signal?: { tool: string; path?: string } }, call: ToolCall): boolean {
	const signal = step.signal;
	if (!signal) return false;
	const path = callPath(call);
	if (path && signal.path && pathMatches(path, signal.path)) return true;
	// A mutating shell command naming the signal's artifact is the same work
	// seen through a different tool.
	if (!path && (call.name === "run_command" || call.name === "start_process") && signal.path) {
		const command = String(((call.input ?? {}) as { command?: unknown }).command ?? "");
		const base = signal.path.split("/").pop() ?? signal.path;
		if (base && command.includes(base)) return true;
	}
	if (path && !signal.path) {
		const base = path.split("/").pop() ?? path;
		if (base.length >= 5 && step.text.toLowerCase().includes(base.toLowerCase())) return true;
	}
	if (!signal.path && !path && signal.tool === call.name) return true;
	return false;
}

/** Divergence episodes recorded for this run — optionally scoped to one plan
 *  epoch (the planId active when each episode opened; plan-less episodes count
 *  toward every epoch, matching pre-planId logs). */
export function divergenceCount(ledger: Ledger, runId: string, planId?: string): number {
	return tasksOfRun(ledger, runId).filter((id) => {
		const t = ledger.tasks[id];
		if (!t || t.origin !== "divergence") return false;
		if (planId === undefined) return true;
		return t.planId === undefined || t.planId === planId;
	}).length;
}

/** First open signaled step the call soft-matches, for reconciliation notes. */
export function softMatchStep(ledger: Ledger, runId: string, call: ToolCall): OpenSignaledStep | undefined {
	return openSignaledSteps(ledger, runId).find((o) => softSignalMatch(o.step, call));
}

/** True when the call is divergence-prone: a write/run tool that isn't a read
 *  and isn't board bookkeeping — the same gate trackDivergence applies first. */
export const isDivergenceCandidate = (call: ToolCall): boolean => {
	if (TASK_TOOL_SET.has(call.name) || call.name === "log_slice" || callIsReadOnly(call.name, call.input) || !DIVERGENCE_WRITE_TOOLS.has(call.name)) return false;
	// Shell reconnaissance is investigation, not work — the shell equivalent of
	// read_file, which never diverges. The strict read-only test rejects command
	// substitution, but `CP=$(find …) && javap -cp $CP …` is how a model inspects
	// the real classpath API (measured: both divergence episodes of run 03-55
	// were exactly this — the correct investigation move counted as off-plan).
	if ((call.name === "run_command" || call.name === "start_process") && isLikelyReconnaissanceCommand(String(((call.input ?? {}) as { command?: unknown }).command ?? ""))) return false;
	return true;
};
