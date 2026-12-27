/**
 * Wire layer for the OpenAI-compatible engine (vscode-free, no SDK dependency).
 *
 * - Message conversion: canonical AgentMessage[] → Responses `input` items or
 *   chat-completions `messages`.
 * - Request bodies for both protocols, plus a fetch helper with bounded retry.
 * - SSE parsing and stream reducers that fold events into one TurnOutcome.
 */

import type { AgentImagePart, AgentMessage, AgentToolCallPart, AgentToolDefinition, AgentToolResultPart } from "@cline/shared";
import { blankRunFilter } from "../harness/adapters/blankRun";
import { providerShapes } from "../harness/adapters/apiShapes";

export type WireProtocol = "responses" | "chat";

/** Whether the provider serves the Responses API or only chat completions — the answer lives in the
 *  API-shape matrix (src/harness/adapters/apiShapes.ts); this wrapper keeps the legacy call sites stable. */
export const protocolFor = (providerId: string, _modelId = ""): WireProtocol => (providerShapes(providerId).responses ? "responses" : "chat");

export const endpointFor = (protocol: WireProtocol, baseUrl: string): string =>
	`${baseUrl.replace(/\/+$/, "")}/${protocol === "responses" ? "responses" : "chat/completions"}`;

export interface TurnUsage {
	inputTokens: number;
	outputTokens: number;
	cachedTokens: number;
	reasoningTokens: number;
}

export interface ToolCallOut {
	callId: string;
	name: string;
	args: string;
}

/** A router's name for the upstream that answered: OpenRouter puts `provider` on chat chunks and response objects. */
function upstreamOf(o: unknown): string | undefined {
	const p = (o as { provider?: unknown } | undefined)?.provider;
	return typeof p === "string" && p.trim() ? p.trim() : undefined;
}

export interface TurnOutcome {
	responseId?: string;
	/** The upstream that served the turn, when a router names it (OpenRouter's `provider`). */
	upstream?: string;
	text: string;
	reasoning: string;
	calls: ToolCallOut[];
	usage: TurnUsage;
	/** Set when the provider stopped early (length limit, incomplete response). */
	incomplete?: string;
	/** The response's full ordered output items (Responses only), for verbatim replay. */
	providerItems?: unknown[];
	/** Terminal response object: the `response.completed` payload for Responses,
	 *  or a reconstructed final completion object for chat-completions. */
	terminalResponse?: Record<string, unknown>;
}

export const zeroUsage = (): TurnUsage => ({ inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 });

const textOf = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value ?? ""));

const imageUrl = (p: AgentImagePart): string => {
	const mime = p.mediaType ?? "image/png";
	const img = p.image;
	if (img instanceof URL) return img.toString();
	if (typeof img === "string") return img.startsWith("data:") || /^https?:/.test(img) ? img : `data:${mime};base64,${img}`;
	const bytes = img instanceof ArrayBuffer ? new Uint8Array(img) : img;
	return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
};

const textParts = (m: AgentMessage): string => m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");

/** Canonical history → Responses API `input` items. Reasoning parts are not replayed. */
export function toResponsesInput(messages: readonly AgentMessage[]): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	for (const m of messages) {
		if (m.role === "tool") {
			for (const p of m.content)
				if (p.type === "tool-result") out.push({ type: "function_call_output", call_id: p.toolCallId, output: textOf((p as AgentToolResultPart).output) });
			continue;
		}
		if (m.role === "assistant") {
			const text = textParts(m);
			if (text) out.push({ role: "assistant", content: [{ type: "output_text", text }] });
			for (const p of m.content)
				if (p.type === "tool-call") {
					const c = p as AgentToolCallPart;
					out.push({ type: "function_call", call_id: c.toolCallId, name: c.toolName, arguments: JSON.stringify(c.input ?? {}) });
				}
			continue;
		}
		const content = m.content.flatMap((p): Record<string, unknown>[] =>
			p.type === "text" ? [{ type: "input_text", text: p.text }] : p.type === "image" ? [{ type: "input_image", image_url: imageUrl(p), detail: "auto" }] : [],
		);
		if (content.length) out.push({ role: "user", content });
	}
	return out;
}

