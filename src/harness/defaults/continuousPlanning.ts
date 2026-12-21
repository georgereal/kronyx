/**
 * Continuous (self-managed board) planning policy (PLAN-025, vscode-free).
 *
 * The default planner (`defaults/planning.ts`) runs a blind model call at run
 * start to decompose the task into a harness-owned investigation sketch —
 * compensation for models that won't reliably explore before committing to an
 * implementation. Capable models (measured: Claude-class) don't need that
 * scaffold and are actively hurt by a blind sketch the planner invents before
 * any evidence exists (PLAN-025 traced a solar-mini run where the blind
 * sketch's implementation tasks closed on writes before any informed replan
 * ever happened).
 *
 * This policy makes no model call at all: it seeds one bootstrap task — the
 * user's ask, verbatim — with a single step instructing the model to explore
 * first, then own its own plan via task_replace/task_step_add/task_step_update
 * as understanding evolves (the same tools the scaffolded planner's board
 * already exposes; here the model is trusted to drive them from the start).
 * `task_replace` naturally retires this bootstrap task the moment the model
 * lays out its real plan, the same way a second task_replace retires an
 * earlier one today.
 */

import type { PlanningPolicy, PlanResult } from "../core/policies/planning";

const BOOTSTRAP_STEP_TEXT =
	"There is no predefined plan — you own the board. Explore the workspace as needed, then lay out your own plan with task_replace (or add steps to this task with task_step_add) before you start changing things. Keep the board current as you learn more: update it with task_step_update/task_replace rather than working around it. Mark steps done only once real evidence (a successful read/write/command) proves them.";

export const continuousPlanningPolicy: PlanningPolicy = {
	plan: async (_model, taskText, _opts): Promise<PlanResult> => ({
		tasks: [
			{
				id: "t1",
				title: taskText.replace(/\s+/g, " ").trim().slice(0, 80) || "Task",
				acceptance: { kind: "none" },
				dependsOn: [],
				status: "pending",
				steps: [{ id: "s1", text: BOOTSTRAP_STEP_TEXT, status: "pending", callIds: [] }],
				evidence: [],
			},
		],
		continueIds: [],
	}),
};
