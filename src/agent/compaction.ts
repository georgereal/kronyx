import type {
	AgentMessage,
	AgentRuntimePrepareTurnContext,
	AgentRuntimePrepareTurnResult,
	AgentToolResultPart,
} from "@cline/shared";
import { countContentTokens, countTokens } from "./tokenize";

const SOFT_TRIGGER_FRACTION = 0.4;
const TRIGGER_FRACTION = 0.7;
const TARGET_FRACTION = 0.55;
const KEEP_RECENT_RESULTS = 6;
const KEEP_RECENT_MESSAGES = 8;
const MAX_RESULT_CHARS = 12_000;
const HEAD_CHARS = 6_000;
const TAIL_CHARS = 2_000;
const CALL_INPUT_CAP = 600;
const DEFAULT_CONTEXT_WINDOW = 128_000;
/** Budget cycle: start at cap/this and grow ×this on each hard pass. */
const BUDGET_CYCLE_DIVISOR = 4;
const BUDGET_CYCLE_GROWTH = 1.5;

/** Economical context ceiling — decode cost grows with context regardless of
 *  the model's max window, so trigger compaction against a budget, not the
 *  catalogued 200K/1M. */
export const DEFAULT_CONTEXT_BUDGET = 200_000;
const CONTEXT_BUDGET_FLOOR = 64_000;
const BUDGET_WINDOW_FRACTION = 0.5;

/**
 * Context budget derived from the model's own window: half of it, capped at
 * the economical default and floored. Unknown windows get the default. The
 * budget only sets the trigger point; the tier algorithm is unchanged.
 */
export function contextBudget(contextWindow?: number): number {
	if (!contextWindow || contextWindow <= 0) return DEFAULT_CONTEXT_BUDGET;
	return Math.max(CONTEXT_BUDGET_FLOOR, Math.min(Math.floor(contextWindow * BUDGET_WINDOW_FRACTION), DEFAULT_CONTEXT_BUDGET));
}
const PATH_KEYS = ["path", "file", "filePath", "rel"];
const ATTACH_RE = /^--- attached file: (.+?) ---\n[\s\S]*?--- end \1 ---$/;

/** Tools whose successful call mutates a path — later writes supersede every
 *  earlier result on that path (stale reads AND earlier write results). */
const PATH_WRITE_TOOLS = new Set(["write_file", "edit_file", "append_file", "insert_lines", "replace_lines"]);
const FILE_EDITOR_WRITE_COMMANDS = new Set(["create", "str_replace", "insert", "undo_edit", "replace_function"]);

const isPathWrite = (toolName: string, input: unknown): boolean => {
	if (PATH_WRITE_TOOLS.has(toolName)) return true;
	if (toolName !== "file_editor") return false;
	const cmd = (input as { command?: string } | undefined)?.command;
	return !!cmd && FILE_EDITOR_WRITE_COMMANDS.has(cmd);
};

/** Per-tool clamp policy — one size fits badly. run_command keeps the tail
 *  (errors/build output land at the end); search/list results cap small. */
const CLAMPS: Record<string, { max: number; head: number; tail: number }> = {
	run_command: { max: 9_000, head: 1_500, tail: 6_000 },
	search_files: { max: 4_000, head: 3_000, tail: 800 },
	list_files: { max: 4_000, head: 3_000, tail: 800 },
};
const DEFAULT_CLAMP = { max: MAX_RESULT_CHARS, head: HEAD_CHARS, tail: TAIL_CHARS };

export interface ContextLine {
	role: string;
	kind: "text" | "tool-call" | "tool-result" | "reasoning" | "attachment";
	chars: number;
	preview: string;
}

/** Bounded per-message digest for the compaction feed — enough for the UI's
 *  before/after context comparison without persisting full contexts (~200KB+).
 *  Elision markers compaction writes are text parts, so they show up inline. */
export function previewMessages(msgs: readonly AgentMessage[], max = 60): ContextLine[] {
	return msgs.slice(-max).map((m) => {
		const kinds = new Set(m.content.map((p) => p.type));
		const kind: ContextLine["kind"] = kinds.has("tool-result")
			? "tool-result"
			: kinds.has("tool-call")
				? "tool-call"
				: kinds.has("reasoning")
					? "reasoning"
					: kinds.has("image") || kinds.has("file") || kinds.has("media")
						? "attachment"
						: "text";
		let text = "";
		let chars = 0;
		for (const p of m.content) {
			const t =
				p.type === "text" || p.type === "reasoning"
					? String((p as { text?: string }).text ?? "")
					: p.type === "tool-call"
						? `${(p as { toolName?: string }).toolName ?? "tool"}(${JSON.stringify((p as { input?: unknown }).input ?? "").slice(0, 200)})`
						: p.type === "tool-result"
							? JSON.stringify((p as { output?: unknown }).output ?? "").slice(0, 200)
							: `[${p.type}]`;
			chars += t.length;
			if (!text && t.trim()) text = t;
		}
		return { role: m.role, kind, chars, preview: text.slice(0, 160) };
	});
}

