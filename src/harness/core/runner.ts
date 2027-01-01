/**
 * Harness run (vscode-free). Drives one HarnessLoop and maps its durable events
 * to the run-view events the UI already renders. Steps, loop-control verdicts
 * and acceptance results appear as info and check lines, so the user sees the
 * same plan the model is held to.
 */

import { sayCallersLeft } from "../../languages/engine/callers";
import { focusOf } from "../planning/taskFocus";
import type { PlanTableTask, RunOutcomeSummary, RunViewEvent } from "../../agent/types";
import type { HarnessState } from "./projections";
import { describeCheck } from "../tools/completionChecks";
import type { Task } from "./contracts";
import { shortCommand } from "../tools/commandText";
import { renderFinding } from "../../languages/findings";
import type { CodeFinding } from "../../languages";
import { classifyRunError } from "../../agent/errorKind";
import type { ImageInput, ModelPort, SessionEvent, ToolPort, Usage, VerifierPort } from "./contracts";
import type { HarnessBehavior } from "./behavior";
import type { EventLog } from "./eventLog";
import { DEFAULT_LIMITS, HarnessLoop, type HarnessLimits, type RunOutcome } from "./loop";
import type { EmbeddingProvider, KnowledgeRecord, KnowledgeStore } from "../../context/knowledge/record";
import type { ExecutionStateStore } from "../../context/contracts/ports";
import type { CheckpointProvider } from "./policies/checkpoint";
import type { ReferenceProbe } from "./policies/references";
import { persistCloseoutKnowledge, retrieveCloseoutKnowledge } from "../../context/knowledge/extractCloseout";

const LEDGER_EVENTS = new Set(["task.created", "task.updated", "task.removed", "task.adopted", "step.added", "step.updated", "verifier.result"]);

export interface HarnessRunDeps {
	/** Receives the live loop, so the UI can compact a running run. */
	onLoop?: (loop: HarnessLoop) => void;
	runId: string;
	/** Owning harness session; used in context manifests/state snapshots. */
	sessionId?: string;
	log: EventLog;
	model: ModelPort;
	/** Resolved provider/model behavior; defaults inside the loop. */
	behavior?: HarnessBehavior;
	/** Opt-in workspace snapshot/restore seam (PLAN-024 6.1) — eval copies and
	 *  other throwaway workspaces only; the provider decides availability. */
	checkpoint?: CheckpointProvider;
	/** Opt-in workspace symbol-reference seam — enables the finish-time
	 *  integration gate. Absent = the gate stays off. */
	referenceProbe?: ReferenceProbe;
	/** Opt-in language-server symbol-facts seam (IDE only). */
	symbolProbe?: import("./policies/symbols").SymbolProbe;
	/** Opt-in workspace observation (see HarnessDeps.workspaceObserver in loop.ts). */
	workspaceObserver?: import("./policies/workspace").WorkspaceObserver;
	research?: import("./policies/research").ResearchProvider;
	/** Looks a library up in its registry by name (see HarnessDeps.packageRegistry in loop.ts). */
	packageRegistry?: import("../../languages/engine/packages").Get;
	/** Behaviour-failure rung: library contracts of the run's own files (default: local sources jars). */
	contractFacts?: (files: readonly string[]) => Promise<string | undefined>;
	/** Pause before each model turn (interactive hosts only). See HarnessDeps.pace in loop.ts. */
	pace?: () => Promise<void>;
	/** Spec-shaped test files present before the run started — write.spec-protection
	 *  refuses edits to them (they are the specification the work is measured
	 *  against). Hosts scan once at run start; the scan happening and the files
	 *  reaching this type are both load-bearing: r10 measured the scan running
	 *  and the protection never firing because this deps type didn't carry the
	 *  field and the loop never received it. */
	specFiles?: readonly string[];
	/** Workspace root — enables intake path normalization so absolute and
	 *  relative spellings of the same file key identically everywhere. */
	workspaceRoot?: string;
	secretValues?: () => Iterable<string>;
	/** Opt-in unattended question answering (eval jobs): a would-be "question"
	 *  pause gets an injected user.input answer instead. Absent → pause. */
	answerQuestion?: (question: string) => Promise<string | undefined>;
	tools: ToolPort;
	verifier?: VerifierPort;
	independent?: import("../verification/independent").IndependentHost;
	/** Post-edit compile check forwarded to the loop (see HarnessDeps.postEditCheck). */
	postEditCheck?: () => Promise<{ ok: boolean; output: string; command?: string; purged?: number } | undefined>;
	/** Java source check forwarded to the loop (see HarnessDeps.inspectSources). */
	inspectSources?: (files: readonly string[]) => Promise<CodeFinding[] | undefined>;
	limits?: Partial<HarnessLimits>;
	/** Ask the host whether to continue when a run hits its turn limit. Absent → pause. */
	onTurnLimit?: (used: number, limit: number) => Promise<boolean>;
	/** Ask the host to rule on a steering "ask" verdict (e.g. plan drift). Absent → pause. */
	onSteerAsk?: (question: string) => Promise<boolean>;
	/** User decision points (token budget, no progress, a stuck loop); see HarnessDeps.onContinue. */
	onContinue?: (question: string) => Promise<boolean>;
	emit: (event: RunViewEvent) => void;
	/** Earlier runs in this workspace, newest first — pushed at run start as the
	 *  cross-run memory index. Hosts supply from their run ledger. */
	history?: () => Promise<{ task: string; status: string; at: number }[]>;
	signal?: AbortSignal;
	system?: string;
	nudgeWrites?: boolean;
	/** Measured capability traits for this provider/model — the graduated-scaffolding
	 * consumption path. The kernel adapts steering per trait; unflagged models pay nothing. */
	modelTraits?: readonly string[];
	/** False in read-only modes (ask/plan): the planner must not emit write steps. Defaults to true. */
	writable?: boolean | (() => boolean);
	/** kronyx.harness.debug — surface harness decisions (steer rule ids, per-turn tokens, recaps) as chat lines. */
	debug?: boolean;
	/** Optional shared knowledge store; closeout records are extracted here for cross-run retrieval. */
	knowledgeStore?: KnowledgeStore;
	knowledgeScope?: KnowledgeRecord["scope"];
	/** Optional embedding writer for closeout knowledge chunks; retrieval degrades to keyword without it. */
	knowledgeEmbedder?: EmbeddingProvider;
	executionStateStore?: ExecutionStateStore;
}

