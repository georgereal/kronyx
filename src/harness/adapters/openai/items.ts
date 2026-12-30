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

export function toResponsesItems(messages: readonly Message[], target: { providerId: string; modelId: string }, opts: { serverSideHistory?: boolean; preserveActiveChain?: boolean } = {}): Record<string, unknown>[] {
	// Grouping is required even on the responses shape: OpenRouter translates to
	// chat-completions upstream for most models, recreating the strict ordering
	// constraint downstream — a harness note interleaved between a multi-call
	// turn's results 400s the whole request there.
	const grouped = groupToolResults(messages, opts);
	const chainStart = grouped.map((m) => m.kind).lastIndexOf("user");
	// Direct OpenAI needs the reasoning items throughout a manual tool chain.
	// Gateways retain the bounded replay policy measured on Qwen.
	const lastAssistantSeq = Math.max(-1, ...grouped.map((m, i) => (m.kind === "assistant" ? i : -1)));
	return grouped.flatMap((m, mi) => {
		const pi = m.kind === "assistant" ? m.providerItems : undefined;
		if (m.kind === "assistant" && pi && pi.providerId === target.providerId && pi.modelId === target.modelId && pi.items.length) {
			const canonicalCalls = new Set(m.toolCalls.map((c) => c.callId));
			const items = pi.items.filter((i): i is Record<string, unknown> => {
				const callId = (i as { call_id?: unknown } | null)?.call_id;
				if (typeof callId === "string" && !canonicalCalls.has(callId)) return false;
				if ((i as { type?: unknown }).type === "reasoning") {
					const encrypted = typeof (i as { encrypted_content?: unknown }).encrypted_content === "string";
					if (!(opts.preserveActiveChain && mi > chainStart) && (!encrypted || mi !== lastAssistantSeq)) return false;
				}
				return true;
			}).map((i) => sanitizeCallArguments(withHarnessArguments(i, m.toolCalls, !!opts.preserveActiveChain && mi > chainStart)));
			// The projection owns what the model reads of its own past text (narration is reduced to
			// an intent line). A verbatim message item would bypass that — measured (qwen 2m-r2):
			// 30k- and 26k-char monologues replayed on every request through this path. Inside a
			// preserved direct-OpenAI active chain the items stay verbatim.
			const keepVerbatim = opts.preserveActiveChain && mi > chainStart;
			const projected = !keepVerbatim ? withProjectedText(items, m.text) : items;
			items.splice(0, items.length, ...projected);
			// A text-recovered call is canonical in the harness but was never a
			// provider function_call item. Its result needs a matching wire call.
			const present = new Set(items.filter((i) => i.type === "function_call").map((i) => i.call_id));
			for (const c of m.toolCalls) if (!present.has(c.callId))
				items.push({ type: "function_call", call_id: c.callId, name: c.name, arguments: JSON.stringify(c.input ?? {}) });
			return items;
		}
		return toResponsesInput(toAgentMessages([m]));
	});
}

/** Replace the stored assistant `message` items' text with the projected text: the first message
 *  item carries it (id and role kept), later message items are dropped; no text → no message item.
 *  Unchanged when the stored text already equals the projection. */
export function withProjectedText(items: Record<string, unknown>[], text: string): Record<string, unknown>[] {
	const isMessage = (i: Record<string, unknown>) => i.type === "message" && (i.role === undefined || i.role === "assistant");
	const stored = items.filter(isMessage).flatMap((i) => (Array.isArray(i.content) ? i.content : [])).map((c) => (c as { text?: unknown }).text).filter((t): t is string => typeof t === "string").join("");
	if (stored === text) return items;
	const out: Record<string, unknown>[] = [];
	let placed = false;
	for (const item of items) {
		if (!isMessage(item)) {
			out.push(item);
			continue;
		}
		if (placed || !text) continue;
		placed = true;
		out.push({ ...item, content: [{ type: "output_text", text, annotations: [] }] });
	}
	return out;
}

/**
 * Providers validate replayed function_call arguments as JSON — one malformed
 * generation (trailing garbage, truncation) poisons every later request with a
 * 400. The event log keeps the original string for measurement; the wire only
 * ever carries valid JSON: the canonical salvage when one exists, {} otherwise.
 */
/** A call goes out with the projection's arguments when they differ from the stored ones: a cleaned write is the text that
 *  landed, a path is workspace-relative. An old call the projection left out is not here at all. Verbatim items otherwise kept every write's whole
 *  text on the wire however old it was (nemotron adv-v10-plan-r25: the T5 write, 42.7k chars, was still sent at T14).
 *  In a chain that must stay verbatim they go out as stored. */
function withHarnessArguments(item: Record<string, unknown>, calls: readonly { callId: string; name?: string; input: unknown }[], verbatim = false): Record<string, unknown> {
	if (item.type !== "function_call") return item;
	const call = calls.find((c) => c.callId === item.call_id);
	const input = call?.input;
	if (!input || typeof input !== "object") return item;
	if (verbatim || typeof item.arguments !== "string") return item;
	let stored: unknown;
	try {
		stored = JSON.parse(item.arguments);
	} catch {
		return item;
	}
	// Nulls are fields the model left out under a strict schema: dropping them is no change.
	const bare = (v: unknown): string => JSON.stringify(v, (_k, x) => (x === null ? undefined : x));
	// A call run under another tool's name (`inToolForm`) goes out as what was run: its result is that tool's.
	const renamed = call?.name && item.name !== call.name ? { name: call.name } : {};
	return bare(stored) === bare(input) ? { ...item, ...renamed } : { ...item, ...renamed, arguments: JSON.stringify(input) };
}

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
