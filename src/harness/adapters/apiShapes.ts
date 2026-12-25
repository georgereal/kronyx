/**
 * API-shape capability matrix (vscode-free). One table answers "which wire
 * shapes can this provider serve, under what constraints" — replacing the
 * hardcoded protocol detection. Strict by design: an explicit pick the matrix
 * does not support is a hard failure naming what IS supported, never a silent
 * fallback. "Auto" is deterministic resolution to the best supported shape.
 *
 * Constraints are the home of provider-specific overrides: OpenRouter's
 * Responses API is stateless-only (store:true 400s), reasoning opt-ins differ
 * per provider and shape — both live here, keyed on (provider, shape), not on
 * model-id heuristics scattered through the wire layer.
 */

import { hostOf } from "./openai/types";

export type ApiShape = "cline" | "responses" | "conversations" | "chat";

export interface ShapeConstraints {
	/** The endpoint keeps nothing: store must be false and no id chaining (OpenRouter Responses rejects both with 400). */
	stateless?: boolean;
	/** Provider-specific request-body extras for this shape (reasoning opt-ins etc.), keyed off the model id. */
	extras?: (modelId: string) => Record<string, unknown>;
	/** Models whose tool schemas go out in strict form on this shape: the provider constrains generation to the
	 *  schema, so a call's arguments always parse and carry the declared fields. */
	strictTools?: (modelId: string) => boolean;
}

export type ShapeTable = Partial<Record<ApiShape, ShapeConstraints>>;

/** Qwen3 hybrid-thinking variants (the -instruct line is non-thinking): the chat-completions opt-in is enable_thinking. */
const qwenChatExtras = (modelId: string): Record<string, unknown> => {
	const m = modelId.toLowerCase();
	return /qwen-?3/.test(m) && !m.includes("instruct") ? { enable_thinking: true } : {};
};

/** OpenAI reasoning families stream summary text only when asked — and, empirically
 * (probed against the Vercel AI gateway, gpt-5-nano), only when the request also
 * includes the encrypted reasoning payload: reasoning.summary auto alone returns
 * empty summaries; adding include: ["reasoning.encrypted_content"] makes the
 * gateway emit readable summary text. The blob itself stays undecryptable. */
const openaiResponsesExtras = (modelId: string): Record<string, unknown> => {
	const m = modelId.toLowerCase();
	return /\b(o1|o3|o4)(-|\b)/.test(m) || m.includes("gpt-5")
		? { reasoning: { summary: "auto" }, include: ["reasoning.encrypted_content"] }
		: {};
};

/** OpenRouter normalizes the OpenAI-convention reasoning param upstream; effort enables reasoning for reasoning-capable models. */
const openrouterResponsesExtras = (modelId: string): Record<string, unknown> => {
	// solar-mini is reasoning-channel-capable, and the blanket effort opt-in is the
	// opposite of harmless for it (measured eval shape, Dec-5): effort medium inflates
	// hidden reasoning to 10-33k chars per turn, and pure-reasoning responses die at
	// the reasoning budget — 8192 tokens consumed with zero visible text or tool call.
	// The same model with no reasoning param generates 13k+ tokens of visible output
	// fine. Omitting the param lets the provider default decide instead of forcing
	// the starvation shape.
	if (/solar-mini/i.test(modelId)) return {};
	return { reasoning: { effort: "medium" } };
};

/** Non-OpenAI reasoning families the gateway-style providers normalize the same
 *  effort param for — qwen3 thinking, deepseek reasoners, gemini thinking. The
 *  opt-in is harmless for models without a reasoning channel (ignored upstream,
 *  as openrouter's blanket application proves in production), so the regex errs
 *  wide rather than missing a family whose thoughts the user should see. */
const REASONING_CAPABLE = /(qwen-?3(?!.*instruct)|deepseek.*(r1|reasoner)|gemini.*(think|2\.5|3\.)|kimi.*think|magistral|minimax.*m2)/i;