interface Tracker {
	turn: number;
	/** Turn counter at the current run's start — run.iterations is run-scoped,
	 *  while e.turn counts model turns for the whole session. */
	runStart: number;
	lastText: string;
	questions?: Array<{ question: string; options?: string[] }>;
	/** Task titles by id, for rendering blocked-work suggestions. */
	taskTitles: Map<string, string>;
	/** Step texts by task id then step id, for translating blocked reasons into user language. */
	taskSteps: Map<string, Map<string, string>>;
	/** Tasks marked blocked in this run — they become deterministic next-step suggestions. */
	blocked: string[];
	starts: Map<string, number>;
	usage: Usage;
	/** The plan as the ledger holds it, for the chat's plan table: tasks in creation order. */
	plan?: Map<string, Task>;
	/** The plan changed since the table was last shown. */
	planDirty?: boolean;
	planVersion?: number;
	/** The loop's projected state as of the last event, for the result card's outcome. */
	state?: HarnessState;
}

/** Emits a usage row for tokens spent outside a model.response (planner, subagent). */
function usageEvent(u: Usage, st: Tracker): RunViewEvent {
	st.usage = {
		inputTokens: st.usage.inputTokens + u.inputTokens,
		outputTokens: st.usage.outputTokens + u.outputTokens,
		cachedTokens: st.usage.cachedTokens + u.cachedTokens,
	};
	return {
		type: "usage",
		inputTokens: st.usage.inputTokens,
		outputTokens: st.usage.outputTokens,
		cacheReadTokens: st.usage.cachedTokens,
		cacheWriteTokens: 0,
		iteration: st.turn,
		requestTokens: u.inputTokens,
	};
}

class ObservedLog implements EventLog {
	constructor(
		private readonly inner: EventLog,
		private readonly onAppend: (event: SessionEvent) => void,
	) {}

	async append(event: Parameters<EventLog["append"]>[0]): Promise<SessionEvent> {
		const stamped = await this.inner.append(event);
		this.onAppend(stamped);
		return stamped;
	}

	read(): Promise<SessionEvent[]> {
		return this.inner.read();
	}
}

const fmtK = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));

/** Maps one durable event to zero or more run-view events. Pure apart from the tracker. `debug` adds harness-decision lines (steer rule ids, per-turn tokens, recaps). */
/** Extracts the fenced ```suggestions block a finished run's summary may end with.
 *  Format-parsing, not prose heuristics: the block is either well-formed JSON or ignored. */
export function extractSuggestions(text: string): { text: string; suggestions: string[] } {
	const match = text.match(/```suggestions\s*\n([\s\S]*?)```\s*$/);
	if (!match) return { text, suggestions: [] };
	let parsed: unknown;
	try {
		parsed = JSON.parse(match[1]!);
	} catch {
		return { text, suggestions: [] };
	}
	if (!Array.isArray(parsed)) return { text, suggestions: [] };
	const suggestions = parsed.filter((s): s is string => typeof s === "string" && s.trim().length > 0).slice(0, 5).map((s) => s.trim());
	if (!suggestions.length) return { text, suggestions: [] };
	return { text: text.slice(0, match.index).trimEnd(), suggestions };
}

/** A line mirroring the projection's board rendering: "- t1 [in_progress] Title" / "- s2 [pending] …".
 *  Small models copy the board wholesale into answers; these lines are never user content. */
const BOARD_ECHO_LINE = /^\s*[-*•]?\s*\*{0,2}[tsx]\d+(?:\.\d+)?\*{0,2}(?:\s+\[(?:in_progress|pending|done|blocked|skipped|stale)\]|\s*[:.–—]\s)/;

/** Strips board-render echoes (and the "board state" headers introducing them) from
 *  user-facing text. Enforcement backing the no-board-references rule: instructions
 *  drift on small models, so lines that can only be a mirror of the harness board are
 *  removed here. If stripping would empty the text the original is kept. */
/** Raw tool-call syntax leaking into the text channel — some provider/model
 * paths (notably small models behind OpenRouter) emit their native special-token
 * format verbatim when the upstream parser fails to structure it. The model was
 * trying to make a call, the call evaporated, and the user sees machine noise.
 * This format can never be legitimate user content, so it is always stripped. */
const RAW_TOOLCALL_BLOCK = /\n?[ \t]*<\|tool_call:start\|>[\s\S]*?<\|tool_call:end\|>/g;
const RAW_TOOLCALL_RESIDUE = /\n?[ \t]*<\|(?:tool_call|tool_arg)[^|]*\|>[^\n]*/g;