/** Full-fidelity capture of a projected request — the actual part contents,
 *  not digests. Persisted (gzipped, file-backed) alongside each compaction
 *  event so the dashboard can diff what compaction changed. */
export interface ContextDumpPart {
	type: string;
	toolName?: string;
	toolCallId?: string;
	isError?: boolean;
	text: string;
	truncated?: boolean;
}

export interface ContextDumpLine {
	idx: number;
	role: string;
	kind: ContextLine["kind"];
	chars: number;
	estTokens: number;
	parts: ContextDumpPart[];
}

/** Tool calls/results are what compaction actually rewrites — keep them fat;
 *  prose and reasoning rarely matter for the diff, so cap tighter. */
const DUMP_PART_CAP: Partial<Record<string, number>> = { "tool-call": 8_000, "tool-result": 8_000 };
const DUMP_PART_DEFAULT_CAP = 2_000;
const DUMP_TOTAL_CAP = 1_000_000;

function dumpMessages(messages: readonly AgentMessage[]): ContextDumpLine[] {
	const lines: ContextDumpLine[] = messages.map((m, idx) => {
		const parts: ContextDumpPart[] = m.content.map((p) => {
			const base: ContextDumpPart = { type: p.type, text: "" };
			let raw = "";
			if (p.type === "text" || p.type === "reasoning") {
				raw = String((p as { text?: string }).text ?? "");
			} else if (p.type === "tool-call") {
				base.toolName = (p as { toolName?: string }).toolName;
				base.toolCallId = (p as { toolCallId?: string }).toolCallId;
				raw = JSON.stringify((p as { input?: unknown }).input ?? null);
			} else if (p.type === "tool-result") {
				base.toolName = (p as { toolName?: string }).toolName;
				base.toolCallId = (p as { toolCallId?: string }).toolCallId;
				base.isError = (p as { isError?: boolean }).isError;
				const out = (p as { output?: unknown }).output;
				raw = typeof out === "string" ? out : JSON.stringify(out ?? null);
			} else {
				raw = `[${p.type}]`;
			}
			const cap = DUMP_PART_CAP[p.type] ?? DUMP_PART_DEFAULT_CAP;
			base.truncated = raw.length > cap;
			base.text = base.truncated ? `${raw.slice(0, cap)}\n…[${raw.length - cap} chars elided]` : raw;
			return base;
		});
		const kinds = new Set(m.content.map((p) => p.type));
		const kind: ContextLine["kind"] = kinds.has("tool-result")
			? "tool-result"
			: kinds.has("tool-call")
				? "tool-call"
				: kinds.has("reasoning")
					? "reasoning"
					: kinds.has("image") || kinds.has("file") || kinds.has("media")
						? "attachment"
						: "text";
		const chars = parts.reduce((n, p) => n + p.text.length, 0);
		return { idx, role: m.role, kind, chars, estTokens: countContentTokens(m.content), parts };
	});
	// Whole-dump cap: strip part text oldest-first (line digests survive).
	let total = JSON.stringify(lines).length;
	if (total > DUMP_TOTAL_CAP) {
		for (const line of lines) {
			for (const p of line.parts) {
				if (total <= DUMP_TOTAL_CAP) break;
				if (!p.text) continue;
				total -= p.text.length;
				p.text = `[${p.type} content dropped — dump size cap]`;
				p.truncated = true;
				total += p.text.length;
			}
		}
	}
	return lines;
}

/** Provider-specific tuning. Anthropic requires the thinking block that
 *  precedes a tool call to stay in the transcript; other providers never
 *  receive reasoning back, so pruning it unconditionally is free savings. */
const isAnthropicProvider = (providerId?: string, modelId?: string): boolean =>
	/anthropic|claude/i.test(`${providerId ?? ""} ${modelId ?? ""}`);

export interface CompactStats {
	stubbed: number;
	clamped: number;
	reasoningPruned: number;
	attachmentsStubbed: number;
	callsElided: number;
	superseded: number;
	deduped: number;
	summarized: boolean;
	summaryBlocks: number;
	/** Chunks the summarizer dropped — they stayed verbatim in the prefix. */
	summaryFailedChunks: number;
	/** Dangling/orphan tool-call pairs repaired by the final sanitize pass. */
	repaired: number;
	estTokensBefore: number;
	estTokensAfter: number;
	forced: boolean;
	soft: boolean;
	/** Effective budget after any ratchet or cycle transition this pass. */
	effectiveBudget: number;
	/** True when the big reset ran and the budget wrapped back to the start. */
	budgetReset?: boolean;
	/** Provider ceiling learned from an overflow rejection, when known. */
	learnedCeiling?: number;
	/** Headroom reserve (maxTokens + turn-growth EWA) used at the ceiling. */
	reserve: number;
}

