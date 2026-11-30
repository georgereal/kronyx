/**
 * Live evaluation engine — the machinery behind `npm run eval`. Vitest-free:
 * gates are data, reports are markdown, so the same engine serves the CLI
 * runner and any future harness. See eval/cli.ts.
 */

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionEvent } from "../src/harness/core/contracts";
import { FileEventLog } from "../src/harness/core/eventLog";
import { runHarness, toViewEvents } from "../src/harness/core/runner";
import type { RunViewEvent } from "../src/agent/types";
import { createModelAdapter } from "../src/harness/adapters";
import { resolveBehaviorProfile } from "../src/harness/behaviors";
import { CommandVerifier } from "../src/harness/defaults/verifier";
import { createHarnessToolPort } from "../src/harness/tools/toolPort";
import { shellExec } from "../src/harness/tools/exec";
import { createFileTools } from "../src/tools/fileTools";
import { READ_ONLY_HIDDEN } from "../src/agent/toolSet";
import { buildSystemPrompt } from "../src/agent/systemPrompt";

// ---------- env ----------

export function loadEvalEnv(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const file of [".env.eval", ".env"]) {
		try {
			for (const line of readFileSync(path.join(process.cwd(), file), "utf8").split("\n")) {
				const m = /^\s*(KRONYX_EVAL_\w+)\s*=\s*(.*)\s*$/.exec(line);
				if (m) out[m[1]!] = m[2]!.replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim();
			}
		} catch {
			/* file absent */
		}
		if (out.KRONYX_EVAL_API_KEY) break;
	}
	return out;
}

/** All uncommented KRONYX_EVAL_MODEL lines, in file order — multi-model evals
 *  run every scenario against each. Single-model files behave exactly as before. */
export function loadEvalModels(): string[] {
	for (const file of [".env.eval", ".env"]) {
		try {
			const models = readFileSync(path.join(process.cwd(), file), "utf8").split("\n")
				.map((l) => /^\s*KRONYX_EVAL_MODEL\s*=\s*(.*?)\s*$/.exec(l)?.[1]?.replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim())
				.filter((m): m is string => !!m);
			if (models.length) return models;
		} catch { /* file absent */ }
	}
	return [];
}

export const ENV = loadEvalEnv();
export const LIVE = !!ENV.KRONYX_EVAL_API_KEY;
// Normalize common aliases — the matrix keys are exact ("openrouter", not
// "open-router"), and a miss silently degrades to default shapes (no responses,
// no reasoning extras), which is exactly the confusing failure to avoid.
const PROVIDER_ALIASES: Record<string, string> = { "open-router": "openrouter", "vercel": "vercel-ai-gateway", "vvercel-ai-gateway": "vercel-ai-gateway" };
export const PROVIDER = PROVIDER_ALIASES[ENV.KRONYX_EVAL_PROVIDER ?? ""] ?? ENV.KRONYX_EVAL_PROVIDER ?? "openai";
export const BASE_URL = ENV.KRONYX_EVAL_BASE_URL ?? "https://api.openai.com";
const evalModels = loadEvalModels();
export const MODELS = evalModels.length ? evalModels : [ENV.KRONYX_EVAL_MODEL ?? "gpt-5-nano"];
export const MODEL = MODELS[0]!;

export const RESULTS_DIR = path.join(process.cwd(), "eval", "results", new Date().toISOString().replace(/[:.]/g, "-"));
if (LIVE) mkdirSync(RESULTS_DIR, { recursive: true });

// ---------- fixture workspace ----------

export function fixtureWorkspace(): string {
	const root = mkdtempSync(path.join(os.tmpdir(), "kronyx-eval-"));
	writeFileSync(
		path.join(root, "calculator.js"),
		`// Tiny calculator module.\n
function add(a, b) {
	return a + b;
}

function subtract(a, b) {
	return a - b;
}

module.exports = { add, subtract };
`,
	);
	writeFileSync(
		path.join(root, "calculator.test.js"),
		`const { test } = require("node:test");
const assert = require("node:assert");
const { add, subtract } = require("./calculator");

test("add adds", () => {
	assert.strictEqual(add(2, 3), 5);
});

test("subtract subtracts", () => {
	assert.strictEqual(subtract(5, 3), 2);
});
`,
	);
	writeFileSync(
		path.join(root, "package.json"),
		JSON.stringify({ name: "calc-fixture", version: "1.0.0", scripts: { test: "node --test" } }, null, 2) + "\n",
	);
	writeFileSync(path.join(root, "README.md"), "# Calc fixture\n\nA tiny calculator with add/subtract, tested with node --test.\n");
	return root;
}

// ---------- harness wiring (mirrors sessionController, minus vscode) ----------

export interface LiveRun {
	outcome: { status: string; reason?: string };
	events: SessionEvent[];
	logPath: string;
	root: string;
	wallMs: number;
	approvals: { name: string; input: unknown; decision: string }[];
}

