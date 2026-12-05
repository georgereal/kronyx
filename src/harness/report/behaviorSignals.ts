/**
 * Behavioral signal extraction — pure over the durable event stream. The
 * single source of truth for per-run behavioral measurement: the eval
 * analyzer and both production ingestion paths (IDE sqlite, cloud mongo)
 * compute identical numbers because they share this module.
 */

import type { SessionEvent } from "../core/contracts/events";
import type { RunProfileSignals } from "../../context/knowledge/modelProfiles";
import { schemaVariations, type ToolSchemaSpec } from "./schemaVariation";

export function computeBehaviorSignals(
	events: SessionEvent[],
	outcome: { status: string },
	wallMs: number,
	specs: readonly ToolSchemaSpec[] = [],
): RunProfileSignals {
	const usageTurns: number[] = [];
	let reasoningPresent = 0;
	let reasoningEmptySummary = 0;
	const toolCalls: Record<string, number> = {};
	const readPaths: string[] = [];
	const cmdCallIds = new Set<string>();
	const toolCallSeqs: { seq: number; name: string }[] = [];

	for (const e of events) {
		if (e.type !== "model.response") continue;
		const u = (e as { usage?: { inputTokens?: number } }).usage;
		if (u?.inputTokens) usageTurns.push(u.inputTokens);
		const items = ((e as { providerItems?: { items?: unknown[] } }).providerItems?.items ?? (e as { items?: unknown[] }).items) ?? [];
		for (const item of items) {
			const it = item as { type?: string; summary?: { text?: string }[] };
			if (it.type === "reasoning") {
				reasoningPresent++;
				if ((it.summary ?? []).every((s) => !s.text) && !(e as { reasoning?: string }).reasoning) reasoningEmptySummary++;
			}
		}
		for (const c of (e as { toolCalls?: { name: string; input?: { path?: string }; callId?: string }[] }).toolCalls ?? []) {
			toolCalls[c.name] = (toolCalls[c.name] ?? 0) + 1;
			if (/^(read_file|read_files)/.test(c.name) && c.input?.path) readPaths.push(c.input.path);
			if (c.name === "run_command" && c.callId) cmdCallIds.add(c.callId);
		}
		toolCallSeqs.push(...((e as { toolCalls?: { name: string }[] }).toolCalls ?? []).map((c) => ({ seq: e.seq, name: c.name })));
	}

	// reread ratio
	const seen = new Set<string>();
	let rereads = 0;
	for (const p of readPaths) { if (seen.has(p)) rereads++; else seen.add(p); }
	const rereadRatio = readPaths.length ? rereads / readPaths.length : 0;

	// verification-after-green
	const lastStepDoneSeq = Math.max(0, ...events.filter((e) => e.type === "step.updated" && (e as { to?: string }).to === "done").map((e) => e.seq));
	let cmdsAfterGreen = 0;
	let cmdsTotal = 0;
	for (const e of events) {
		if (e.type !== "tool.finished") continue;
		if (!cmdCallIds.has((e as { callId?: string }).callId ?? "")) continue;
		cmdsTotal++;
		if (lastStepDoneSeq > 0 && e.seq > lastStepDoneSeq) cmdsAfterGreen++;
	}

	// board shape
	let taskCount = 0;
	let stepDones = 0;
	const xTasks = new Set<string>();
	for (const e of events) {
		if (e.type === "task.created") {
			const t = (e as { task: { id: string; origin?: string } }).task;
			if (t.id.startsWith("x") || t.origin === "divergence") xTasks.add(t.id);
			else taskCount++;
		}
		if (e.type === "step.updated" && (e as { to?: string }).to === "done") stepDones++;
	}
	const modelCloses = toolCalls["task_step_update"] ?? 0;

	// Convergence means the work finished, not just the run: completed with
	// every non-divergence task done. A run that ends with a blocked or open
	// board is an honest failure, not convergence.
	const taskStatus = new Map<string, string>();
	for (const e of events) {
		if (e.type === "task.created") {
			const t = (e as { task: { id: string; status: string } }).task;
			if (!t.id.startsWith("x")) taskStatus.set(t.id, t.status);
		} else if (e.type === "task.updated") {
			const u = e as { id?: string; taskId?: string; to?: string };
			const id = u.id ?? u.taskId ?? "";
			if (taskStatus.has(id) && u.to) taskStatus.set(id, u.to);
		}
	}
	const boardGreen = [...taskStatus.values()].every((s) => s === "done");

	// Plan-capability signals — the deterministic substrate for capability
	// markers. mirrorWarnings: the model needed the board-mirror correction.
	// groundingReads: investigation calls (read/search/explore/list) BEFORE the
	// first save_plan — a plan written without them is ungrounded by
	// construction. Zero when save_plan was never called, so plan-capability
	// traits must be read together with planSaves.
	const firstSaveSeq = Math.min(Infinity, ...toolCallSeqs.filter((c) => c.name === "save_plan").map((c) => c.seq));
	const groundingReads = firstSaveSeq === Infinity ? 0
		: toolCallSeqs.filter((c) => c.seq < firstSaveSeq && /^(read_file|read_files|search_files|list_files|explore_codebase|read_plan|list_plans)/.test(c.name)).length;
	const mirrorWarnings = events.filter((ev) => ev.type === "steer.note" && (ev as { rule?: string }).rule === "save_plan.mirror").length;
	const planSaves = toolCalls["save_plan"] ?? 0;

	const variations = schemaVariations(events, specs);
	const first = usageTurns[0] ?? 0;
	const last = usageTurns[usageTurns.length - 1] ?? 0;
	return {
		turns: usageTurns.length,
		totalInputTokens: usageTurns.reduce((a, b) => a + b, 0),
		inputGrowthRatio: first > 0 ? Math.round((last / first) * 100) / 100 : 0,
		converged: outcome.status === "completed" && boardGreen,
		wallMs,
		rereadRatio,
		verificationAfterGreenRatio: cmdsTotal ? cmdsAfterGreen / cmdsTotal : 0,
		manualCloseRatio: stepDones ? modelCloses / stepDones : 0,
		boardChurnPerTask: taskCount ? ((toolCalls["task_replace"] ?? 0) + (toolCalls["task_step_add"] ?? 0)) / taskCount : 0,
		loopVerdicts: events.filter((e) => e.type === "loop.verdict").length,
		// Production runs carry no scenario gates — quality stays unrated, never zero-filled.
		qualityPassed: 0, qualityTotal: 0,
		refusals: events.filter((e) => e.type === "stop.refused").length,
		divergenceEpisodes: xTasks.size,
		steeringInterventions: events.filter((e) => e.type === "steer.note").length,
		reasoningPresent,
		reasoningEmptySummary,
		mirrorWarnings,
		planSaves,
		groundingReads,
		schemaVariants: variations.length,
		schemaRefusals: variations.filter((v) => v.outcome === "refused").length,
	};
}
