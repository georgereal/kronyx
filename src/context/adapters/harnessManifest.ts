import type { ContextComponentType, ContextManifest } from "../contracts/context";
import { countJsonTokens, countTokens } from "../budget/tokenCounter";
import { zeroComponentVersions } from "../contracts/execution";
import type { ContextManifestRequest } from "../../harness/core/policies/context";
import type { StrategyCtx } from "../../harness/core/policies/requestStrategy";
import type { HarnessState, Message } from "../../harness/core/projections";
import { hashText } from "../../harness/core/canonical";
import { PRESSURE_SHARE, WRITE_TOOLS, countMessagesTokens, executionStateNote, inferHarnessPurpose, taskBoard } from "./harnessProjection";

export { inferHarnessPurpose };

function messageTokens(messages: readonly Message[]): { total: number; toolIds: string[]; boardTokens: number; omissionRefs: string[] } {
	const total = countMessagesTokens(messages);
	const toolIds: string[] = [];
	const omissionRefs: string[] = [];
	let boardTokens = 0;
	for (const message of messages) {
		if (message.kind === "tool") {
			toolIds.push(message.callId);
			if (/chars elided|tool result digest|tool result elided|superseded tool result/.test(message.output)) omissionRefs.push(`execution://tool/${encodeURIComponent(message.callId)}/full-output`);
		} else if (message.kind === "system" && message.text.startsWith("Task board:")) {
			boardTokens += countTokens(message.text) + 4;
		}
	}
	return { total, toolIds, boardTokens, omissionRefs };
}

const numericHash = (text: string): number => (text ? parseInt(hashText(text).slice(0, 8), 16) : 0);

/**
 * Component versions as change cursors: the seq at which the component last
 * changed, or a content hash where no cursor exists. They are honest equality
 * indicators for cross-manifest diffing — never synthetic counters.
 */
function harnessComponentVersions(state: HarnessState, board: string | undefined) {
	const versions = zeroComponentVersions();
	const toolSeqs = state.messages.filter((m) => m.kind === "tool").map((m) => (m as Extract<Message, { kind: "tool" }>).seq);
	versions.toolResultVersion = toolSeqs.at(-1) ?? 0;
	versions.validationVersion = state.verdicts.at(-1)?.seq ?? 0;
	versions.compactionVersion = state.compactions.length + (state.recap ? 1 : 0);
	versions.planVersion = numericHash(board ?? "");
	versions.taskSummaryVersion = state.recap ? state.recap.covers : 0;
	const inputs = new Map<string, unknown>();
	for (const m of state.messages) {
		if (m.kind !== "assistant") continue;
		for (const call of m.toolCalls) if (!inputs.has(call.callId)) inputs.set(call.callId, call.input);
	}
	const writes = state.messages.filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool" && m.ok && WRITE_TOOLS.test(m.name));
	versions.fileChangeVersion = writes.at(-1)?.seq ?? 0;
	return versions;
}

