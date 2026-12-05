/**
 * Shared budget math (vscode-free): the single home of window→budget
 * conversion, pressure classification, and output-reserve accounting. Both the
 * harness projection enforcement and the observability manifests derive their
 * numbers from here, so enforcement and reporting can never drift apart.
 */

import { DEFAULT_OUTPUT_RESERVE } from "../contracts/model";

/** Provider/API overhead + tokenizer drift margin factored into budget allocation. */
export const SAFETY_MARGIN_SHARE = 0.03;
export const SAFETY_MARGIN_MIN_TOKENS = 1024;
/** Conservative window assumption when the model catalog does not know the window — overestimating would overflow small models. */
export const FALLBACK_WINDOW_TOKENS = 32_000;
/** Pressure share of the usable input budget: pre-compaction starts here, hard enforcement at 100%. */
export const PRESSURE_SHARE = 0.7;

export interface ProjectionBudget {
	/** Hard cap on total input (system + tool schemas + messages), in real tokens. */
	inputTokens: number;
	/** Reserved output capacity, surfaced for manifest honesty. */
	outputReserveTokens: number;
}

/** Input budget math shared by behavior resolution and tests: window minus output reserve minus provider/tokenizer margin. */
/** The window every budget number is derived from: the catalog's, or the conservative fallback when unknown. */
export const effectiveWindow = (contextWindowTokens?: number): number => Math.max(1, contextWindowTokens ?? FALLBACK_WINDOW_TOKENS);

/** The output cap sent to the provider. Clamped against the same effective window the input budget uses, so an unknown window can never leave the reserve equal to the real limit (PLAN-022 production 400s: 40960 requested out of a 40960 window). */
export function clampOutputTokens(maxTokens: number | undefined, contextWindowTokens?: number): number | undefined {
	if (!maxTokens) return maxTokens;
	return Math.min(maxTokens, Math.floor(effectiveWindow(contextWindowTokens) / 4));
}

export function inputBudgetForWindow(contextWindowTokens: number | undefined, outputReserveTokens?: number): ProjectionBudget {
	const window = effectiveWindow(contextWindowTokens);
	// The reserve is clamped to a quarter of the window: an unclamped reserve equal
	// to the window (a user setting maxTokens to the model's full context) zeroes
	// the input budget, which silently defeats the entire reduction ladder — every
	// request then 400s at the provider with no local explanation.
	const reserve = Math.max(1, Math.min(outputReserveTokens ?? DEFAULT_OUTPUT_RESERVE, Math.floor(window / 4)));
	const margin = Math.max(SAFETY_MARGIN_MIN_TOKENS, Math.floor(window * SAFETY_MARGIN_SHARE));
	return { inputTokens: Math.max(1, window - reserve - margin), outputReserveTokens: reserve };
}

export const DEFAULT_PROJECTION_BUDGET: ProjectionBudget = inputBudgetForWindow(undefined);

export function pressureLevel(usedInputTokens: number, usableInputBudget: number): "none" | "warm" | "pressure" | "critical" {
	if (usableInputBudget <= 0) return "critical";
	const ratio = usedInputTokens / usableInputBudget;
	if (ratio >= 0.95) return "critical";
	if (ratio >= PRESSURE_SHARE) return "pressure";
	if (ratio >= 0.6) return "warm";
	return "none";
}
