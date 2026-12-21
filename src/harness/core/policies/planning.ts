/**
 * Planning policy (vscode-free). One model call at run start proposes the board.
 * The kernel still remaps ids, validates dependencies/signals/read-only
 * constraints, and emits the ledger events — a policy returns a normalized
 * proposal only.
 */

import type { ModelPort, ModelRequest, ModelResponse, Task, Usage } from "../contracts";
import type { RunIntent } from "../../planning/taskIntent";

export interface PlanResult {
	tasks: Task[];
	/** Planner-classified deliverable intent. Absent means the kernel falls back to lexical inference from the user ask. */
	intent?: RunIntent;
	/** Ids of prior-run tasks this run adopts and continues. */
	continueIds: string[];
	/** Saved-plan slug the planner says already answers the task. */
	reusePlan?: string;
	/** The planner call failed or returned no usable plan — the board is a
	 * placeholder the model should replace with its real plan. */
	fallback?: boolean;
	/** Planner items that were dropped as unusable, one line each. */
	dropped?: string[];
	/** Why the planner fell back (the thrown error, or a reply that did not parse) — kept for the log. */
	error?: string;
	usage?: Usage;
}

export interface PlanningPolicy {
	plan(
		model: ModelPort,
		taskText: string,
		opts: { writable: boolean; planMode?: boolean; board?: string; plans?: string[]; history?: string; signal?: AbortSignal; onRequest?: (request: Pick<ModelRequest, "system" | "messages">) => Promise<void>; onResponse?: (response: ModelResponse) => Promise<void> },
	): Promise<PlanResult>;
}
