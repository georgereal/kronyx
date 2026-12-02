/**
 * Wire-level measurements — what the model actually saw, per invocation,
 * computed purely from the durable log's model.request captures. These are
 * the compression system's ground truth: not what the projection intended,
 * what the wire carried. Every measurement here answers a question the
 * eval:ide report prints per run:
 *
 *  - composition: how much of each invocation is system prompt vs tool
 *    output vs assistant narration vs user text — where the tokens live;
 *  - toolOutputPersistence: does a tool result from turn N survive verbatim
 *    into turn N+1/N+2's wire, or is it elided/pointed — the compression
 *    tier behavior made measurable;
 *  - reasoningPerTurn: thoughts coverage per invocation;
 *  - board/memory activity: plan updates, recaps, compactions across the run.
 *
 * Pure and vscode-free — the IDE panel, the web report and evals share it.
 */

import type { SessionEvent } from "../core/contracts";

export interface WireTurnMeasure {
	turn: number;
	purpose?: string;
	/** Bytes on the wire by role — the composition of one invocation. */
	bytes: { system: number; user: number; assistant: number; tool: number; other: number; total: number };
	messageCount: number;
}

export interface ToolOutputPersistence {
	/** Tool results observed on the wire at their origin turn. */
	outputsSeen: number;
	/** How many reappear verbatim in a later invocation — uncompressed replay. */
	verbatimInLaterTurn: number;
	/** How many disappear entirely or shrink to a pointer/elision — compressed. */
	elidedInLaterTurn: number;
	/** Median fraction of the original bytes retained when reappearing at all. */
	medianRetainedFraction: number;
}

export interface WireMeasurements {
	turns: WireTurnMeasure[];
	/** Aggregate composition across all invocations — shares of total wire bytes. */
	composition: { systemShare: number; userShare: number; assistantShare: number; toolShare: number };
	toolOutputPersistence: ToolOutputPersistence;
	reasoning: { turnsWithReasoning: number; totalTurns: number; encrypted: number; emptySummary: number };
	/** Board administration activity — task/step mutation events per task. */
	boardUpdates: { taskEvents: number; stepEvents: number; tasksTouched: number };
	/** Memory management: recaps, compactions, closeouts, failures. */
	memory: { recaps: number; compactions: number; closeouts: number; compactionFailures: number; reductionLevels: string[] };
	/** Tool output format census: char sizes per tool name (median-ish via sorted midpoint). */
	toolOutputSizes: Record<string, { calls: number; medianChars: number; maxChars: number }>;
}

const wireText = (m: unknown): string => {
	if (typeof m === "string") return m;
	if (m && typeof m === "object") {
		const o = m as { text?: unknown; output?: unknown };
		if (typeof o.output === "string") return o.output;
		if (typeof o.text === "string") return o.text;
	}
	try {
		return JSON.stringify(m) ?? "";
	} catch {
		return "";
	}
};

/** Captured wire messages are normalized to {kind: user|assistant|tool|system}
 *  by captureWireMessages — classify on that, not on provider shapes. */
const roleOf = (m: unknown): string => {
	if (m && typeof m === "object" && "kind" in (m as object)) return String((m as { kind: unknown }).kind);
	if (m && typeof m === "object" && "role" in (m as object)) return String((m as { role: unknown }).role);
	return "other";
};

/** Short fingerprint of a tool-result payload for cross-turn persistence tracking. */
const fingerprint = (s: string): string => (s.length > 400 ? s.slice(0, 200) + s.slice(-200) : s);