/** Canonical history → chat-completions `messages`, with the system prompt first. */
export function toChatMessages(system: string, messages: readonly AgentMessage[]): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [{ role: "system", content: system }];
	for (const m of messages) {
		if (m.role === "tool") {
			for (const p of m.content)
				if (p.type === "tool-result") out.push({ role: "tool", tool_call_id: p.toolCallId, content: textOf((p as AgentToolResultPart).output) });
			continue;
		}
		if (m.role === "assistant") {
			const calls = m.content.filter((p): p is AgentToolCallPart => p.type === "tool-call");
			out.push({
				role: "assistant",
				content: textParts(m) || null,
				...(calls.length
					? { tool_calls: calls.map((c) => ({ id: c.toolCallId, type: "function", function: { name: c.toolName, arguments: JSON.stringify(c.input ?? {}) } })) }
					: {}),
			});
			continue;
		}
		const images = m.content.filter((p): p is AgentImagePart => p.type === "image");
		if (!images.length) {
			const text = textParts(m);
			if (text) out.push({ role: "user", content: text });
			continue;
		}
		const parts = m.content.flatMap((p): Record<string, unknown>[] =>
			p.type === "text" ? [{ type: "text", text: p.text }] : p.type === "image" ? [{ type: "image_url", image_url: { url: imageUrl(p) } }] : [],
		);
		out.push({ role: "user", content: parts });
	}
	return out;
}

/**
 * Request extras (reasoning opt-ins etc.) come from the provider API-shape
 * matrix — see src/harness/adapters/apiShapes.ts. The wire layer stays dumb:
 * bodies merge whatever extras the caller computed.
 */

type Schema = Record<string, unknown>;
const STRICT_KEEP = new Set(["type", "description", "enum", "const", "properties", "items", "required", "additionalProperties", "anyOf"]);

/** A tool's input schema in the form providers' strict mode accepts: every object closed
 *  (`additionalProperties: false`), every property required, the optional ones nullable, and only keywords
 *  strict mode supports. undefined when the schema cannot be expressed that way (a free-form object, a map, an
 *  untyped value, oneOf/allOf): that tool is then sent non-strict. The harness drops the nulls again before a
 *  call executes (`dropNullArgs`), so an optional field the model leaves out still arrives absent. */
export function strictToolSchema(schema: unknown): Schema | undefined {
	const convert = (s: unknown): Schema | undefined => {
		if (!s || typeof s !== "object" || Array.isArray(s)) return undefined;
		const o = s as Schema;
		if ("oneOf" in o || "allOf" in o || "$ref" in o) return undefined;
		if (Array.isArray(o.anyOf)) {
			const parts = o.anyOf.map(convert);
			if (parts.some((p) => !p)) return undefined;
			return { ...(typeof o.description === "string" ? { description: o.description } : {}), anyOf: parts };
		}
		const out: Schema = {};
		for (const [k, v] of Object.entries(o)) if (STRICT_KEEP.has(k) && k !== "properties" && k !== "items" && k !== "required" && k !== "additionalProperties") out[k] = v;
		const types = Array.isArray(o.type) ? o.type : [o.type];
		if (o.type === undefined && o.enum === undefined && o.const === undefined) return undefined;
		if (types.includes("object")) {
			const props = o.properties;
			if (!props || typeof props !== "object") return undefined;
			if (o.additionalProperties !== undefined && o.additionalProperties !== false) return undefined;
			const required = new Set(Array.isArray(o.required) ? (o.required as string[]) : []);
			const outProps: Schema = {};
			for (const [k, v] of Object.entries(props as Schema)) {
				const c = convert(v);
				if (!c) return undefined;
				outProps[k] = required.has(k) ? c : nullable(c);
			}
			out.properties = outProps;
			out.required = Object.keys(outProps);
			out.additionalProperties = false;
		}
		if (types.includes("array")) {
			const items = convert(o.items);
			if (!items) return undefined;
			out.items = items;
		}
		return out;
	};
	const top = convert(schema);
	return top && (Array.isArray(top.type) ? top.type : [top.type]).includes("object") ? top : undefined;
}