export interface PrepareTurnOptions {
	/** Fallback context window when the runtime's model info lacks one. */
	contextWindow?: number;
	/** Provider/model identity — tunes provider-specific projections (reasoning retention). */
	providerId?: string;
	modelId?: string;
	/** Effective context ceiling for trigger math — see DEFAULT_CONTEXT_BUDGET. */
	contextBudget?: number;
	/** Live budget holder: seeds effectiveBudget and is written back as the
	 *  budget ratchets, so callers (runner → usage events → UI meter) can
	 *  report the current value. */
	budgetRef?: { current: number };
	/** Model's max output tokens — part of the headroom reserve for the
	 *  adaptive discard margin at the ceiling. */
	maxTokens?: number;
	/**
	 * Optional LLM recap: called with the oldest messages when stubbing alone
	 * can't reach the target. Returns the summary text, or undefined to skip.
	 */
	summarize?: (messages: readonly AgentMessage[]) => Promise<string | undefined>;
	onCompact?: (stats: CompactStats) => void;
	/** Live flag: set externally (manual "compact now") to force a hard-tier
	 *  compaction on the next turn. Consumed and cleared on use. */
	forceCompactRef?: { current: boolean };
	/** Minimum prepareTurn calls between non-forced deep passes (reasoning
	 *  prune, ordered stubbing, summarization). Read-heavy runs otherwise
	 *  compact every turn, shedding the results the model just fetched and
	 *  driving a compact→refetch loop. Always-on trims (clamp, supersede,
	 *  dedupe, sanitize) still run every call. 0 disables the throttle. */
	minDeepPassCalls?: number;
}

/** Synthetic result for a tool call whose result never landed — the run
 *  died mid-tool, or a compaction summary spliced the pair apart. The
 *  model-facing history must satisfy the SDK's pair invariant or
 *  convertToModelMessages throws AI_MissingToolResultsError. */
const INTERRUPTED_RESULT =
	"[interrupted — the run was restarted or the context was compacted before this tool returned]";

/**
 * Pair-invariant repair, idempotent: every tool-call part must have a
 * tool-result part. Dangling calls get a synthetic error result injected
 * immediately after the call's message (where providers expect the tool
 * message); orphan results — possible when a summary splice removed the
 * call's message but not the result's — are dropped. Returns the same
 * array (cast) when nothing needed fixing.
 */
export function sanitizeMessages(messages: readonly AgentMessage[]): { messages: AgentMessage[]; repaired: number } {
	const callIds = new Set<string>();
	const resultIds = new Set<string>();
	for (const m of messages)
		for (const p of m.content) {
			if (p.type === "tool-call") callIds.add((p as { toolCallId: string }).toolCallId);
			else if (p.type === "tool-result") resultIds.add((p as AgentToolResultPart).toolCallId);
		}
	const missing = new Set([...callIds].filter((id) => !resultIds.has(id)));
	const orphans = new Set([...resultIds].filter((id) => !callIds.has(id)));
	if (!missing.size && !orphans.size) return { messages: messages as AgentMessage[], repaired: 0 };
	let repaired = 0;
	const out: AgentMessage[] = [];
	for (const m of messages) {
		const content = orphans.size
			? m.content.filter((p) => !(p.type === "tool-result" && orphans.has((p as AgentToolResultPart).toolCallId)))
			: m.content;
		if (content !== m.content) repaired += m.content.length - content.length;
		const dangling = m.content.filter(
			(p) => p.type === "tool-call" && missing.has((p as { toolCallId: string }).toolCallId),
		);
		if (content.length) out.push(content === m.content ? m : { ...m, content });
		if (dangling.length) {
			repaired += dangling.length;
			out.push({
				id: `repair-${m.id}`,
				role: "tool",
				createdAt: (m.createdAt ?? 0) + 1,
				content: dangling.map((p) => ({
					type: "tool-result",
					toolCallId: (p as { toolCallId: string }).toolCallId,
					toolName: (p as { toolName?: string }).toolName ?? "tool",
					output: INTERRUPTED_RESULT,
					isError: true,
				})),
			} as AgentMessage);
		}
	}
	return { messages: out, repaired };
}

/** Outputs shorter than this are cheaper kept than stubbed — and the stub
 *  would erase the signal anyway ("No matches." IS the answer). */
const STUB_MIN_CHARS = 120;
/** Marker for "this output is already a stub" — lets re-passes skip it. */
const STUB_MARKER = "elided by context compaction";

/** Content-aware stub: the gist (first ~80 chars of real output) survives, so
 *  the model keeps the "what did it find" signal without the bulk. */