/** Vercel/gateway responses extras: the OpenAI-family summary+include probe plus
 *  the effort opt-in for the other reasoning families — without it, qwen-3 runs
 *  never engage thinking and the narration lands in plain text with the thoughts
 *  channel starved (observed in production on qwen-3-30b). */
const vercelResponsesExtras = (modelId: string): Record<string, unknown> => {
	const openai = openaiResponsesExtras(modelId);
	if (Object.keys(openai).length) return openai;
	return REASONING_CAPABLE.test(modelId) ? { reasoning: { effort: "medium" } } : {};
};

/** OpenRouter routes these to endpoints that list structured outputs (nemotron-3.5-lightning: Fireworks, DeepInfra,
 *  CoreWeave, Darkbloom). Opt-in per model family: a provider without schema-constrained decoding may refuse the
 *  request, so a family is added only after a run against it. */
/*  Off for every family since 2026-12-24. The nemotron edit calls on record show a string ending at a bare `"` only under
 *  constrained decoding: with the `call_` upstream, 0 of 251 calls were cut without strict, and 3 of 10 were cut with it
 *  (adv-v10-plan-r18). The family test stays so a measured family can be re-enabled here. */
const STRICT_FAMILIES = undefined as RegExp | undefined;
const openrouterStrictTools = (modelId: string): boolean => !!STRICT_FAMILIES && STRICT_FAMILIES.test(modelId) && !/:free\b/i.test(modelId);

const CHAT_AND_CLINE: ShapeTable = { chat: { extras: qwenChatExtras }, cline: {} };

/**
 * The matrix. Provider ids come from the settings presets; unknown/custom
 * endpoints get chat+cline only — a Responses-capable custom endpoint is what
 * the per-profile apiShape override is for.
 */
export function providerShapes(providerId: string, baseUrl = ""): ShapeTable {
	switch (providerId) {
		case "openai": {
			const direct = hostOf(baseUrl) === "api.openai.com";
			return {
				cline: {},
				chat: { extras: qwenChatExtras },
				responses: { extras: openaiResponsesExtras },
				...(direct ? { conversations: {} } : {}),
			};
		}
		case "vercel-ai-gateway":
			return { cline: {}, chat: { extras: qwenChatExtras }, responses: { extras: vercelResponsesExtras } };
		case "openrouter":
			return { cline: {}, chat: { extras: qwenChatExtras, strictTools: openrouterStrictTools }, responses: { stateless: true, extras: openrouterResponsesExtras, strictTools: openrouterStrictTools } };
		case "anthropic":
			return { cline: {} };
		case "azure":
			return { cline: {}, chat: {}, responses: { stateless: true } };
		default:
			return CHAT_AND_CLINE;
	}
}

export type ShapeResolution = { ok: true; shape: ApiShape; constraints: ShapeConstraints } | { ok: false; message: string };

const supportedList = (table: ShapeTable): string => (Object.keys(table) as ApiShape[]).join(", ");

/**
 * Resolve the wire shape for a run. "auto" is deterministic: conversations on
 * direct OpenAI, then responses, then chat — cline only when it is the sole
 * shape (Anthropic) or explicitly picked. An explicit pick the provider can't
 * serve is a hard failure naming the supported shapes — never a fallback.
 */
export function resolveShape(providerId: string, baseUrl: string, preference: ApiShape | "auto"): ShapeResolution {
	const table = providerShapes(providerId, baseUrl);
	if (preference !== "auto") {
		const constraints = table[preference];
		if (!constraints) {
			return {
				ok: false,
				message: `${providerId} does not serve the ${preference} API — supported: ${supportedList(table)}. Pick one of those or leave it on auto.`,
			};
		}
		return { ok: true, shape: preference, constraints };
	}
	for (const shape of ["conversations", "responses", "chat"] as const) {
		const constraints = table[shape];
		if (constraints) return { ok: true, shape, constraints };
	}
	if (table.cline) return { ok: true, shape: "cline", constraints: table.cline };
	return { ok: false, message: `${providerId} has no usable API shape.` };
}
