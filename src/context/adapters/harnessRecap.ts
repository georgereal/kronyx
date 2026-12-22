/**
 * Shared interaction-history compactor for harness execution. The durable raw
 * transcript remains in the execution ledger; this module creates the compact
 * model-written recap and the CompactionRecord that describes it.
 */

import type { ModelPort, ModelResponse, Usage } from "../../harness/core/contracts";
import type { RecapCtx } from "../../harness/core/policies/recap";
import { emptyLedger, WRITE_ISH } from "../../harness/core/taskLedger";
import type { HarnessState, Message } from "../../harness/core/projections";
import { stripBoardEchoes } from "../../harness/core/runner";
import { SHELL_TOOL_NAMES } from "../../harness/tools/readOnly";
import { isVerificationCommand } from "../../harness/tools/verification";
import type { CompactionRecord } from "../contracts/compaction";
import { countTokens } from "../budget/tokenCounter";
import { PRESSURE_SHARE } from "./harnessProjection";
import { zeroComponentVersions } from "../contracts/execution";

export const RECAP_SYSTEM = [
	"You write a brief for the SAME agent to continue this coding task. It is not a narrative of the transcript.",
	"Write in third person about the work, not the agent's feelings ('The agent edited X', never 'I'm stuck').",
	"State facts with seq numbers. Harness refusals are transient responses to a specific call, never current limitations —",
	"do not record 'reads are refused' or 'compile is refused' as state.",
	"Always include the most recent build/test command, its pass/fail, and its first error lines verbatim.",
	"In at most 300 words of compact prose cover: what was being done and its live state; intentions and next steps;",
	"remaining work and the criteria for completion; files read or changed, with paths; errors and their resolutions;",
	"and pointers to details the agent can recover with log_slice by seq. An earlier recap, if present, comes first and must be kept.",
].join(" ");

const LINE_CAP = 1500;
/** Tighter per-result caps tried in order when the transcript would not fit the recap call itself. */
const LINE_CAPS = [LINE_CAP, 600, 200, 80] as const;
/** Share of the input budget the recap transcript may use; the rest covers its system prompt and the reply. */
const TRANSCRIPT_SHARE = 0.8;

export function transcriptOf(prior: string | undefined, chunk: readonly Message[], lineCap: number = LINE_CAP): string {
	const lines = chunk.map((m) => {
		switch (m.kind) {
			case "user":
				return `user (seq ${m.seq}): ${m.text}`;
			case "assistant":
				return `assistant (seq ${m.seq}): ${m.text}${m.toolCalls.length ? ` [calls: ${m.toolCalls.map((c) => c.name).join(", ")}]` : ""}`;
			case "tool": {
				// Harness refusals are per-call verdicts, not durable state — the
				// recap writer must never carry "compile is refused" forward as a
				// fact. Name the rule and mark it transient; the body is noise.
				const refusal = /^Refused by ([^:]+):/.exec(m.output);
				if (!m.ok && refusal) return `tool ${m.name} refused by harness rule ${refusal[1]} (seq ${m.seq}) — transient, not a capability limit`;
				return `tool ${m.name} ${m.ok ? "ok" : "failed"} (seq ${m.seq}): ${m.output.slice(0, lineCap)}`;
			}
			case "system":
				return `system: ${m.text}`;
		}
	});
	return [prior ? `Earlier recap:\n${prior}` : "", ...lines].filter(Boolean).join("\n");
}

/**
 * The largest chunk, at the loosest cap, whose transcript fits `maxTokens`. The projection shows older
 * results as pointers but the transcript quotes them, so a session spanning many runs can need far more
 * tokens here than the request that triggered the recap. When even the tightest cap is too big, the
 * oldest half is recapped first and the next turn's pressure check covers the rest.
 */
export function fitTranscript(prior: string | undefined, chunk: readonly Message[], maxTokens: number): { chunk: readonly Message[]; lineCap: number } {
	for (let part = chunk; ; part = part.slice(0, Math.ceil(part.length / 2))) {
		for (const lineCap of LINE_CAPS) if (countTokens(transcriptOf(prior, part, lineCap)) <= maxTokens) return { chunk: part, lineCap };
		if (part.length <= 1) return { chunk: part, lineCap: LINE_CAPS[LINE_CAPS.length - 1]! };
	}
}