const stubText = (part: AgentToolResultPart): string => {
	const gist = resultText(part).replace(/\s+/g, " ").trim().slice(0, 80);
	return `[output elided by context compaction${gist ? ` — "${gist}${resultText(part).replace(/\s+/g, " ").trim().length > 80 ? "…" : ""}"` : ""} — recall_context toolCallId "${part.toolCallId}"]`;
};

const isStub = (part: AgentToolResultPart): boolean => resultText(part).includes(STUB_MARKER);

const resultText = (part: AgentToolResultPart): string =>
	typeof part.output === "string" ? part.output : JSON.stringify(part.output ?? "");

function estimateTokens(messages: readonly AgentMessage[], systemPrompt?: string, tools?: unknown): number {
	let tokens = countTokens(systemPrompt ?? "") + (tools ? countTokens(JSON.stringify(tools)) : 0);
	for (const m of messages) tokens += countContentTokens(m.content);
	return tokens;
}

/** Head+tail clamp for a single oversized tool-result part. Returns the new part or undefined. */
export function clampResult(part: AgentToolResultPart): AgentToolResultPart | undefined {
	const clamp = CLAMPS[part.toolName] ?? DEFAULT_CLAMP;
	const text = resultText(part);
	if (text.length <= clamp.max) return undefined;
	const elided = text.length - clamp.head - clamp.tail;
	const trimmed = `${text.slice(0, clamp.head)}\n…[${elided} chars elided]…\n${text.slice(-clamp.tail)}`;
	return { ...part, output: trimmed };
}

/**
 * Project a stale tool-call input down to a pointer: keep the target (path or
 * command head) so the model knows what the call did, drop the payload —
 * write_file/edit_file args carry whole file contents re-sent every turn.
 */
function elideCallInput(input: unknown): unknown {
	const rec = (input ?? {}) as Record<string, unknown>;
	const keep: Record<string, unknown> = { _argsElided: "full args retrievable via recall_context toolCallId" };
	for (const k of PATH_KEYS) {
		if (typeof rec[k] === "string" && rec[k]) keep[k] = rec[k];
	}
	if (typeof rec.command === "string") keep.command = rec.command.slice(0, 80);
	return keep;
}

/** Supersession key for a tool call: same tool on the same target path, else exact input. */
function targetKey(toolName: string, input: unknown): string {
	const rec = (input ?? {}) as Record<string, unknown>;
	for (const k of PATH_KEYS) {
		if (typeof rec[k] === "string" && rec[k]) return `${toolName}:${k}=${rec[k]}`;
	}
	return `${toolName}:${JSON.stringify(input ?? {})}`;
}

/** Tool-agnostic path identity — lets a write supersede reads from any tool. */
function pathKeyOf(input: unknown): string | undefined {
	const rec = (input ?? {}) as Record<string, unknown>;
	for (const k of PATH_KEYS) {
		if (typeof rec[k] === "string" && rec[k]) return rec[k];
	}
	return undefined;
}

/**
 * Host-side `prepareTurn` for AgentRuntime. Two tiers, projection-only:
 * - always: clamp individual oversized tool outputs (head+tail kept);
 * - soft tier (~40% of window): stub only failed and superseded tool results
 *   beyond the keep-recent window — near-pure noise;
 * - hard tier (~70% or provider-rejected overflow): also stub remaining results
 *   oldest-first until ~55%.
 * The canonical transcript is untouched; stubs point the model at recall_context.
 */
