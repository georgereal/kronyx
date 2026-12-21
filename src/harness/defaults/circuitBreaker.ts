/**
 * Ignored-steering circuit breaker (vscode-free, PLAN-024 6.6). Inkling's
 * measured failure: 3 steering interventions ignored in one run while it kept
 * re-reading — notes alone don't stop a model that has decided to ignore them.
 *
 * The registry wrapper counts notes per rule id. When a rule notes THRESHOLD
 * times without an "escape-category" call in between, the streak is hot:
 *
 *  - "notes" (default): one escalation steer.note naming the ignored rule and
 *    the required category change — visible pressure, no denial.
 *  - "enforce": additionally refuses non-escape calls at beforeTool until the
 *    model changes category — a write-ish call, ask_user, a task tool
 *    (task_replace included), or a verification command.
 *
 * Escape calls reset every counter: the breaker measures *ignored* guidance,
 * and any real category change proves the model re-engaged. Reads and
 * same-category investigation never escape — that is the loop being broken.
 */

import type { HookPoint, ToolCall } from "../core/contracts";
import { LANGUAGE_INTEL_TOOLS } from "../tools/readOnly";
import type { SteerContext, SteerResult } from "./steering";
import { SteeringRegistry } from "./steering";
import { classifyCallShape } from "../core/projections";
import { SHELL_TOOL_NAMES } from "../tools/readOnly";
import { isVerificationCommand, verificationExitCanBeMasked } from "../tools/verification";
import { TASK_TOOL_SET } from "../core/taskLedger";

export type CircuitBreakerMode = "off" | "notes" | "enforce";

/** Notes from one rule before the streak counts as ignored. */
const IGNORE_THRESHOLD = 3;

const shellCommand = (call: ToolCall): string => String(((call.input ?? {}) as { command?: unknown }).command ?? "");

/** A call that proves the model changed category: mutation, a user question,
 *  board surgery, or a real verification run. Reads and plain shell
 *  inspection never escape — continuing to investigate IS the ignored behavior. */
export const isEscapeCall = (call: ToolCall): boolean => {
	if (TASK_TOOL_SET.has(call.name) || call.name === "ask_user") return true;
	if (classifyCallShape(call.name, call.input) === "write") return true;
	if (SHELL_TOOL_NAMES.has(call.name)) {
		const command = shellCommand(call);
		return isVerificationCommand(command) && !verificationExitCanBeMasked(command);
	}
	return false;
};

/** A verification command whose exit status a later part of the shell line can mask. */
const isMaskedVerification = (call: ToolCall): boolean => {
	return SHELL_TOOL_NAMES.has(call.name) && isVerificationCommand(shellCommand(call)) && verificationExitCanBeMasked(shellCommand(call));
};

const callOf = (ctx: unknown): ToolCall | undefined => (ctx as { call?: ToolCall } | undefined)?.call;

export class CircuitBreakerRegistry extends SteeringRegistry {
	private readonly noteCounts = new Map<string, number>();
	private readonly hotRules = new Set<string>();

	constructor(private readonly mode: CircuitBreakerMode = "notes") {
		super();
	}

	override async run<P extends HookPoint>(point: P, ctx: SteerContext[P]): Promise<SteerResult> {
		if (this.mode === "off") return super.run(point, ctx);
		const call = callOf(ctx);
		// An escape-category call clears every streak — engagement resets the budget.
		if (call && isEscapeCall(call)) {
			this.noteCounts.clear();
			this.hotRules.clear();
		}
		const result = await super.run(point, ctx);
		for (const note of result.notes) {
			// The breaker's own escalation note is not a rule note — never count it.
			if (note.rule === "steering.circuit-breaker") continue;
			// A masked verification the harness ran with an advisory note (maskedVerifyExit "notes") is engagement, not an ignored refusal.
			if (note.rule === "implementation.verify-before-reconstruction" && call && isMaskedVerification(call)) continue;
			const count = (this.noteCounts.get(note.rule) ?? 0) + 1;
			this.noteCounts.set(note.rule, count);
			if (count >= IGNORE_THRESHOLD && !this.hotRules.has(note.rule)) {
				this.hotRules.add(note.rule);
				result.notes.push({
					rule: "steering.circuit-breaker",
					text: `Steering rule "${note.rule}" has now intervened ${count} times without a change of approach — the notes are being ignored. Change category now: make a real edit, run the verification, ask_user what is missing, or task_replace the plan. Repeating the same investigation will not converge.`,
				});
			}
		}
		if (this.mode === "enforce" && point === "beforeTool" && call && !isEscapeCall(call) && !LANGUAGE_INTEL_TOOLS.has(call.name) && this.hotRules.size) {
			const rules = [...this.hotRules].join(", ");
			return {
				verdict: {
					kind: "deny",
					rule: "steering.circuit-breaker",
					reason: `Ignored-steering circuit breaker: ${rules} intervened repeatedly with no change of approach. This call continues the same category — refused. Change category: write the next real edit, run verification, ask_user, or task_replace the plan.`,
				},
				notes: result.notes,
			};
		}
		return result;
	}
}