function nullable(s: Schema): Schema {
	if (Array.isArray(s.anyOf)) return { ...s, anyOf: [...s.anyOf, { type: "null" }] };
	if (typeof s.type === "string") return { ...s, type: [s.type, "null"], ...(Array.isArray(s.enum) ? { enum: [...s.enum, null] } : {}) };
	if (Array.isArray(s.type)) return s.type.includes("null") ? s : { ...s, type: [...s.type, "null"], ...(Array.isArray(s.enum) ? { enum: [...s.enum, null] } : {}) };
	return { anyOf: [s, { type: "null" }] };
}

/** What a model writes for "no value" when strict mode makes it fill a field it means to leave out: Python's None,
 *  or a quoted null (an empty string can be meaningful, so it stays) (nemotron adv-v10-plan-r7: `script: "None"` beside real edits, and edit_file ran
 *  `None` as a bash script). */
const NO_VALUE = /^\s*(none|null|nil|undefined)\s*$/i;

/** Removes object keys whose value is null, at every depth: what strict mode sends for an optional field left out.
 *  With the tool's own schema, an optional string field holding a no-value word is left out too; required fields
 *  and fields the schema does not describe keep their text. */
export function dropNullArgs(input: unknown, schema?: Record<string, unknown>): unknown {
	const sub = (key: "items" | string, s: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
		const v = key === "items" ? s?.items : (s?.properties as Record<string, unknown> | undefined)?.[key];
		return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
	};
	if (Array.isArray(input)) return input.map((v) => dropNullArgs(v, sub("items", schema)));
	if (!input || typeof input !== "object") return input;
	const required = new Set(Array.isArray(schema?.required) ? (schema!.required as unknown[]).map(String) : []);
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
		if (v === null) continue;
		const field = sub(k, schema);
		if (field && !required.has(k) && typeof v === "string" && NO_VALUE.test(v) && field.type !== "boolean") continue;
		out[k] = dropNullArgs(v, field);
	}
	return out;
}

/** Tools that stay non-strict even when strict schemas are on. task_replace's `checks` is a choice of three shapes
 *  (run, test, build): strict mode makes the model fill every field of every shape, and it then chose `test` for a
 *  run check and sent the test fields as null (nemotron v10-plan-r3, four rejected plans). */
const NON_STRICT_TOOLS = new Set(["task_replace"]);

/** Alternative forms a strict schema would force the model to fill: strict mode makes every property required, so
 *  edit_file's `script`/`files` (the script form, used instead of `edits`) were sent alongside the edits, and the
 *  script ran as bash (nemotron adv-v10-plan-r13: four failed edits). Under strict schemas they are not offered. */
/** Fields left out of a tool's wire schema, with the description sentences that name them. edit_file's `script`/`files`
 *  form: only nemotron ever used it, and 21 of its 24 script edits failed (BSD sed flags, code pasted into the script).
 *  Under strict schemas it was sent on every call (adv-v10-plan-r13); with strict off it came back as a choice
 *  (adv-v10-plan-r20 T4, T5, T7). Shell edits go through run_command. */
const WIRE_OMIT: Record<string, readonly string[]> = { edit_file: ["script", "files"] };

function withoutProperties(schema: unknown, omit: readonly string[]): unknown {
	const s = schema as { properties?: Record<string, unknown>; required?: string[] } | undefined;
	if (!s?.properties) return schema;
	const properties = Object.fromEntries(Object.entries(s.properties).filter(([k]) => !omit.includes(k)));
	return { ...s, properties, ...(s.required ? { required: s.required.filter((k) => !omit.includes(k)) } : {}) };
}