export function stripBoardEchoes(text: string): string {
	// gemini-native leak shape: tool_code fences or bare default_api lines written
	// as text never executed — they are noise in the user-facing transcript.
	if (/tool_code|default_api\./.test(text)) {
		const cleaned = text
			.replace(/\n?[ \t]*```?tool_code\n[\s\S]*?(?:```|$)/g, "")
			.replace(/\n?[ \t]*tool_code\nprint\(default_api\.[\s\S]*?(?:\n\s*\n|$)/g, "")
			.replace(/\n?[ \t]*print\(\s*default_api\.[A-Za-z_]\w*\([^)]*\)\s*\)?/g, "")
			.replace(/\n{3,}/g, "\n\n")
			.trim();
		text = cleaned.length ? cleaned : text;
	}
	if (text.includes("<|tool_")) {
		const cleaned = text.replace(RAW_TOOLCALL_BLOCK, "").replace(RAW_TOOLCALL_RESIDUE, "").replace(/\n{3,}/g, "\n\n").trim();
		text = cleaned.length ? cleaned : text;
	}
	const lines = text.split("\n");
	const echo = lines.map((l) => BOARD_ECHO_LINE.test(l));
	if (!echo.some(Boolean)) return stripLedgerSentences(text);
	const drop = new Set<number>();
	echo.forEach((is, i) => {
		if (is) drop.add(i);
	});
	// A short "board"-mentioning header/lead-in directly above an echo run goes with it.
	for (let i = 0; i < lines.length; i++) {
		if (!echo[i] || echo[i - 1]) continue; // only the first echo of each run
		let j = i - 1;
		while (j >= 0 && lines[j]!.trim() === "") j--;
		if (j >= 0 && !echo[j]) {
			const lead = lines[j]!.trim();
			if ((/board/i.test(lead) || /\b[tsx]\d+\b/.test(lead)) && lead.length < 140) drop.add(j);
		}
	}
	const kept = lines.filter((_, i) => !drop.has(i));
	// Collapse the blank runs the stripping leaves behind.
	const out = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	return out.length ? stripLedgerSentences(out) : text;
}

/** Ledger-id mention: t1/s2/x3 — the board's internal vocabulary. */
const LEDGER_ID = /\b[tsx]\d+[a-z]?\b/g;

/** Sentence-level enforcement backing the no-board-references rule. Echo LINES
 * are handled above; the other leak shape is a prose sentence narrating ledger
 * bookkeeping inline ("the board steps (t1/s1–s3) are satisfied", "recorded as
 * s3b rather than s3"). Such a sentence is harness leakage by construction — but
 * ledger ids are short and collide with real terms (AWS S3!), so a sentence is
 * only stripped when it is unambiguously board narration: it mentions the
 * board/steps/tasks explicitly, or it carries two or more distinct ids. Fenced
 * code is never touched. */
function stripLedgerSentences(text: string): string {
	const lines = text.split("\n");
	// Code fences stay protected — s3/x1 can be legitimate identifiers in code.
	// The suggestions fence is NOT code: it is user-facing prose chips, so a
	// ledger id there is always a leak. A suggestion referencing an id is
	// meaningless to the user (they never see the board) — drop the line.
	let fence: "code" | "suggestions" | false = false;
	const out: string[] = [];
	for (const line of lines) {
		const fenceOpen = /^\s*```(\S*)/.exec(line);
		if (fenceOpen) {
			if (!fence) fence = fenceOpen[1] === "suggestions" ? "suggestions" : "code";
			else fence = false;
			out.push(line);
			continue;
		}
		if (fence === "code") {
			out.push(line);
			continue;
		}
		if (fence === "suggestions") {
			if (!LEDGER_ID.test(line) && !/\b(board|ledger)\b/i.test(line)) out.push(line);
			LEDGER_ID.lastIndex = 0;
			continue;
		}
		// Split into sentence-ish segments, keeping the delimiters.
		const segments = line.split(/(?<=[.!?])\s+(?=[A-Z(\`"“])/);
		const keptS = segments.filter((seg) => {
			const idCount = (seg.match(LEDGER_ID) ?? []).length;
			if (idCount === 0) return true;
			const boardish = /\b(board|step|steps|task|tasks|ledger)\b/i.test(seg);
			// A single id in otherwise plain prose is more often a real term
			// (s3, x1) than a leak — leave it; the report still measures it.
			return !(boardish || idCount >= 2);
		});
		out.push(keptS.join(" "));
	}
	const stripped = out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]+\n/g, "\n").trim();
	// Never strip a text into nothing — partial leakage beats silence.
	return stripped.length ? stripped : text;
}

/** Translates harness-internal blocked reasons into user language. The durable event
 *  keeps the mechanism-precise reason; this is presentation-only. */
/** Pending questions as the paused run's chat text: the question first, then the choices; reply to continue. */
export function renderQuestions(questions: ReadonlyArray<{ question: string; options?: string[] }>): string {
	const body = questions.map((q, i) => `${questions.length > 1 ? `${i + 1}. ` : ""}${q.question}${q.options?.length ? `\n   Options: ${q.options.join(" · ")}` : ""}`).join("\n");
	return `${body}\n\nReply to continue — your answer goes straight to the run.`;
}

/** A pause's chat line in user words: what stopped the run, then how to go on. */
export function pausedText(reason: string | undefined, turns: number): string {
	const why = reason === "max_turns" ? `Stopped at the turn limit after ${turns} turn${turns === 1 ? "" : "s"}.`
		: `Paused (${reason ?? "limit"}).`;
	return `${why} Send a message to continue.`;
}

export function translateBlockedReason(reason: string | undefined, st: Tracker, taskId: string): string {
	if (!reason) return "";
	const stranded = /^signaled step\(s\) never completed: (.+)$/.exec(reason);
	if (stranded) {
		const texts = stranded[1]!.split(/,\s*/).map((sid) => st.taskSteps.get(taskId)?.get(sid.trim())).filter((t): t is string => !!t);
		if (texts.length) return `these steps were never performed: ${texts.map((t) => `"${t}"`).join("; ")}`;
		return "its steps were never performed — the tool calls they needed never happened";
	}
	const dep = /^dependency (\S+) is blocked$/.exec(reason);
	if (dep) {
		const depTitle = st.taskTitles.get(dep[1]!) ?? dep[1]!;
		return `it depends on "${depTitle}", which is blocked`;
	}
	if (reason === "read-only run ended — implementation belongs to a code-mode run") return "it needs a code-mode run — this run was read-only";
	if (reason === "read-only run ended with the read-only work unfinished") return "the read-only run ended before the work was finished";
	return reason;
}

/** Ids the harness gives the tasks it adds to a plan (a requirement's own task, the request's example, the
 *  no-argument run). */
const HARNESS_TASK = /^(?:req\w+|example\d*|noargs\d*)$/;

/** The plan table, from the tracked plan: live tasks in creation order, stale ones counted. */
export function planTable(st: Tracker): RunViewEvent | undefined {
	const all = [...(st.plan?.values() ?? [])].filter((t) => t.origin !== "divergence");
	const live = all.filter((t) => t.status !== "stale");
	if (!live.length) return undefined;
	st.planVersion = (st.planVersion ?? 0) + 1;
	const tasks: PlanTableTask[] = live.map((t) => ({
		id: t.id,
		title: t.title,
		status: t.status,
		by: HARNESS_TASK.test(t.id) ? "harness" : /_r\w+$/.test(t.id) ? "split" : "plan",
		covers: [...(t.covers ?? [])],
		dependsOn: [...(t.dependsOn ?? [])],
		steps: (t.steps ?? []).map((s) => ({ id: s.id, text: s.text, status: s.status })),
		checks: (t.checks ?? []).map((c) => describeCheck(c).replace(/`([^`]+)`/g, (_m, cmd: string) => `\`${shortCommand(cmd)}\``)),
		...(t.acceptance?.kind === "command" ? { acceptance: shortCommand(t.acceptance.command) } : {}),
	}));
	return { type: "plan-table", version: st.planVersion, tasks, superseded: all.length - live.length };
}

