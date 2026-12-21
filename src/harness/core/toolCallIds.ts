import type { ModelResponse, ToolCall } from "./contracts";

/** Normal calls are untouched. Assign ambiguous calls an id before persisting
 * the turn, so execution, recovery and evidence all see the same identity. */
export function identifyCalls(response: ModelResponse, outcomes: Readonly<Record<string, boolean>>, seq: number): ModelResponse {
	const calls = response.toolCalls;
	const reserved = new Set(calls.map((c) => c.callId));
	const seen = new Set<string>();
	let suffix = 0;
	const toolCalls = calls.map((call): ToolCall => {
		const id = call.callId;
		const kind = !id?.trim() ? "missing" : seen.has(id) ? "duplicate" : Object.hasOwn(outcomes, id) ? "reused" : undefined;
		seen.add(id);
		if (!kind) return call;
		let local: string;
		do local = `kx_${seq}_${suffix++}`; while (reserved.has(local) || Object.hasOwn(outcomes, local));
		return { ...call, callId: local, idObservation: { kind, providerId: id?.trim() ? id : null } };
	});
	if (!toolCalls.some((c) => c.idObservation)) return response;
	// The raw exchange stays in model.wire. Only the replay copy is rewritten;
	// take repeated provider ids in occurrence order, not by last-map-entry.
	const queues = new Map<string, ToolCall[]>();
	for (let i = 0; i < calls.length; i++) {
		const id = calls[i]!.callId?.trim() ? calls[i]!.callId : "";
		const q = queues.get(id) ?? [];
		q.push(toolCalls[i]!);
		queues.set(id, q);
	}
	const pi = response.providerItems;
	const items = pi?.items.map((raw) => {
		const item = raw as Record<string, unknown> | null;
		if (item?.type !== "function_call") return raw;
		const id = typeof item.call_id === "string" && item.call_id.trim() ? item.call_id : "";
		const c = queues.get(id)?.shift();
		if (!c?.idObservation) return raw;
		// A stored provider item id denotes the original, unmodified call.
		return { type: "function_call", call_id: c.callId, name: c.name, arguments: item.arguments };
	});
	return { ...response, toolCalls, ...(pi && items ? { providerItems: { ...pi, items } } : {}) };
}