export async function runLive(mode: "plan" | "code", task: string, scenario: string, opts: { model?: string; resultsDir?: string } = {}): Promise<LiveRun> {
	const evalModel = opts.model ?? MODEL;
	const resultsDir = opts.resultsDir ?? RESULTS_DIR;
	const root = fixtureWorkspace();
	const logDir = path.join(root, ".kronyx", "harness");
	mkdirSync(logDir, { recursive: true });
	const logPath = path.join(logDir, `eval-${scenario}.jsonl`);
	const log = await FileEventLog.open(logPath);

	const model = createModelAdapter("auto", {
		providerId: PROVIDER,
		baseUrl: BASE_URL,
		apiKey: ENV.KRONYX_EVAL_API_KEY!,
		modelId: evalModel,
		store: false,
		conversations: false,
	});
	const behavior = resolveBehaviorProfile({
		providerId: PROVIDER,
		modelId: evalModel,
		profile: "eval",
		contextWindow: undefined,
		maxOutputTokens: undefined,
		capabilities: model.capabilities,
	});

	const hidden = new Set(mode === "plan" ? [...READ_ONLY_HIDDEN] : []);
	const tools = createFileTools({ root, onFileChanged: () => {} });
	const run = shellExec(root);
	const approvals: { name: string; input: unknown; decision: string }[] = [];
	const toolPort = createHarnessToolPort({
		tools,
		hidden,
		// The fixture workspace is throwaway — everything is pre-approved, but
		// every check is recorded so the eval can verify the approval loop:
		// which tools would have asked, and whether reads stay approval-free.
		check: async (name, input) => {
			approvals.push({ name, input, decision: "allow" });
			return "allow";
		},
		confirm: async () => true,
	});
	const verifier = new CommandVerifier(run);
	const system = buildSystemPrompt(root, mode);

	const startedAt = Date.now();
	const outcome = await runHarness(
		{
			runId: `eval-${scenario}`,
			sessionId: `eval-${scenario}`,
			log,
			model,
			behavior,
			tools: toolPort,
			verifier,
			system,
			writable: () => mode === "code",
			emit: () => {},
			limits: { maxTurns: 60 },
		},
		task,
		task,
		{ plan: true },
	);
	const events = await log.read();
	// Preserve artifacts for inspection.
	if (LIVE) {
		const dest = path.join(resultsDir, scenario);
		mkdirSync(dest, { recursive: true });
		fs.cpSync(logPath, path.join(dest, "session.jsonl"));
		for (const f of fs.readdirSync(root)) {
			if (f === ".kronyx") continue;
			const src = path.join(root, f);
			if (fs.statSync(src).isFile()) fs.cpSync(src, path.join(dest, f));
		}
		if (fs.existsSync(path.join(root, "plans"))) fs.cpSync(path.join(root, "plans"), path.join(dest, "plans"), { recursive: true });
		writeFileSync(path.join(dest, "meta.json"), JSON.stringify({ providerId: PROVIDER, modelId: evalModel, scenario, mode }));
	}
	return { outcome, events, logPath, root, wallMs: Date.now() - startedAt, approvals };
}

// ---------- analysis ----------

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
	};
	finishRefusalCorrect: boolean;
	textToolCallSteered: boolean;
	steering: {
		boardGreenSeq: number;
		turnsAfterGreen: number;
		momentumNotes: number;
		momentumFiresWhenGreen: boolean;
		momentumNoFalseFire: boolean;
	};
}

export function analyze(run: LiveRun): Analysis {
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
				if (["write_file", "edit_file", "append_file", "insert_lines", "file_editor"].includes(c.name)) writeToolsRun.push(c.name);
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
	const createdBeforeFirstTurn = events.some((e) => e.type === "task.created" && e.seq < firstResponseSeq);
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
	for (const e of events) {
		if (e.type !== "step.updated") continue;
		const u = e as { to?: string; callIds?: string[] };
		if (u.to !== "done" || !u.callIds?.length) continue;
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
		for (const c of (e as { toolCalls?: { name: string; input?: { path?: string } } }).toolCalls ?? []) {
			if (/^(read_file|read_files)/.test(c.name) && c.input?.path) readPaths.push(c.input.path);
			if (c.name === "run_command") cmdCallIds.push((c as { callId?: string }).callId ?? "");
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
		}
		if (stepState.size) {
			const relevant = [...stepState.entries()].filter(([k]) => !stepIsX.has(k));
			if (relevant.length && relevant.every(([, v]) => v === "done") && !boardGreenSeq) boardGreenSeq = e.seq;
		}
	}
	const momentumNotes = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "completion.momentum").length;
	const turnsAfterGreen = boardGreenSeq
		? events.filter((e) => e.type === "model.response" && e.seq > boardGreenSeq).length
		: 0;
	// correct firing: board green + work continued past it ⟹ a momentum note exists.
	// no false fire: a momentum note may only exist once the board is green.
	const momentumFiresWhenGreen = !(boardGreenSeq > 0 && turnsAfterGreen > 0 && momentumNotes === 0);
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
	const TEXT_TOOL_RE = /<tool_call>|<\|tool_call|<function=/;
	let firstTextToolSeq = Infinity;
	for (const e of events) {
		if (e.type !== "model.response") continue;
		if (TEXT_TOOL_RE.test((e as { text?: string }).text ?? "")) firstTextToolSeq = Math.min(firstTextToolSeq, e.seq);
	}
	const textToolCallSteered = firstTextToolSeq === Infinity
		|| events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "tool.text" && e.seq > firstTextToolSeq);

	// ---- approval loop shape
	const readsWithApproval = run.approvals.filter((a) => /^(read_file|search_files|list_files|explore_codebase)/.test(a.name)).map((a) => a.name);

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
		approvals: run.approvals.map((a) => ({ name: a.name, decision: a.decision })),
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
		behavior: { rereadRatio, verificationAfterGreenRatio, manualCloseRatio, boardChurnPerTask },
		finishRefusalCorrect,
		textToolCallSteered,
		steering: { boardGreenSeq, turnsAfterGreen, momentumNotes, momentumFiresWhenGreen, momentumNoFalseFire },
	};
}

