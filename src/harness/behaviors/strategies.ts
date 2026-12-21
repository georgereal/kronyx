/**
 * Named code strategies (vscode-free). A behavior profile is data (see profileConfig.ts) and may
 * only refer to the implementations registered here by name. Adding a strategy is a code change;
 * choosing one for a model is a config change. Profiles never carry code.
 */

import type { PlanningPolicy } from "../core/policies/planning";
import type { HarnessBehavior } from "../core/behavior";
import { continuousPlanningPolicy } from "../defaults/continuousPlanning";
import { autonomousPlanningPolicy } from "../defaults/autonomousPlanning";
import { continuousSteeringPolicy, fullContinuousSteeringPolicy } from "../defaults/steering";
import { solarSteeringPolicy } from "./solarSteering";
import { tightSteeringPolicy } from "./tightSteering";
import { solarTextToolCalls } from "./solarToolSyntax";

export const PLANNER_STRATEGIES = {
	continuous: continuousPlanningPolicy,
	autonomous: autonomousPlanningPolicy,
} as const satisfies Record<string, PlanningPolicy>;

export const STEERING_STRATEGIES = {
	continuous: continuousSteeringPolicy,
	"full-continuous": fullContinuousSteeringPolicy,
	tight: { rules: tightSteeringPolicy },
	solar: { rules: solarSteeringPolicy },
} as const;

export const TEXT_TOOL_CALL_STRATEGIES = {
	solar: solarTextToolCalls,
} as const;

export type PlannerStrategy = keyof typeof PLANNER_STRATEGIES;
export type SteeringStrategy = keyof typeof STEERING_STRATEGIES;
export type TextToolCallStrategy = keyof typeof TEXT_TOOL_CALL_STRATEGIES;

/** The strategy-backed override fields a profile may set. */
export function strategyOverrides(s: { planner?: PlannerStrategy; steering?: SteeringStrategy; textToolCalls?: TextToolCallStrategy }): Partial<HarnessBehavior> {
	const out: Partial<HarnessBehavior> = {};
	if (s.planner !== undefined) out.planner = PLANNER_STRATEGIES[s.planner];
	if (s.steering !== undefined) out.steering = STEERING_STRATEGIES[s.steering] as HarnessBehavior["steering"];
	if (s.textToolCalls !== undefined) out.textToolCalls = TEXT_TOOL_CALL_STRATEGIES[s.textToolCalls];
	return out;
}

export function isPlannerStrategy(v: unknown): v is PlannerStrategy {
	return typeof v === "string" && Object.prototype.hasOwnProperty.call(PLANNER_STRATEGIES, v);
}
export function isSteeringStrategy(v: unknown): v is SteeringStrategy {
	return typeof v === "string" && Object.prototype.hasOwnProperty.call(STEERING_STRATEGIES, v);
}
export function isTextToolCallStrategy(v: unknown): v is TextToolCallStrategy {
	return typeof v === "string" && Object.prototype.hasOwnProperty.call(TEXT_TOOL_CALL_STRATEGIES, v);
}