function wireTool(t: AgentToolDefinition, strict: boolean | undefined): { parameters: unknown; strict: boolean; description: string } {
	if (NON_STRICT_TOOLS.has(t.name)) return { parameters: t.inputSchema, strict: false, description: t.description };
	const omit = WIRE_OMIT[t.name];
	const schema = omit ? withoutProperties(t.inputSchema, omit) : t.inputSchema;
	const converted = strict ? strictToolSchema(schema) : undefined;
	// The description's sentences about an omitted form go with it.
	const description = omit ? t.description.split(/(?<=\.)\s+/).filter((x) => !omit.some((k) => new RegExp(`\\b${k}\\b`).test(x))).join(" ") : t.description;
	return converted ? { parameters: converted, strict: true, description } : { parameters: schema, strict: false, description };
}

export function responsesBody(args: {
	model: string;
	instructions: string;
	input: Record<string, unknown>[];
	tools: readonly AgentToolDefinition[];
	previousResponseId?: string;
	conversationId?: string;
	store?: boolean;
	maxOutputTokens?: number;
	compactThreshold?: number;
	/** Provider/shape-specific extras (reasoning opt-ins) merged into the body top level. */
	extras?: Record<string, unknown>;
	/** Send each tool whose schema converts in strict form (`strictToolSchema`). */
	strictTools?: boolean;
}): Record<string, unknown> {
	const store = args.store ?? true;
	return {
		model: args.model,
		instructions: args.instructions,
		input: args.input,
		...(args.tools.length ? { tools: args.tools.map((t) => ({ type: "function", name: t.name, ...wireTool(t, args.strictTools) })) } : {}),
		parallel_tool_calls: true,
		store,
		stream: true,
		// Without server storage, encrypted reasoning must come back in the response so it can be replayed.
		...(store ? {} : { include: ["reasoning.encrypted_content"] }),
		...(args.previousResponseId ? { previous_response_id: args.previousResponseId } : {}),
		...(args.conversationId ? { conversation: args.conversationId } : {}),
		...(args.maxOutputTokens ? { max_output_tokens: args.maxOutputTokens } : {}),
		...(args.compactThreshold ? { context_management: [{ type: "compaction", compact_threshold: args.compactThreshold }] } : {}),
		...args.extras,
	};
}

export function chatBody(args: {
	model: string;
	messages: Record<string, unknown>[];
	tools: readonly AgentToolDefinition[];
	maxTokens?: number;
	/** Provider/shape-specific extras (reasoning opt-ins) merged into the body top level. */
	extras?: Record<string, unknown>;
	/** Send each tool whose schema converts in strict form (`strictToolSchema`). */
	strictTools?: boolean;
}): Record<string, unknown> {
	return {
		model: args.model,
		messages: args.messages,
		// No tools: no field. Some providers answer an empty list with a 400.
		...(args.tools.length ? { tools: args.tools.map((t) => {
			const w = wireTool(t, args.strictTools);
			return { type: "function", function: { name: t.name, description: w.description, parameters: w.parameters, ...(w.strict ? { strict: true } : {}) } };
		}) } : {}),
		stream: true,
		stream_options: { include_usage: true },
		...(args.maxTokens ? { max_tokens: args.maxTokens } : {}),
		...args.extras,
	};
}

const RETRY_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const t = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => (clearTimeout(t), reject(new Error("Stopped by user"))), { once: true });
	});

/** HTTP failure with the status attached, so callers can tell a missing conversation (404) from other errors. */
const httpError = (status: number, detail: string): Error => Object.assign(new Error(`HTTP ${status}: ${detail}`), { status });

/** The request with its output cap set to `cap` (chat: max_tokens, responses: max_output_tokens). */
const withOutputCap = (body: unknown, cap: number): unknown => {
	const b = body as Record<string, unknown>;
	return "max_output_tokens" in b ? { ...b, max_output_tokens: cap } : { ...b, max_tokens: cap };
};