/** What the run accomplished, from the harness's state: the latest run's plan tasks (not off-plan episodes, not
 *  superseded versions) and the request's requirements with their evidence-judged status. */
export function runOutcome(state: HarnessState | undefined): RunOutcomeSummary | undefined {
	if (!state) return undefined;
	const all = state.ledger.order.map((id) => state.ledger.tasks[id]).filter((t): t is Task => !!t && t.origin !== "divergence");
	const latestRun = all.at(-1)?.runId;
	const tasks = all
		.filter((t) => t.status !== "stale" && (latestRun === undefined || t.runId === latestRun))
		.map((t) => ({ id: t.id, title: t.title, status: t.status, by: (HARNESS_TASK.test(t.id) ? "harness" : /_r\w+$/.test(t.id) ? "split" : "plan") as "plan" | "harness" | "split" }));
	const req = state.requirements;
	const requirements = (req?.items ?? []).map((r) => {
		const s = req?.status[r.id];
		const reason = s?.reason?.replace(/`([^`]+)`/g, (_m, cmd: string) => `\`${shortCommand(cmd)}\``);
		return { id: r.id, text: r.text, status: s?.status ?? ("open" as const), ...(reason ? { reason } : {}), ...(s?.status === "met" && /^the project's tests\b|\bbut (?:no code or test|`[^`]+` does not have)/.test(s.reason) ? { ownWord: true as const } : {}) };
	});
	if (!tasks.length && !requirements.length) return undefined;
	return { tasks, requirements };
}

/** Plan bookkeeping for the table: a burst of task.created/task.updated(stale)/removed events changes the plan, and
 *  the table is shown once, with the next other event (task_replace lands as one burst, then its result). */
function trackPlan(e: SessionEvent, st: Tracker): RunViewEvent[] {
	const plan = (st.plan ??= new Map<string, Task>());
	if (e.type === "task.created") {
		plan.set(e.task.id, structuredClone(e.task));
		// An off-plan episode the harness tracks is not a change to the plan.
		if (e.task.origin !== "divergence") st.planDirty = true;
		return [];
	}
	if (e.type === "task.removed") {
		st.planDirty = plan.delete(e.id) || st.planDirty;
		return [];
	}
	if (e.type === "task.updated") {
		const t = plan.get(e.id);
		if (t) {
			t.status = e.to;
			if (e.to === "stale") st.planDirty = true;
		}
		return [];
	}
	if (e.type === "step.added") {
		const t = plan.get(e.taskId);
		t?.steps.push(structuredClone(e.step));
		if (t && t.origin !== "divergence") st.planDirty = true;
		return [];
	}
	if (e.type === "step.updated") {
		const step = plan.get(e.taskId)?.steps.find((x: { id: string }) => x.id === e.stepId);
		if (step) step.status = e.to;
		return [];
	}
	if (!st.planDirty) return [];
	st.planDirty = false;
	const table = planTable(st);
	return table ? [table] : [];
}

export function toViewEvents(e: SessionEvent, st: Tracker, limit: number, debug = false): RunViewEvent[] {
	const table = trackPlan(e, st);
	const views = viewEventsOf(e, st, limit, debug);
	// After the event's own views: callers read a run's closing events by position.
	return table.length ? [...views, ...table] : views;
}