/** One model call (no tools) that returns the brief. Undefined when the model returns nothing. */
/** Model output that still smells like a tool call after stripping — the
 *  recap must be a brief, not a transcript of leaked call syntax. */
const CALL_MARKUP = /<\|tool_|tool_code|default_api\.|<\|tool_call/i;

/** Recap texts under this length after cleanup are unusable as a brief —
 *  a discarded model reply falls back to the deterministic state summary. */
const MIN_RECAP_CHARS = 200;

/** Deterministic recap when the model's reply can't be trusted: objective,
 *  writes, last verification verdict, open work — facts only, no narrative. */
function fallbackRecap(state: HarnessState): string {
	const lines: string[] = [];
	const firstUser = state.messages.find((m) => m.kind === "user");
	if (firstUser) lines.push(`Objective: ${firstUser.text.slice(0, 400)}`);
	const calls = new Map<string, { name: string; input: unknown }>();
	for (const m of state.messages) if (m.kind === "assistant") for (const c of m.toolCalls) calls.set(c.callId, { name: c.name, input: c.input });
	const writes = new Map<string, number>();
	let lastVerify: { command: string; ok: boolean; output: string } | undefined;
	const refusalRules: string[] = [];
	for (const m of state.messages) {
		if (m.kind !== "tool") continue;
		const call = calls.get(m.callId);
		if (m.ok && call && WRITE_ISH.has(call.name)) {
			const path = typeof (call.input as { path?: unknown })?.path === "string" ? String((call.input as { path?: unknown }).path) : "?";
			writes.set(path, (writes.get(path) ?? 0) + 1);
		}
		if (call && SHELL_TOOL_NAMES.has(call.name)) {
			const command = (call.input as { command?: unknown })?.command;
			if (typeof command === "string" && isVerificationCommand(command)) lastVerify = { command, ok: m.ok, output: m.output };
		}
		if (!m.ok) {
			const rule = /^Refused by ([^:]+):/.exec(m.output)?.[1];
			if (rule) refusalRules.push(rule);
		}
	}
	if (writes.size) lines.push(`Files written: ${[...writes.entries()].map(([p, n]) => `${p} ×${n}`).join(", ")}`);
	if (lastVerify) {
		const errors = lastVerify.output.split("\n").filter((l) => /error|fail/i.test(l)).slice(0, 3);
		lines.push(`Last verification: \`${lastVerify.command}\` → ${lastVerify.ok ? "pass" : "fail"}${errors.length ? ` — ${errors.join(" | ").slice(0, 300)}` : ""}`);
	}
	const open: string[] = [];
	for (const id of state.ledger.order) {
		const task = state.ledger.tasks[id];
		if (!task || task.status === "stale" || task.status === "done") continue;
		for (const s of task.steps) if (s.status !== "done" && s.status !== "failed") open.push(`${id}/${s.id}`);
	}
	if (open.length) lines.push(`Open steps: ${open.join(", ")}`);
	if (refusalRules.length) lines.push(`Harness refusals (transient, per-call): ${[...new Set(refusalRules)].slice(-3).join(", ")}`);
	return lines.join("\n");
}

export async function makeRecap(
	model: ModelPort,
	prior: string | undefined,
	chunk: readonly Message[],
	signal?: AbortSignal,
	onRequest?: (request: { system: string; messages: { kind: "user"; text: string; seq: number }[] }) => Promise<void>,
	state?: HarnessState,
	onResponse?: (response: ModelResponse) => Promise<void>,
	lineCap?: number,
): Promise<{ text: string; usage?: Usage; modelGenerated: boolean } | undefined> {
	const request = {
		system: RECAP_SYSTEM,
		messages: [{ kind: "user" as const, text: transcriptOf(prior, chunk, lineCap), seq: 0 }],
	};
	await onRequest?.(request);
	const response = await model.complete({
		turn: 0,
		system: request.system,
		messages: request.messages,
		ledger: emptyLedger(),
		tools: [],
		...(signal ? { signal } : {}),
	});
	await onResponse?.(response);
	// The reply is user-channel text from the same model that just leaked call
	// syntax mid-run — strip it the same way the chat surface does, and fall
	// back to a deterministic recap when what remains can't serve as a brief.
	const cleaned = stripBoardEchoes(response.text).trim();
	if (cleaned.length >= MIN_RECAP_CHARS && !CALL_MARKUP.test(cleaned))
		return { text: cleaned, modelGenerated: true, ...(response.usage ? { usage: response.usage } : {}) };
	const fallback = state ? fallbackRecap(state) : "";
	if (fallback) return { text: fallback, modelGenerated: false, ...(response.usage ? { usage: response.usage } : {}) };
	return cleaned ? { text: cleaned, modelGenerated: true, ...(response.usage ? { usage: response.usage } : {}) } : undefined;
}

