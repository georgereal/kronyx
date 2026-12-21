/**
 * Replans-need-new-evidence steering rules (vscode-free, tight-mode profiles:
 * solarSteering + tightSteering). Measured failure: solar read the rendered
 * board — every task from every superseded plan — as "full of stale claims
 * that aren't true", and answered each confused look with another
 * task_replace, each minting three more tasks: a self-feeding replan loop.
 * A second replace with zero intervening work changes nothing; this rule
 * denies it until a write or a verification run has produced new evidence
 * (a failing build counts — it's new information about the workspace).
 * The run's first task_replace (reconnaissance sketch → real plan) is always
 * allowed.
 */

import type { ToolCall } from "../core/contracts";
import type { HookRule } from "../core/contracts/ports";
import type { RegisteredRule, SteerContext } from "./steering";
import { failureSpecFrom } from "./steering";
import { WRITE_ISH, openTasks } from "../core/taskLedger";
import { isVerificationCommand, verificationExitCanBeMasked } from "../tools/verification";

const SHELL_TOOLS = new Set(["run_command", "start_process"]);

const shellCommandOf = (call: ToolCall): string => String(((call.input ?? {}) as { command?: unknown }).command ?? "");
const harnessRefusal = (output: string | undefined): boolean => /^(Refused by|Blocked:)/.test(output ?? "");

export function replanEvidenceRules(): RegisteredRule[] {
	let replaced = false;
	let workSince = false;
	let lastError = "";

	const state: HookRule<SteerContext["afterTool"]> = {
		id: "replan.needs-evidence.state",
		point: "afterTool",
		order: 8,
		decide: ({ call, ok, output }) => {
			if (call.name === "task_replace" && ok) {
				replaced = true;
				workSince = false;
				return { kind: "allow" };
			}
			if (ok && WRITE_ISH.has(call.name)) workSince = true;
			if (SHELL_TOOLS.has(call.name)) {
				const command = shellCommandOf(call);
				if (isVerificationCommand(command) && !verificationExitCanBeMasked(command, output) && !harnessRefusal(output)) {
					workSince = true;
					if (!ok) lastError = failureSpecFrom(output).split(" | ")[0] ?? "";
				}
			}
			return { kind: "allow" };
		},
	};

	const needsEvidence: HookRule<SteerContext["beforeTool"]> = {
		id: "replan.needs-evidence",
		point: "beforeTool",
		order: 96,
		decide: ({ call, ledger }) => {
			if (call.name !== "task_replace" || !replaced || workSince) return { kind: "allow" };
			const openId = openTasks(ledger).find((id) => ledger.tasks[id]?.origin !== "divergence");
			const next = openId
				? (() => {
						const task = ledger.tasks[openId]!;
						const step = task.steps.find((s) => s.status !== "done" && s.status !== "failed" && s.status !== "blocked");
						return step ? { taskId: openId, stepId: step.id, text: step.text.slice(0, 80) } : undefined;
					})()
				: undefined;
			return {
				kind: "deny",
				reason: `No work has happened since your last plan replacement — replacing the plan again changes nothing. The current plan is the board as shown. Do its next open step now${next ? `: ${next.taskId}/${next.stepId} "${next.text}"` : ""}.${lastError ? ` The last build failed with: ${lastError}` : ""}`,
			};
		},
	};

	return [
		{ point: "afterTool", rule: state as HookRule<unknown> },
		{ point: "beforeTool", rule: needsEvidence as HookRule<unknown> },
	];
}
