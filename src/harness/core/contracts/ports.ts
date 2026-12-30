/**
 * Ports (vscode-free): the interfaces the harness loop depends on and the
 * normalized request/response/value types crossing the provider boundary.
 */

import type { ProviderItems, ToolCall, Usage, WireCapture } from "./events";
import type { Task } from "./tasks";
import type { RequestStrategy } from "../policies/requestStrategy";
import type { Ledger } from "../taskLedger";
import type { Message } from "../projections";

export interface ToolSpec {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	/** True for read-only tools that may run concurrently with adjacent parallel calls. */
	parallel?: boolean;
}

export interface ToolResult {
	ok: boolean;
	output: string;
	/** Token usage of nested model calls (e.g. a subagent), counted against the session budget. */
	usage?: Usage;
}

export const HOOK_POINTS = ["beforeModel", "beforeTool", "afterTool", "onStop", "onError"] as const;
export type HookPoint = (typeof HOOK_POINTS)[number];

/**
 * A rule's answer. `deny` and `ask` block (ask has no approval channel here, so it blocks too).
 * `note` is extra guidance that becomes a durable steer.note event.
 */
export type HookDecision =
	| { kind: "allow" }
	| { kind: "note"; text: string }
	| { kind: "ask"; question: string }
	| { kind: "deny"; reason: string };

export interface HookRule<Ctx = unknown> {
	id: string;
	point: HookPoint;
	order: number;
	decide(ctx: Ctx): HookDecision | Promise<HookDecision>;
}

export interface LoopDetectorConfig {
	/** How many recent tool calls the detectors look at. */
	window: number;
	/** Identical (tool, args) calls within the window that count as a repeat. */
	repeatThreshold: number;
	/** Identical results for identical calls that count as no progress. */
	resultThreshold: number;
	/** A-B-A-B cycles that count as alternation. */
	alternationThreshold: number;
}

export const DEFAULT_LOOP_DETECTOR: LoopDetectorConfig = {
	window: 10,
	repeatThreshold: 3,
	resultThreshold: 3,
	alternationThreshold: 3,
};

export interface ModelRequest {
	turn: number;
	system: string;
	messages: readonly Message[];
	ledger: Ledger;
	tools: readonly ToolSpec[];
	/** Aborted when the user stops the run. Adapters must cancel the in-flight request. */
	signal?: AbortSignal;
	/** Receives reasoning/thinking chunks as they stream, when the provider emits them. */
	onReasoningDelta?: (text: string) => void;
	/** Receives assistant text chunks as they stream, when the provider emits them. */
	onTextDelta?: (text: string) => void;
	/** Continue this server-side conversation. `messages` is then only the delta the conversation has not seen. */
	conversation?: { id: string };
	/** The model must call a tool this turn: any of `tools` ("required"), or the one named. Adapters map it to the
	 *  wire's tool_choice; one that cannot leaves it out. */
	toolChoice?: "required" | { name: string };
	/** How much hidden reasoning this turn may spend, for providers that take a reasoning effort. */
	reasoningEffort?: ReasoningEffort;
	/** This turn's output cap, when lower than the port's configured one. Effort is a hint the provider may ignore
	 *  (OpenRouter nemotron-3.5: `reasoning.max_tokens: 200` still reasoned 1,320 tokens); only the cap bounds a turn. */
	maxOutputTokens?: number;
}

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";

export interface ModelResponse {
	text: string;
	toolCalls: ToolCall[];
	usage?: Usage;
	/** Final reasoning/thinking text for the turn, when the provider emits it. */
	reasoning?: string;
	responseId?: string;
	/** The upstream a router sent the request to (OpenRouter's provider name), when it says. */
	upstream?: string;
	providerItems?: ProviderItems;
	/** Exact provider-boundary exchange when the host enabled wire capture.
	 *  Observability only — never replayed or shown to the model. */
	wire?: WireCapture;
}

/** Server-side conversation support. The loop binds, sends deltas, and resets; the port only creates the conversation. */
export interface ConversationPort {
	readonly provider: string;
	readonly model: string;
	create(): Promise<string>;
}

/** What a transport adapter can do. Selection inputs for behavior profiles — never the transport kind alone. */
export interface AdapterCapabilities {
	wire: "cline" | "responses" | "chat" | "conversations";
	/** The endpoint keeps server-side conversation state. */
	serverConversations: boolean;
	/** Provider output items replay (reasoning, compaction) is supported. */
	reasoningItems: boolean;
	/** Responses `store` flag is on. */
	store: boolean;
}

export interface ModelPort {
	complete(request: ModelRequest): Promise<ModelResponse>;
	/** Provider/model identity for manifests and behavior decisions. Optional only for tests/lightweight fakes. */
	readonly identity?: { providerId: string; modelId: string; contextWindow?: number };
	/** Present when the endpoint keeps server-side conversations. Absent means every request carries the full projection. */
	readonly conversations?: ConversationPort;
	/** Request lifecycle override (e.g. a server-side conversation bind/delta/sync). Absent → the stateless projection strategy. */
	readonly strategy?: RequestStrategy;
	/** Declared adapter capabilities; behavior profiles select on these. */
	readonly capabilities?: AdapterCapabilities;
}

export interface ToolPort {
	specs(): readonly ToolSpec[];
	/** The signal is the user-stop channel: each tool honors it per its own
	 *  mechanism — commands kill their process tree, browsers cancel page
	 *  operations, fast file ops may ignore it. Absent means uncancellable. */
	execute(name: string, input: unknown, callId?: string, opts?: { signal?: AbortSignal }): Promise<ToolResult>;
	/** Tools callable by name but not advertised in specs() (see harness/tools/deferredTools.ts). */
	deferredNames?(): ReadonlySet<string>;
}

/** Acceptance check for a task. The harness calls it before accepting a `done` transition. */
export interface VerifierPort {
	/** `stderr`: the part of the output that came there; left out by hosts that only have both together. */
	check(task: Task): Promise<{ ok: boolean; detail: string; exitCode?: number; stderr?: string }>;
}