function harnessComponentVersions(state: RecapCtx["state"]) {
	const versions = zeroComponentVersions();
	versions.planVersion = state.ledger.order.length;
	versions.toolResultVersion = state.messages.filter((m) => m.kind === "tool").length;
	versions.validationVersion = state.verdicts.length;
	versions.compactionVersion = state.compactions.length + (state.recap ? 1 : 0);
	return versions;
}

/**
 * Current trigger logic: manual compact or real context pressure. Task
 * completion alone intentionally does not trigger interaction compaction.
 * Pressure is measured in real tokens against the usable input budget — the
 * caller passes the measured cost of the next invocation, so the trigger does
 * not depend on provider-reported usage being present or accurate.
 * Emits both the model-facing recap event and the durable compaction record.
 */
export async function maybeHarnessRecap(ctx: RecapCtx): Promise<void> {
	// recapEnabled === false: no automatic recaps at all — a forced (manual
	// Compact) request still applies, and hard-budget enforcement remains the
	// overflow safety the projection owns.
	if (ctx.recapEnabled === false && !ctx.forced) return;
	const pressured = ctx.lastInputTokens >= ctx.context.budgetTokens * PRESSURE_SHARE;
	if (!ctx.forced && !pressured) return;
	const target = Math.max(0, ctx.state.messages.length - ctx.context.keepRecentMessages);
	const covered = ctx.state.recap?.covers ?? 0;
	if (target <= covered) return;
	const { chunk, lineCap } = fitTranscript(ctx.state.recap?.text, ctx.state.messages.slice(covered, target), ctx.context.budgetTokens * TRANSCRIPT_SHARE);
	const boundary = covered + chunk.length;
	let recap: Awaited<ReturnType<typeof makeRecap>>;
	try {
		recap = await makeRecap(ctx.model, ctx.state.recap?.text, chunk, ctx.signal, ctx.onModelRequest, ctx.state, ctx.onModelResponse, lineCap);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		await ctx.emit({ type: "steer.note", rule: "context.recap", text: `compaction failed — continuing without it (${message})` });
		// Durable, user-visible: compaction failure means the input curve keeps
		// growing — exactly the silent degradation the failure-soft steer note
		// masked in production. The consecutive counter lets the surface
		// distinguish a transient retry from a chain break.
		await ctx.emit({ type: "context.compaction_failed", error: message.slice(0, 300), consecutive: ctx.state.compactionFailures + 1 });
		return;
	}
	if (!recap) return;
	const recapSeq = ctx.state.lastSeq + 1;
	await ctx.emit({ type: "context.recap", covers: boundary, text: recap.text, scope: "interaction_history", ...(recap.usage ? { usage: recap.usage } : {}) });
	const seqs = chunk.map((m) => m.seq).filter((seq): seq is number => seq !== undefined);
	const record: CompactionRecord = {
		schemaVersion: 1,
		compactionId: `cmp-${ctx.runId ?? "run"}-${boundary}-${recapSeq}`,
		scope: "interaction_history",
		sourceEventRange: { from: seqs[0] ?? 1, to: seqs.at(-1) ?? Math.max(1, ctx.state.lastSeq) },
		summaryRef: `execution://seq/${recapSeq}`,
		preservedReferences: chunk.flatMap((m) => (m.kind === "tool" && m.envelope ? [m.envelope.evidenceRef] : [])).slice(0, 50),
		createdAt: new Date().toISOString(),
		version: ctx.state.compactions.length + 1,
		componentVersions: harnessComponentVersions(ctx.state),
		modelGenerated: recap.modelGenerated,
	};
	await ctx.emit({ type: "context.compaction", record });
}
