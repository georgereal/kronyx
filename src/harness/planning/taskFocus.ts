/** One task at a time: which task the run is on, which requirements it owns, and which wait for a later task. Pure, and
 *  shared by the loop (closing, parking) and the projection (Next, the board), so both name the same work.
 *
 *  Long weak-model runs lost their way in the middle because every failing check was equally "next" (nemotron
 *  adv-v10-plan-r29: four of nine requirements met at T7, then eighteen turns on one input file; r32: a stray `)` held
 *  the first task open while the rest waited; no task closed in any of 21 runs). */

import type { Task } from "../core/contracts";
import { isSettled } from "../tools/requirements";
import { activeTask, RUNS_ONLY, tasksOfRun, type Ledger } from "../core/taskLedger";

export interface FocusRequirements {
	keyed?: boolean;
	items: ReadonlyArray<{ id: string }>;
	status: Readonly<Record<string, { status: "open" | "met" | "unmet" | "unconfirmed" }>>;
}

export interface Focus {
	active: Task;
	/** The requirements the active task has to show. */
	owned: string[];
	/** Requirements not met yet whose task is not the active one: named later, not now. Requirement id to task id. */
	later: Map<string, string>;
	/** The tasks whose results matter now: the active one, closed ones a change may break, and any left open before it. */
	now: Set<string>;
}

/** How often one task may be set aside. After that the run stays on it, and pauses if it still does not move. */
export const MAX_SET_ASIDE = 2;

/** Which task shows each requirement: the last one covering it, since that one completes it. */
export function ownersOf(items: ReadonlyArray<{ id: string }>, tasks: readonly Task[]): Map<string, string> {
	const owners = new Map<string, string>();
	for (const r of items) {
		if (r.id === "done") continue;
		const covering = tasks.filter((t) => t.covers?.includes(r.id));
		const owner = covering.filter((t) => !RUNS_ONLY.test(t.id)).at(-1) ?? covering.at(-1);
		if (owner) owners.set(r.id, owner.id);
	}
	return owners;
}

/** Undefined when the board gives no single task to work on: no keyed requirements, no task that covers one, or nothing open. */
export function focusOf(ledger: Ledger, reqs: FocusRequirements | undefined, runId?: string): Focus | undefined {
	if (!reqs?.keyed) return undefined;
	const ids = runId === undefined ? ledger.order : tasksOfRun(ledger, runId);
	const tasks = ids.map((id) => ledger.tasks[id]).filter((t): t is Task => !!t && t.status !== "stale" && t.origin !== "divergence");
	if (tasks.filter((t) => t.covers?.length && !RUNS_ONLY.test(t.id)).length < 1) return undefined;
	const active = activeTask(ledger, runId);
	if (!active) return undefined;
	const owners = ownersOf(reqs.items, tasks);
	// A task before the active one that is neither closed nor set aside still counts: tests are judged after the program.
	const at = tasks.findIndex((t) => t.id === active.id);
	const now = new Set(tasks.filter((t, i) => t.id === active.id || t.status === "done" || (i < at && !t.parked && t.status !== "blocked")).map((t) => t.id));
	const later = new Map([...owners].filter(([r, t]) => !now.has(t) && !isSettled(reqs.status[r]?.status)));
	return { active, owned: [...owners].filter(([, t]) => t === active.id).map(([r]) => r), later, now };
}

/** Another open task to go on with when the active one is stuck. */
export function otherWork(ledger: Ledger, active: string, runId?: string): Task | undefined {
	const ids = runId === undefined ? ledger.order : tasksOfRun(ledger, runId);
	const open = ids.map((id) => ledger.tasks[id]).filter((t): t is Task => !!t && t.id !== active && t.origin !== "divergence" && !RUNS_ONLY.test(t.id) && (t.status === "pending" || t.status === "in_progress"));
	// Work set aside earlier comes back before the run stops for the user, the task set aside least often first (nemotron
	// adv-focus-r37 paused on its last task with two others waiting, each set aside once). It ends: no task is set aside
	// more than MAX_SET_ASIDE times, and one that has been is not handed the run again.
	const waiting = open.filter((t) => t.parked && (t.parkedTimes ?? 0) < MAX_SET_ASIDE).sort((a, b) => (a.parkedTimes ?? 0) - (b.parkedTimes ?? 0));
	return open.find((t) => !t.parked && t.dependsOn.every((d) => d === active || settledFor(ledger, d))) ?? waiting[0];
}

const settledFor = (ledger: Ledger, id: string): boolean => {
	const t = ledger.tasks[id];
	return !t || t.status === "done" || t.status === "stale" || !!t.parked;
};

/** What moved in the active task. `up` only grows with progress, `down` only shrinks. */
export interface TaskProgress {
	up: Record<string, number>;
	down: Record<string, number>;
}

/** Folds a new measurement into the best so far; `moved` when any count beats it. A number seen for the first time is
 *  the baseline, not progress. */
export function foldProgress(best: TaskProgress, now: TaskProgress): { best: TaskProgress; moved: boolean } {
	let moved = false;
	const up = { ...best.up };
	const down = { ...best.down };
	for (const [k, v] of Object.entries(now.up)) {
		if (up[k] !== undefined && v > up[k]!) moved = true;
		up[k] = Math.max(up[k] ?? v, v);
	}
	for (const [k, v] of Object.entries(now.down)) {
		if (down[k] !== undefined && v < down[k]!) moved = true;
		down[k] = Math.min(down[k] ?? v, v);
	}
	return { best: { up, down }, moved };
}

/** Without progress on one task: builds after edits, or turns (refused edits and re-reads make no build). The research
 *  and whole-block help of the repeat ladder comes at round three, so it has had its chance by then. */
export const STUCK_ROUNDS = 5;
export const STUCK_TURNS = 10;
/** Rounds a stuck task still gets, once, when a broken build has just been mended. */
export const MENDED_ROUNDS = 2;
/** With nothing else to work on, the run pauses well past that rather than spend the rest of its budget. */
export const GIVE_UP_FACTOR = 2;
