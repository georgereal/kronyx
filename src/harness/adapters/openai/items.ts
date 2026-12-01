/**
 * Harness messages → Responses input items (shared by the stateless and
 * conversations slices). A turn from the same provider+model replays its stored
 * output items verbatim — reasoning, message, call and any provider-specific
 * items keep their original ids and order. Call items that expect an output
 * (`function_call`, `custom_tool_call`, …) are dropped when their call_id is not
 * a canonical call in the log, so a call the harness can never answer is never
 * resent. Cross-model/provider turns — or ones with no stored items — are
 * rebuilt from the projection, so compaction and digests still apply.
 */

import { salvageJson } from "../../../agent/jsonSalvage";
import { toResponsesInput } from "../../../agent/openaiWire";
import { groupToolResults, type Message } from "../../core/projections";
import { toAgentMessages } from "./responses/messages";

export function toResponsesItems(messages: readonly Message[], target: { providerId: string; modelId: string }, opts: { serverSideHistory?: boolean } = {}): Record<string, unknown>[] {
	// Grouping is required even on the responses shape: OpenRouter translates to
	// chat-completions upstream for most models, recreating the strict ordering
	// constraint downstream — a harness note interleaved between a multi-call
	// turn's results 400s the whole request there.
	const grouped = groupToolResults(messages, opts);
	const canonicalCalls = new Set(
		grouped.flatMap((m) => (m.kind === "tool" ? [m.callId] : m.kind === "assistant" ? m.toolCalls.map((c) => c.callId) : [])),
	);
	return grouped.flatMap((m) => {
		const pi = m.kind === "assistant" ? m.providerItems : undefined;
		if (pi && pi.providerId === target.providerId && pi.modelId === target.modelId && pi.items.length)
			return pi.items.filter((i): i is Record<string, unknown> => {
				const callId = (i as { call_id?: unknown } | null)?.call_id;
				return typeof callId !== "string" || canonicalCalls.has(callId);
			}).map((i) => sanitizeCallArguments(i));
		return toResponsesInput(toAgentMessages([m]));
	});
}

/**
 * Providers validate replayed function_call arguments as JSON — one malformed
 * generation (trailing garbage, truncation) poisons every later request with a
 * 400. The event log keeps the original string for measurement; the wire only
 * ever carries valid JSON: the canonical salvage when one exists, {} otherwise.
 */
function sanitizeCallArguments(item: Record<string, unknown>): Record<string, unknown> {
	if (item.type !== "function_call" || typeof item.arguments !== "string") return item;
	try {
		JSON.parse(item.arguments);
		return item;
	} catch {
		const salvaged = salvageJson(item.arguments);
		return { ...item, arguments: JSON.stringify(salvaged !== undefined && typeof salvaged === "object" ? salvaged : {}) };
	}
}
