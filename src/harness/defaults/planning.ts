/**
 * Planner pass (vscode-free). One model call at run start decomposes the task
 * into the harness-owned board: tasks with ordered steps, an acceptance check,
 * and per-step completion signals. The model never manages the board — the
 * loop emits the ledger events and advances them itself.
 *
 * A step's `signal` predicts which tool call will complete it; the loop marks
 * the step done when that call finishes ok, citing the call id as evidence.
 * Steps without a signal are covered by the task's acceptance check at
 * close-out. When the planner call fails or returns garbage, a single fallback
 * task keeps the board honest.
 */

import {
	expectObject,
	expectString,
	parseAcceptance,
	type Acceptance,
	type ModelPort,
	type ModelResponse,
	type Step,
	type StepSignal,
	type Task,
	type Usage,
} from "../core/contracts";
import { emptyLedger } from "../core/taskLedger";
import type { PlanningPolicy, PlanResult } from "../core/policies/planning";
import { parseRunIntent, type RunIntent } from "../planning/taskIntent";

export type { PlanResult };

export const PLANNER_SYSTEM = [
	"You are the planner inside the Kronyx harness. Turn the user's task into a small checklist the harness will track and verify.",
	"Reply with JSON only, no prose:",
	'{"deliverable":"implementation","tasks":[{"id":"t1","title":"short title","acceptance":{"kind":"command","command":"shell command that exits 0 when done"},"dependsOn":[],"steps":[{"id":"s1","text":"what to do","signal":{"tool":"tool_name","path":"optional/glob/**"}}]}]}',
	"Rules:",
	"- deliverable is the user's requested end product: implementation means files/repo state should change, operation means commands/tests/benchmarks should run without requiring edits, answer means research/explanation/review with no required state change. Choose implementation for mixed asks that include a required change.",
	"- 1-4 tasks, 3-8 coarse steps each (explore, implement, verify — not individual file reads). Scale to the ask: a question or survey gets 1-2 lightweight tasks with acceptance none; implementation gets the full pipeline.",
	"- A step gets a signal ONLY when the step is itself one concrete tool action — reading or searching named files, exploring, writing a file, running a command. Analysis, comparison and write-up steps get NO signal key: their proof is the answer itself, and a forced signal stalls the board on work that needs no call. When in doubt, omit the signal. Signal tools: read_file, search_files, list_files, write_file, edit_file, run_command, explore_codebase. Add path only when the step names a concrete file — never invent one; a signal no real call can match stalls the board.",
	'- acceptance: kind command with a real verification command (tests, lint, build) when one exists, written bare (mvn test, npm test) — never piped through grep/head (grep\'s exit reflects matches, not the build), never constant-output. Otherwise kind none. Never use reviewer.',
	"- dependsOn only when a task genuinely consumes an earlier task's result — survey steps are order-independent.",
	"- Scope is exactly what the task asks. Earlier runs and session history are reference only — they never add scope.",
].join("\n");

// Investigation-first (PLAN-021): the initial board in a writable run is a
// sketch — reconnaissance only. Implementation is planned AFTER the evidence
// exists, by the executing model that read the workspace, never blind here.
const INVESTIGATION_FIRST_RULES = [
	"This initial board is an INVESTIGATION SKETCH: plan ONLY the reconnaissance steps — reading, searching, exploring the code, docs, and any plans/ artifacts relevant to the task. Do NOT plan implementation steps (writing, editing, building) — the implementation plan is made after the investigation, informed by what is actually in the workspace.",
	"Reconnaissance actions need signals even when the exact file is not known yet: use a tool-level signal such as {\"tool\":\"read_file\"}, {\"tool\":\"search_files\"}, or {\"tool\":\"list_files\"} with NO path rather than inventing filename globs. Synthesis/replanning steps may omit signals.",
	"A blind implementation plan would be a guess; the harness deliberately defers it. 1-2 tasks, few steps, acceptance none.",
].join("\n");