/** Builds the per-invocation observability manifest from the exact harness messages selected for the wire. */
export function buildHarnessContextManifest(request: ContextManifestRequest): ContextManifest {
	const counted = messageTokens(request.messages);
	const systemTokens = countTokens(request.system);
	const toolSchemaTokens = countJsonTokens(request.tools);
	const wireInput = counted.total + systemTokens + toolSchemaTokens;
	const outputReserve = request.outputReserveTokens ?? 8_000;
	const note = executionStateNote(request.state);
	const noteTokens = note ? countTokens(note) + 4 : 0;
	const byComponent: Partial<Record<ContextComponentType, number>> = {
		system_instructions: systemTokens,
		capability_instructions: toolSchemaTokens,
		interaction_tail: Math.max(0, counted.total - counted.boardTokens - noteTokens),
	};
	if (counted.boardTokens) byComponent.active_plan = counted.boardTokens;
	if (noteTokens) byComponent.execution_state = noteTokens;
	const board = taskBoard(request.state, request.runId);
	const componentVersions = harnessComponentVersions(request.state, board);
	const compactionApplied = request.compactionApplied ?? (request.forcedCompaction === true || request.budgetPressure === true);
	const effectiveInput = request.effectiveInputTokens ?? wireInput;
	return {
		schemaVersion: 1,
		invocationId: `inv-${request.runId}-${request.turn}-${request.state.lastSeq + 1}`,
		sessionId: request.sessionId ?? request.runId,
		runId: request.runId,
		turn: request.turn,
		purpose: request.purpose ?? inferHarnessPurpose(request.state),
		providerId: request.providerId ?? "unknown",
		modelId: request.modelId ?? "unknown",
		payloadMode: request.payloadMode,
		contextVersion: Math.max(1, request.state.lastSeq),
		componentVersions,
		includedEvents: request.state.lastSeq ? [`execution://seq/1-${request.state.lastSeq}`] : [],
		includedToolResults: counted.toolIds,
		retrievedRepositoryItems: [],
		compactionApplied,
		compactionAuthority: request.compactionAuthority ?? (compactionApplied ? "local" : "none"),
		compactionRecords: request.state.compactions.map((c) => c.compactionId).filter(Boolean),
		inputTokenCount: effectiveInput,
		effectiveInputTokenCount: effectiveInput,
		wireInputTokenCount: wireInput,
		tokenBreakdown: {
			totalInput: effectiveInput,
			effectiveInput,
			wireInput,
			outputReserve,
			byComponent,
			estimationMethod: "tokenizer",
		},
		outputTokenReservation: outputReserve,
		estimationMethod: "tokenizer",
		omittedContent: [
			...counted.omissionRefs.map((reference) => ({ reference, reason: "full output retained in ledger; compact representation included" })),
			...(request.overBudget
				? [{ reference: `execution://invocation/inv-${request.runId}-${request.turn}`, reason: `critical budget violation: input exceeds the usable budget even at reduction level ${request.reductionLevel ?? 0}; fixed instructions and paired tool state cannot be reduced further` }]
				: []),
			...(request.reductionLevel
				? [{ reference: `execution://invocation/inv-${request.runId}-${request.turn}-reduction`, reason: `priority reduction level ${request.reductionLevel} applied: older evidence collapsed to recovery pointers` }]
				: []),
		],
		...(request.contextWindow ? { contextWindow: request.contextWindow } : {}),
		...(request.recapEnabled === false ? { recapEnabled: false } : {}),
		truncationApplied: counted.omissionRefs.length > 0 || request.overBudget === true,
		createdAt: new Date().toISOString(),
	};
}

/** Safety valve for the wire capture: full text is the point, but a single
 *  pathological string must not multiply across every turn of a long run. */
const CAPTURE_STRING_CAP = 100_000;

const capCaptured = (s: string): string =>
	s.length <= CAPTURE_STRING_CAP ? s : `${s.slice(0, CAPTURE_STRING_CAP)}\n[… ${s.length - CAPTURE_STRING_CAP} chars elided in capture; full content is in the execution ledger]`;

/** Deep-copies the exact wire messages into JSON-safe capture form: image data
 *  is stripped (already durable on the user.input event), strings verbatim up
 *  to the safety cap. Observability-only — never model-facing. */
export function captureWireMessages(messages: readonly Message[]): unknown[] {
	return messages.map((m) => {
		if (m.kind === "user") return { kind: "user", text: capCaptured(m.text), seq: m.seq, ...(m.images?.length ? { images: m.images.map((i) => `[image ${i.mediaType}]`) } : {}) };
		if (m.kind === "assistant") return { kind: "assistant", text: capCaptured(m.text), toolCalls: m.toolCalls, seq: m.seq };
		if (m.kind === "tool") return { kind: "tool", callId: m.callId, name: m.name, ok: m.ok, output: capCaptured(m.output), seq: m.seq };
		return { kind: "system", text: capCaptured(m.text), ...(m.seq !== undefined ? { seq: m.seq } : {}) };
	});
}

/** Strategy glue: ask the injected context policy/manager for the manifest, then append it as a durable event. */
/** Behaviors already flagged with a context.window-fallback note (once per run). */
const fallbackNoted = new WeakSet<object>();