function viewEventsOf(e: SessionEvent, st: Tracker, _limit: number, debug = false): RunViewEvent[] {
	switch (e.type) {
		case "model.request": {
			// Every model call, as sent. The messages are capped: the chat keeps the whole request reachable
			// without holding a multi-megabyte payload in the webview for a long run.
			const messages = JSON.stringify(e.messages ?? []);
			const capped = messages.length > 400_000 ? [`…${messages.length - 400_000} characters not shown`] : e.messages;
			return [{ type: "model-call", turn: e.turn, ...(e.purpose ? { purpose: e.purpose } : {}), ...(e.system ? { system: e.system } : {}), messages: capped, ...(e.tools ? { tools: e.tools } : {}) }];
		}
		case "model.response": {
			st.turn = e.turn;
			// Board echoes are stripped once at ingestion — every downstream use
			// (chat lines, the run-finished report) is user-facing.
			const text = stripBoardEchoes(e.text);
			st.lastText = text;
			const out: RunViewEvent[] = [];
			if (e.reasoning?.trim()) out.push({ type: "reasoning", iteration: e.turn, text: e.reasoning });
			if (text.trim()) out.push({ type: "assistant-text", iteration: e.turn, text });
			// Empty final text (all of it recovered text-call syntax, or a
			// call-only turn) must close the live stream bubble — otherwise the
			// last partial delta stays frozen as a "<t…" fragment.
			else out.push({ type: "assistant-clear" });
			out.push({
				type: "model-reply",
				turn: e.turn,
				text,
				toolCalls: (e.toolCalls ?? []).map((c) => c.name),
				...(e.usage ? { usage: e.usage } : {}),
				// The response exactly as the harness received it (raw text, reasoning, full call inputs), for the ⓘ pane.
				response: { text: e.text, ...(e.reasoning ? { reasoning: e.reasoning } : {}), toolCalls: e.toolCalls ?? [], ...(e.usage ? { usage: e.usage } : {}) },
			});
			if (e.usage) {
				st.usage = {
					inputTokens: st.usage.inputTokens + e.usage.inputTokens,
					outputTokens: st.usage.outputTokens + e.usage.outputTokens,
					cachedTokens: st.usage.cachedTokens + e.usage.cachedTokens,
				};
				out.push({
					type: "usage",
					inputTokens: st.usage.inputTokens,
					outputTokens: st.usage.outputTokens,
					cacheReadTokens: st.usage.cachedTokens,
					cacheWriteTokens: 0,
					iteration: e.turn,
					requestTokens: e.usage.inputTokens,
				});
			}
			if (debug) {
				out.push({
					type: "info",
					text: `turn ${e.turn}${e.usage ? ` — ${fmtK(e.usage.inputTokens)} in / ${fmtK(e.usage.outputTokens)} out${e.toolCalls.length ? ` · ${e.toolCalls.length} call${e.toolCalls.length === 1 ? "" : "s"}` : ""}` : ""}`,
					meta: { kind: "harness" },
				});
			}
			return out;
		}
		case "tool.requested":
			st.starts.set(e.callId, Date.now());
			// Harness-internal plumbing always emits — the webview hides these
			// lines behind its harness toggle (hide-harness class), so they stay
			// available live and on replay when the toggle is flipped on.
			return [{ type: "tool-started", id: e.callId, name: e.name, input: e.input, iteration: st.turn }];
		case "tool.finished": {
			const started = st.starts.get(e.callId) ?? Date.now();
			st.starts.delete(e.callId);
			const out: RunViewEvent[] = [{ type: "tool-finished", id: e.callId, name: e.name, ok: e.ok, output: e.output, durationMs: Date.now() - started, iteration: st.turn, ...(e.refused ? { refused: true } : {}) }];
			if (e.usage) out.push(usageEvent(e.usage, st));
			// save_plan reports "Plan saved to <rel>" — surface a doc link like AgentRunner does.
			const saved = e.name === "save_plan" && e.ok ? /^Plan saved to (.+)$/m.exec(e.output)?.[1] : undefined;
			if (saved) out.push({ type: "plan-ready", path: saved });
			return out;
		}
		case "task.created": {
			// task-named feeds the view's ref table so "t1" in narration and info
			// lines resolves to the task title — independent of the debug board.
			st.taskTitles.set(e.task.id, e.task.title);
			const steps = st.taskSteps.get(e.task.id) ?? new Map<string, string>();
			for (const s of e.task.steps) steps.set(s.id, s.text);
			st.taskSteps.set(e.task.id, steps);
			const named: RunViewEvent = { type: "task-named", id: e.task.id, title: e.task.title, steps: e.task.steps.map((s) => ({ id: s.id, text: s.text })) };
			return e.usage ? [named, usageEvent(e.usage, st)] : [named];
		}
		case "step.added": {
			const steps = st.taskSteps.get(e.taskId) ?? new Map<string, string>();
			steps.set(e.step.id, e.step.text);
			st.taskSteps.set(e.taskId, steps);
			return [{ type: "task-named", id: e.taskId, steps: [{ id: e.step.id, text: e.step.text }] }];
		}
		case "task.adopted":
			return [{ type: "info", text: `Continuing task ${e.id} from an earlier run.` }];
		case "task.updated":
			// Done is user-facing and now the ONLY honest source of the line: the
			// verifier.result fabrication ("no acceptance check") is gone, so real
			// acceptance passes surface through this transition like every other.
			if (e.to === "done") {
				const title = st.taskTitles.get(e.id) ?? e.id;
				return [{ type: "info", text: `Task ${title} is done.` }];
			}
			// Blocked carries a reason the user should see; other transitions are board noise.
			// The durable reason is mechanism-speak ("signaled step(s) never completed: s1, s2")
			// — translate it into user language and headline the title, not the ledger id.
			if (e.to === "blocked") {
				const title = st.taskTitles.get(e.id) ?? e.id;
				if (!st.blocked.includes(title)) st.blocked.push(title);
				const reason = translateBlockedReason(e.reason, st, e.id);
				return [{ type: "info", text: `Task "${title}" is blocked${reason ? ` — ${reason}` : ""}` }];
			}
			return [];
		case "step.updated":
			return [];
		case "verifier.result":
			// Failures keep the expandable check card. Success displays nothing —
			// verifier.result only fires for REAL acceptance checks now, and the
			// done transition right after carries the user-facing line.
			return e.ok ? [] : [{ type: "check", command: `acceptance ${e.taskId}`, ok: false, durationMs: 0, output: e.detail }];
		case "run.facts": {
			const files = (e.files ?? []).length;
			const baseline = /Baseline check, before any change: `([^`]+)` (passes|FAILS)/.exec(e.text);
			return [{ type: "harness-step", kind: "facts", title: `Read the project${files ? ` (${files} file${files === 1 ? "" : "s"} shown whole)` : ""}${baseline ? ` · baseline \`${shortCommand(baseline[1]!)}\` ${baseline[2] === "passes" ? "passes" : "fails"}` : ""}`, detail: e.text }];
		}
		case "harness.check": {
			const cmd = e.command ? `\`${shortCommand(e.command)}\`` : "the build";
			const files = e.files.map((f) => f.split("/").pop()).join(", ");
			if (e.skipped) return [{ type: "harness-step", kind: "build", title: `Build after the edit to ${files} skipped — ${e.skipped}` }];
			return [{ type: "harness-step", kind: "build", title: `Built after the edit to ${files}: ${cmd}`, ...(typeof e.ok === "boolean" ? { ok: e.ok } : {}), ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}), ...(e.output ? { detail: e.output } : {}), }];
		}
		case "compile.hints":
			return [{ type: "harness-step", kind: "hints", title: `Read the build errors: ${e.hints.map((h) => `line ${h.line}`).join(", ")}`, detail: e.hints.map((h) => `${h.path.split("/").pop()} line ${h.line} (${h.error}): ${h.fix}`).join("\n") }];
		case "java.findings":
			// Silent when it found nothing, like a passing build.
			return e.findings.length ? [{ type: "harness-step", kind: "hints", title: `Checked the Java code: ${e.findings.length} finding${e.findings.length === 1 ? "" : "s"}`, detail: e.findings.map(renderFinding).join("\n") }] : [];
		case "design.shared":
			return e.status === "waived" ? [] : [{ type: "harness-step", kind: "check", title: `Looked for the plan's shared method \`${e.signature}\`${{ ok: ": the program uses it", missing: ": not written yet", private: ": the program cannot reach it", unused: ": the program does not call it" }[e.status]}`, ok: e.status === "ok" }];
		case "example.result":
			return [{ type: "harness-step", kind: "example", title: `Ran the request's example: \`${shortCommand(e.command)}\``, ok: e.ok, detail: `$ ${e.command}\n${e.output}` }];
		case "verification.observed":
			return [{ type: "harness-step", kind: "check", title: `Independent ${e.domain} check ${e.id} for ${e.requirement}`, ...(e.status === "open" ? {} : { ok: e.status === "met" }), detail: e.reason }];
		case "check.result":
			// A task that has not come up yet is not failing, it is not written: its red checks filled the chat after every
			// edit (user review of adv-focus-r9, r10: "it seems like all round work and failures").
			if (notYet(st, e.taskId)) return [];
			return [{ type: "harness-step", kind: "check", title: `Ran ${st.taskTitles.get(e.taskId) ? `"${st.taskTitles.get(e.taskId)}"` : e.taskId}'s check: \`${shortCommand(e.command)}\`${e.guess ? ": it did not print what the plan guessed, so the model compares" : ""}`, ...(e.guess ? {} : { ok: e.ok }), detail: e.detail }];
		case "options.probe":
			return [{ type: "harness-step", kind: "check", title: `Ran it without ${e.options.map((o) => `\`${o}\``).join(", ")}: the output is the same${e.first?.differs ? "; with the options first it is not" : ""}`, ok: false, detail: `$ ${e.command}` }];
		case "test.probe":
			return [{ type: "harness-step", kind: "check", title: `Ran the program the way ${e.test} does: \`${shortCommand(e.command)}\``, ok: !e.nameless && e.exitCode === 0, detail: `$ ${e.command}\n${e.output}` }];
		case "callers.left":
			return [{ type: "harness-step", kind: "check", title: e.changes.length ? `Found code that still uses ${e.changes.map((c) => `\`${c.owner ? `${c.owner}.` : ""}${c.name}\``).join(", ")} the way it was` : "No code uses an old form any more", ok: !e.changes.length, detail: e.changes.length ? sayCallersLeft(e.changes) : "" }];
		case "behavior.compared":
			return [
				...(e.lost ? [{ type: "harness-step" as const, kind: "check" as const, title: "Compared the code before and after the changes: some of what it did has no counterpart now", detail: e.lost }] : []),
				...(e.text || !e.lost ? [{ type: "harness-step" as const, kind: "check" as const, title: `Ran the project's earlier tests on the code before and after the changes: ${e.text ? "what they see differs" : "nothing they see differs"}`, ...(e.text ? { detail: e.text } : { ok: true }) }] : []),
			];
		case "test.followed":
			return [{ type: "harness-step", kind: "check", title: e.alone ? `Ran ${e.test} by itself: it passes, and fails when all the tests run` : e.passed ? `Ran the tests again on the same code: ${e.test} passed this time` : `Ran ${e.test} again and followed it through the project's code`, ok: !!e.passed && !e.alone, detail: e.text }];
		case "library.step": {
			const title = { asked: "", needed: `To be added: ${e.name}${e.version ? ` ${e.version}` : ""} (${e.registry})`, declined: "", unknown: `${e.registry} has no library ${e.name}`, added: `${e.name} is in the project now`, left: `${e.name} was not added` }[e.status];
			return title ? [{ type: "harness-step", kind: "research", title, detail: [e.about, e.add].filter(Boolean).join("\n") }] : [];
		}
		case "look.result":
			return [{ type: "harness-step", kind: "research", title: e.command ? `Looked it up: \`${e.command}\`` : "Looked it up in the project's files", detail: e.text }];
		case "test.record":
			return e.runs.length ? [{ type: "harness-step", kind: "check", title: `Ran ${e.test} again and recorded the program it starts`, ok: false, detail: e.runs.map((r) => `$ ${r.args.join(" ")}\n${r.stdout}${r.stderr ? `\nstderr:\n${r.stderr}` : ""}`).join("\n\n") }] : [];
		case "value.probe":
			return [{ type: "harness-step", kind: "check", title: `Checked \`${e.method}\` on the right value: ${e.right ? "it is right" : "it gives the wrong value"}`, ok: e.right, detail: `${e.method}(${e.input}) returned ${e.returned}; ${e.expected} belongs there${e.why ? `. ${e.why}` : ""}` }];
		case "probe.result": {
			const first = e.probe.inputs[0];
			return [{ type: "harness-step", kind: "check", title: `Traced where the rows are dropped: ${e.probe.path.split("/").pop()} line ${e.probe.gateLine}`, ...(first?.kept !== undefined ? { ok: first.kept } : {}), detail: e.probe.inputs.map((i) => `${e.probe.method}(${JSON.stringify(i.value)}) returned ${i.returned ?? "nothing"}`).join("\n") }];
		}
		case "requirement.status":
			// Open is the starting state of every requirement: only verdicts are steps.
			return e.status === "open" || (e.status === "unmet" && (e.id === "done" || !!st.state && !!focusOf(st.state.ledger, st.state.requirements, e.runId)?.later.has(e.id))) ? [] : [{ type: "harness-step", kind: "requirement", title: `Requirement ${e.id} ${e.status === "met" ? "met" : "not met"}`, ok: e.status === "met", detail: e.reason }];
		case "research.requested":
			return [{ type: "harness-step", kind: "research", title: `Looking up: ${e.subject}`, detail: e.trigger }];
		case "research.facts":
			return [{ type: "harness-step", kind: "research", title: e.facts.trim() ? `Found facts on ${e.subject}` : `No facts found on ${e.subject}`, ...(e.facts.trim() ? { detail: [e.facts, ...e.citations].join("\n") } : {}), durationMs: e.latencyMs }];
		case "workspace.changed":
			// A change a call of the run made (a shell write) or the harness made (a rollback) is the run's work: shown
			// and counted like a file tool's write. A file tool reports its own paths itself (ownTool). Only changes
			// nobody in the run made are news.
			if (e.callId || e.by === "harness") {
				return e.changes.filter((c) => !c.ownTool).map((c) => ({
					type: "file-changed" as const,
					path: c.path,
					kind: c.kind,
					...(c.added !== undefined ? { added: c.added } : {}),
					...(c.removed !== undefined ? { removed: c.removed } : {}),
					by: e.by === "harness" ? "harness" as const : "shell" as const,
				}));
			}
			return [{ type: "harness-step", kind: "workspace", title: `Changed outside the run: ${e.changes.map((c) => c.path.split("/").pop()).join(", ")}` }];
		case "steer.note":
			// plan.start is user-facing — it marks the unstreamed planner call
			// that would otherwise read as dead air before the first task.
			if (e.rule === "plan.start") return [{ type: "info", text: e.text }];
			return [{ type: "info", text: debug ? `[${e.rule}] ${e.text}` : e.text, meta: { kind: "harness", rule: e.rule } }];
		case "context.recap":
			return [{ type: "info", text: `Context compacted — recap covers the first ${e.covers} messages.`, meta: { kind: "context_compaction", covers: e.covers } }];
		case "context.compaction":
			return [{
				type: "info",
				text: `Context compaction recorded (${e.record.scope}, v${e.record.version}).`,
				meta: {
					kind: "context_compaction",
					compactionId: e.record.compactionId,
					scope: e.record.scope,
					version: e.record.version,
					modelGenerated: e.record.modelGenerated,
					sourceEventRange: e.record.sourceEventRange,
					preservedReferences: e.record.preservedReferences.length,
				},
			}];
		case "context.cleared":
			return [{ type: "info", text: "context cleared" }];
		case "context.compaction_failed":
			return [{ type: "info", text: e.consecutive > 1 ? `Context compaction failed again (${e.consecutive}×) — input will keep growing: ${e.error.slice(0, 120)}` : `Context compaction failed — input will keep growing this run: ${e.error.slice(0, 120)}` }];
		case "budget.warning":
			return [{ type: "info", text: `Input tokens at ${e.used} of ${e.limit}.` }];
		case "stop.refused":
			return [{ type: "info", text: `Finish refused: open work remains (${e.openTaskIds.join(", ")}).` }];
		case "loop.verdict":
			return e.level === "none" ? [] : [{ type: "info", text: `Loop control: ${e.level}${e.reason ? ` (${e.reason})` : ""}` }];
		case "user.question":
			st.questions = e.questions;
			return [];
		case "run.status":
			if (e.status === "running") {
				st.runStart = st.turn;
				// A resumed run starts with no pending question: the reply answered it, and a stale one
				// must never attach to a later, unrelated pause.
				st.questions = undefined;
				return [];
			}
			if (e.status === "completed") {
				const { text, suggestions } = extractSuggestions(st.lastText);
				// Blocked work is a deterministic next step whether or not the model wrote the block.
				for (const title of st.blocked) {
					const s = `Finish the blocked work: ${title}`;
					if (!suggestions.includes(s) && suggestions.length < 5) suggestions.unshift(s);
				}
				const outcome = runOutcome(st.state);
				return [{ type: "run-finished", status: "completed", text, iterations: st.turn - st.runStart, ...(suggestions.length ? { suggestions } : {}), ...(outcome ? { outcome } : {}) }];
			}
			// A paused run has no resume button on this path; the next message resumes it from the log.
			// A pause is not a stop — the run is resumable, often simply waiting on
			// the user's answer. The distinct status lets the UI render it as
			// waiting rather than failure.
			if (e.status === "paused") {
				// A pause waiting on a question shows the question — the chat renders this text, and
				// "Paused (…). Send a message to continue." read as a limit stop (measured: the stuck-episode
				// question had never been noticed by a user).
				const questions = st.questions;
				st.questions = undefined;
				const outcome = runOutcome(st.state);
				const extra = outcome ? { outcome } : {};
				if (questions?.length) return [{ type: "run-finished", status: "paused", text: renderQuestions(questions), iterations: st.turn - st.runStart, ...{ questions }, ...extra }];
				return [{ type: "run-finished", status: "paused", text: pausedText(e.reason, st.turn - st.runStart), iterations: st.turn - st.runStart, ...extra }];
			}
			if (e.status === "failed") {
				const { errorKind, retryable } = classifyRunError(e.reason ?? "");
				return [{ type: "run-failed", error: e.reason ?? "The run failed.", errorKind, retryable }];
			}
			return [];
		default:
			return [];
	}
}