// Plan-mode inversion (PLAN-021 stage 2): the document is the primary artifact,
// authored AFTER investigation. The board must never pre-shape it — analysis,
// outline and write-up steps are the document's structure wearing board form,
// and small models serialize exactly that into the deliverable.
const PLAN_MODE_INVESTIGATION_RULES = [
	"This run produces a plan DOCUMENT. This initial board is an INVESTIGATION SKETCH: plan ONLY the reconnaissance steps — reading, searching, and exploring the code, docs, and any plans/ artifacts the document must be grounded in. Never plan analysis, comparison, outline, or write-up steps: synthesis happens in the document itself after the evidence is in, not on the board.",
	"A sketch of document-shaped steps would predetermine the document's structure before anything is known — the document is authored fresh from the evidence. 1-2 tasks, few steps, acceptance none.",
].join("\n");

const READ_ONLY_RULES = [
	"This run is READ-ONLY: steps may only read, search, and analyze. Never plan a step that writes, edits, or runs a mutating command — it cannot be executed and would block the whole board.",
	"The deliverable is the answer text (or the save_plan tool output in plan mode, the one allowed write).",
	'Always use "acceptance":{"kind":"none"}.',
].join("\n");



const MAX_TASKS = 4;
const MAX_STEPS = 8;

const slug = (value: string, fallback: string): string => {
	const s = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
	return s || fallback;
};

function parseSignal(value: unknown): StepSignal | undefined {
	if (value === undefined || value === null) return undefined;
	const o = expectObject(value, "signal");
	// Planners emit "path":"" for "any file" — treat blank as absent rather than
	// dropping the whole step over a cosmetic empty string.
	const raw = typeof o.path === "string" && !o.path.trim() ? undefined : o.path === undefined || o.path === null ? undefined : expectString(o.path, "signal.path");
	// The planner never sees the repo, so small models invent placeholder paths
	// ("<path_to_calculator_js>") — a string no real call can ever match, which
	// stalls the step forever. Character-class globs ("**/*[Ee]xcel*") are likewise
	// outside the signal matcher's supported * ** ? / {a,b} vocabulary. Strip the
	// invalid path, not the signal: a tool-level signal still closes on real evidence.
	const path = raw && !/[<>]/.test(raw) && !/[[\]]/.test(raw) ? raw : undefined;
	return { tool: expectString(o.tool, "signal.tool"), ...(path === undefined ? {} : { path }) };
}

/** Small planners often write a concrete reconnaissance action but omit the
 * signal the prompt asked for. Repair that omission from the verb: the board
 * can then consume one real investigation call per step instead of either
 * deadlocking behind a manual close or inferring several distinct questions
 * from the same broad evidence. Analysis/write-up steps deliberately stay
 * signal-free. */
function inferReconnaissanceSignal(text: string): StepSignal | undefined {
	// The verb alone is ambiguous ("review the diff" is analysis, not retrieval).
	// Infer only when the object is plainly workspace evidence — code, files, docs,
	// tests, build metadata, or a filename — never abstract synthesis material.
	const workspaceObject = /\b(workspace|repo(?:sitory)?|project|source|code|files?|docs?|documentation|plans?|tests?|build|layout|structure|callers?|implementation|entry points?|config(?:uration)?|schema|cli|json|library|apis?|pom\.xml|\.[a-z0-9]{1,5})\b/i.test(text);
	if (!workspaceObject) return undefined;
	if (/\b(explore|layout|structure|tree)\b/i.test(text)) return { tool: "list_files" };
	if (/\b(search|find|locate|identify|map)\b/i.test(text)) return { tool: "search_files" };
	if (/\b(read|inspect|examine|review|trace|open)\b/i.test(text)) return { tool: "read_file" };
	return undefined;
}

export interface ParsedPlan {
	tasks: Task[];
	continueIds: string[];
	/** Planner-classified requested end product, when present. */
	intent?: RunIntent;
	/** Slug of a saved plan the planner says already answers the task — skip adoption and answer from it. */
	reusePlan?: string;
	/** Items the parser dropped as unusable, one line each. */
	dropped?: string[];
}

