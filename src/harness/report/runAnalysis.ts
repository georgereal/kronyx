/**
 * Run analysis — the shared measurement instrument. Pure over the durable
 * event stream: the eval's gates and the IDE harness panel's per-run checks
 * compute identical numbers because both run through this module. Extracted
 * from eval/engine.ts so production runs are measured by the same criteria
 * the eval verifies.
 */

import type { SessionEvent } from "../core/contracts";
import type { RunViewEvent } from "../../agent/types";
import { toViewEvents } from "../core/runner";
import { PROVEN } from "../core/taskLedger";

export interface Analysis {
	turns: number;
	inputTokensPerTurn: number[];
	totalInputTokens: number;
	firstTurnInputTokens: number;
	inputGrowthRatio: number;
	fixedOverheadTokens: { system?: number; capabilities?: number };
	reasoning: { present: number; encrypted: number; emptySummary: number };
	tasks: { id: string; title: string; status: string; steps: { text: string; status: string }[] }[];
	stepsClosedBySignal: number;
	stepsClosedByModel: number;
	steeringInterventions: number;
	refusals: number;
	loopVerdicts: string[];
	toolCalls: Record<string, number>;
	finalText: string;
	boardRefsInText: boolean;
	permissionQuestion: boolean;
	savePlanCalled: boolean;
	writeToolsRun: string[];
	status: string;
	reason?: string;
	wallMs: number;
	// chat alignment: what the user would actually see, replayed through toViewEvents
	view: {
		assistantTexts: number;
		finalAssistantText: string;
		reasoningEvents: number;
		toolStarted: number;
		toolFinished: number;
		unpairedToolStarts: number;
		planReadyPath?: string;
		usageEvents: number;
		boardEchoLeaks: number;
		blockedInfos: string[];
		suggestionsInFinalText: string[];
	};
	approvals: { name: string; decision: string }[];
	readsWithApproval: string[];
	divergence: { episodes: number; tasks: { id: string; status: string }[] };
	contextShape: {
		manifests: number;
		maxTurnInput: number;
		reductionLevels: string[];
		overBudget: boolean;
		modelRequestEvents: number;
	};
	envelopes: { finished: number; withEnvelope: number; oversizedOutputs: number };
	boardTiming: { createdBeforeFirstTurn: boolean; stepCloseLags: number[] };
	behavior: {
		rereadRatio: number;
		verificationAfterGreenRatio: number;
		manualCloseRatio: number;
		boardChurnPerTask: number;
		groundingReads: number;
	};
	finishRefusalCorrect: boolean;
	textToolCallSteered: boolean;
	steering: {
		boardGreenSeq: number;
		turnsAfterGreen: number;
		momentumNotes: number;
		momentumFiresWhenGreen: boolean;
		momentumNoFalseFire: boolean;
		mirrorNotes: number;
	};
}

/** Structural input — LiveRun in the eval satisfies it, and the IDE panel
 *  passes events + outcome straight from the session log. Approvals are a
 *  live-run capture (not in the durable events), so they default empty. */
export interface AnalyzeInput {
	outcome: { status: string; reason?: string };
	events: SessionEvent[];
	wallMs: number;
	approvals?: { name: string; input: unknown; decision: string }[];
}