export async function runHarness(deps: HarnessRunDeps, task: string, displayTask?: string, opts: { resume?: boolean; resumeInput?: string; context?: string; images?: ImageInput[]; plan?: boolean; notes?: string[] } = {}): Promise<RunOutcome> {
	const st: Tracker = { turn: 0, runStart: 0, lastText: "", starts: new Map(), usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, taskTitles: new Map(), taskSteps: new Map(), blocked: [] };
	const limit = deps.limits?.maxTurns ?? DEFAULT_LIMITS.maxTurns;
	const closeoutWrites: Promise<unknown>[] = [];
	const log = new ObservedLog(deps.log, (e) => {
		if (e.type === "context.closeout" && deps.knowledgeStore && deps.knowledgeScope) {
			closeoutWrites.push(persistCloseoutKnowledge(deps.knowledgeStore, e.record, deps.knowledgeScope, deps.knowledgeEmbedder).catch(() => {}));
		}
		for (const view of toViewEvents(e, st, limit, deps.debug === true)) deps.emit(view);
	});
	let shownProgress = "";
	const loop = new HarnessLoop({
		runId: deps.runId,
		...(deps.modelTraits ? { modelTraits: deps.modelTraits } : {}),
		...(deps.sessionId ? { sessionId: deps.sessionId } : {}),
		...(deps.executionStateStore ? { executionStateStore: deps.executionStateStore } : {}),
		log,
		model: deps.model,
		behavior: deps.behavior,
		...(deps.checkpoint ? { checkpoint: deps.checkpoint } : {}),
		...(deps.referenceProbe ? { referenceProbe: deps.referenceProbe } : {}),
		...(deps.symbolProbe ? { symbolProbe: deps.symbolProbe } : {}),
		...(deps.workspaceObserver ? { workspaceObserver: deps.workspaceObserver } : {}),
		...(deps.research ? { research: deps.research } : {}),
		...(deps.packageRegistry ? { packageRegistry: deps.packageRegistry } : {}),
		...(deps.contractFacts ? { contractFacts: deps.contractFacts } : {}),
		...(deps.pace ? { pace: deps.pace } : {}),
		...(deps.specFiles?.length ? { specFiles: deps.specFiles } : {}),
		...(deps.workspaceRoot ? { workspaceRoot: deps.workspaceRoot } : {}),
		secretValues: deps.secretValues,
		...(deps.answerQuestion ? { answerQuestion: deps.answerQuestion } : {}),
		tools: deps.tools,
		verifier: deps.verifier,
		independent: deps.independent,
		...(deps.postEditCheck ? { postEditCheck: deps.postEditCheck } : {}),
		...(deps.inspectSources ? { inspectSources: deps.inspectSources } : {}),
		limits: deps.limits,
		onTurnLimit: deps.onTurnLimit,
		onSteerAsk: deps.onSteerAsk,
		onContinue: deps.onContinue,
		...(deps.history ? { history: deps.history } : {}),
		signal: deps.signal,
		system: deps.system,
		nudgeWrites: deps.nudgeWrites,
		writable: deps.writable,
		onReasoningDelta: (text) => deps.emit({ type: "reasoning-delta", text }),
		onTextDelta: (text) => deps.emit({ type: "assistant-delta", text }),
		onState: (state, event) => {
			st.state = state;
			if (LEDGER_EVENTS.has(event.type)) {
				const progress = planProgress(state, deps.runId);
				const now = JSON.stringify(progress);
				if (progress && now !== shownProgress) { shownProgress = now; deps.emit(progress); }
			}
			// The board is harness-internal state — only kronyx.harness.debug surfaces it to the chat.
			if (deps.debug === true && LEDGER_EVENTS.has(event.type)) deps.emit({ type: "task-board", tasks: boardOf(state, deps.runId) });
		},
	});
	deps.onLoop?.(loop);
	await loop.recover();
	deps.emit({ type: "run-started", task: displayTask ?? task });
	const retrievedKnowledge = !opts.resume && deps.knowledgeStore && deps.knowledgeScope
		? await retrieveCloseoutKnowledge(deps.knowledgeStore, deps.knowledgeScope, task, deps.knowledgeEmbedder).catch(() => undefined)
		: undefined;
	const context = [opts.context, retrievedKnowledge].filter(Boolean).join("\n\n") || undefined;
	const outcome = await (opts.resume ? loop.resume(opts.resumeInput) : loop.run(task, context, opts.images, { plan: opts.plan, notes: opts.notes }));
	// Closeout knowledge is the cross-task memory lane. Do not let the host tear
	// down or report completion before the extraction write has settled.
	await Promise.allSettled(closeoutWrites);
	return outcome;
}