/** Parses the planner's JSON reply into ledger tasks + adopted ids. Returns null when unusable. */
export function parsePlan(raw: string): ParsedPlan | null {
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	let doc: { tasks?: unknown; continue?: unknown; reuse_plan?: unknown; deliverable?: unknown };
	try {
		doc = JSON.parse(raw.slice(start, end + 1));
	} catch {
		return null;
	}
	// An empty tasks array with continue ids is the adopt answer; an empty
	// reply overall is handled by the caller. A malformed doc returns null.
	// {"reuse_plan":"<slug>"} alone is the reuse-an-artifact answer.
	const reusePlan = typeof doc.reuse_plan === "string" ? doc.reuse_plan : undefined;
	const intent = parseRunIntent(doc.deliverable);
	if (!Array.isArray(doc.tasks)) return reusePlan ? { tasks: [], continueIds: [], reusePlan, ...(intent ? { intent } : {}) } : null;
	const continueIds = Array.isArray(doc.continue) ? doc.continue.filter((d): d is string => typeof d === "string") : [];
	const tasks: Task[] = [];
	const usedIds = new Set<string>();
	const rawToFinal = new Map<string, string>();
	const rawDeps = new Map<string, string[]>();
	const dropped: string[] = [];
	for (const [i, value] of doc.tasks.slice(0, MAX_TASKS).entries()) {
		try {
			const o = expectObject(value, `tasks[${i}]`);
			const parsedAcceptance = parseAcceptance(o.acceptance ?? { kind: "none" }, `tasks[${i}].acceptance`);
			const acceptance: Acceptance = parsedAcceptance.kind === "reviewer" ? { kind: "none" } : parsedAcceptance;
			const stepsRaw = Array.isArray(o.steps) ? o.steps.slice(0, MAX_STEPS) : [];
			const seenSteps = new Set<string>();
			const steps: Step[] = [];
			for (const [j, sv] of stepsRaw.entries()) {
				try {
					const so = expectObject(sv, `tasks[${i}].steps[${j}]`);
					const id = slug(String(so.id ?? `s${j + 1}`), `s${j + 1}`);
					if (seenSteps.has(id)) continue;
					seenSteps.add(id);
					const text = expectString(so.text, `steps[${j}].text`);
					let signal = parseSignal(so.signal) ?? inferReconnaissanceSignal(text);
					// A pathless shell signal is not evidence of any particular work: every
					// command would satisfy it, including verification or mutation. Command
					// signals need the command text in path to mean anything.
					if (signal && !signal.path && (signal.tool === "run_command" || signal.tool === "start_process")) signal = undefined;
					steps.push({ id, text, status: "pending", callIds: [], ...(signal ? { signal } : {}) });
				} catch (error) {
					dropped.push(`task ${i + 1} step ${j + 1}: ${error instanceof Error ? error.message : String(error)}`);
					continue;
				}
			}
			if (!steps.length) {
				dropped.push(`task ${i + 1}: no usable steps`);
				continue;
			}
			let id = slug(String(o.id ?? `t${i + 1}`), `t${i + 1}`);
			while (usedIds.has(id)) id = `${id}-${i + 1}`;
			usedIds.add(id);
			rawToFinal.set(String(o.id ?? `t${i + 1}`), id);
			rawDeps.set(id, Array.isArray(o.dependsOn) ? o.dependsOn.filter((d): d is string => typeof d === "string") : []);
			tasks.push({
				id,
				title: expectString(o.title ?? "", `tasks[${i}].title`, { allowEmpty: true }) || `Task ${tasks.length + 1}`,
				acceptance,
				dependsOn: [],
				status: "pending",
				steps,
				evidence: [],
			});
		} catch (error) {
			dropped.push(`task ${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
	}
	// Dependencies name tasks the way the planner wrote them; remap them to the ids the tasks received, dropping any that name no task.
	const finalIds = new Set(tasks.map((t) => t.id));
	for (const t of tasks) t.dependsOn = (rawDeps.get(t.id) ?? []).map((d) => rawToFinal.get(d) ?? slug(d, d)).filter((d) => finalIds.has(d) && d !== t.id);
	return { tasks, continueIds, ...(reusePlan ? { reusePlan } : {}), ...(intent ? { intent } : {}), ...(dropped.length ? { dropped } : {}) };
}

/** Deterministic board when the planner can't produce one: a single task with no machine check. */
export function fallbackPlan(taskText: string): Task[] {
	return [
		{
			id: "task-1",
			title: taskText.replace(/\s+/g, " ").trim().slice(0, 80) || "Task",
			acceptance: { kind: "none" },
			dependsOn: [],
			status: "pending",
			steps: [{ id: "s1", text: "Complete the task", status: "pending", callIds: [] }],
			evidence: [],
		},
	];
}

/**
 * One model call (no tools) that returns the board. Falls back on any failure.
 * When `board` is given (the current ledger rendered as text), the planner may
 * answer {"tasks":[]} — meaning the existing board already covers the request.
 */
export async function makePlan(model: ModelPort, taskText: string, opts: { signal?: AbortSignal; writable?: boolean; planMode?: boolean; board?: string; plans?: string[]; history?: string; onRequest?: (request: { system: string; messages: { kind: "user"; text: string; seq: number }[] }) => Promise<void>; onResponse?: (response: ModelResponse) => Promise<void> } = {}): Promise<PlanResult> {
	try {
		const boardBlock = opts.board
			? `\n\nPLANS FROM EARLIER RUNS IN THIS SESSION (context only — never re-plan work they already cover):\n${opts.board}\nReply {"tasks":[]} when nothing new is needed.`
			: "";
		const historyBlock = opts.history ? `\n\n${opts.history}` : "";
		const plansBlock = opts.plans?.length
			? `\n\nSAVED DELIVERABLES FROM EARLIER WORK:\n${opts.plans.map((p) => `- ${p}`).join("\n")}\nIf the task is a recall question one of these already answers, reply {"reuse_plan":"<slug>"} — no tasks, the run answers from the artifact. Never reuse for any ask to plan, create, extend, or implement.`
			: "";
		const request = {
			system: opts.writable === false
				? opts.planMode
					? `${PLANNER_SYSTEM}\n${READ_ONLY_RULES}\n${PLAN_MODE_INVESTIGATION_RULES}`
					: `${PLANNER_SYSTEM}\n${READ_ONLY_RULES}`
				: `${PLANNER_SYSTEM}\n${INVESTIGATION_FIRST_RULES}`,
			messages: [{ kind: "user" as const, text: `TASK:\n${taskText.slice(0, 4000)}${boardBlock}${plansBlock}${historyBlock}`, seq: 0 }],
		};
		// Weak models sometimes answer the planner prompt with prose or an empty
		// plan. One corrective retry is cheap insurance: a fallback board costs
		// the whole run its scoring, so the second attempt pays for itself.
		const RETRY_TEXT = "Your reply could not be used as the plan. Reply with ONLY the JSON object from the schema — no prose, no markdown fences.";
		let usage: Usage | undefined;
		let error: string | undefined;
		for (let attempt = 0; attempt < 2; attempt++) {
			const messages = attempt === 0 ? request.messages : [...request.messages, { kind: "user" as const, text: RETRY_TEXT, seq: 1 }];
			await opts.onRequest?.({ system: request.system, messages });
			const response = await model.complete({
				turn: 0,
				system: request.system,
				messages,
				ledger: emptyLedger(),
				tools: [],
				signal: opts.signal,
			});
			await opts.onResponse?.(response);
			if (response.usage) {
				usage = {
					inputTokens: (usage?.inputTokens ?? 0) + response.usage.inputTokens,
					outputTokens: (usage?.outputTokens ?? 0) + response.usage.outputTokens,
					cachedTokens: (usage?.cachedTokens ?? 0) + response.usage.cachedTokens,
				};
			}
			const parsed = parsePlan(response.text);
			// An empty answer with no board to continue still needs a plan.
			const emptyAnswer = parsed !== null && parsed.tasks.length === 0 && parsed.continueIds.length === 0 && !parsed.reusePlan && !opts.board;
			if (parsed !== null && !emptyAnswer) return { ...parsed, ...(usage ? { usage } : {}) };
			error = parsed === null
				? `planner reply had no usable JSON plan (${response.text.length} chars)`
				: "planner reply had no tasks, continue ids, or reuse_plan";
		}
		return { tasks: fallbackPlan(taskText), continueIds: [], fallback: true, error };
	} catch (error) {
		return { tasks: fallbackPlan(taskText), continueIds: [], fallback: true, error: error instanceof Error ? error.message : String(error) };
	}
}

/** Today's planner prompt/parser/fallback as the default PlanningPolicy. */
export const defaultPlanningPolicy: PlanningPolicy = { plan: makePlan };