/** A thrown fetch (undici socket failure) vs an HTTP response: transient
 *  network errors are retried — the request never reached a provider commit,
 *  so re-sending is safe. err.cause.code carries the socket errno on Node 18+. */
export function isNetworkError(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	const msg = err.message.toLowerCase();
	if (/fetch failed|network error|socket hang up|terminated|econnreset|etimedout|eai_again|epipe/.test(msg)) return true;
	const code = (err.cause as { code?: unknown } | undefined)?.code;
	return typeof code === "string" && /^(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/.test(code);
}

/** POST a streaming request; retries rate limits, transient 5xx and dropped
 *  connections before the stream starts, and a per-request budget refusal once
 *  with a cap the provider says it can afford. */
export async function postStream(url: string, apiKey: string, initial: unknown, signal?: AbortSignal, onAcceptedRequest?: (body: unknown) => void): Promise<ReadableStream<Uint8Array>> {
	let body = initial;
	let fitted = false;
	for (let attempt = 0; ; attempt++) {
		let res: Response;
		try {
			res = await fetch(url, {
				method: "POST",
				headers: { "content-type": "application/json", accept: "text/event-stream", authorization: `Bearer ${apiKey}` },
				body: JSON.stringify(body),
				signal,
			});
		} catch (err) {
			if (signal?.aborted || !isNetworkError(err)) throw err;
			const delay = RETRY_DELAYS_MS[attempt];
			if (delay === undefined) throw err;
			await sleep(delay, signal);
			continue;
		}
		if (res.ok && res.body) {
			onAcceptedRequest?.(body);
			return res.body;
		}
		const detail = (await res.text().catch(() => "")).slice(0, 500);
		// In-flight exhaustion (402) clears when the key's in-flight requests settle;
		// honour the provider's Retry-After when it gives one, within the backoff bound.
		const inFlight = res.status === 402 && /in_flight|in-flight/.test(detail);
		// Per-request weight: the provider names what the key can afford for this
		// prompt ("can only afford 10201"). Retry once with an output cap that fits.
		const affordable = res.status === 402 ? Number(/can only afford (\d+)/.exec(detail)?.[1] ?? "") : NaN;
		if (Number.isFinite(affordable) && affordable > 0 && attempt === 0 && !fitted) {
			fitted = true;
			body = withOutputCap(body, Math.max(256, Math.floor(affordable * 0.9)));
			continue;
		}
		const delay = RETRY_DELAYS_MS[attempt];
		if (!(RETRY_STATUS.has(res.status) || inFlight) || delay === undefined) throw httpError(res.status, detail || res.statusText);
		const retryAfter = Number(res.headers.get("retry-after") ?? "");
		await sleep(inFlight && Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 120) * 1000 : delay, signal);
	}
}