/** The check belongs to a task that waits its turn. */
const notYet = (st: Tracker, taskId: string): boolean => {
	const focus = st.state && focusOf(st.state.ledger, st.state.requirements, st.state.requirements?.runId);
	return !!focus && !focus.now.has(taskId) && !st.state!.ledger.tasks[taskId]?.parked;
};

/** The plan as the chat's progress strip shows it. Undefined for a plan of one task, or none. */
export function planProgress(state: HarnessState, runId?: string): Extract<RunViewEvent, { type: "plan-progress" }> | undefined {
	const tasks = state.ledger.order.map((id) => state.ledger.tasks[id]!).filter((t) => (runId === undefined || t.runId === runId) && t.status !== "stale" && t.origin !== "divergence");
	if (tasks.length < 2) return undefined;
	const now = focusOf(state.ledger, state.requirements, runId)?.active.id;
	return {
		type: "plan-progress",
		tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status === "done" ? "done" as const : (now ? t.id === now : t.status === "in_progress") ? "now" as const : t.parked || t.status === "blocked" ? "aside" as const : "later" as const })),
	};
}

/** Task board snapshot for the UI: this run's tasks in creation order with their steps. */
export function boardOf(state: { ledger: { order: string[]; tasks: Record<string, { id: string; title: string; status: string; runId?: string; adoptedFrom?: string; steps: Array<{ id: string; text: string; status: string; callIds?: string[] }> }> } }, runId?: string) {
	return state.ledger.order.filter((id) => runId === undefined || state.ledger.tasks[id]?.runId === runId).map((id) => {
		const t = state.ledger.tasks[id]!;
		return { id: t.id, title: t.title, status: t.status, ...(t.adoptedFrom ? { from: t.adoptedFrom } : {}), steps: t.steps.map((s) => ({ id: s.id, text: s.text, status: s.status, callIds: s.callIds ?? [] })) };
	});
}
