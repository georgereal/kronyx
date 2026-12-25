/**
 * Context policy adapter (vscode-free). The mechanical projection/compaction
 * implementation lives in src/context/adapters/harnessProjection.ts so the IDE
 * and cloud harness use one shared context pipeline; this file exposes it
 * through the kernel ContextPolicy seam and owns harness-facing instructions.
 */

import type { ToolSpec } from "../core/contracts";
import type { HarnessState } from "../core/projections";
import type { ContextPolicy } from "../core/policies/context";
import {
	COMPACT_CHUNK,
	COMPACT_HEAD_CHARS,
	COMPACT_OVER_CHARS,
	DEFAULT_PROJECTION_BUDGET,
	DIGEST_HEAD_CHARS,
	DIGEST_OVER_CHARS,
	KEEP_RECENT_MESSAGES,
	KEEP_RECENT_RESULTS,
	KEEP_WHOLE_CHARS,
	RECENT_RESULT_CAP_CHARS,
	buildHarnessContextProjection,
	capResult,
	compactHistory,
	inputBudgetForWindow,
	prefixHash,
	taskBoard,
	type ProjectionBudget,
	type WorkingFilesBudget,
	type ContextScope,
} from "../../context/adapters/harnessProjection";
import { createHarnessContextManager } from "../../context/adapters/harnessContextManager";

export type { ProjectedContext } from "../core/policies/context";
export {
	COMPACT_CHUNK,
	COMPACT_HEAD_CHARS,
	COMPACT_OVER_CHARS,
	DIGEST_HEAD_CHARS,
	DIGEST_OVER_CHARS,
	KEEP_RECENT_MESSAGES,
	KEEP_RECENT_RESULTS,
	KEEP_WHOLE_CHARS,
	RECENT_RESULT_CAP_CHARS,
	capResult,
	compactHistory,
	inputBudgetForWindow,
	prefixHash,
	taskBoard,
};

export const LOG_SLICE = "log_slice";
export const LOG_SLICE_SPEC: ToolSpec = {
	name: LOG_SLICE,
	description: "Return the session log events with seq from..to (inclusive). Use it to recover a tool result that was elided, by its seq.",
	inputSchema: {
		type: "object",
		properties: { from: { type: "integer", minimum: 1 }, to: { type: "integer", minimum: 1 } },
		required: ["from", "to"],
	},
};

export const SYSTEM_INSTRUCTIONS = [
	"You are the coding agent inside the Kronyx harness.",
	"The task board tracks your work silently — never copy board structure, task ids, or step lists into anything the user reads. Answers are authored in the user's language: outcomes and decisions, not process.",
	"Never ask permission for the routine deliverable itself; reserve user questions for genuine forks.",
	"End the final summary with a fenced ```suggestions block holding a JSON array of 2-4 short imperative next steps. Omit it only when nothing meaningful remains.",
	"Tool results open with their answer when the full output is large — outcome first, detail below. Older results compress to their answer line plus a seq pointer. Nothing is ever lost: the full detail of any tool call stays recoverable with log_slice or recall_context whenever you need it — ask for it instead of re-running the tool.",
].join("\n");

export function buildContext(state: HarnessState, tools: readonly ToolSpec[], system = SYSTEM_INSTRUCTIONS, runId?: string, budget?: ProjectionBudget, workingFiles?: WorkingFilesBudget) {
	return buildHarnessContextProjection(state, tools, system, runId, budget, workingFiles);
}

/**
 * Today's behavior as the default ContextPolicy — a factory because the budget
 * scales with the model's context window: compacting at a fixed size throws
 * away most of a large-window model's usable context (and compaction amnesia
 * is a loop generator). resolveBehaviorProfile passes the token-measured
 * budget derived from the model's window and output reserve.
 */
export function makeContextPolicy(budget: ProjectionBudget = DEFAULT_PROJECTION_BUDGET, workingFiles?: WorkingFilesBudget, scope?: ContextScope): ContextPolicy {
	const manager = createHarnessContextManager(budget, workingFiles, scope);
	return {
		build: (state, tools, system, runId) => manager.build(state, tools, system, runId),
		capResult: (message) => manager.capResult(message),
		taskBoard: (state, runId) => manager.taskBoard(state, runId),
		keepRecentMessages: manager.keepRecentMessages,
		budgetTokens: manager.budgetTokens,
		outputReserveTokens: manager.outputReserveTokens,
		manifest: (request) => manager.manifest(request),
	};
}

export const defaultContextPolicy: ContextPolicy = makeContextPolicy();
