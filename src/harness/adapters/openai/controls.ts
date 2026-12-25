/** Per-turn request controls on the OpenAI-family wires (tool choice, reasoning effort). Shared by the chat and
 *  responses slices; each slice passes its own tool_choice shape. A control a provider has no field for is left
 *  out, never guessed: an unknown body field can 400 the whole request. */

import type { ModelRequest } from "../../core/contracts";
import { hostOf, type OpenAIPortConfig } from "./types";

/** Providers that normalize OpenAI's `reasoning: { effort }` upstream (OpenRouter documents it for every model
 *  with a reasoning channel; models without one ignore it). */
const NORMALIZES_REASONING = new Set(["openrouter", "vercel-ai-gateway"]);

/** The output cap for this turn: the request's own when it is lower than the configured one. */
export const turnCap = (config: OpenAIPortConfig, request: ModelRequest): number | undefined =>
	request.maxOutputTokens && (!config.maxOutputTokens || request.maxOutputTokens < config.maxOutputTokens) ? request.maxOutputTokens : config.maxOutputTokens;

/** Body fields for this turn's controls, merged over the shape's extras. */
export function controlFields(config: OpenAIPortConfig, request: ModelRequest, wire: "chat" | "responses", extras: Record<string, unknown> | undefined): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	const choice = request.toolChoice;
	if (choice && request.tools.length) {
		const named = typeof choice === "object" && request.tools.some((t) => t.name === choice.name) ? choice.name : undefined;
		out.tool_choice = typeof choice === "string" || !named ? "required" : wire === "chat" ? { type: "function", function: { name: named } } : { type: "function", name: named };
	}
	const effort = request.reasoningEffort;
	if (effort) {
		const direct = config.providerId === "openai" && hostOf(config.baseUrl) === "api.openai.com";
		if (NORMALIZES_REASONING.has(config.providerId) || (direct && wire === "responses")) {
			const prior = extras?.reasoning && typeof extras.reasoning === "object" ? (extras.reasoning as Record<string, unknown>) : {};
			out.reasoning = { ...prior, effort };
		} else if (direct && wire === "chat") out.reasoning_effort = effort;
	}
	return out;
}