export function createPrepareTurn(opts: PrepareTurnOptions = {}) {
	// Stateful budget cycle (per Agent instance): `cap` is the window-derived
	// maximum. The live budget starts small (cap/4, floored at 64K) and grows
	// ×1.5 on each hard pass — cheap mechanical trims while it grows. At the
	// cap a full summarizing reset fires (oldest turns replaced by briefs),
	// then the budget drops back to the start and the cycle repeats. Escape
	// hatches: fill-anchored ratchet (B = est/0.55) when mechanical trims
	// can't reach the target, and a ceiling learned from provider overflows.
	const capFrom = (v: number | undefined) =>
		Math.max(CONTEXT_BUDGET_FLOOR, v || DEFAULT_CONTEXT_BUDGET);
	const startOf = (c: number) => Math.max(CONTEXT_BUDGET_FLOOR, Math.floor(c / BUDGET_CYCLE_DIVISOR));
	let cap = capFrom(opts.budgetRef?.current || opts.contextBudget);
	let startBudget = startOf(cap);
	let budget = startBudget;
	let learnedCeiling: number | undefined;
	// Per-turn context growth EWA — part of the discard reserve at the ceiling.
	let growth = 8_000;
	let prevEst = -1;
	// Deep-pass throttle state: counts prepareTurn calls, last pass index.
	let passTick = 0;
	let lastDeepPass = -1e9;
	const setBudget = (b: number) => {
		budget = b;
		if (opts.budgetRef) opts.budgetRef.current = b;
	};
	setBudget(budget);
	return async (ctx: AgentRuntimePrepareTurnContext): Promise<AgentRuntimePrepareTurnResult | undefined> => {
		// The Agent (and this closure) can be reused across run() calls — an
		// external reseed (new task writes a different budgetRef.current) moves
		// the cap and restarts the cycle; internal setBudget writes keep the
		// two in lockstep otherwise.
		if (opts.budgetRef && opts.budgetRef.current > 0 && opts.budgetRef.current !== budget) {
			cap = capFrom(opts.budgetRef.current);
			startBudget = startOf(cap);
			setBudget(startBudget);
		}
		const ceiling = Math.min(
			ctx.model.info?.contextWindow ?? opts.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
			learnedCeiling ?? Number.MAX_SAFE_INTEGER,
		);
		const window = Math.min(ceiling, Math.max(CONTEXT_BUDGET_FLOOR, budget));

		// Pass 1 (always): clamp individual oversized tool outputs.
		let clamped = 0;
		const messages = ctx.messages.map((m) => {
			if (!m.content.some((p) => p.type === "tool-result")) return m;
			let changed = false;
			const content = m.content.map((p) => {
				if (p.type !== "tool-result") return p;
				const clampedPart = clampResult(p);
				if (!clampedPart) return p;
				changed = true;
				clamped++;
				return clampedPart;
			});
			return changed ? { ...m, content } : m;
		});

		const estBefore = Math.max(estimateTokens(messages, ctx.systemPrompt, ctx.tools), ctx.previousRequestInputTokens ?? 0);
		const mutable = messages.map((m) => ({ ...m, content: [...m.content] }));
		const recentFloor = Math.max(0, messages.length - KEEP_RECENT_MESSAGES);

		// toolCallId → supersession key (same tool+target, else exact input) and
		// → path key (cross-tool: a read is stale once the file is rewritten).
		const callKeys = new Map<string, string>();
		const callPathKeys = new Map<string, string>();
		const writeCalls: { pathKey: string; toolCallId: string }[] = [];
		for (const m of messages) {
			for (const p of m.content) {
				if (p.type !== "tool-call") continue;
				callKeys.set(p.toolCallId, targetKey(p.toolName, p.input));
				const pathKey = pathKeyOf(p.input);
				if (pathKey) {
					callPathKeys.set(p.toolCallId, pathKey);
					if (isPathWrite(p.toolName, p.input)) writeCalls.push({ pathKey, toolCallId: p.toolCallId });
				}
			}
		}

		// Stub candidates outside the keep-recent-results window.
		const resultPositions: { mi: number; pi: number }[] = [];
		messages.forEach((m, mi) =>
			m.content.forEach((p, pi) => {
				if (p.type === "tool-result") resultPositions.push({ mi, pi });
			}),
		);
		const resultIndexByCallId = new Map<string, number>();
		resultPositions.forEach((c, i) => {
			const part = messages[c.mi].content[c.pi] as AgentToolResultPart;
			resultIndexByCallId.set(part.toolCallId, i);
		});
		// path → result index of its latest SUCCESSFUL write. Failed or
		// interrupted writes don't supersede — their old reads are still true.
		const lastWriteResultIdx = new Map<string, number>();
		for (const w of writeCalls) {
			const ri = resultIndexByCallId.get(w.toolCallId);
			if (ri === undefined) continue;
			const res = messages[resultPositions[ri].mi].content[resultPositions[ri].pi] as AgentToolResultPart;
			if (res.isError) continue;
			lastWriteResultIdx.set(w.pathKey, ri);
		}
		const candidates = resultPositions.slice(0, Math.max(0, resultPositions.length - KEEP_RECENT_RESULTS));
		const keyLastIndex = new Map<string, number>();
		candidates.forEach((c, i) => {
			const part = messages[c.mi].content[c.pi] as AgentToolResultPart;
			keyLastIndex.set(callKeys.get(part.toolCallId) ?? part.toolName, i);
		});
		const rank = (c: { mi: number; pi: number }, i: number): number => {
			const part = messages[c.mi].content[c.pi] as AgentToolResultPart;
			if (part.isError) return 0;
			const writeIdx = lastWriteResultIdx.get(callPathKeys.get(part.toolCallId) ?? "");
			if (writeIdx !== undefined && writeIdx > i) return 1; // superseded by a later write on this path
			if (keyLastIndex.get(callKeys.get(part.toolCallId) ?? part.toolName) !== i) return 1;
			return 2;
		};

		// Always-on projections — dead weight at any transcript size, recoverable
		// via recall_context: stale tool-call inputs (write_file/edit_file carry
		// whole files) and superseded or failed results.
		let callsElided = 0;
		let superseded = 0;
		let saved = 0;
		messages.forEach((m, mi) => {
			m.content.forEach((p, pi) => {
				if (p.type === "tool-call" && mi < recentFloor && JSON.stringify(p.input).length > CALL_INPUT_CAP) {
					const elided = elideCallInput(p.input);
					saved += Math.max(0, countTokens(JSON.stringify(p.input)) - countTokens(JSON.stringify(elided)));
					mutable[mi].content[pi] = { ...p, input: elided };
					callsElided++;
				}
			});
		});
		candidates.forEach((c, i) => {
			const part = mutable[c.mi].content[c.pi] as AgentToolResultPart;
			const r = rank(c, i);
			if (r !== 1 && !(r === 0 && resultText(part).length > 1000)) return;
			if (resultText(part).length < STUB_MIN_CHARS || isStub(part)) return;
			const stub = stubText(part);
			saved += Math.max(0, countTokens(resultText(part)) - countTokens(stub));
			mutable[c.mi].content[c.pi] = { ...part, output: stub };
			superseded++;
		});

		// Dedupe identical outputs regardless of input (same page fetched twice,
		// loop-guard retries hitting the same error, repeated "no results") —
		// supersession only catches same tool+input. Newest copy stays verbatim;
		// earlier copies get a pointer stub naming the surviving toolCallId.
		let deduped = 0;
		const byOutput = new Map<string, number[]>();
		candidates.forEach((c, i) => {
			const part = mutable[c.mi].content[c.pi] as AgentToolResultPart;
			const text = resultText(part);
			if (text.length < STUB_MIN_CHARS || isStub(part)) return;
			const sig = `${part.toolName}|${text.trim().toLowerCase().replace(/\s+/g, " ").slice(0, 400)}|${text.length >> 10}`;
			const list = byOutput.get(sig);
			if (list) list.push(i);
			else byOutput.set(sig, [i]);
		});
		for (const idxs of byOutput.values()) {
			if (idxs.length < 2) continue;
			const keep = candidates[idxs[idxs.length - 1]];
			const keepId = (mutable[keep.mi].content[keep.pi] as AgentToolResultPart).toolCallId;
			for (const i of idxs.slice(0, -1)) {
				const c = candidates[i];
				const part = mutable[c.mi].content[c.pi] as AgentToolResultPart;
				const stub = `[output identical to toolCallId "${keepId}" — ${idxs.length - 1} earlier cop${idxs.length > 2 ? "ies" : "y"} elided by context compaction; recall_context to retrieve]`;
				saved += Math.max(0, countTokens(resultText(part)) - countTokens(stub));
				mutable[c.mi].content[c.pi] = { ...part, output: stub };
				deduped++;
			}
		}

		const estNow = Math.max(estBefore - saved, 0);
		growth = Math.min(64_000, Math.max(4_000, 0.7 * growth + 0.3 * (prevEst < 0 ? 0 : Math.max(0, estBefore - prevEst))));
		prevEst = estBefore;
		// Manual compact requests take the same hard-tier path as provider
		// overflow — but only real rejections teach us the provider's ceiling.
		const manual = opts.forceCompactRef?.current === true;
		if (manual && opts.forceCompactRef) opts.forceCompactRef.current = false;
		const forced = ctx.overflowRecovery === true || manual;
		// The provider just rejected for context size — that IS the real
		// ceiling; learn it (85% margin) so we stop overflowing every turn.
		if (ctx.overflowRecovery === true && ctx.previousRequestInputTokens) {
			learnedCeiling = Math.floor(ctx.previousRequestInputTokens * 0.85);
			if (learnedCeiling < budget) setBudget(learnedCeiling);
		}
		// Discard margin: below the ceiling the economical 70% trigger stands;
		// at the ceiling, keep room for the response + one turn's growth.
		const reserve = (opts.maxTokens ?? 8_192) + growth;
		const triggerAt = window < ceiling ? window * TRIGGER_FRACTION : ceiling - reserve;
		const soft = !forced && estNow >= window * SOFT_TRIGGER_FRACTION && estNow < triggerAt;
		passTick++;
		if (!forced && estNow < window * SOFT_TRIGGER_FRACTION) {
			const clean = sanitizeMessages(mutable);
			return clamped || superseded || callsElided || clean.repaired ? { messages: clean.messages } : undefined;
		}
		// Throttle deep passes: at most one per `minDeepPassCalls` calls
		// unless forced (provider overflow / manual). Below-soft already
		// returned, so reaching here means we're in the soft or hard band.
		const minGap = opts.minDeepPassCalls ?? 2;
		if (!forced && passTick - lastDeepPass < minGap) {
			const clean = sanitizeMessages(mutable);
			return clamped || superseded || callsElided || clean.repaired ? { messages: clean.messages } : undefined;
		}
		lastDeepPass = passTick;

		// Prune reasoning + inlined attachments outside the recent window.
		// Anthropic requires the thinking block that preceded a tool call to
		// remain; other providers never receive reasoning back, so it can go.
		const keepReasoningOnCalls = isAnthropicProvider(opts.providerId, opts.modelId);
		let reasoningPruned = 0;
		let attachmentsStubbed = 0;
		mutable.forEach((m, mi) => {
			if (mi >= recentFloor) return;
			m.content = m.content.filter((p) => {
				if (p.type === "reasoning" && !(keepReasoningOnCalls && m.content.some((q) => q.type === "tool-call"))) {
					reasoningPruned++;
					return false;
				}
				return true;
			}).map((p) => {
				if (p.type !== "text") return p;
				const match = ATTACH_RE.exec(p.text.trim());
				if (!match) return p;
				attachmentsStubbed++;
				return {
					...p,
					text: `[attachment "${match[1]}" elided by context compaction — contents at .kronyx/attachments/${match[1]} or via recall_context]`,
				};
			});
		});

		const ordered = candidates
			.map((c, i) => ({ ...c, i, r: rank(c, i) }))
			.sort((a, b) => a.r - b.r || a.i - b.i);

		let stubbed = 0;
		let est = Math.max(estimateTokens(mutable, ctx.systemPrompt, ctx.tools), 0);
		const target = window * TARGET_FRACTION;
		for (const c of ordered) {
			if (soft) {
				if (c.r === 2) break; // soft tier: errors + superseded only
			} else if (est <= target) break;
			const part = mutable[c.mi].content[c.pi] as AgentToolResultPart;
			if (resultText(part).length < STUB_MIN_CHARS || isStub(part)) continue;
			const stub = stubText(part);
			est -= Math.max(0, countTokens(resultText(part)) - countTokens(stub));
			mutable[c.mi].content[c.pi] = { ...part, output: stub };
			stubbed++;
		}

		// Still over target after mechanical trims. The budget cycle decides
		// what happens next: below the cap a hard pass just grows the budget a
		// step (mechanical trims already ran); AT the cap the big reset fires —
		// the whole old transcript is summarized into briefs (task pinned,
		// recent window verbatim, recall_context is the escape hatch) and the
		// budget restarts. Forced compactions summarize immediately like
		// before. With no summarizer the fill-anchored ratchet grows toward the
		// real window instead of discarding context. ceilingNow folds in a
		// ceiling learned THIS pass — `ceiling`/`window` above are stale then.
		let summarized = false;
		let ratcheted = false;
		let summaryBlocks = 0;
		let summaryFailedChunks = 0;
		let summary: string | undefined;
		const ceilingNow = Math.min(ceiling, learnedCeiling ?? Number.MAX_SAFE_INTEGER);
		const capNow = Math.min(cap, ceilingNow);
		// The big reset needs a summarizer — without one the cycle can't shed
		// history, so growth is left to the fill-anchored ratchet below.
		const bigReset = !soft && !forced && !!opts.summarize && budget >= capNow;
		const SUMMARY_CHUNK = 20;
		const SUMMARY_MAX_CHUNKS = 3;
		if (!soft && opts.summarize && (forced || bigReset) && mutable.length - KEEP_RECENT_MESSAGES > 4) {
			const prefix = mutable.slice(0, mutable.length - KEEP_RECENT_MESSAGES);
			// The task message (first user turn) survives verbatim — a good
			// compaction is a brief for future work, not a summary of the task.
			const pinTask = prefix[0]?.role === "user" ? 1 : 0;
			// Forced passes keep the old 3-chunk bound; the big reset covers the
			// entire prefix so nothing unsummarized is left behind.
			const maxChunks = bigReset ? Math.ceil(prefix.length / SUMMARY_CHUNK) : SUMMARY_MAX_CHUNKS;
			// A chunk boundary may not split a tool-call from its result —
			// extend while the next message resolves a call inside the chunk.
			const pairSafeEnd = (start: number, end: number): number => {
				while (end < prefix.length) {
					const open = new Set<string>();
					const closed = new Set<string>();
					for (let i = start; i < end; i++)
						for (const p of prefix[i].content) {
							if (p.type === "tool-call") open.add((p as { toolCallId: string }).toolCallId);
							else if (p.type === "tool-result") closed.add((p as AgentToolResultPart).toolCallId);
						}
					const dangling = [...open].filter((id) => !closed.has(id));
					if (!dangling.length) return end;
					const nextIds = new Set(
						prefix[end].content
							.filter((p) => p.type === "tool-result")
							.map((p) => (p as AgentToolResultPart).toolCallId),
					);
					if (!dangling.some((id) => nextIds.has(id))) return end;
					end++;
				}
				return end;
			};
			const blocks: { start: number; end: number; text: string }[] = [];
			for (let s = pinTask; s < prefix.length && blocks.length < maxChunks; ) {
				const end = pairSafeEnd(s, Math.min(prefix.length, s + SUMMARY_CHUNK));
				const text = await opts.summarize(prefix.slice(s, end)).catch(() => undefined);
				if (text) blocks.push({ start: s, end, text });
				else summaryFailedChunks++;
				s = end;
			}
			if (blocks.length) {
				// Splice newest-first so earlier indexes stay valid.
				for (let b = blocks.length - 1; b >= 0; b--) {
					const { start, end, text } = blocks[b];
					mutable.splice(start, end - start, {
						id: `compact-${Date.now()}-${b}`,
						role: "user",
						content: [
							{
								type: "text",
								text: `[Turns ${start + 1}–${end} of this task were summarized by context compaction — details retrievable with recall_context]\n\n${text}`,
							},
						],
						createdAt: Date.now(),
					});
				}
				summarized = true;
				summaryBlocks = blocks.length;
				summary = blocks.map((b) => b.text).join("\n\n");
				est = estimateTokens(mutable, ctx.systemPrompt, ctx.tools);
			}
		}
		if (!summarized && !soft && est > target && window < ceilingNow) {
			// Ratchet room: below the cap growth stays inside the cycle (a
			// summarizer exists to do the reset later); at the cap — or whenever
			// no summarizer exists — escape toward the model's real window.
			const growCeiling = opts.summarize && !bigReset ? capNow : ceilingNow;
			setBudget(Math.min(growCeiling, Math.max(budget, Math.ceil(est / TARGET_FRACTION))));
			ratcheted = true;
		}

		// Cycle transitions for ordinary hard passes: grow a step below the
		// cap, or wrap back to the start once the big reset fired.
		let budgetReset = false;
		if (!soft && !forced && opts.summarize) {
			if (bigReset && summarized) {
				setBudget(startBudget);
				budgetReset = true;
			} else if (!bigReset) {
				setBudget(Math.min(capNow, Math.max(budget, Math.ceil(budget * BUDGET_CYCLE_GROWTH))));
			}
		}

		// Final invariant: whatever ran above, the projected history must be
		// pair-complete — a failed summary chunk next to a successful one can
		// leave a dangling tool-call, and a poisoned seeded transcript carries
		// its own. Repair here so the request never trips the SDK.
		const clean = sanitizeMessages(mutable);
		if (!stubbed && !clamped && !reasoningPruned && !attachmentsStubbed && !callsElided && !superseded && !deduped && !summarized && !ratcheted && !budgetReset && !clean.repaired)
			return undefined;
		const stats: CompactStats = {
			stubbed,
			clamped,
			reasoningPruned,
			attachmentsStubbed,
			callsElided,
			superseded,
			deduped,
			summarized,
			summaryBlocks,
			summaryFailedChunks,
			repaired: clean.repaired,
			estTokensBefore: estBefore,
			estTokensAfter: est,
			forced,
			soft,
			effectiveBudget: budget,
			budgetReset,
			learnedCeiling,
			reserve,
		};
		opts.onCompact?.(stats);
		ctx.emitStatusNotice?.(
			`context compacted: ${stubbed ? `stubbed ${stubbed} tool result(s), ` : ""}` +
				`${superseded ? `elided ${superseded} stale result(s), ` : ""}` +
				`${deduped ? `deduped ${deduped} identical output(s), ` : ""}` +
				`${callsElided ? `elided ${callsElided} tool-call input(s), ` : ""}` +
				`${clamped ? `clamped ${clamped} large output(s), ` : ""}` +
				`${reasoningPruned ? `pruned ${reasoningPruned} reasoning part(s), ` : ""}` +
				`${attachmentsStubbed ? `stubbed ${attachmentsStubbed} attachment(s), ` : ""}` +
				`${summarized ? `summarized oldest turns into ${summaryBlocks} brief(s), ` : ""}` +
				`(~${Math.round(estBefore / 1000)}k → ~${Math.round(est / 1000)}k est. tokens)` +
				`${budgetReset ? ` — context budget reset to ~${Math.round(budget / 1000)}k` : ""}`,
			{
				kind: "context_compaction",
				stubbed,
				clamped,
				reasoningPruned,
				attachmentsStubbed,
				callsElided,
				superseded,
				deduped,
				summarized,
				summaryBlocks,
				summaryFailedChunks,
				repaired: clean.repaired,
				forced,
				soft,
				budgetReset,
				contextBudget: window,
				effectiveBudget: budget,
				learnedCeiling,
				reserve,
				contextWindow: ctx.model.info?.contextWindow ?? opts.contextWindow,
				model: ctx.model.id,
				provider: ctx.model.provider,
				actualInputTokens: ctx.previousRequestInputTokens,
				recap: summary,
				contextPreview: { before: previewMessages(ctx.messages), after: previewMessages(mutable) },
				contextDump: { before: dumpMessages(ctx.messages), after: dumpMessages(clean.messages) },
				estTokensBefore: estBefore,
				estTokensAfter: est,
			},
		);
		return { messages: clean.messages };
	};
}