export async function emitHarnessContextManifest(
	ctx: StrategyCtx,
	messages: readonly Message[],
	payloadMode: ContextManifestRequest["payloadMode"],
	opts: { compactionApplied?: boolean; compactionAuthority?: "local" | "provider" | "none"; purpose?: ContextManifestRequest["purpose"]; reductionLevel?: number; overBudget?: boolean } = {},
): Promise<ContextManifest> {
	// Token accounting uses the same measuring stick as budget enforcement.
	// For conversation deltas the wire payload is only the unsynced tail, while
	// the effective context is the full projected state the server-side
	// conversation is supposed to represent — measured honestly, never equated.
	const wireTokens = countMessagesTokens(messages) + countTokens(ctx.system) + countJsonTokens(ctx.tools);
	let effectiveInputTokens = wireTokens;
	if (payloadMode === "conversation-delta") {
		const full = ctx.behavior.context.build(ctx.state, ctx.offered, ctx.system, ctx.runId);
		effectiveInputTokens = full.estimatedInputTokens ?? wireTokens;
	}
	const budgetPressure = wireTokens >= ctx.behavior.context.budgetTokens * PRESSURE_SHARE;
	const request: ContextManifestRequest = {
		state: ctx.state,
		tools: ctx.tools,
		system: ctx.system,
		turn: ctx.turn,
		runId: ctx.runId,
		...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
		messages,
		payloadMode,
		...(opts.purpose ? { purpose: opts.purpose } : {}),
		...(ctx.model.identity?.providerId ? { providerId: ctx.model.identity.providerId } : {}),
		...(ctx.model.identity?.modelId ? { modelId: ctx.model.identity.modelId } : {}),
		...(opts.compactionApplied !== undefined ? { compactionApplied: opts.compactionApplied } : {}),
		...(opts.compactionAuthority ? { compactionAuthority: opts.compactionAuthority } : {}),
		outputReserveTokens: ctx.behavior.context.outputReserveTokens,
		effectiveInputTokens,
		...(opts.reductionLevel ? { reductionLevel: opts.reductionLevel } : {}),
		...(opts.overBudget ? { overBudget: opts.overBudget } : {}),
		...(ctx.behavior.contextWindow ? { contextWindow: ctx.behavior.contextWindow } : {}),
		...(ctx.behavior.recapEnabled === false ? { recapEnabled: false } : {}),
		budgetPressure,
		forcedCompaction: ctx.recap.forced,
	};
	// The exact wire input, captured before the call — observability-only, so a
	// later "what did the model see" question is answered by the ledger, not by
	// reconstruction. Emitted ahead of the manifest so ordering matches the wire.
	await ctx.emit({
		type: "model.request",
		turn: ctx.turn,
		payloadMode,
		...(opts.purpose ? { purpose: opts.purpose } : {}),
		messages: captureWireMessages(messages),
		// ask_user is appended to the loop's executable set (turnTools) even when
		// it isn't in the spec list — it is always callable, so it belongs in the
		// trace of what the model could do.
		tools: [...ctx.tools.map((t) => t.name), "ask_user"],
		...(ctx.hiddenTools?.length ? { hiddenTools: [...ctx.hiddenTools] } : {}),
		...(ctx.stripped ? { stripped: true } : {}),
		...(ctx.implementationStartLocked ? { implementationStartLocked: true } : {}),
		...(ctx.controls ? { controls: ctx.controls } : {}),
	});
	const manifest = ctx.behavior.context.manifest ? await ctx.behavior.context.manifest(request) : buildHarnessContextManifest(request);
	await ctx.emit({ type: "context.manifest", manifest });
	// A fallback window is never silent: one harness.error per behavior (≈per
	// run) marks that the budget came from the 32k default because neither
	// settings nor a catalog lookup knew this model's real window.
	if (manifest.contextWindow?.source === "fallback" && !fallbackNoted.has(ctx.behavior)) {
		fallbackNoted.add(ctx.behavior);
		await ctx.emit({ type: "harness.error", site: "context.window-fallback", message: `context window unknown for this model — budgeting against the ${manifest.contextWindow.tokens} fallback` }).catch(() => undefined);
	}
	return manifest;
}