/** Creates a server-side conversation (Conversations API); returns its id. */
export async function createConversation(baseUrl: string, apiKey: string): Promise<string> {
	const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/conversations`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
		body: "{}",
	});
	if (!res.ok) throw httpError(res.status, (await res.text().catch(() => "")).slice(0, 500) || res.statusText);
	const id = (await res.json()).id;
	if (typeof id !== "string") throw new Error("conversation create returned no id");
	return id;
}

export interface SseEvent {
	event: string;
	data: string;
}

/** Minimal Server-Sent Events parser over a fetch body. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buf = "";
	let event = "";
	let data: string[] = [];
	for (;;) {
		const { done, value } = await reader.read();
		buf += value ? decoder.decode(value, { stream: true }) : decoder.decode();
		if (done) buf += "\n";
		let idx: number;
		while ((idx = buf.indexOf("\n")) >= 0) {
			const line = buf.slice(0, idx).replace(/\r$/, "");
			buf = buf.slice(idx + 1);
			if (line === "") {
				if (data.length) yield { event, data: data.join("\n") };
				event = "";
				data = [];
			} else if (line.startsWith("event:")) event = line.slice(6).trim();
			else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
		}
		if (done) return;
	}
}

export interface StreamHooks {
	onText: (delta: string) => void;
	onReasoning: (delta: string) => void;
}

const responsesUsage = (u: Record<string, any> | undefined): TurnUsage => ({
	inputTokens: u?.input_tokens ?? 0,
	outputTokens: u?.output_tokens ?? 0,
	cachedTokens: u?.input_tokens_details?.cached_tokens ?? 0,
	reasoningTokens: u?.output_tokens_details?.reasoning_tokens ?? 0,
});

const chatUsage = (u: Record<string, any> | undefined): TurnUsage => ({
	inputTokens: u?.prompt_tokens ?? 0,
	outputTokens: u?.completion_tokens ?? 0,
	cachedTokens: u?.prompt_tokens_details?.cached_tokens ?? 0,
	reasoningTokens: u?.completion_tokens_details?.reasoning_tokens ?? 0,
});

/** Fold Responses API stream events into one turn. Throws on failed/truncated streams. */
export async function reduceResponses(events: AsyncIterable<SseEvent>, hooks: StreamHooks): Promise<TurnOutcome> {
	const out: TurnOutcome = { text: "", reasoning: "", calls: [], usage: zeroUsage() };
	const keepText = blankRunFilter();
	const items: unknown[] = [];
	let finished = false;
	for await (const ev of events) {
		if (ev.data === "[DONE]") continue;
		const j = JSON.parse(ev.data);
		switch (j.type) {
			case "response.created":
				out.responseId = j.response?.id ?? out.responseId;
				out.upstream ??= upstreamOf(j.response) ?? upstreamOf(j);
				break;
			case "response.output_text.delta": {
				const shown = keepText(j.delta);
				out.text += shown;
				if (shown) hooks.onText(shown);
				break;
			}
			case "response.reasoning_summary_text.delta":
			case "response.reasoning_text.delta":
				out.reasoning += j.delta;
				hooks.onReasoning(j.delta);
				break;
			case "response.output_item.done": {
				const item = j.item;
				items.push(item);
				// Providers that don't stream reasoning_text deltas (qwen via gateways, several
				// OpenAI-compatible endpoints) deliver the reasoning as one completed item —
				// surface it as a single delta so the UI still shows Thoughts live, and so the
				// turn's reasoning field is populated for the final render.
				if (item?.type === "reasoning" && !out.reasoning) {
					const content = (item.content ?? []).flatMap((c: any) => (c.type === "reasoning_text" && typeof c.text === "string" ? [c.text] : [])).join("\n");
					const summary = (item.summary ?? []).flatMap((c: any) => (c.type === "summary_text" && typeof c.text === "string" ? [c.text] : [])).join("\n");
					const reasoning = content || summary;
					if (reasoning) {
						out.reasoning = reasoning;
						hooks.onReasoning(reasoning);
					}
				}
				if (item?.type === "function_call") {
					out.calls.push({ callId: typeof item.call_id === "string" ? item.call_id : "", name: item.name, args: item.arguments ?? "" });
				}
				else if (item?.type === "message" && !out.text) {
					const t = (item.content ?? []).flatMap((c: any) => (c.type === "output_text" ? [c.text] : [])).join("");
					if (t) {
						out.text = t;
						hooks.onText(t);
					}
				}
				break;
			}
			case "response.completed":
			case "response.incomplete": {
				const r = j.response ?? {};
				out.responseId = r.id ?? out.responseId;
				out.upstream ??= upstreamOf(r) ?? upstreamOf(j);
				out.terminalResponse = r;
				out.usage = responsesUsage(r.usage);
				out.providerItems = Array.isArray(r.output) && r.output.length ? r.output : items.slice();
				// Completion-time fallback: reasoning that neither streamed as deltas nor arrived
				// as an output_item.done still surfaces — late, but visible.
				if (!out.reasoning) {
					for (const item of out.providerItems ?? []) {
						const it = item as any;
						if (it?.type !== "reasoning") continue;
						const content = (it.content ?? []).flatMap((c: any) => (c.type === "reasoning_text" && typeof c.text === "string" ? [c.text] : [])).join("\n");
						const summary = (it.summary ?? []).flatMap((c: any) => (c.type === "summary_text" && typeof c.text === "string" ? [c.text] : [])).join("\n");
						if (content || summary) {
							out.reasoning = content || summary;
							hooks.onReasoning(out.reasoning);
							break;
						}
					}
				}
				if (j.type === "response.incomplete") out.incomplete = r.incomplete_details?.reason ?? "incomplete";
				finished = true;
				break;
			}
			case "response.failed":
				throw new Error(j.response?.error?.message ?? "Response failed");
			case "error":
				throw new Error(j.message ?? j.error?.message ?? "Stream error");
		}
	}
	if (!finished) throw new Error("Stream ended before the response completed");
	return out;
}

/** Fold chat-completions stream chunks into one turn. Tool-call fragments are merged by index. */
export async function reduceChat(events: AsyncIterable<SseEvent>, hooks: StreamHooks): Promise<TurnOutcome> {
	const out: TurnOutcome = { text: "", reasoning: "", calls: [], usage: zeroUsage() };
	const keepText = blankRunFilter();
	const calls = new Map<number, { id: string; name: string; args: string }>();
	let finishReason: string | undefined;
	let sawDone = false;
	let model: string | undefined;
	let created: number | undefined;
	let rawUsage: Record<string, unknown> | undefined;
	for await (const ev of events) {
		if (ev.data === "[DONE]") {
			sawDone = true;
			continue;
		}
		const j = JSON.parse(ev.data);
		if (j.error) throw new Error(j.error.message ?? "Stream error");
		out.responseId ??= j.id;
		out.upstream ??= upstreamOf(j);
		model ??= typeof j.model === "string" ? j.model : undefined;
		created ??= typeof j.created === "number" ? j.created : undefined;
		if (j.usage) {
			out.usage = chatUsage(j.usage);
			rawUsage = j.usage;
		}
		const choice = j.choices?.[0];
		if (choice?.finish_reason) finishReason = choice.finish_reason;
		const d = choice?.delta;
		if (!d) continue;
		if (d.content) {
			const shown = keepText(d.content);
			out.text += shown;
			if (shown) hooks.onText(shown);
		}
		const reasoning = d.reasoning_content ?? d.reasoning;
		if (typeof reasoning === "string" && reasoning) {
			out.reasoning += reasoning;
			hooks.onReasoning(reasoning);
		}
		for (const tc of d.tool_calls ?? []) {
			const c = calls.get(tc.index) ?? { id: "", name: "", args: "" };
			if (tc.id) c.id = tc.id;
			if (tc.function?.name) c.name = tc.function.name;
			if (tc.function?.arguments) c.args += tc.function.arguments;
			calls.set(tc.index, c);
		}
	}
	if (!sawDone && !finishReason) throw new Error("Stream ended before the response completed");
	out.calls = [...calls.values()].map((c) => ({ callId: typeof c.id === "string" ? c.id : "", name: c.name, args: c.args }));
	if (finishReason === "length") out.incomplete = "length";
	const message: Record<string, unknown> = { role: "assistant", content: out.text || null };
	if (out.reasoning) message.reasoning_content = out.reasoning;
	if (out.calls.length) {
		message.tool_calls = out.calls.map((c) => ({ id: c.callId, type: "function", function: { name: c.name, arguments: c.args } }));
	}
	out.terminalResponse = {
		...(out.responseId ? { id: out.responseId } : {}),
		object: "chat.completion",
		...(created !== undefined ? { created } : {}),
		...(model ? { model } : {}),
		choices: [{ index: 0, message, finish_reason: finishReason ?? null }],
		...(rawUsage ? { usage: rawUsage } : {}),
	};
	return out;
}