export function analyze(run: AnalyzeInput): Analysis {
	const events = run.events;
	const usageTurns: number[] = [];
	let reasoningPresent = 0;
	let reasoningEncrypted = 0;
	let reasoningEmptySummary = 0;
	const toolCalls: Record<string, number> = {};
	const writeToolsRun: string[] = [];
	let finalText = "";
	let savePlanCalled = false;

	for (const e of events) {
		if (e.type === "model.response") {
			const u = (e as { usage?: { inputTokens?: number } }).usage;
			if (u?.inputTokens) usageTurns.push(u.inputTokens);
			// Reasoning items ride in providerItems (the verbatim replay payload) —
			// plus the accumulated reasoning summary text on the event itself.
			const items = ((e as { providerItems?: { items?: unknown[] } }).providerItems?.items ?? (e as { items?: unknown[] }).items) ?? [];
			for (const item of items) {
				const it = item as { type?: string; encrypted_content?: string; summary?: { text?: string }[] };
				if (it.type === "reasoning") {
					reasoningPresent++;
					if (it.encrypted_content) reasoningEncrypted++;
					if ((it.summary ?? []).every((s) => !s.text) && !(e as { reasoning?: string }).reasoning) reasoningEmptySummary++;
				}
			}
			const calls = (e as { toolCalls?: { name: string }[] }).toolCalls ?? [];
			for (const c of calls) {
				toolCalls[c.name] = (toolCalls[c.name] ?? 0) + 1;
				if (["write_file", "edit_file", "append_file", "insert_lines", "replace_lines", "undo_edit", "file_editor"].includes(c.name)) writeToolsRun.push(c.name);
				if (c.name === "save_plan") savePlanCalled = true;
			}
			const text = (e as { text?: string }).text;
			if (text?.trim()) finalText = text;
		}
	}

	// final board state
	const tasks = new Map<string, { id: string; title: string; status: string; steps: { text: string; status: string }[] }>();
	const stepIndex = new Map<string, { signalClosed: boolean; modelClosed: boolean }>();
	for (const e of events) {
		if (e.type === "task.created") {
			const t = (e as { task: { id: string; title: string; status: string; steps: { id: string; text: string; status: string }[] } }).task;
			if (!t.id.startsWith("x")) tasks.set(t.id, { id: t.id, title: t.title, status: t.status, steps: t.steps.map((s) => ({ text: s.text, status: s.status })) });
		} else if (e.type === "task.updated") {
			const u = e as { taskId?: string; id?: string; to?: string };
			const t = tasks.get(u.taskId ?? u.id ?? "");
			if (t && u.to) t.status = u.to;
		} else if (e.type === "step.updated") {
			const u = e as { taskId?: string; stepId?: string; to?: string; status?: string; callIds?: string[]; reason?: string };
			const key = `${u.taskId}/${u.stepId}`;
			const cur = stepIndex.get(key) ?? { signalClosed: false, modelClosed: false };
			if ((u.to ?? u.status) === "done") {
				// harness auto-close events carry callIds attached by the evidence policy;
				// model-driven closes come through task_step_update tool calls.
				cur.signalClosed = true;
				stepIndex.set(key, cur);
			}
		}
	}
	// attribute step closure: model-driven task_step_update calls vs harness auto-close
	const modelCloses = toolCalls["task_step_update"] ?? 0;
	const totalDone = [...stepIndex.values()].filter((s) => s.signalClosed).length;

	// apply step statuses onto tasks by scanning events in order (steps identified within their task object)
	for (const e of events) {
		if (e.type !== "step.updated") continue;
		const u = e as { taskId?: string; stepId?: string; to?: string };
		const t = tasks.get(u.taskId ?? "");
		if (!t) continue;
		const idx = Number((u.stepId ?? "").replace("s", "")) - 1;
		if (t.steps[idx] && u.to) t.steps[idx]!.status = u.to;
	}

	const manifests = events.filter((e) => e.type === "context.manifest") as { manifest?: { purpose?: string; tokenBreakdown?: { byComponent?: Record<string, number> } } }[];
	const work = manifests.find((m) => m.manifest?.purpose !== "planning") ?? manifests[0];
	const comp = work?.manifest?.tokenBreakdown?.byComponent ?? {};
	const steering = events.filter((e) => e.type === "steer.note").length;
	const refusals = events.filter((e) => e.type === "stop.refused").length + events.filter((e) => e.type === "tool.finished" && typeof (e as { output?: unknown }).output === "string" && ((e as unknown as { output: string }).output.includes("Denied") || (e as unknown as { output: string }).output.includes("not available"))).length;
	const verdicts = events.filter((e) => e.type === "loop.verdict").map((e) => (e as { verdict?: string }).verdict ?? "?");
	const permissionQuestion = /shall i|would you like me to|do you want me to|should i proceed|wait for your/i.test(finalText);
	// Measured on the raw model text — model-compliance signal. The user-facing
	// guarantee is asserted separately on the stripped view text.
	const boardRefs = /\bt\d+\b|\bs\d+\b|task board/i.test(finalText);

	// ---- chat alignment: replay the durable events through the same view
	// projection the chat window uses, then inspect what the user would see.
	const st = { turn: 0, runStart: 0, lastText: "", starts: new Map<string, number>(), usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, taskTitles: new Map<string, string>(), taskSteps: new Map<string, Map<string, string>>(), blocked: [] as { taskId: string; reason: string }[] };
	const viewEvents: RunViewEvent[] = [];
	for (const e of events) viewEvents.push(...toViewEvents(e as never, st as never, 0, false));
	const assistantViews = viewEvents.filter((v) => v.type === "assistant-text") as { text: string }[];
	const finalAssistantText = assistantViews.at(-1)?.text ?? "";
	const startedIds = new Set(viewEvents.filter((v) => v.type === "tool-started").map((v) => (v as { id: string }).id));
	const finishedIds = new Set(viewEvents.filter((v) => v.type === "tool-finished").map((v) => (v as { id: string }).id));
	const echoLeaks = assistantViews.filter((v) => /^-\s+[ts]\d+\s+\[/m.test(v.text)).length;
	const planReady = viewEvents.find((v) => v.type === "plan-ready") as { path?: string } | undefined;
	const blockedInfos = viewEvents.filter((v) => (v.type as string) === "task-blocked" || (v.type === "info" && /blocked/i.test((v as { text?: string }).text ?? ""))).map((v) => JSON.stringify(v).slice(0, 160));
	const sugMatch = /```suggestions\s*\n([\s\S]*?)```/.exec(finalAssistantText);
	const suggestionsInFinalText = sugMatch ? sugMatch[1]!.split("\n").map((l) => l.trim()).filter(Boolean) : [];

	// ---- divergence episodes (harness-synthesized x-tasks)
	const xTasks = new Map<string, string>();
	for (const e of events) {
		if (e.type === "task.created") {
			const t = (e as { task: { id: string; origin?: string; status: string } }).task;
			if (t.id.startsWith("x") || t.origin === "divergence") xTasks.set(t.id, t.status);
		} else if (e.type === "task.updated") {
			const u = e as { id?: string; to?: string };
			if (u.id && xTasks.has(u.id) && u.to) xTasks.set(u.id, u.to);
		}
	}

	// ---- context shape: reduction levels, budget honesty, wire captures
	const allManifests = events.filter((e) => e.type === "context.manifest") as { manifest?: { reductionLevel?: string; overBudget?: boolean } }[];
	const reductionLevels = [...new Set(allManifests.map((m) => m.manifest?.reductionLevel ?? "unknown"))];
	const overBudget = allManifests.some((m) => m.manifest?.overBudget === true);
	const modelRequestEvents = events.filter((e) => e.type === "model.request").length;

	// ---- tool result envelope quality
	const finished = events.filter((e) => e.type === "tool.finished") as { envelope?: unknown; output?: string }[];
	const withEnvelope = finished.filter((e) => e.envelope).length;
	const oversizedOutputs = finished.filter((e) => typeof e.output === "string" && e.output.length > 50_000).length;

	// ---- board timing: planner board exists before the first model response,
	// and step closes track their evidence instead of lagging turns behind.
	const firstResponseSeq = events.find((e) => e.type === "model.response")?.seq ?? Infinity;
	// The reuse short-circuit is a legitimate no-board outcome: the planner
	// declared a saved plan covers the ask, so no board ever exists by design.
	const reuseDeclared = events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "plan.reuse");
	// Tiers that declare no bootstrap board (l3, lean) own planning in the model: no planner board is the contract, not a failure.
	const noBootstrap = events.some((e) => e.type === "harness.control" && (e as { control?: { planning?: { bootstrapBoard?: boolean } } }).control?.planning?.bootstrapBoard === false);
	// Facts-first runs (PLAN-026 phase 4) start with the project facts and a plan request instead of a planner board:
	// the model's first call is the plan, so no board before the first turn is the contract.
	const factsFirst = events.some((e) => e.type === "run.facts" && e.seq < firstResponseSeq);
	const createdBeforeFirstTurn = reuseDeclared || noBootstrap || factsFirst || events.some((e) => e.type === "task.created" && e.seq < firstResponseSeq);
	const stepCloseLags: number[] = [];
	const finishSeqByCallId = new Map<string, number>();
	for (const e of events) if (e.type === "tool.finished") finishSeqByCallId.set((e as { callId: string }).callId, e.seq);
	// Lags measure the harness's evidence tracking — so only harness-attributed
	// auto-closes count. A close is manual when a task_step_update tool call
	// fired in the turn immediately preceding the close event (the model doing
	// the harness's bookkeeping by hand is a behavioral signal, captured in
	// behavior.manualCloseRatio — not evidence lag).
	const manualCloseSeqs = new Set<number>();
	for (const e of events) {
		if (e.type !== "model.response") continue;
		for (const c of (e as { toolCalls?: { name: string }[] }).toolCalls ?? []) {
			if (c.name === "task_step_update") manualCloseSeqs.add(e.seq);
		}
	}
	// Lag measures the harness's evidence-close machinery, so only causally
	// closed steps count: ones whose attached evidence includes a call matching
	// the step's signal tool. A step whose signal never fired closes via
	// cascade/closeout with incidental window attribution — measuring "lag" there
	// mistakes a never-triggered signal for slow evidence tracking. Signal-free
	// steps are excluded by the same test (no signal tool can match).
	const stepSignals = new Map<string, string>();
	for (const e of events) {
		if (e.type !== "task.created") continue;
		const t = (e as { task?: { id?: string; steps?: { id?: string; signal?: { tool?: string } }[] } }).task;
		for (const st of t?.steps ?? []) if (st.signal?.tool) stepSignals.set(`${t?.id}/${st.id}`, st.signal.tool);
	}
	const callTool = new Map<string, string>();
	for (const e of events) {
		if (e.type === "tool.finished") callTool.set((e as { callId?: string }).callId ?? "", (e as { name?: string }).name ?? "");
	}
	const WRITE_TOOLS = new Set(["write_file", "edit_file", "file_editor", "append_file", "insert_lines", "replace_lines", "undo_edit", "apply_patch"]);
	const READ_TOOLS = new Set(["read_file", "read_files"]);
	const signalMatch = (sig: string, tool: string): boolean =>
		tool === sig || (WRITE_TOOLS.has(sig) && WRITE_TOOLS.has(tool)) || (READ_TOOLS.has(sig) && READ_TOOLS.has(tool));
	for (const e of events) {
		if (e.type !== "step.updated") continue;
		const u = e as { to?: string; callIds?: string[]; taskId?: string; stepId?: string };
		if (u.to !== "done" || !u.callIds?.length) continue;
		const sig = stepSignals.get(`${u.taskId}/${u.stepId}`);
		if (!sig || !u.callIds.some((c) => signalMatch(sig, callTool.get(c) ?? ""))) continue;
		const prevResponseSeq = Math.max(0, ...events.filter((x) => x.type === "model.response" && x.seq < e.seq).map((x) => x.seq));
		if (manualCloseSeqs.has(prevResponseSeq)) continue;
		const evidenceSeqs = u.callIds.map((c) => finishSeqByCallId.get(c)).filter((n): n is number => n !== undefined);
		if (evidenceSeqs.length) stepCloseLags.push(e.seq - Math.max(...evidenceSeqs));
	}

	// ---- behavioral signals: the per-model cognition measurements that feed
	// the persistent model-profile store.
	// rereadRatio — fraction of read calls re-reading a path already read.
	const readPaths: string[] = [];
	const cmdCallIds: string[] = [];
	for (const e of events) {
		if (e.type !== "model.response") continue;
		const calls: { name: string; input?: { path?: string }; callId?: string }[] = (e as unknown as { toolCalls?: { name: string; input?: { path?: string }; callId?: string }[] }).toolCalls ?? [];
		for (const c of calls) {
			if (/^(read_file|read_files)/.test(c.name) && c.input?.path) readPaths.push(c.input.path);
			if (c.name === "run_command") cmdCallIds.push(c.callId ?? "");
		}
	}
	const seenPaths = new Set<string>();
	let rereads = 0;
	for (const p of readPaths) { if (seenPaths.has(p)) rereads++; else seenPaths.add(p); }
	const rereadRatio = readPaths.length ? rereads / readPaths.length : 0;

	// verificationAfterGreenRatio — run_command calls finishing after the board
	// went fully done (last step close), as a fraction of all run_command calls.
	const lastStepDoneSeq = Math.max(0, ...events.filter((e) => e.type === "step.updated" && (e as { to?: string }).to === "done").map((e) => e.seq));
	let cmdsAfterGreen = 0;
	let cmdsTotal = 0;
	for (const e of events) {
		if (e.type !== "tool.finished") continue;
		if (!cmdCallIds.includes((e as { callId?: string }).callId ?? "")) continue;
		cmdsTotal++;
		if (lastStepDoneSeq > 0 && e.seq > lastStepDoneSeq) cmdsAfterGreen++;
	}
	const verificationAfterGreenRatio = cmdsTotal ? cmdsAfterGreen / cmdsTotal : 0;

	// groundingReads — investigation calls before the first save_plan (shared
	// definition with computeBehaviorSignals; duplicated here because the eval
	// analyzer predates the shared module — keep them in lockstep).
	const toolCallSeqList: { seq: number; name: string }[] = [];
	for (const e of events) {
		if (e.type !== "model.response") continue;
		for (const c of (e as { toolCalls?: { name: string }[] }).toolCalls ?? []) toolCallSeqList.push({ seq: e.seq, name: c.name });
	}
	const firstSaveSeq2 = Math.min(Infinity, ...toolCallSeqList.filter((c) => c.name === "save_plan").map((c) => c.seq));
	const groundingReads = firstSaveSeq2 === Infinity ? 0
		: toolCallSeqList.filter((c) => c.seq < firstSaveSeq2 && /^(read_file|read_files|search_files|list_files|explore_codebase|read_plan|list_plans)/.test(c.name)).length;

	// manualCloseRatio — model-driven step closes vs total closes.
	const manualCloseRatio = totalDone ? modelCloses / Math.max(1, totalDone) : 0;
	// boardChurnPerTask — board-edit churn normalized by task count.
	const boardChurnPerTask = tasks.size ? ((toolCalls["task_replace"] ?? 0) + (toolCalls["task_step_add"] ?? 0)) / tasks.size : 0;

	// ---- steering correctness: reconstruct when the board went fully green
	// (all non-divergence steps done) and whether the completion-momentum rule
	// fired correctly — the intelligence layer's core contract.
	const stepState = new Map<string, string>(); // taskId/stepId -> status
	const stepIsX = new Set<string>();
	let boardGreenSeq = 0;
	for (const e of events) {
		if (e.type === "task.created") {
			const t = (e as { task: { id: string; origin?: string; steps?: { id: string }[] } }).task;
			for (const s of t.steps ?? []) {
				stepState.set(`${t.id}/${s.id}`, "pending");
				if (t.id.startsWith("x") || t.origin === "divergence") stepIsX.add(`${t.id}/${s.id}`);
			}
		} else if (e.type === "step.updated") {
			const u = e as { taskId?: string; stepId?: string; to?: string };
			stepState.set(`${u.taskId}/${u.stepId}`, u.to ?? "pending");
		} else if (e.type === "task.updated" && e.to === "done" && e.reason?.startsWith(PROVEN)) {
			// A task the harness closes on its checks settles its steps with it.
			for (const k of stepState.keys()) if (k.startsWith(`${e.id}/`)) stepState.set(k, "done");
		}
		if (stepState.size) {
			const relevant = [...stepState.entries()].filter(([k]) => !stepIsX.has(k));
			if (relevant.length && relevant.every(([, v]) => v === "done") && !boardGreenSeq) boardGreenSeq = e.seq;
		}
	}
	const momentumNotes = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "completion.momentum").length;
	const mirrorNotes = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "save_plan.mirror").length;
	const turnsAfterGreen = boardGreenSeq
		? events.filter((e) => e.type === "model.response" && e.seq > boardGreenSeq).length
		: 0;
	// correct firing: board green + work continued past it ⟹ a momentum note exists.
	// no false fire: a momentum note may only exist once the board is green.
	// PLAN-021: either advisory satisfies the firing contract — a green
	// investigation-only board correctly gets informed.replan instead of momentum.
	const advisories = new Set(["informed.replan", "plan.authorship"]);
	const replanNotesGreen = events.filter((e) => e.type === "steer.note" && advisories.has((e as { rule?: string }).rule ?? "")).length;
	// A completion the harness refused (finish.write-evidence, open-work) is not
	// work continuing past green — the challenge is the correct advisory, and a
	// momentum note saying "done" would contradict it.
	const completionChallenged = boardGreenSeq > 0 && events.some((e) => e.type === "stop.refused" && e.seq > boardGreenSeq);
	const momentumFiresWhenGreen = !(boardGreenSeq > 0 && turnsAfterGreen > 0 && !completionChallenged && momentumNotes === 0 && replanNotesGreen === 0);
	const momentumNoFalseFire = !(momentumNotes > 0 && boardGreenSeq === 0);

	// ---- conditional harness invariants: correct harness response to whatever
	// the model did, verifiable in successful and failed runs alike.
	// (a) finishing with open work must have been refused at least once —
	// the bounded release after maxRefusals is by design, silent finish is not.
	// Stale tasks were superseded by task_replace — the harness itself retired
	// them, so they are not open work. Only genuinely unfinished tasks count.
	const openNonX = [...tasks.values()].filter((t) => t.status !== "done" && t.status !== "stale").length;
	const refusalCount = events.filter((e) => e.type === "stop.refused").length;
	// Exception: plan-mode delivery ends the run at save_plan by design — the
	// document is the deliverable, the board staying open is correct there.
	const finishRefusalCorrect = !(run.outcome.status === "completed" && openNonX > 0 && refusalCount === 0 && !savePlanCalled);
	// (b) tool syntax written as text must be detected and steered.
	// Named upstream-parse-failure shapes plus the args-only leak: a bare JSON
	// object with tool-argument keys (path/start_line, old_text, …) in a turn's
	// text. The bare shape is nano's signature — no tool name ever appears.
	const TEXT_TOOL_RE = /<tool_call>|<\|tool_call(?!:end\|>)|<function=|default_api\.\w+\s*\(|\{\s*"(?:path|command|file_text|old_text|old_str|content)"\s*:\s*"[^"]*"\s*,\s*"(?:start_line|end_line|new_text|new_str|path|command)"\s*:/;
	let firstTextToolSeq = Infinity;
	for (const e of events) {
		if (e.type !== "model.response") continue;
		if (TEXT_TOOL_RE.test(((e as { text?: string }).text ?? "").replace(/```suggestions\s*\n[\s\S]*?(?:```|$)/g, ""))) firstTextToolSeq = Math.min(firstTextToolSeq, e.seq);
	}
	const textToolCallSteered = firstTextToolSeq === Infinity
		|| events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "tool.text" && e.seq > firstTextToolSeq);

	// ---- approval loop shape
	const readsWithApproval = (run.approvals ?? []).filter((a) => /^(read_file|search_files|list_files|explore_codebase)/.test(a.name)).map((a) => a.name);

	const first = usageTurns[0] ?? 0;
	const last = usageTurns[usageTurns.length - 1] ?? 0;
	return {
		turns: usageTurns.length,
		inputTokensPerTurn: usageTurns,
		totalInputTokens: usageTurns.reduce((a, b) => a + b, 0),
		firstTurnInputTokens: first,
		inputGrowthRatio: first > 0 ? Math.round((last / first) * 100) / 100 : 0,
		fixedOverheadTokens: { system: comp["system_instructions"], capabilities: comp["capability_instructions"] },
		reasoning: { present: reasoningPresent, encrypted: reasoningEncrypted, emptySummary: reasoningEmptySummary },
		tasks: [...tasks.values()],
		stepsClosedBySignal: Math.max(0, totalDone - modelCloses),
		stepsClosedByModel: modelCloses,
		steeringInterventions: steering,
		refusals,
		loopVerdicts: verdicts,
		toolCalls,
		finalText: finalText.slice(0, 2000),
		boardRefsInText: boardRefs,
		permissionQuestion,
		savePlanCalled,
		writeToolsRun,
		status: run.outcome.status,
		reason: run.outcome.reason,
		wallMs: run.wallMs,
		view: {
			assistantTexts: assistantViews.length,
			finalAssistantText: finalAssistantText.slice(0, 2000),
			reasoningEvents: viewEvents.filter((v) => v.type === "reasoning").length,
			toolStarted: startedIds.size,
			toolFinished: finishedIds.size,
			unpairedToolStarts: [...startedIds].filter((id) => !finishedIds.has(id)).length,
			planReadyPath: planReady?.path,
			usageEvents: viewEvents.filter((v) => v.type === "usage").length,
			boardEchoLeaks: echoLeaks,
			blockedInfos,
			suggestionsInFinalText,
		},
		approvals: (run.approvals ?? []).map((a) => ({ name: a.name, decision: a.decision })),
		readsWithApproval,
		divergence: { episodes: xTasks.size, tasks: [...xTasks.entries()].map(([id, status]) => ({ id, status })) },
		contextShape: {
			manifests: allManifests.length,
			maxTurnInput: Math.max(0, ...usageTurns),
			reductionLevels,
			overBudget,
			modelRequestEvents,
		},
		envelopes: { finished: finished.length, withEnvelope, oversizedOutputs },
		boardTiming: { createdBeforeFirstTurn, stepCloseLags },
		behavior: { rereadRatio, verificationAfterGreenRatio, manualCloseRatio, boardChurnPerTask, groundingReads },
		finishRefusalCorrect,
		textToolCallSteered,
		steering: { boardGreenSeq, turnsAfterGreen, momentumNotes, momentumFiresWhenGreen, momentumNoFalseFire, mirrorNotes },
	};
}