export function measureWire(events: SessionEvent[]): WireMeasurements {
	const requests = events.filter((e): e is Extract<SessionEvent, { type: "model.request" }> => e.type === "model.request");
	const turns: WireTurnMeasure[] = [];
	// tool-output segments per turn: fingerprints + sizes, for persistence tracking
	const perTurnToolSegs: { turn: number; fp: string; chars: number }[][] = [];

	for (const req of requests) {
		const bytes = { system: 0, user: 0, assistant: 0, tool: 0, other: 0, total: 0 };
		const segs: { turn: number; fp: string; chars: number }[] = [];
		if (req.system) bytes.system += req.system.length;
		for (const m of req.messages ?? []) {
			const text = wireText(m);
			const role = roleOf(m);
			const n = text.length;
			bytes.total += n;
			if (role === "system" || role === "developer") bytes.system += n;
			else if (role === "user") bytes.user += n;
			else if (role === "assistant") bytes.assistant += n;
			else if (role === "tool") {
				bytes.tool += n;
				// Split multi-result messages coarsely: one segment per message is
				// sufficient for persistence tracking at the fidelity we report.
				if (n > 80) segs.push({ turn: req.turn, fp: fingerprint(text), chars: n });
			} else bytes.other += n;
		}
		bytes.total += bytes.system;
		perTurnToolSegs.push(segs);
		turns.push({ turn: req.turn, purpose: req.purpose, bytes, messageCount: req.messages?.length ?? 0 });
	}

	// Persistence: for each segment, does its fingerprint reappear in a later turn?
	let outputsSeen = 0;
	let verbatim = 0;
	let elided = 0;
	const retainedFractions: number[] = [];
	for (let i = 0; i < perTurnToolSegs.length; i++) {
		for (const seg of perTurnToolSegs[i]!) {
			outputsSeen++;
			let best = 0;
			for (let j = i + 1; j < perTurnToolSegs.length; j++) {
				// A later turn's full wire is not segment-aligned — approximate by
				// substring presence in any later segment or its absence everywhere.
				const hit = perTurnToolSegs[j]!.find((s) => s.fp === seg.fp || s.fp.includes(seg.fp.slice(0, 100)));
				if (hit) best = Math.max(best, hit.chars / seg.chars);
			}
			if (best >= 0.9) verbatim++;
			else if (best > 0) retainedFractions.push(best);
			else elided++;
		}
	}
	retainedFractions.sort((a, b) => a - b);

	// Reasoning coverage — from model.response events per turn.
	const responses = events.filter((e) => e.type === "model.response");
	// Reasoning lives in the response's provider items (type "reasoning") — the
	// text field alone misses encrypted-blob reasoning entirely. A reasoning
	// item with an empty summary array and encrypted_content is provider-
	// encrypted reasoning: present but unreadable, a provider reality the
	// report must surface honestly rather than count as thinking the user saw.
	const reasoningItems = (e: SessionEvent): { encrypted: boolean; emptySummary: boolean }[] => {
		if (e.type !== "model.response") return [];
		const items = (e as { providerItems?: { items?: { type?: string; summary?: unknown[]; encrypted_content?: string }[] } }).providerItems?.items ?? [];
		return items
			.filter((i) => i.type === "reasoning")
			.map((i) => ({ encrypted: !!i.encrypted_content, emptySummary: !i.summary || i.summary.length === 0 }));
	};
	const withReasoning = responses.filter((e) => (e.type === "model.response" && e.reasoning?.trim()) || reasoningItems(e).length > 0).length;
	const encrypted = responses.reduce((a, e) => a + reasoningItems(e).filter((r) => r.encrypted).length, 0);
	const emptySummary = responses.reduce((a, e) => a + reasoningItems(e).filter((r) => r.emptySummary).length, 0);

	// Board + memory activity.
	const taskEvents = events.filter((e) => e.type.startsWith("task.")).length;
	const stepEvents = events.filter((e) => e.type.startsWith("step.")).length;
	const tasksTouched = new Set(events.filter((e) => "taskId" in e || "task" in e).map((e) => ("task" in e && e.task ? (e.task as { id: string }).id : (e as { taskId?: string }).taskId)).filter(Boolean)).size;
	const recaps = events.filter((e) => e.type === "context.recap").length;
	const compactions = events.filter((e) => e.type === "context.compaction").length;
	const closeouts = events.filter((e) => e.type === "context.closeout").length;
	const compactionFailures = events.filter((e) => e.type === "context.compaction_failed").length;
	const reductionLevels = [...new Set(events.filter((e) => e.type === "context.manifest").map((e) => (e as { manifest?: { reductionLevel?: string } }).manifest?.reductionLevel).filter((x): x is string => !!x))];

	// Tool output sizes per tool.
	const byTool = new Map<string, number[]>();
	for (const e of events) {
		if (e.type !== "tool.finished") continue;
		const arr = byTool.get(e.name) ?? [];
		arr.push(e.output?.length ?? 0);
		byTool.set(e.name, arr);
	}
	const toolOutputSizes: WireMeasurements["toolOutputSizes"] = {};
	for (const [name, sizes] of byTool) {
		sizes.sort((a, b) => a - b);
		toolOutputSizes[name] = { calls: sizes.length, medianChars: sizes[Math.floor(sizes.length / 2)] ?? 0, maxChars: sizes.at(-1) ?? 0 };
	}

	const totalBytes = turns.reduce((a, t) => a + t.bytes.total, 0) || 1;
	const sum = (k: "system" | "user" | "assistant" | "tool") => turns.reduce((a, t) => a + t.bytes[k], 0);
	return {
		turns,
		composition: {
			systemShare: sum("system") / totalBytes,
			userShare: sum("user") / totalBytes,
			assistantShare: sum("assistant") / totalBytes,
			toolShare: sum("tool") / totalBytes,
		},
		toolOutputPersistence: {
			outputsSeen,
			verbatimInLaterTurn: verbatim,
			elidedInLaterTurn: elided,
			medianRetainedFraction: retainedFractions[Math.floor(retainedFractions.length / 2)] ?? 0,
		},
		reasoning: { turnsWithReasoning: withReasoning, totalTurns: responses.length, encrypted, emptySummary },
		boardUpdates: { taskEvents, stepEvents, tasksTouched },
		memory: { recaps, compactions, closeouts, compactionFailures, reductionLevels },
		toolOutputSizes,
	};
}
