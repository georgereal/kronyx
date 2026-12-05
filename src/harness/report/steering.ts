/**
 * Steering firing contract (PLAN-022 follow-up). The harness steers in two
 * ways: it refuses a stop, and it flags a call as a loop. Each has a contract
 * the event log can prove: a refused stop always gives the model another turn,
 * refusals stay within budget, a repeat flag only ever lands on a call that
 * really repeated, and steering stays sparse. Harness-owned, hard-failing.
 */

import type { SessionEvent } from "../core/contracts";
import { callFingerprint } from "../core/canonical";
import { classifyCallShape } from "../core/projections";
import { readTargetOf } from "../defaults/loopControl";
import { harnessGate, type Gate } from "./gates";

/** Refusals per run segment — the kernel's DEFAULT_LIMITS.maxRefusals. */
const MAX_REFUSALS = 3;
/** Steering notes per model turn, plus a fixed allowance for planning and run-start notes. */
const NOTES_PER_TURN = 3;
const NOTES_ALLOWANCE = 5;

/**
 * `history` is the session's earlier events (prior steps, or the crashed run a
 * continuation resumed from): the kernel's loop history spans them, so a repeat
 * flag in this step may rest on precedent from before the slice.
 */
export function steeringGates(events: readonly SessionEvent[], history: readonly SessionEvent[] = []): Gate[] {
	return [
		refusalGivesTurn(events),
		refusalBudget(events),
		repeatFlagsAreReal(events, history),
		steeringDensity(events),
	];
}

/**
 * After a refused stop the model gets another turn: the harness must issue the
 * next request. A provider rejecting that request is the provider's failure,
 * not a silent stop — only a refusal that ends the run without a request is one.
 */
function refusalGivesTurn(events: readonly SessionEvent[]): Gate {
	let violations = 0;
	events.forEach((e, i) => {
		if (e.type !== "stop.refused") return;
		for (let j = i + 1; j < events.length; j++) {
			const next = events[j]!;
			if (next.type === "model.request" || next.type === "model.response") return;
			if (next.type === "run.status") {
				if (next.status !== "running") violations++;
				return;
			}
		}
	});
	return harnessGate("every stop refusal gives the model another turn", violations === 0, violations ? `${violations} refusal(s) ended the run` : undefined);
}

function refusalBudget(events: readonly SessionEvent[]): Gate {
	let segment = 0;
	let worst = 0;
	for (const e of events) {
		if (e.type === "run.status" && e.status === "running") segment = 0;
		if (e.type === "stop.refused") worst = Math.max(worst, ++segment);
	}
	return harnessGate(`stop refusals stay within the budget (${MAX_REFUSALS})`, worst <= MAX_REFUSALS, worst ? `worst segment ${worst}` : undefined);
}

/**
 * A repeat flag needs a real precedent: an identical earlier call, or — for
 * the file-reread detector — repeated reads of the same target. Precedent must
 * postdate the last edit to that file: a read after an edit sees new content,
 * so the earlier reads are not evidence of a repeat (ThreadEstimator run:
 * an ExcelReader.java edit followed by a flagged re-read). The flagged call is
 * the tool.requested the kernel logs right after its verdict; judging from that
 * call (not the stored fingerprint) keeps the check valid across format changes.
 */
function repeatFlagsAreReal(events: readonly SessionEvent[], history: readonly SessionEvent[]): Gate {
	const calls: { fp: string; target?: string; at: number }[] = [];
	const lastEdit = new Map<string, number>();
	let at = 0;
	const record = (name: string, input: unknown) => {
		const fp = callFingerprint(name, input);
		if (classifyCallShape(name, input) === "write") {
			const path = (input as { path?: unknown } | undefined)?.path;
			if (typeof path === "string") lastEdit.set(path, at);
		}
		calls.push({ fp, target: readTargetOf(fp), at });
		at++;
	};
	for (const e of history) if (e.type === "tool.requested") record(e.name, e.input);
	let flagged = 0;
	let unsupported = 0;
	events.forEach((e, i) => {
		if (e.type === "tool.requested") return record(e.name, e.input);
		if (e.type !== "loop.verdict" || e.level === "none" || e.reason !== "repeat") return;
		const flagCall = events.slice(i + 1).find((x): x is Extract<SessionEvent, { type: "tool.requested" }> => x.type === "tool.requested");
		if (!flagCall) return;
		flagged++;
		const fp = callFingerprint(flagCall.name, flagCall.input);
		const target = readTargetOf(fp);
		const cut = target !== undefined ? lastEdit.get(target) ?? -1 : -1;
		const identical = calls.some((c) => c.fp === fp && c.at > cut);
		const rereads = target !== undefined ? calls.filter((c) => c.target === target && c.at > cut).length : 0;
		if (!identical && rereads < 2) unsupported++;
	});
	return harnessGate("repeat flags only on real repeats", unsupported === 0, unsupported ? `${unsupported} of ${flagged} flag(s) had no precedent` : `${flagged} checked`);
}

function steeringDensity(events: readonly SessionEvent[]): Gate {
	const notes = events.filter((e) => e.type === "steer.note").length;
	const turns = events.filter((e) => e.type === "model.response").length;
	const bound = NOTES_PER_TURN * turns + NOTES_ALLOWANCE;
	return harnessGate(`steering density within ${NOTES_PER_TURN} notes per turn`, notes <= bound, `${notes} notes over ${turns} turn(s), bound ${bound}`);
}

/** Read-family results neither count as misses nor break a miss streak (kernel: READ_NEUTRAL_FOR_STREAK). */
const READ_NEUTRAL = /^(read_file|read_files|open_file|log_slice|recall_context)$/;

/**
 * The longest negative-evidence streak the kernel would have counted: consecutive
 * empty results, with reads neutral, refusals ignored, and any positive or error
 * result breaking it. Mirrors negativeEvidenceCheck in the kernel.
 */
export function longestNegativeStreak(events: readonly SessionEvent[]): number {
	let run = 0;
	let best = 0;
	for (const e of events) {
		if (e.type !== "tool.finished") continue;
		if (/^(Refused by|Blocked:)/.test(e.output ?? "")) continue;
		if (READ_NEUTRAL.test(e.name ?? "")) continue;
		const o = e.envelope?.outcome;
		if (o === "negative") best = Math.max(best, ++run);
		else if (o === "positive" || o === "error") run = 0;
	}
	return best;
}

