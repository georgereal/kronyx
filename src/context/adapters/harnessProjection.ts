/**
 * Shared harness context projection. This module owns the mechanical assembly
 * policy for harness-driven model requests; harness defaults adapt it through
 * the kernel's ContextPolicy seam. It is vscode-free so IDE and cloud use the
 * same compaction/projection behavior.
 *
 * Budgeting is measured in real tokens (gpt-tokenizer BPE), never chars
 * heuristics: the hard cap applies to system + tool schemas + messages, fixed
 * inputs are measured per invocation, and over-budget material is reduced in
 * graduated priority order rather than a single collapse. Retention rules
 * follow the context architecture: user inputs are never compacted, stale or
 * superseded tool evidence collapses to recovery pointers, and structured
 * execution state rides as its own component.
 */

import { APPROACH_ASKS, approachesGiven, approachMove } from "../../harness/tools/approach";
import { changedInPlace } from "../../languages/engine/inPlace";
import { carried, sayCarried } from "../../languages/engine/carried";
import { implementedNote, linkNote, warnNote } from "../../languages/engine/link";
import { LEFT_BROKEN } from "../../tools/settleEdit";
import { optionsAfterInputs, printedText, reordered } from "../../harness/tools/optionOrder";
import { blockAround, lineFor, fallbackLine, renderBlock, roundsOf, rungFor, wordsOf } from "../../harness/tools/repeatLadder";
import { oneVoice } from "../ingest/oneVoice";
import { renderRowProbe } from "../../languages/java/rowDrop";
import type { ValueTrace } from "../../harness/tools/valueMismatch";
import { printedAt, renderSite } from "../../harness/tools/printSites";
import { inputsOf, renderTrace, traceValue, wrongMethod, type RowPrinter } from "../../harness/tools/valueMismatch";
import { canonicalJson, hashText , shellWriteTargets, shellWriteUnknown } from "../../harness/core/canonical";
import { changesRun, isBuildFile, isSettled, isSourceEditPath } from "../../harness/tools/requirements";
import { inferStepSignal } from "../../harness/planning/stepSignals";
import { sayCallersLeft } from "../../languages/engine/callers";
import { aboutWhich, provesNothingNew } from "../../harness/planning/planChecks";
import { COMPILE_ONLY_GOALS, compilesTestSources, isTestSourcePath, isVerificationCommand, verificationExitCanBeMasked, verificationFamily, verificationSegment } from "../../harness/tools/verification";
import { STUCK_MARK } from "../../harness/tools/stuckMark";
import { failureDigest, renderFailureDigest } from "../ingest/failureDigest";
import { cleanCommandOutput, limitOutput, OUTPUT_LIMIT, RESENT_LIMIT } from "../ingest/commandOutput";
import { failedTests, failureFinding, failureKey, printedIn, type FailedTest } from "../ingest/testFailures";
import { filterRuns, standingRuns, testFilter } from "../../harness/tools/testScope";
import { noRepeats } from "../../harness/tools/dataClaims";
import { programRules, refusedExtension } from "../../harness/tools/expectedOutput";
import { csvData } from "../../harness/tools/outputFormat";
import { nextKey, withRepeat, type SinceThen } from "../ingest/repeatedNext";
import { buildErrors, errorPlace, explainFailure, languageOf, mendFailure, missingImports, programNameIn, programStartedBy, sayTogether, sourceName } from "../../languages";
import { renderExcerpts } from "../../languages/excerpts";
import { apiFactLines, factIdentifiers } from "../ingest/apiLookupFacts";
import { fetchFailure } from "../../languages/fetch";
import { signatureFacts } from "../ingest/signatureFacts";
import { bracketBalance, checkCutAtQuote, findMatches, missingReplacement, mostSimilarRegion, repairContext, replacementFor } from "../../tools/matching";
import { withoutPressure } from "../../harness/core/pressure";
import { activeTask, BUILD_FAILED_WAS, SET_ASIDE, tasksOfRun } from "../../harness/core/taskLedger";
import { focusOf, type Focus } from "../../harness/planning/taskFocus";
import { RUNS_ONLY } from "../../harness/core/taskLedger";
import { parseAnalysis, SHARED_ASKED } from "../../harness/planning/planRequest";
import { closestLine, mismatchCause, printPattern, renderMismatch, rowPrinters, sizeScale, statementAt } from "../../harness/tools/valueMismatch";
import { neededType } from "../../harness/tools/neededType";
import { inputRow, messageSites, nearMessage, renderMessage, siteForInput, wantedMessage } from "../../harness/tools/messageSource";
import { unreadLocals } from "../../languages/java/unreadRows";
import type { StoppedRun, CompletionCheck, Task, ToolCall, ToolSpec } from "../../harness/core/contracts";
import { hasStated, statedShapes } from "../../languages/engine/stated";
import { NOT_THERE } from "../../harness/tools/requestNames";
import { PLAN_GUESS, byStream, describeMessage, exercisesRequirement, hasOwnCheck, isSuiteCheck, isWordOnly, COMPARE_FIRST, lackedIn, NOT_WORKED_ON, NO_TEST_SHOWS, PATH_REJECTED, requirementFeatures } from "../../harness/tools/completionChecks";
import type { HarnessState, Message } from "../../harness/core/projections";
import { stripFabricatedCallLines } from "../../harness/core/projections";
import type { ProjectedContext } from "../../harness/core/policies/context";
import type { CallPurpose } from "../contracts/context";
import { countJsonTokens, countTokens } from "../budget/tokenCounter";
import { DEFAULT_PROJECTION_BUDGET, PRESSURE_SHARE, inputBudgetForWindow, type ProjectionBudget } from "../budget/allocate";
import { inferCallPurpose } from "../manager/purpose";
import { FACT_RULE_IDS, noteKind } from "../ingest/noteKinds";

export { DEFAULT_PROJECTION_BUDGET, PRESSURE_SHARE, inputBudgetForWindow };
export type { ProjectionBudget };

/** Messages newer than this many are never compacted. */
export const KEEP_RECENT_MESSAGES = 12;
/** Old messages are compacted in whole chunks of this size, so the rendered prefix changes once per chunk, not every turn. */
export const COMPACT_CHUNK = 8;
/** Old assistant text longer than this is cut to a head plus an elision note. User inputs are never compacted — the canonical objective and constraints must survive verbatim. */
export const COMPACT_OVER_CHARS = 2000;
export const COMPACT_HEAD_CHARS = 600;
/** Tool results longer than this are digested once they are no longer recent. */
export const DIGEST_OVER_CHARS = 400;
/** Append-only for small results: a result up to this size stays whole in the request at any age, so later requests
 *  only append and the cached prefix never changes. (A size budget that evicted older results mid-history re-sent
 *  everything after the change uncached: replay of the v14 log, cache-weighted, 421k vs 348k.)
 *  Results up to this size stay whole in the request at any age. A pointer for a small result costs a
 *  recovery call, which costs more than the characters it saved (measured: a 228-char listing collapsed
 *  to "about 2 result lines" and the model re-listed the project to get its paths back). */
export const KEEP_WHOLE_CHARS = 4000;
/** Head of a digested tool result kept in context; the rest stays in the log. */
export const DIGEST_HEAD_CHARS = 600;
/** The most recent tool results are kept beyond digesting, but still capped — a single read_files or test run can be tens of KB and otherwise rides in context for several turns. */
export const KEEP_RECENT_RESULTS = 6;
/** Recent results longer than this are cut to head + tail with a log_slice pointer. */
export const RECENT_RESULT_CAP_CHARS = 6000;
export const prefixHash = (system: string, tools: readonly ToolSpec[]): string => hashText(system + canonicalJson(tools));

/** The task's own numbered requirements, restated under the plan request so the plan covers each one
 *  (nemotron r26: the requirements sat in the first user message among 67–149 messages, and the plan
 *  never named them). Only the first user message counts; capped. */
export function requirementsOf(state: HarnessState): string {
	const first = state.messages.find((m): m is Extract<Message, { kind: "user" }> => m.kind === "user");
	if (!first) return "";
	const items = first.text.split("\n").map((l) => /^\s*(\d+)\.\s+(.+)$/.exec(l)).filter((m): m is RegExpExecArray => !!m).slice(0, 12).map((m) => `  ${m[1]}. ${m[2]!.length > 160 ? `${m[2]!.slice(0, 157)}…` : m[2]}`);
	if (items.length < 2) return "";
	return `\n\nRequirements from the task, each needs a plan task that covers it:\n${items.join("\n")}`;
}

/** Does any live task carry a step that predicts a code change or a verification command? A board with
 *  only reconnaissance steps (list/search/read) has no implementation plan, whatever its status. */
export function boardHasWork(state: HarnessState, ids: readonly string[]): boolean {
	return ids.some((id) => {
		const task = state.ledger.tasks[id];
		// Done work is work too: a green board that already changed code must not be told it has none.
		if (!task || task.status === "stale" || task.origin === "divergence") return false;
		return task.steps.some((st) => {
			const tool = st.signal?.tool;
			if (!tool) return false;
			if (/^(write_file|edit_file|file_editor|append_file|insert_lines|replace_lines|undo_edit|apply_patch)/.test(tool)) return true;
			return tool === "run_command" && !!st.signal?.path && isVerificationCommand(st.signal.path);
		});
	});
}

/** True while the run owes its plan: a plan.owed note was emitted and no task_replace has succeeded since. */
export function planOwedNow(state: HarnessState): boolean {
	let owedSeq = -1;
	let replacedSeq = -1;
	for (const m of state.messages) {
		if (m.kind === "system" && m.rule === "plan.owed") owedSeq = Math.max(owedSeq, m.seq ?? -1);
		if (m.kind === "tool" && m.name === "task_replace" && m.ok) replacedSeq = Math.max(replacedSeq, m.seq);
	}
	return owedSeq >= 0 && replacedSeq < owedSeq;
}

/** True while a facts-first run owes its first plan: a plan.first note was emitted and no task_replace has succeeded since. */
export function planFirstOwed(state: HarnessState): boolean {
	let askedSeq = -1;
	let replacedSeq = -1;
	for (const m of state.messages) {
		if (m.kind === "system" && m.rule === "plan.first") askedSeq = Math.max(askedSeq, m.seq ?? -1);
		if (m.kind === "tool" && m.name === "task_replace" && m.ok) replacedSeq = Math.max(replacedSeq, m.seq);
	}
	return askedSeq >= 0 && replacedSeq < askedSeq;
}

const clip = (s: string, max: number): string => {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** One completion check as a board line: what it runs or names, and what it needs to see. */
function boardCheck(c: CompletionCheck): string {
	if (isSuiteCheck(c)) return "the project's tests pass, with one for this";
	if (c.kind === "test") return c.name === "*" ? `the tests in ${c.file} pass` : `test ${c.name} in ${c.file}`;
	if (c.kind === "build") return `build \`${shortCommand(c.command, 80)}\``;
	const exit = c.exitCode !== undefined ? `, exit ${c.exitCode}` : c.exit === "nonzero" ? ", non-zero exit" : c.exit === "zero" ? ", exit 0" : "";
	if (c.message?.count) return `run \`${shortCommand(c.command, 100)}\` expects ${describeMessage(c.message)}${exit}`;
	if (c.any) return `run \`${shortCommand(c.command, 100)}\` expects a clear error${exit}`;
	return `run \`${shortCommand(c.command, 100)}\` expects ${c.expect.map((e) => `"${clip(e, 60)}"`).join(", ")}${exit}`;
}

/** The plan was asked for as plain text (planning/planText.ts). */
const planIsText = (state: HarnessState): boolean => state.messages.some((m) => m.kind === "system" && m.rule === "plan.first" && m.text.includes("\nTASK 1:"));

/** Task board as text, or undefined when there are no tasks. With runId, only that run's tasks. */
export function taskBoard(state: HarnessState, runId?: string): string | undefined {
	const { ledger } = state;
	// Divergence episodes (x<n>) are harness-internal bookkeeping: invisible on the
	// model-facing board — the model never created them and can't act on them, so
	// rendering them only invites phantom-task confusion. The report still reads
	// them from the ledger for friction analytics.
	const ids = (runId === undefined ? ledger.order : tasksOfRun(ledger, runId)).filter((id) => ledger.tasks[id]?.origin !== "divergence");
	// Facts-first: no board until the model's plan lands; the request says so every turn instead of a note that ages out.
	// Keyed runs list every requirement in Current state already.
	if (ids.length === 0) {
		if (!planFirstOwed(state)) return undefined;
		const refused = [...state.messages].reverse().find((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool" && m.name === "task_replace");
		// A refused plan that is pinned (below) is not repeated here: the pin carries its refusal once.
		const pinned = unresolvedPlanCalls(state.messages).size > 0;
		const why = refused && !refused.ok && !pinned ? `\n\nYour last plan (seq ${refused.seq}) was refused:\n${refused.output.split("\n").filter((l) => /^- /.test(l)).slice(0, 10).join("\n") || refused.output.slice(0, 600)}` : "";
		if (planIsText(state)) return "Task board: no plan yet.";
		return `Task board: no plan yet.${why}\n\nWrite your plan with one task_replace — the harness mints the task ids.${state.requirements?.keyed ? "" : requirementsOf(state)}`;
	}
	// Stale tasks belong to superseded plan versions — task_replace mints new
	// ids rather than updating them, so they can never be worked or closed.
	// Rendering them as live work fed a measured replan loop (solar read the
	// stale board as "full of stale claims" and replanned again and again).
	const live = ids.filter((id) => ledger.tasks[id]?.status !== "stale");
	const factsMessage = state.messages.find((m) => m.kind === "user" && m.text.startsWith("Project facts"));
	const baseline = factsMessage?.kind === "user" ? /Baseline check, before any change: `([^`]+)` passes/.exec(factsMessage.text)?.[1] : undefined;
	const superseded = ids.filter((id) => ledger.tasks[id]?.status === "stale");
	// A write step is written, not done, until a build passes after the write (r7: s1 read done on code that did not compile).
	const timeline = verificationTimeline(state, toolInputsByCallId(state));
	const lastSource = timeline.writes.filter((w) => isSourceEditPath(w.path)).at(-1);
	const unbuilt = !!lastSource && !timeline.runs.some((r) => r.seq > lastSource.seq && r.ok && !r.masked);
	const written = (task: Task, st: Task["steps"][number]): boolean => {
		if (!unbuilt || st.status === "done" || !st.signal || !["write_file", "edit_file", "replace_lines", "file_editor", "apply_patch"].includes(st.signal.tool)) return false;
		if (lastSource!.seq < (task.createdSeq ?? 0)) return false;
		const target = st.signal.path ? normPath(st.signal.path) : undefined;
		return target ? timeline.writes.some((w) => w.seq >= (task.createdSeq ?? 0) && (normPath(w.path) === target || normPath(w.path).endsWith(`/${target}`))) : true;
	};
	const focus = focusOf(ledger, state.requirements, runId);
	const lines = live.map((id) => {
		const task = ledger.tasks[id]!;
		// One task in full, the rest a line each: the plan stays visible, the work in hand stands out.
		if (focus && id !== focus.active.id) {
			if (task.status !== "done" && !task.parked && task.status !== "blocked") return undefined;
			const waits = task.dependsOn.filter((d) => !["done", "stale"].includes(ledger.tasks[d]?.status ?? "done"));
			const state = task.status === "done" ? "done" : task.parked ? "set aside, comes back later" : task.status === "blocked" ? "blocked" : `later${waits.length ? `, after ${waits.join(", ")}${task.needs ? `: ${clip(task.needs, 100)}` : ""}` : ""}`;
			return `- ${id} [${state}] ${task.title}${task.covers?.length ? ` (covers ${task.covers.join(", ")})` : ""}`;
		}
		const steps = task.steps.map((s) => `    - ${s.id}${focus ? "" : ` [${written(task, s) ? "written — done when the build passes" : s.status}]`} ${s.text}`).join("\n");
		// The plan's own commitments stay on the board: which requirements the task delivers and how each is shown.
		// The task_replace that set them compacts out of history, and without them the board was titles and steps only.
		const covers = task.covers?.length ? ` (covers ${task.covers.join(", ")})` : "";
		// A check that was green before any change shows no requirement: the board says so where the check is shown
		// (nemotron adv-v10-plan-r6: the board listed the baseline as t1's check while Current state said "no check").
		const already = (cmd: string) => (provesNothingNew(cmd, baseline) ? " (already passed before any change — shows none of the requirements)" : "");
		const checks = (task.checks ?? []).map((c) => `${boardCheck(c)}${c.kind === "build" ? already(c.command) : ""}`);
		const acceptance = task.acceptance?.kind === "command" ? `acceptance \`${clip(task.acceptance.command, 100)}\`${already(task.acceptance.command)}` : undefined;
		const detail = [...(checks.length ? [`checks: ${checks.join("; ")}`] : []), ...(acceptance ? [acceptance] : [])];
		const needs = task.needs && task.dependsOn?.length ? `\n    after ${task.dependsOn.join(", ")}: ${clip(task.needs, 160)}` : "";
		return `- ${task.id} [${focus ? "work on this one now" : task.status}] ${task.title}${covers}${needs}${detail.length ? `\n    ${detail.join(" · ")}` : ""}${steps ? `\n${steps}` : ""}`;
	}).filter((l): l is string => l !== undefined);
	if (superseded.length) {
		const planIds = [...new Set(superseded.map((id) => ledger.tasks[id]!.planId).filter((p): p is string => !!p))];
		const of = planIds.length ? ` from earlier plan versions (${planIds.join(", ")})` : " from earlier plan versions";
		lines.push(`Superseded: ${superseded.length} task(s)${of} — history only, not work; do not try to reconcile or clean them up.`);
	}
	// Pin the last written plan so a post-recap model knows where it lives without re-hunting files.
	// Covers save_plan ("Plan saved to X") and a write_file landing a .md under a plans-ish dir.
	let planPath: string | undefined;
	for (const m of state.messages) {
		if (m.kind !== "tool") continue;
		if (m.name === "save_plan") {
			const hit = /Plan saved to (\S+)/.exec(m.output);
			if (hit) planPath = hit[1];
		} else if (m.name === "write_file") {
			const hit = /(?:Overwrote|Created) (\S+\.md)/.exec(m.output);
			if (hit && /(^|\/)plans?\//i.test(hit[1]!)) planPath = hit[1];
		}
	}
	const footer = planPath ? `\n\nActive plan: ${planPath} (read_plan or read_file fetches it — no need to search)` : "";
	// The plan request lives in the board every turn until a plan lands. A harness note alone aged out
	// (nemotron r26: the note sat at T8; the model then used task ids that were never created, and the
	// only plan arrived at the stop refusal, T57).
	const owed = planOwedNow(state)
		? `\n\nNo implementation plan exists yet: the investigation sketch is retired. Write your plan with one task_replace — the harness mints the task ids; the sketch ids above are history, and task_update on an id not listed here fails.${requirementsOf(state)}`
		: !boardHasWork(state, ids) ? `\n\nThe board has no step that changes code yet. Before you write code, add the tasks that cover the task's requirements with one task_replace — the harness mints the task ids, and task_update on an id not listed here fails.${requirementsOf(state)}` : "";
	// The plan call itself leaves the history once it is on the board; what its author worked out about the code stays.
	const analysis = planAnalysis(state);
	const parts = analysis ? [analysis.reuse && `reuse: ${clip(analysis.reuse, 300)}`, analysis.shared && `shared: ${clip(analysis.shared, 300)}`, !focus && analysis.risk && `risk: ${clip(analysis.risk, 220)}`].filter(Boolean) : [];
	// One task at a time hides the tasks to come, so this is the only place that says what they will need from the code
	// written now. It was left out from adv-focus-r11 on: r19 had planned a "merged list of rows passed to sort/top/dedup",
	// never saw that line again, wrote a reader that prints, and rebuilt it for every task after.
	const thought = parts.length ? `\n${focus ? "Your plan's design, for this task and the ones after it" : "From the plan's analysis"}: ${parts.join(" · ")}` : "";
	const left = focus ? live.filter((id) => id !== focus.active.id && ["pending", "in_progress"].includes(ledger.tasks[id]!.status) && !ledger.tasks[id]!.parked).length : 0;
	if (left) lines.push(`${left} more ${left === 1 ? "task follows" : "tasks follow"}. The harness brings each up when this one's check passes.`);
	if (focus) lines.unshift(`${live.filter((id) => ledger.tasks[id]!.status === "done").length} of ${live.length} tasks done. One at a time: the harness closes a task when its check passes and brings up the next.`);
	return `Task board:\n${lines.join("\n")}${thought}${focus ? "" : owed}${footer}`;
}

/* ------------------------------------------------------------------ */
/* Token measurement — the single measuring stick for enforcement and  */
/* manifests, so what the budgeter counts is what the manifest reports. */
/* ------------------------------------------------------------------ */

export function countMessageTokens(m: Message): number {
	if (m.kind === "tool") return countTokens(m.name) + countTokens(m.output) + 8;
	if (m.kind === "assistant") return countTokens(m.text) + countJsonTokens(m.toolCalls) + 8;
	return countTokens(m.text) + 4;
}

export function countMessagesTokens(messages: readonly Message[]): number {
	let total = 0;
	for (const m of messages) total += countMessageTokens(m);
	return total;
}

/* ------------------------------------------------------------------ */
/* Purpose inference and tool-result categories.                        */
/* ------------------------------------------------------------------ */

export type ToolCategory = "evidence" | "repository" | "mutation" | "other";

export const READ_TOOLS = /^(read_file|read_files|open_file)$/;
/** Board/plan-management tools: their outputs administer the plan, they are never work evidence. */
export const BOARD_ADMIN_TOOLS = /^(task_create|task_replace|task_update|task_remove|task_milestone|task_closeout|task_step_add|task_step_update|save_plan|list_plans)$/;
export const WRITE_TOOLS = /^(write_file|edit_file|append_file|insert_lines|replace_lines|undo_edit|file_editor|apply_patch)/;
export const SEARCH_TOOLS = /^(search_files|grep|list_files|list_dir|glob|find_files)$/;

/** file_editor is a multiplexer: view/symbols are reads, the edit commands are writes. */
const READ_FILE_EDITOR_COMMANDS: ReadonlySet<string> = new Set(["view", "symbols"]);
export function isWriteToolCall(name: string, input: unknown): boolean {
	if (name === "file_editor") {
		const command = (input as { command?: unknown } | undefined)?.command;
		return !READ_FILE_EDITOR_COMMANDS.has(String(command ?? ""));
	}
	return WRITE_TOOLS.test(name);
}

export function categorizeTool(name: string): ToolCategory {
	if (/^(run_command|run_tests?)$/.test(name)) return "evidence";
	if (WRITE_TOOLS.test(name)) return "mutation";
	if (READ_TOOLS.test(name) || SEARCH_TOOLS.test(name) || /^explore/.test(name)) return "repository";
	return "other";
}

/** Purpose-emphasized categories: the material the current kind of call must keep longest under pressure. */
const PURPOSE_EMPHASIS: Partial<Record<CallPurpose, ToolCategory[]>> = {
	debugging: ["evidence"],
	"test-analysis": ["evidence"],
	implementation: ["mutation", "repository"],
	exploration: ["repository"],
	review: ["mutation", "evidence"],
	verification: ["mutation", "evidence"],
};

export function inferHarnessPurpose(state: HarnessState): CallPurpose {
	const recentToolNames = state.messages.filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool").slice(-8).map((m) => m.name);
	const lastValidationFailed = state.verdicts.at(-1)?.ok === false || state.messages.some((m) => m.kind === "tool" && !m.ok && m.seq >= Math.max(0, state.lastSeq - 8));
	const tasks = state.ledger.order.map((id) => state.ledger.tasks[id]).filter(Boolean);
	const allDone = tasks.length > 0 && tasks.every((task) => task!.status === "done");
	return inferCallPurpose({ recentToolNames, lastValidationFailed, finalizing: allDone });
}

/* ------------------------------------------------------------------ */
/* Supersede/dedupe analysis.                                           */
/* ------------------------------------------------------------------ */

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

export function pathsOfInput(input: unknown): string[] {
	const o = asRecord(input);
	if (!o) return [];
	const out: string[] = [];
	for (const key of ["path", "file", "filePath", "rel", "target_file"]) if (typeof o[key] === "string") out.push(o[key] as string);
	if (Array.isArray(o.paths)) for (const p of o.paths) if (typeof p === "string") out.push(p);
	return [...new Set(out)];
}

/** callId → tool input, recovered from the assistant turns that issued the calls. */
export function toolInputsByCallId(state: HarnessState): Map<string, unknown> {
	const map = new Map<string, unknown>();
	for (const m of state.messages) {
		if (m.kind !== "assistant") continue;
		for (const call of m.toolCalls) if (!map.has(call.callId)) map.set(call.callId, call.input);
	}
	return map;
}

/**
 * Seq numbers whose tool output is stale or redundant and must collapse to a
 * recovery pointer even inside the recent window:
 * - a file read superseded by a later read or successful write of the same path;
 * - a search/list result superseded by a later identical query.
 * The current workspace is authoritative; retaining stale file contents
 * actively misleads edits. Small outputs are exempt — the pointer costs as
 * much as the content and staleness risk is negligible below a few lines.
 */
const SUPERSEDE_MIN_CHARS = 240;

/** Recovery tools: their results are the recovery path itself, so they collapse once they are older than the recent window. */
const RECOVERY_TOOLS = /^(recall_context|log_slice)$/;

/** The first line an edit touched, from the edit tool's result ("at line N" or "(lines N+)"). */
const editLineOf = (output: string): number | undefined => {
	const nums = [...output.matchAll(/at line (\d+)/g)].map((x) => Number(x[1]));
	const plus = /\(lines (\d+)\+\)/.exec(output);
	if (plus) nums.push(Number(plus[1]));
	return nums.length ? Math.min(...nums) : undefined;
};

/** Legacy dedupe stubs carry a file header but no file lines: metadata about an earlier read, not coverage. */
const contentlessReadStub = (output: string): boolean => output.slice(0, 400).includes(" is unchanged since your earlier read_file ");

/** Line range whose content a single-path read actually returned, from its "(lines A-B of N)" header. */
const readRange = (m: { output: string }): { start: number; end: number } | undefined => {
	if (contentlessReadStub(m.output)) return undefined;
	const h = /\(lines (\d+)-(\d+) of \d+\)/.exec(m.output.slice(0, 200));
	return h ? { start: Number(h[1]), end: Number(h[2]) } : undefined;
};

/* ------------------------------------------------------------------ */
/* Working files — pinned current content (opt-in per behavior).        */
/* ------------------------------------------------------------------ */

export interface WorkingFilesBudget {
	maxFiles: number;
	maxChars: number;
	maxFileChars: number;
	/** "written": pin only files this run changed (the state being built); "all" also pins read files. Default "all". */
	scope?: "written" | "all";
	/** Where the block sits. "tail" (default): with the trailing state, after the history. "front": before the history; every
	 *  change to a pinned file then changes what the whole history is cached behind. */
	placement?: "tail" | "front";
	/** Opt-in: up to a few small read-only files pinned beyond maxFiles (see the small-reads block in collectWorkingFiles). */
	smallReads?: boolean;
}

export interface WorkingFile {
	path: string;
	lines: string[];
	touched: number;
}

export const WORKING_FILES_HEADER =
	"Working files (current content, kept up to date by the harness after every edit — do not re-read these; line numbers are current):";

const normPath = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");

/** Headered file block — `<path> (lines A-B of N)` in a read result, or the
 *  post-edit `Current content of <path> (lines A-B of N):` echo. */
const FILE_BLOCK_HEADER = /(\S+\.\w+) \(lines (\d+)-(\d+) of (\d+)(?:, current)?\)[.:]?/;

/** Whole-file copies inside a tool result: a block qualifies only when its
 *  header covers the entire file (lines 1-N of N). */
export function fullFileBlocks(output: string): Map<string, string[]> {
	const out = new Map<string, string[]>();
	let cur: { path: string; a: number; b: number; n: number; body: string[] } | undefined;
	const flush = () => {
		// Pin only provably-complete copies: the header claims the whole file,
		// the numbered body actually carries N lines, and no truncation marker
		// sits inside it (a combined-cap cut once left a "1-N of N" header on a
		// fragment — the pinned "current" file was wrong from then on).
		if (cur && cur.a === 1 && cur.b === cur.n && cur.body.length === cur.n && !cur.body.some((l) => /truncated|elided/i.test(l))) out.set(cur.path, cur.body);
		cur = undefined;
	};
	for (const line of output.split("\n")) {
		const h = FILE_BLOCK_HEADER.exec(line);
		if (h) {
			flush();
			cur = { path: normPath(h[1]!), a: Number(h[2]), b: Number(h[3]), n: Number(h[4]), body: [] };
			continue;
		}
		if (cur) {
			const numbered = /^\s*\d+\| ?(.*)$/.exec(line);
			if (numbered) cur.body.push(numbered[1]!);
			else flush();
		}
	}
	flush();
	return out;
}

/** Whether a successful write_file call's own text is what landed on disk, judged from its result: not when the
 *  harness left working-out lines out of it, nor when the line count the tool reports differs from the call's.
 *  nemotron adv-v10-plan-r16 seq 52: the call held 311 lines, the file 296, and the call stood in as the copy. */
export function writeCallIsCopy(content: string, output: string): boolean {
	if (/working-out comments were left out/.test(output)) return false;
	const reported = /\((\d+) lines?\)/.exec(output)?.[1];
	if (reported === undefined) return true;
	// The local tool counts lines without a trailing newline, the cloud tool counts the split (one more).
	const raw = content.length ? content.split("\n").length : 0;
	return Number(reported) === raw || Number(reported) === raw - (content.endsWith("\n") ? 1 : 0);
}

/** A pinned copy patched with an edit call's replacements, using the edit tool's own matcher
 *  (findMatches, repairContext and replacementFor, the same steps edit_file applies) so the copy changes
 *  exactly as the file did — skipped edits skipped, matched ones applied. Measured 2026-12-16: an
 *  exact-only patcher unpinned on the tool's whitespace-tolerant matches, and the pin never came back.
 *  Unpins (undefined) when no edit applies or the line count disagrees with the tool's own "of N". */
export function applyEditsExactly(lines: readonly string[], input: unknown, output: string): string[] | undefined {
	const o = asRecord(input);
	const raw = Array.isArray(o?.edits) ? o!.edits : o && (typeof o.old_text === "string" || typeof o.old_str === "string") ? [o] : undefined;
	if (!raw?.length) return undefined;
	// The harness changed the edit before writing it: the call alone does not say what the file holds.
	if (/\bthe harness (?:wrote|kept|put|took|left)\b/.test(output)) return undefined;
	let text = lines.join("\n"), went = 0;
	for (const e of raw as Record<string, unknown>[]) {
		let oldText = [e?.old_text, e?.old_str, e?.original_text].find((v): v is string => typeof v === "string")?.replace(/\r\n/g, "\n");
		let newText = ([e?.new_text, e?.new_str].find((v): v is string => typeof v === "string") ?? "").replace(/\r\n/g, "\n");
		// Mirror edit_file's best-effort batch exactly, step for step (the same helpers, in the same order): an
		// empty, replacement-less, identical, unmatched or ambiguous edit is skipped (the tool reports it "NOT
		// applied" and writes the rest) — measured 2026-12-16: a 5-edit batch with 1 applied unpinned the file for
		// the rest of the run. A copy that drifts from the tool is a wrong "current" file in front of the model.
		if (!oldText?.trim() || missingReplacement("", e, oldText) || oldText === newText) continue;
		let matches = findMatches(text, oldText);
		if (matches.length === 0) {
			const repaired = repairContext(text, oldText, newText);
			if (repaired) {
				oldText = repaired.oldText;
				newText = repaired.newText;
				matches = findMatches(text, oldText);
			}
		}
		if (matches.length === 0 || (matches.length > 1 && !e?.replace_all)) continue;
		try {
			checkCutAtQuote(text, matches, oldText, newText, "");
		} catch {
			continue;
		}
		went++;
		for (const match of [...matches].reverse()) {
			const replacement = replacementFor(match, text.slice(match.start, match.end), oldText, newText);
			text = text.slice(0, match.start) + replacement + text.slice(match.end);
		}
	}
	if (text === lines.join("\n")) return undefined;
	const applied = /: applied (\d+) of \d+ edits\./.exec(output)?.[1];
	if (applied !== undefined && Number(applied) !== went) return undefined;
	const out = text.split("\n");
	const total = /\(lines \d+-\d+ of (\d+)\)/.exec(output)?.[1];
	if (total !== undefined && Number(total) !== out.length) return undefined;
	return out;
}

/** The freshest full copy of every file the run has produced — from a full
 *  read, a write_file's content, or an edit result carrying the updated text.
 *  Any later successful write to the path whose result carries no new full
 *  copy (contentless edits, appends, shell writes) invalidates the entry. */
/** Answer to an explicit read of a pinned file that fits the working-copy size limit: the full
 *  current text, so the model has what it asked for. The projection keeps it for the turn that asked. */
export const WORKING_COPY_PREFIX = "Working-files copy: ";
/** Every file the run holds a whole current copy of — the input for derived facts, not a pin budget. */
const HELD_FILES: WorkingFilesBudget = { maxFiles: 12, maxChars: 2_000_000, maxFileChars: 400_000, scope: "all" };

/** The requested lines of a pinned working copy, numbered as the copy is: the answer to a range read of a
 *  file the model already holds. Bounds are clamped to the file. */
export function rangeWorkingCopy(path: string, lines: readonly string[], start: number | undefined, end: number | undefined): string {
	const from = Math.max(1, Math.floor(start ?? 1));
	const to = Math.min(lines.length, Math.floor(end ?? lines.length));
	const body = lines.slice(from - 1, to).map((l, k) => `${from + k}| ${l}`).join("\n");
	return `${path} (lines ${from}-${to} of ${lines.length}, current):\n${body}`;
}

export function collectWorkingFiles(state: HarnessState, inputs: Map<string, unknown>, budget: WorkingFilesBudget): WorkingFile[] {
	const known = new Map<string, { lines: string[]; touched: number }>();
	// When each path first entered the working set. The block renders in this order, so a read (which only bumps
	// recency) never reorders it, and a newly pinned file is appended after the ones already there.
	const firstSeen = new Map<string, number>();
	/** Selection priority (Run A measured the need: two 30-line config reads
	 *  evicted the 304-line test file the model kept needing): files written
	 *  this run first (most recent write), then files the live plan names —
	 *  step signal paths and acceptance-command file mentions — then other
	 *  reads by recency. */
	const written = new Map<string, number>();
	const pin = (p: string, e: { lines: string[]; touched: number }) => {
		if (!firstSeen.has(p)) firstSeen.set(p, e.touched);
		known.set(p, e);
	};
	const touch = (p: string, seq: number) => {
		const e = known.get(p);
		if (e) e.touched = Math.max(e.touched, seq);
		else pin(p, { lines: [], touched: seq });
	};
	const invalidate = (p: string, seq: number) => {
		known.delete(p);
		touch(p, seq);
	};
	// Observed disk changes are facts and outrank every inference below: applied in log order,
	// interleaved with tool results by seq. New content re-pins without a read; a deletion or a change
	// whose content was not captured drops the pin.
	const observed = state.fileChanges ?? [];
	let nextObserved = 0;
	const applyObserved = (beforeSeq: number) => {
		while (nextObserved < observed.length && observed[nextObserved]!.seq < beforeSeq) {
			const rec = observed[nextObserved++]!;
			for (const c of rec.changes) {
				const p = normPath(c.path);
				if (rec.callId) written.set(p, rec.seq);
				if (c.kind !== "deleted" && typeof c.content === "string") {
					const lines = c.content.replace(/\r\n/g, "\n").split("\n");
					if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
					touch(p, rec.seq);
					pin(p, { lines, touched: rec.seq });
				} else if (c.kind === "deleted") {
					known.delete(p);
					written.delete(p);
				} else invalidate(p, rec.seq);
			}
		}
	};
	for (const m of state.messages) {
		if (m.seq !== undefined) applyObserved(m.seq);
		if (m.kind !== "tool") continue;
		// A failed call changed nothing on disk, so the pinned copy is still exact: keep it. Dropping it
		// (r36: four of ten failed edits had no copy in context, and each failure begot the next) removed
		// the only correct copy the model could copy from.
		if (!m.ok) continue;
		const input = inputs.get(m.callId);
		const o = asRecord(input);
		const paths = pathsOfInput(input).map(normPath);
		if ((m.name === "run_command" || m.name === "start_process") && typeof o?.command === "string") {
			for (const t of shellWriteTargets(o.command as string)) {
				invalidate(normPath(t), m.seq);
				written.set(normPath(t), m.seq);
			}
			// A scripted write with a dynamic target could be any file: drop every pin.
			if (shellWriteUnknown(o.command as string)) for (const p of [...known.keys()]) invalidate(p, m.seq);
			continue;
		}
		const isRead = READ_TOOLS.test(m.name) || (m.name === "file_editor" && !isWriteToolCall(m.name, input));
		if (isRead) {
			for (const p of paths) touch(p, m.seq);
			for (const [p, body] of fullFileBlocks(m.output)) {
				touch(p, m.seq);
				pin(p, { lines: body, touched: m.seq });
			}
			continue;
		}
		if (!isWriteToolCall(m.name, input)) continue;
		for (const p of paths) {
			touch(p, m.seq);
			written.set(p, m.seq);
			if (m.name === "write_file" && typeof o?.content === "string") {
				// A write the harness changed on the way is not its call's text: the observation that follows re-pins it.
				if (!writeCallIsCopy(o.content, m.output)) {
					known.delete(p);
					continue;
				}
				const lines = o.content.split("\n");
				if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
				pin(p, { lines, touched: m.seq });
				continue;
			}
			if (m.name === "file_editor" && o?.command === "create" && typeof o?.file_text === "string") {
				const lines = o.file_text.split("\n");
				if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
				pin(p, { lines, touched: m.seq });
				continue;
			}
			const block = fullFileBlocks(m.output).get(p);
			if (block) {
				pin(p, { lines: block, touched: m.seq });
				continue;
			}
			// Large files echo only the edited region, which used to drop the pin — measured 2026-12-16
			// (qwen): past 400 lines every edit unpinned ExcelReader.java, reads were refused as
			// reconstruction, and the model repaired code it could no longer see. Apply the edit to the
			// pinned copy instead, when that is provably exact.
			const prior = known.get(p);
			const patched = prior && prior.lines.length ? applyEditsExactly(prior.lines, input, m.output) : undefined;
			if (patched) pin(p, { lines: patched, touched: m.seq });
			else known.delete(p);
		}
	}
	applyObserved(Number.POSITIVE_INFINITY);
	// Plan-named paths: open live tasks' unsettled step signals and acceptance
	// commands, matched to file stems/paths among the known files. A step asking
	// for `mvn -Dtest=ExcelReaderTest test` makes the test file worth pinning
	// even though nothing wrote it this run.
	const planNamed = new Set<string>();
	const stems = new Map<string, string>();
	for (const p of known.keys()) {
		const base = p.split("/").pop() ?? p;
		stems.set(base.replace(/\.[^.]+$/, ""), p);
		if (!stems.has(base)) stems.set(base, p);
	}
	for (const id of state.ledger.order) {
		const task = state.ledger.tasks[id];
		if (!task || (task.status !== "pending" && task.status !== "in_progress")) continue;
		if (task.origin === "divergence") continue;
		const text = [task.acceptance?.kind === "command" ? task.acceptance.command : "", ...task.steps.filter((st) => st.status !== "done" && st.status !== "failed").map((st) => `${st.text} ${st.signal?.path ?? ""}`)].join(" ");
		for (const token of text.match(/[A-Za-z_][\w./\\-]*[\w-]/g) ?? []) {
			const t = normPath(token);
			if (known.has(t)) planNamed.add(t);
			else if (stems.has(t)) planNamed.add(stems.get(t)!);
		}
	}
	const ordered = [...known.entries()]
		.filter(([p, e]) => e.lines.length > 0 && (budget.scope !== "written" || written.has(p)))
		.sort((a, b) => {
			const tier = ([p]: [string, { touched: number }]) => (written.has(p) ? 0 : planNamed.has(p) ? 1 : 2);
			const ta = tier(a), tb = tier(b);
			if (ta !== tb) return ta - tb;
			return b[1].touched - a[1].touched;
		});
	const out: WorkingFile[] = [];
	let total = 0;
	for (const [path, e] of ordered) {
		const chars = e.lines.join("\n").length;
		if (chars > budget.maxFileChars) continue;
		if (out.length >= budget.maxFiles) break;
		if (total + chars > budget.maxChars) continue;
		out.push({ path, lines: e.lines, touched: e.touched });
		total += chars;
	}
	// Small read-only files get their own allowance (solar r1: Config.java, 26 lines, was re-read
	// five times while four written files held every slot). Only where reads are already pinned
	// (scope "all"): the written-only tier keeps its measured cost profile.
	if (budget.smallReads && budget.scope !== "written") {
		const picked = new Set(out.map((f) => f.path));
		const small = [...known.entries()]
			.filter(([p, e]) => !picked.has(p) && !written.has(p) && e.lines.length > 0 && e.lines.length <= SMALL_READ_MAX_LINES && e.lines.join("\n").length <= SMALL_READ_MAX_CHARS)
			.sort((a, b) => b[1].touched - a[1].touched);
		let extraFiles = 0, extraChars = 0;
		for (const [path, e] of small) {
			const chars = e.lines.join("\n").length;
			if (extraFiles >= SMALL_READ_MAX_FILES || extraChars + chars > SMALL_READ_MAX_TOTAL_CHARS) continue;
			out.push({ path, lines: e.lines, touched: e.touched });
			extraFiles++;
			extraChars += chars;
		}
	}
	// Selection above is by priority; rendering is in first-pinned order, so the block's bytes stay put across reads.
	return out.sort((a, b) => (firstSeen.get(a.path) ?? 0) - (firstSeen.get(b.path) ?? 0));
}

const SMALL_READ_MAX_LINES = 120;
const SMALL_READ_MAX_CHARS = 5_000;
const SMALL_READ_MAX_FILES = 3;
const SMALL_READ_MAX_TOTAL_CHARS = 12_000;

/** Model-facing render: a trailing system component right before the board. */
export function workingFilesNote(files: readonly WorkingFile[]): string | undefined {
	if (!files.length) return undefined;
	const blocks = files.map((f) => {
		const width = String(f.lines.length).length;
		const body = f.lines.map((l, i) => `${String(i + 1).padStart(width)}| ${l}`).join("\n");
		return `### ${f.path} (${f.lines.length} lines)\n${body}`;
	});
	return `${WORKING_FILES_HEADER}\n${blocks.join("\n\n")}`;
}

export function supersededResultSeqs(state: HarnessState): Set<number> {
	const inputs = toolInputsByCallId(state);
	const tools = state.messages.filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool");
	const latestWrite = new Map<string, number>();
	// Writes per path with the first line they touched (undefined when unknown, which supersedes every read).
	const writesByPath = new Map<string, Array<{ seq: number; line?: number }>>();
	const latestSearch = new Map<string, number>();
	// Successful reads per path, with the lines each returned: a later read supersedes an earlier
	// one only when it covers the earlier one's lines. A partial read of another range never
	// collapses content the model still needs (solar re-read whole files after range reads).
	const readsByPath = new Map<string, Array<{ seq: number; range?: { start: number; end: number } }>>();
	for (const m of tools) {
		if (!m.ok) continue;
		const input = inputs.get(m.callId);
		if (READ_TOOLS.test(m.name)) {
			const paths = pathsOfInput(input);
			for (const p of paths) {
				const list = readsByPath.get(p) ?? [];
				// A single-path read covers its header's lines; with no header, a read without start_line is the whole file.
				// A contentless dedupe stub covers nothing — it is a pointer-shaped result, not file content.
				const ranged = (input as { start_line?: unknown } | undefined)?.start_line !== undefined;
				const range = paths.length !== 1 || contentlessReadStub(m.output) ? undefined : readRange(m) ?? (ranged ? undefined : { start: 1, end: Number.MAX_SAFE_INTEGER });
				list.push({ seq: m.seq, range });
				readsByPath.set(p, list);
			}
		} else if (isWriteToolCall(m.name, input)) {
			for (const p of pathsOfInput(input)) {
				latestWrite.set(p, Math.max(latestWrite.get(p) ?? 0, m.seq));
				writesByPath.set(p, [...(writesByPath.get(p) ?? []), { seq: m.seq, line: editLineOf(m.output) }]);
			}
		} else if (RUN_COMMAND_TOOLS.test(m.name)) {
			// Shell writes count exactly like write-tool writes: a pre-edit read is
			// stale the moment sed -i lands, whichever mechanism made the edit.
			const cmd = asRecord(input)?.command;
			if (typeof cmd === "string") for (const p of shellWriteTargets(cmd)) {
				latestWrite.set(p, Math.max(latestWrite.get(p) ?? 0, m.seq));
				writesByPath.set(p, [...(writesByPath.get(p) ?? []), { seq: m.seq, line: undefined }]);
			}
		} else if (SEARCH_TOOLS.test(m.name)) {
			latestSearch.set(`${m.name}:${canonicalJson(input ?? null)}`, Math.max(latestSearch.get(`${m.name}:${canonicalJson(input ?? null)}`) ?? 0, m.seq));
		}
	}
	// Observed disk changes are writes of unknown position: whoever made them, every earlier read of
	// the file is stale. Keyed by both the raw and normalized path, since reads keep the model's spelling.
	for (const r of state.fileChanges ?? []) {
		for (const c of r.changes) {
			for (const key of new Set([c.path, normPath(c.path)])) {
				latestWrite.set(key, Math.max(latestWrite.get(key) ?? 0, r.seq));
				writesByPath.set(key, [...(writesByPath.get(key) ?? []), { seq: r.seq, line: undefined }]);
			}
		}
	}
	/** A later read of the same path covers this read's lines (whole-file reads cover everything). */
	const coveredLater = (p: string, m: { seq: number; output: string }): boolean => {
		const mine = readRange(m) ?? { start: 1, end: Number.MAX_SAFE_INTEGER };
		return (readsByPath.get(p) ?? []).some((r) => r.seq > m.seq && r.range !== undefined && r.range.start <= mine.start && r.range.end >= mine.end);
	};
	/**
	 * A later write invalidates this read only where the write touched the read's lines. Lines above
	 * an edit keep their numbers, so a read that ends before the edit's first line is still the file's
	 * content. An unknown write position invalidates every read of the path.
	 */
	const writeSupersedes = (p: string, m: { seq: number; output: string }): boolean => {
		const mine = readRange(m) ?? { start: 1, end: Number.MAX_SAFE_INTEGER };
		return [...(writesByPath.get(p) ?? []), ...(p !== normPath(p) ? writesByPath.get(normPath(p)) ?? [] : [])].some((w) => w.seq > m.seq && (w.line === undefined || mine.end >= w.line));
	};
	const superseded = new Set<number>();
	for (const m of tools) {
		if (m.output.length < SUPERSEDE_MIN_CHARS) continue;
		const input = inputs.get(m.callId);
		if (READ_TOOLS.test(m.name)) {
			const paths = pathsOfInput(input);
			if (paths.length > 0 && paths.every((p) => writeSupersedes(p, m) || coveredLater(p, m))) superseded.add(m.seq);
		} else if (SEARCH_TOOLS.test(m.name) && m.ok) {
			if ((latestSearch.get(`${m.name}:${canonicalJson(input ?? null)}`) ?? 0) > m.seq) superseded.add(m.seq);
		}
	}
	return superseded;
}

/**
 * Reads made stale by an observed disk change (`workspace.changed`) and not since re-read or
 * rewritten by a tool. The newest whole-file read of the path is updated in place with the current
 * text when the observation captured it, so the model's copy is simply current; every other stale
 * read (older duplicates, range reads, deletions, uncaptured content) becomes a pointer naming the
 * change and asking for a re-read. seq → replacement output.
 */
export function observedReadUpdates(state: HarnessState, inputs: Map<string, unknown>): Map<number, string> {
	const out = new Map<number, string>();
	const records = state.fileChanges ?? [];
	if (!records.length) return out;
	const lastChange = new Map<string, { seq: number; change: import("../../harness/core/contracts").WorkspaceChange; callId?: string }>();
	for (const r of records) for (const c of r.changes) lastChange.set(normPath(c.path), { seq: r.seq, change: c, ...(r.callId ? { callId: r.callId } : {}) });
	const tools = state.messages.filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool");
	const callName = new Map(tools.map((m) => [m.callId, m.name] as const));
	// Latest tool contact (read or write) per path: a re-read or rewrite after the change makes it current.
	const lastContact = new Map<string, number>();
	for (const m of tools) {
		if (!m.ok) continue;
		const input = inputs.get(m.callId);
		if (READ_TOOLS.test(m.name) || isWriteToolCall(m.name, input)) for (const p of pathsOfInput(input)) lastContact.set(normPath(p), Math.max(lastContact.get(normPath(p)) ?? 0, m.seq));
	}
	const updatedPaths = new Set<string>();
	for (const m of [...tools].reverse()) {
		if (!m.ok || !READ_TOOLS.test(m.name)) continue;
		const paths = pathsOfInput(inputs.get(m.callId)).map(normPath);
		if (paths.length !== 1) continue;
		const p = paths[0]!;
		const last = lastChange.get(p);
		if (!last || last.seq <= m.seq) continue;
		if ((lastContact.get(p) ?? 0) > last.seq) continue;
		const cause = last.change.unsaved
			? "unsaved edits in the editor"
			: last.callId
				? `by your ${callName.get(last.callId) ?? "tool"} call`
				: "outside your calls — the editor or another process";
		const range = readRange(m);
		const whole = !range || (range.start === 1 && /\(lines 1-(\d+) of \1\)/.test(m.output.split("\n", 1)[0] ?? ""));
		if (!updatedPaths.has(p) && whole && last.change.kind !== "deleted" && typeof last.change.content === "string") {
			updatedPaths.add(p);
			const lines = last.change.content.replace(/\r\n/g, "\n").split("\n");
			if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
			const width = String(lines.length).length;
			out.set(m.seq, `${p} (lines 1-${lines.length} of ${lines.length}) — updated: changed on disk at seq ${last.seq} (${cause}) after this read; this is the current text.\n${lines.map((l, i) => `${String(i + 1).padStart(width)}| ${l}`).join("\n")}`);
			continue;
		}
		out.set(m.seq, last.change.kind === "deleted"
			? `[stale read: ${p} was deleted at seq ${last.seq} (${cause}). log_slice from ${m.seq} to ${m.seq} recovers this older copy.]`
			: `[stale read: ${p} changed on disk at seq ${last.seq} (${cause}) after this read — read it again for the current text. log_slice from ${m.seq} to ${m.seq} recovers this older copy.]`);
	}
	return out;
}

const RUN_COMMAND_TOOLS = /^(run_command|run_tests?)$/;

/**
 * Intent-aware compression for command outcomes (vscode-free). A command
 * result's durable value is its verdict, not its log:
 * - a failure resolved by a later success collapses to a pattern-preserving
 *   mention — the failure COUNT matters because fail-fail-pass with no
 *   intervening write is the flaky-test signature, diagnostic gold the model
 *   should keep;
 * - an older failure superseded by a newer failure of the same command is
 *   diagnostically stale — the error it describes may no longer exist;
 * - the latest unresolved failure is NEVER compressed here: its error text is
 *   the spec of what the model is fixing.
 * Returns seq → replacement mention, applied even inside the recent window —
 * a resolved error log is dead weight the moment the verdict lands.
 */
export function commandResolutions(state: HarnessState): Map<number, string> {
	const inputs = toolInputsByCallId(state);
	const tools = state.messages.filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool" && RUN_COMMAND_TOOLS.test(m.name));
	const byCommand = new Map<string, typeof tools>();
	for (const m of tools) {
		const command = String((inputs.get(m.callId) as { command?: unknown } | undefined)?.command ?? "");
		if (!command) continue;
		const list = byCommand.get(command) ?? [];
		list.push(m);
		byCommand.set(command, list);
	}
	const writeSeqs = new Set(
		state.messages.filter((m) => m.kind === "tool" && isWriteToolCall(m.name, inputs.get(m.callId)) && m.ok).map((m) => m.seq),
	);
	const mentions = new Map<number, string>();
	for (const [command, runs] of byCommand) {
		const successes = runs.filter((m) => m.ok);
		const firstSuccess = successes[0];
		for (let i = 0; i < runs.length; i++) {
			const run = runs[i]!;
			if (run.ok) continue;
			const laterFailure = runs.slice(i + 1).find((m) => !m.ok);
			if (firstSuccess && firstSuccess.seq > run.seq && (!laterFailure || firstSuccess.seq < laterFailure.seq)) {
				// Resolved: count the consecutive failure run this one belongs to.
				const failuresBefore = runs.filter((m) => !m.ok && m.seq < firstSuccess.seq);
				const count = failuresBefore.length;
				const seqs = failuresBefore.map((m) => m.seq).join(", ");
				const edited = [...writeSeqs].some((s) => (s ?? 0) > (run.seq ?? 0) && (s ?? 0) < (firstSuccess.seq ?? 0));
				const flake = count > 1 && !edited ? " No writes intervened before the pass — flaky-test signature, worth naming in the final report." : "";
				const pattern = count > 1 ? `failed ${count}× (seqs ${seqs})` : `failed at seq ${run.seq}`;
				mentions.set(run.seq, `[command resolved: \`${command}\` ${pattern} before passing at seq ${firstSuccess.seq}.${flake} Error log recoverable with log_slice.]`);
			} else if (laterFailure) {
				mentions.set(run.seq, `[command still failing: \`${command}\` failed at seq ${run.seq} — superseded diagnostically by the later failure at seq ${laterFailure.seq}, whose error is current. This older log recoverable with log_slice.]`);
			}
			// Latest unresolved failure: no mention — detail is the live debugging evidence.
		}
	}
	return mentions;
}

/* ------------------------------------------------------------------ */
/* Structured execution-state component.                                */
/* ------------------------------------------------------------------ */

const EXEC_STATE_CAP = 1400;

/**
 * Concise structured state the interaction tail cannot carry honestly:
 * harness-verified validation outcomes, unresolved failures, and the change
 * map. Rendered fresh every turn beside the board — trailing position, so the
 * cached prefix is untouched.
 */
export function executionStateNote(state: HarnessState): string | undefined {
	const sections: string[] = [];
	// Validation: latest verdict per command — the harness's own checks are authoritative.
	const latestVerdicts = new Map<string, { ok: boolean; seq: number }>();
	for (const v of state.verdicts) latestVerdicts.set(v.command, { ok: v.ok, seq: v.seq });
	// The model's own later run of the same check is the newer result (csv-input run: "passed — `mvn -q test`" stood at
	// the top while the same command had failed four times since).
	const sameCheck = (c: string) => c.replace(/\s*2>&1/g, "").replace(/\s+/g, " ").trim();
	for (const r of verificationTimeline(state, toolInputsByCallId(state)).runs) {
		if (r.harness || r.masked) continue;
		for (const [command, v] of latestVerdicts) if (r.seq > v.seq && sameCheck(r.command) === sameCheck(command)) latestVerdicts.set(command, { ok: r.ok, seq: r.seq });
	}
	if (latestVerdicts.size) {
		const lastWrite = verificationTimeline(state, toolInputsByCallId(state)).writes.at(-1)?.seq ?? -1;
		const rows = [...latestVerdicts.entries()].slice(-4).map(([command, v]) => `${v.ok ? "passed" : "FAILED"} — \`${command}\` (seq ${v.seq}${lastWrite > v.seq ? ", before later edits" : ""})`);
		sections.push(`Validation: ${rows.join("; ")}`);
	}
	// Open issues: failed tool calls the same tool+target has not since resolved.
	const inputs = toolInputsByCallId(state);
	const keyOf = (name: string, input: unknown): string => {
		const paths = pathsOfInput(input);
		return paths.length ? `${name}:${paths.join(",")}` : name;
	};
	const resolved = new Set<string>();
	const tools = state.messages.filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool");
	for (const m of tools) if (m.ok) resolved.add(keyOf(m.name, inputs.get(m.callId)));
	// A failed edit of a file is answered by any later successful write of it, whatever the tool (adv-v9: five failed
	// edit_file calls stayed "unresolved" after write_file replaced the file).
	const lastWriteOk = new Map<string, number>();
	for (const m of tools) if (m.ok && isWriteToolCall(m.name, inputs.get(m.callId))) for (const p of pathsOfInput(inputs.get(m.callId))) lastWriteOk.set(p, m.seq);
	const writtenAfter = (m: Extract<Message, { kind: "tool" }>): boolean => {
		const input = inputs.get(m.callId);
		const paths = pathsOfInput(input);
		return isWriteToolCall(m.name, input) && paths.length > 0 && paths.every((p) => (lastWriteOk.get(p) ?? -1) > m.seq);
	};
	// Only the newest failure per tool and target: older repeats of it say nothing new.
	const newest = new Map<string, Extract<Message, { kind: "tool" }>>();
	for (const m of tools) if (!m.ok && !EDITING.has(m.name) && !resolved.has(keyOf(m.name, inputs.get(m.callId))) && !writtenAfter(m)) newest.set(keyOf(m.name, inputs.get(m.callId)), m);
	const open = [...newest.values()].sort((a, b) => a.seq - b.seq).slice(-4);
	sections.push(...failedEditsNote(state));
	if (open.length) {
		sections.push(`Unresolved failures: ${open.map((m) => `${m.name} at seq ${m.seq} — recover with log_slice`).join("; ")}`);
	}
	// Change map: successful writes, last-write-wins path order.
	const written = new Map<string, number>();
	for (const m of tools) {
		if (!m.ok) continue;
		if (isWriteToolCall(m.name, inputs.get(m.callId))) {
			for (const p of pathsOfInput(inputs.get(m.callId))) written.set(p, m.seq);
		} else if (RUN_COMMAND_TOOLS.test(m.name)) {
			const cmd = asRecord(inputs.get(m.callId))?.command;
			if (typeof cmd === "string") for (const p of shellWriteTargets(cmd)) written.set(p, m.seq);
		}
	}
	// Files the run's own calls were observed to change, whatever tool did it.
	for (const r of state.fileChanges ?? []) if (r.callId) for (const c of r.changes) if (c.kind !== "deleted") written.set(c.path, Math.max(written.get(c.path) ?? 0, r.seq));
	// A file the run deleted after writing it is not a file it has now: adv-solar-v2 deleted RowParser.java with a
	// shell `rm` and the list still showed it, so four reads of it followed ("File not found").
	const deleted = new Set<string>();
	for (const r of state.fileChanges ?? []) if (r.callId) for (const c of r.changes) if (c.kind === "deleted" && (written.get(c.path) ?? -1) < r.seq) { written.delete(c.path); deleted.add(c.path); }
	// Label honestly: this is the ledger's write-tool record, not workspace truth.
	// "Modified" collides with git vocabulary (created files show untracked, writes
	// from earlier sessions or shell redirections never appear here) — models burned
	// real reasoning tokens reconciling the contradiction in production.
	if (written.size) sections.push(`Files written this session (write tools + shell): ${[...written.keys()].slice(-14).join(", ")} (ledger truth — prior sessions untracked; not git status)`);
	if (deleted.size) sections.push(`Files deleted this session (no longer on disk): ${[...deleted].slice(-8).join(", ")}`);
	if (!sections.length) return undefined;
	const text = `Execution state:\n${sections.map((s) => `- ${s}`).join("\n")}`;
	return text.length <= EXEC_STATE_CAP ? text : `${text.slice(0, EXEC_STATE_CAP - 80)}\n[… execution state truncated; detail recoverable from the ledger]`;
}

/* ------------------------------------------------------------------ */
/* Message compaction transforms.                                       */
/* ------------------------------------------------------------------ */

const digestFor = (m: Extract<Message, { kind: "tool" }>, seq: number, headChars: number): string => {
	// Always leave at least ~150 chars elided so the digest is smaller than the original.
	const head = Math.min(headChars, Math.max(0, m.output.length - 150));
	const elided = m.output.length - head;
	const text = head > 0 ? `${m.output.slice(0, head)}\n` : "";
	const answer = answerOf(m);
	const lead = answer ? `${answer}\n\n` : "";
	return `${lead}${text}[tool result digest: ${m.name} returned ${m.output.length} chars at seq ${seq}; ${elided} chars elided. Recover the full text with log_slice from ${seq} to ${seq} or recall_context.]`;
};

/** The semantic answer tier when the ingestion envelope computed one — collapse with meaning, not amputation. */
const answerOf = (m: Extract<Message, { kind: "tool" }>): string | undefined => {
	const summary = m.envelope?.summary;
	return summary && summary.length < m.output.length ? summary : undefined;
};

/** A compressed result's answer cut for a pointer: never inside an identifier or a signature. The
 *  first line is kept whole up to 180 chars; longer text is cut at a word boundary near 110 (audit F3:
 *  "…OPCPackage.getPart…" sent qwen searching for a method that the full line named exactly). */
export function pointerAnswer(answer: string): string {
	const first = answer.split("\n")[0]!;
	if (answer.length <= 110) return answer;
	if (first.length <= 180) return `${first}${first.length < answer.length ? " …" : ""}`;
	const cut = first.slice(0, 111);
	const boundary = Math.max(cut.lastIndexOf(" "), cut.lastIndexOf(","), cut.lastIndexOf(";"));
	return `${(boundary > 60 ? cut.slice(0, boundary) : cut.replace(/[\w$.]*$/, "")).trimEnd()} …`;
}

const pointerFor = (m: Extract<Message, { kind: "tool" }>, seq: number): string => {
	const answer = answerOf(m);
	const recovery = `Recover it with log_slice from ${seq} to ${seq} or recall_context.]`;
	// Name what the result held, so the model knows whether it already has the lines it needs.
	const what = (() => {
		const input = m.envelope ? undefined : undefined;
		void input;
		const h = /^([^\n(]+?) \(lines (\d+)-(\d+) of \d+\)/.exec(m.output.slice(0, 200));
		return h ? `${h[1]} lines ${h[2]}-${h[3]}` : undefined;
	})();
	// Short by design: dozens of these are replayed every turn (measured ~250 chars each on qwen r3).
	void recovery;
	// Prefixes are kept (the manifest and trace parse them) and recovery keeps the wording the system prompt teaches.
	const tail = `${what ? ` (${what})` : ""} at seq ${seq} · log_slice from ${seq} to ${seq}]`;
	if (answer) return `[tool result compressed: ${pointerAnswer(answer)}${tail}`;
	return `[tool result elided: ${m.name}, ${m.output.length} chars${tail}`;
};

const supersededPointerFor = (m: Extract<Message, { kind: "tool" }>, seq: number): string =>
	`[superseded tool result: ${m.name} at seq ${seq} — a newer read/write of the same target exists; the current workspace is authoritative. log_slice from ${seq} to ${seq} recovers the original if needed.]`;

const elision = (chars: number, seq: number): string =>
	`[... ${chars} chars elided at seq ${seq}. log_slice from ${seq} to ${seq} recovers the full message.]`;

function compactText(text: string, seq: number): string {
	if (text.length <= COMPACT_OVER_CHARS) return text;
	return `${text.slice(0, COMPACT_HEAD_CHARS)}\n${elision(text.length - COMPACT_HEAD_CHARS, seq)}`;
}

/** Marks a call the assembled request will not carry. It is a signal between the steps here and never leaves the
 *  projection: `wholeCallsOnly` turns every marked call into a line of the harness, or into nothing. */
const gone = (path: string | undefined, line?: string): Record<string, unknown> => ({ ...(path ? { path } : {}), [GONE]: line ?? "" });
const GONE = "\u0000gone";
const goneLine = (input: unknown): string | undefined => {
	const v = asRecord(input)?.[GONE];
	return typeof v === "string" ? v : undefined;
};

function compactCalls(calls: ToolCall[]): ToolCall[] {
	return calls.map((c) => {
		if (goneLine(c.input) !== undefined || canonicalJson(c.input).length <= COMPACT_OVER_CHARS) return c;
		const command = asRecord(c.input)?.command;
		const said = callChange(c.name, c.input) ?? (typeof command === "string" ? `\`${command.split("\n")[0]!.slice(0, 160)}\`` : undefined);
		return { ...c, input: gone(pathsOfInput(c.input)[0], said) };
	});
}

/**
 * A past call is in the request whole, or not at all. A model writes its next call the way its earlier ones look, so a
 * shortened one is an example of a call no tool accepts: nemotron adv-focus-r39 sent `{path, elided: "failed edit at seq
 * 372…"}` 17 times, 28% of that run, and qwen and solar had copied two older forms of the same thing before it.
 *
 * What an old call did is said by the harness, in a message of its own, where the result was. A failed edit is said
 * nothing about here: Execution state counts them (`failedEditsNote`).
 */
export function wholeCallsOnly(messages: readonly Message[], original?: (callId: string) => unknown, current?: (m: Extract<Message, { kind: "tool" }>) => boolean): Message[] {
	const results = new Map(messages.flatMap((m) => (m.kind === "tool" ? [[m.callId, m] as const] : [])));
	const left = new Map<string, string>(); // callId → the line in its place ("" for none)
	const out: Message[] = [];
	for (const m of messages) {
		if (m.kind === "assistant" && m.toolCalls.some((c) => goneLine(c.input) !== undefined)) {
			const calls: ToolCall[] = [];
			const lines: string[] = [];
			for (const c of m.toolCalls) {
				const said = goneLine(c.input);
				const result = results.get(c.callId);
				if (said === undefined) { calls.push(c); continue; }
				// Its result is the file as it is now, or has not come yet: the call stays, as it was sent.
				const sent = original?.(c.callId);
				if (sent !== undefined && (!result || current?.(result))) { calls.push({ ...c, input: sent }); continue; }
				const target = pathsOfInput(c.input)[0];
				const failedEdit = !!result && !result.ok && EDITING.has(c.name);
				const line = failedEdit ? "" : c.name === "task_replace" && result?.ok ? "[earlier call: your plan was accepted; the task board further down has its tasks]" : `[earlier call, seq ${m.seq}: ${c.name}${target ? ` ${target}` : ""}${said ? ` — ${said}` : ""}${!result ? "" : EDITING.has(c.name) ? ". Applied." : `\n${result.output}`}]`;
				left.set(c.callId, line);
				if (line) lines.push(line);
			}
			if (calls.length) { out.push({ ...m, toolCalls: calls }); continue; }
			// A reply with no call left in it would show a turn that did nothing. Its words go with the line about the call;
			// with nothing to say about the call, they were about an edit that never happened.
			if (!lines.length) continue;
			const words = m.text.trim();
			if (words) out.push({ kind: "system", seq: m.seq, text: `[earlier reply, seq ${m.seq}: ${words}]` });
			continue;
		}
		if (m.kind === "tool" && left.has(m.callId)) {
			const line = left.get(m.callId)!;
			if (line) out.push({ kind: "system", seq: m.seq, text: line });
			continue;
		}
		out.push(m);
	}
	return out;
}

/** What an elided write changed, in one line: each edit's first line that differs, old → new (at most 2 edits), or a
 *  whole-file write's line count. nemotron adv-v10-plan-r28 T34: six older edits read only "2811 chars of arguments",
 *  so the model could not see which fixes it had already tried, and T13–T14 flipped `List<String[]>` and back. */
export function callChange(name: string, input: unknown): string | undefined {
	const r = asRecord(input);
	if (!r) return undefined;
	const clip = (t: string) => (t.length > 100 ? `${t.slice(0, 99)}…` : t);
	const firstDiff = (a: string, b: string): string => {
		const x = a.split("\n").map((l) => l.trim());
		const y = b.split("\n").map((l) => l.trim());
		let i = 0;
		while (i < x.length && i < y.length && x[i] === y[i]) i++;
		// Code before comments: a changed comment says less about the edit than the first changed statement.
		const pick = (from: string[], other: string[]) => {
			const changed = from.slice(i).filter((l) => l && !other.includes(l));
			return changed.find((l) => !/^(?:\/\/|\/?\*)/.test(l)) ?? changed[0];
		};
		const before = pick(x, y);
		const after = pick(y, x);
		if (before && after) return `\`${clip(before)}\` → \`${clip(after)}\``;
		if (after) return `added \`${clip(after)}\`${y.filter((l) => l && !x.includes(l)).length > 1 ? ` (+${y.filter((l) => l && !x.includes(l)).length - 1} more lines)` : ""}`;
		if (before) return `removed \`${clip(before)}\``;
		return "no change";
	};
	if (name === "write_file" && typeof r.content === "string") return `wrote the whole file (${r.content.split("\n").length} lines)`;
	if (name === "replace_lines" && typeof r.new_text === "string") return `lines ${r.start_line}-${r.end_line} → ${firstDiff("", r.new_text)}`;
	const edits = Array.isArray(r.edits) ? (r.edits as unknown[]).map(asRecord).filter((e): e is Record<string, unknown> => !!e && typeof e.old_text === "string" && typeof e.new_text === "string") : [];
	if (!edits.length) return undefined;
	const shown = edits.slice(0, 2).map((e) => firstDiff(e.old_text as string, e.new_text as string));
	return `${shown.join("; ")}${edits.length > 2 ? `; ${edits.length - 2} more edit(s)` : ""}`;
}

/** A superseded build-failure note keeps its errors, by file and message, as the record of what that round of edits
 *  did. Their line numbers belonged to the text of that time, so they are left out (r24: stale line numbers next to a
 *  rewritten file). r28 T34: ten markers each read "a later build replaced it", and which error each attempt left was
 *  gone. */
export function earlierBuildMarker(text: string, seq: number): string {
	const errors = text.split("\n").slice(1).filter((l) => /^\S+\.\w+ line \d+:/.test(l)).map((l) => l.replace(/ line \d+:/, ":").replace(/ \(\d+ times, columns [\d, ]+\)$/, ""));
	const distinct = [...new Set(errors)].slice(0, 3);
	return `[earlier build failure, seq ${seq}${distinct.length ? `: ${distinct.join("; ")}` : ""} — a later build replaced it; the latest build note and Next say what fails now]`;
}

const TEXT_EDIT_TOOLS = new Set(["edit_file", "file_editor", "str_replace_editor", "apply_patch", "search_replace"]);
const LINE_EDIT_TOOLS = new Set(["replace_lines", "insert_lines"]);

const EDITING: ReadonlySet<string> = new Set([...TEXT_EDIT_TOOLS, ...LINE_EDIT_TOOLS, "write_file", "append_file", "multi_edit"]);

/** Failed edits leave the history: they changed nothing, and their text is not the file's. Only the newest one of a file
 *  stays, because the next edit is corrected from it, until a later turn changes that file. Why the others failed is one
 *  fact in Execution state. The latest turn is never touched. */
export function dropFailedEdits(messages: readonly Message[]): Message[] {
	const last = messages.map((m) => m.kind).lastIndexOf("assistant");
	const pathOf = new Map<string, string>();
	const turnOf = new Map<string, number>();
	messages.forEach((m, i) => {
		if (m.kind === "assistant") for (const c of m.toolCalls) if (EDITING.has(c.name)) { pathOf.set(c.callId, normPath(pathsOfInput(c.input)[0] ?? "")); turnOf.set(c.callId, i); }
	});
	const newest = new Map<string, string>();
	const landed = new Map<string, number>();
	for (const m of messages) {
		if (m.kind !== "tool" || !pathOf.has(m.callId)) continue;
		if (m.ok) landed.set(pathOf.get(m.callId)!, turnOf.get(m.callId)!);
		else newest.set(pathOf.get(m.callId)!, m.callId);
	}
	const drop = new Set<string>();
	for (const m of messages) {
		if (m.kind !== "tool" || m.ok || !pathOf.has(m.callId)) continue;
		const p = pathOf.get(m.callId)!;
		const turn = turnOf.get(m.callId)!;
		if (turn === last) continue;
		if (newest.get(p) !== m.callId || (landed.get(p) ?? -1) >= turn || /already has exactly this content/.test(m.output)) drop.add(m.callId);
	}
	if (!drop.size) return [...messages];
	return messages.map((m) => (m.kind === "assistant" && m.toolCalls.some((c) => drop.has(c.callId)) ? { ...m, toolCalls: m.toolCalls.map((c) => (drop.has(c.callId) ? { ...c, input: gone(pathsOfInput(c.input)[0]) } : c)) } : m));
}

/** Why an edit did not go in, in a few words, from the tool's own message. */
export function editFailureReason(output: string): string {
	const t = output.replace(/^tool error: /, "").slice(0, 1200);
	if (/^edits (?:array )?(?:is|looks|must)|^edits\[\d|received keys/.test(t)) return /cannot be (?:parsed|read)|plain text/.test(t) ? "`edits` could not be read" : "the call had no `edits`";
	if (/^Not re-run|^It ran again, with the same result|^Blocked: this call repeats/.test(t)) return "the same call as before";
	if (/^Nothing changed|are identical|exactly like|exactly as it|exactly this content|already in|its new_text already is|unchanged/.test(t)) return "it changed nothing";
	if (/no longer parse/.test(t)) return "the file would no longer parse";
	if (/never closed|too many|would be (?:extra|missing)|your new_text (?:would|has)/.test(t)) return "its brackets did not add up";
	if (/matches \d+ places/.test(t)) return "old_text is in the file more than once";
	if (/old_text/.test(t)) return "old_text is not the file's text";
	if (/not been shown/.test(t)) return "the lines had not been read";
	if (/^Refused/.test(t)) return "it was refused";
	return "the call was not complete";
}

/** Edits that failed since the last one that changed the file: how many, and why. */
export function failedEditsNote(state: HarnessState): string[] {
	const inputs = toolInputsByCallId(state);
	const byPath = new Map<string, string[]>();
	for (const m of state.messages) {
		if (m.kind !== "tool") continue;
		const input = inputs.get(m.callId);
		if (m.ok && isWriteToolCall(m.name, input)) for (const p of pathsOfInput(input)) byPath.delete(normPath(p));
		if (m.ok || !EDITING.has(m.name)) continue;
		const p = pathsOfInput(input)[0];
		if (p) byPath.set(normPath(p), [...(byPath.get(normPath(p)) ?? []), editFailureReason(m.output)]);
	}
	return [...byPath].slice(-3).map(([p, why]) => {
		const count = new Map<string, number>();
		for (const w of why) count.set(w, (count.get(w) ?? 0) + 1);
		if (why.length === 1) return `Your last edit of ${p} failed and changed nothing: ${why[0]}`;
		return `Your last ${why.length} edits of ${p} failed and changed nothing: ${[...count].sort((a, b) => b[1] - a[1]).map(([w, n]) => `${n}× ${w}`).join("; ")}`;
	});
}

/**
 * Compacts old assistant messages. User inputs are NEVER compacted: the
 * canonical objective and explicit constraints are permanent retention-class
 * context, and weakening them is the one compaction failure mode the
 * architecture forbids. The boundary moves in whole chunks, so an old
 * message's rendering changes once and then stays fixed, keeping the cached
 * prefix stable. Nothing is lost: full text stays in the log and log_slice
 * returns it.
 */
/** task_replace calls whose plan is still unresolved: refused, and no later task_replace has landed. Their
 *  inputs stay whole — the model must see what it sent to fix it (a refusal that elided the plan made the model
 *  rebuild it from memory). Once a later plan is accepted, the refused copy elides like any other call. */
export function unresolvedPlanCalls(messages: readonly Message[]): Set<string> {
	const unresolved = new Set<string>();
	const open = new Map<string, boolean>(); // callId → refused?
	for (const m of messages) {
		if (m.kind === "assistant") {
			for (const c of m.toolCalls) if (c.name === "task_replace") open.set(c.callId, false);
		} else if (m.kind === "tool" && m.name === "task_replace" && open.has(m.callId)) {
			open.set(m.callId, !m.ok);
		}
	}
	// A later accepted plan resolves every earlier refusal; the newest refusal stays open until one lands.
	let landed = false;
	const ordered = [...open.entries()];
	for (let i = ordered.length - 1; i >= 0; i--) {
		const [id, refused] = ordered[i]!;
		if (!refused) {
			landed = true;
			continue;
		}
		if (!landed) unresolved.add(id);
	}
	return unresolved;
}

/** The newest refused plan that no later plan has resolved, as one pinned trailing entry — the same shape as
 *  Working files: one current copy at the end of the request, not a history copy that goes stale when the
 *  model sends another plan. The board holds accepted plans; only an unresolved attempt needs this. */
export const PINNED_PLAN_CHARS = 8000;
export function pinnedRefusedPlan(messages: readonly Message[], inputs: Map<string, unknown>): string | undefined {
	const open = unresolvedPlanCalls(messages);
	// A plan that was accepted stands: a later one that was refused is not owed again ("your next call is the plan" stood
	// beside "run the tests" for six turns; nemotron tiers-r1 java-slug).
	if (!open.size || messages.some((m) => m.kind === "tool" && m.name === "task_replace" && m.ok)) return undefined;
	const result = [...messages].reverse().find((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool" && open.has(m.callId));
	if (!result) return undefined;
	const plan = inputs.get(result.callId);
	const json = plan === undefined ? "(not recoverable: log_slice the call)" : canonicalJson(plan);
	const shown = json.length > PINNED_PLAN_CHARS ? `${json.slice(0, PINNED_PLAN_CHARS)}… [${json.length - PINNED_PLAN_CHARS} more chars: log_slice from ${result.seq} to ${result.seq}]` : json;
	// The project facts are still current: the next call is the plan, not a read (nemotron v10-plan-r3 re-read a
	// core file after four refusals; the only reminder not to had aged out of the history).
	return `Refused plan (seq ${result.seq}), pinned until a plan lands. It is not on the board. Its refusal:\n${result.output.trim()}\n\nThe plan as you sent it:\n${shown}\n\nThe project facts above are still current. Your next call is the plan, corrected for the refusal, not a read of those files.`;
}

/** A write_file call whose working-out comments the harness left out goes back to the model as the text that was
 *  written (the observer's read-back after the call), not as sent. Measured nemotron adv-v10-plan-r25: 432 of the T5
 *  write's 596 lines were comments, the file got 180 lines, and the 596 stayed in every request. `ids` are the calls
 *  whose arguments are now the file's copy. */
export function cleanedWriteCalls(messages: readonly Message[], changes: HarnessState["fileChanges"]): { messages: Message[]; ids: Set<string> } {
	const ids = new Set<string>();
	if (!changes?.length) return { messages: [...messages], ids };
	const outputOf = new Map(messages.filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool").map((m) => [m.callId, m.output] as const));
	const out = messages.map((m) => {
		if (m.kind !== "assistant" || !m.toolCalls.some((c) => c.name === "write_file")) return m;
		let touched = false;
		const toolCalls = m.toolCalls.map((c) => {
			const input = asRecord(c.input);
			if (c.name !== "write_file" || typeof input?.content !== "string" || typeof input.path !== "string") return c;
			if (!/working-out comments? (?:were|was) left out/.test(outputOf.get(c.callId) ?? "")) return c;
			const p = normPath(input.path);
			const seen = changes.find((r) => r.callId === c.callId)?.changes.find((ch) => normPath(ch.path) === p && typeof ch.content === "string");
			if (!seen) return c;
			ids.add(c.callId);
			touched = true;
			return { ...c, input: { ...input, content: seen.content } };
		});
		return touched ? { ...m, toolCalls } : m;
	});
	return { messages: out, ids };
}

/** The write_file calls that a whole copy of the file replaced once and whose file has changed since. They stay out of the
 *  request: the copy that replaced one goes stale at the next edit and becomes a pointer, and the old write used to come
 *  back whole for a turn (nemotron adv-focus-r44 T19), which also cost the cached start from there on. */
export function replacedWrites(messages: readonly Message[], lastWrite: ReadonlyMap<string, number>): Set<string> {
	const out = new Set<string>();
	const copied = new Set<string>();
	const done = new Map(messages.flatMap((m) => (m.kind === "tool" && m.ok ? [[m.callId, m.seq] as const] : [])));
	for (const m of [...messages].reverse()) {
		if (m.kind === "tool" && m.ok) for (const p of fullFileBlocks(m.output).keys()) copied.add(normPath(p));
		if (m.kind !== "assistant") continue;
		for (const c of [...m.toolCalls].reverse()) {
			const input = asRecord(c.input);
			const at = done.get(c.callId);
			if (c.name !== "write_file" || typeof input?.content !== "string" || typeof input.path !== "string" || at === undefined) continue;
			const p = normPath(input.path);
			if (copied.has(p) && (lastWrite.get(p) ?? -1) > at) out.add(c.callId);
			copied.add(p);
		}
	}
	return out;
}

/** A write_file call's content once a later whole copy of the same file is in the request (a later write_file call,
 *  or a result showing the whole file: a read, an edit's echo) is a version that is no longer the file: it leaves the
 *  request (`wholeCallsOnly` says what it was). Measured nemotron adv-v10-plan-r25: the T5 write (42.7k chars) was replaced by edits whose
 *  echoes showed the whole file, and was still sent at T14, 35% of the request. */
export function elideSupersededWrites(messages: readonly Message[], replaced: ReadonlySet<string> = new Set()): Message[] {
	const laterCopy = new Set<string>();
	const old = new Map<string, string>(); // callId → what it wrote
	const okCalls = new Set(messages.flatMap((m) => (m.kind === "tool" && m.ok ? [m.callId] : [])));
	const last = messages.map((m) => m.kind).lastIndexOf("assistant");
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.kind === "tool") {
			for (const p of fullFileBlocks(m.output).keys()) laterCopy.add(normPath(p));
			continue;
		}
		if (m.kind !== "assistant") continue;
		for (const c of [...m.toolCalls].reverse()) {
			const input = asRecord(c.input);
			if (c.name !== "write_file" || typeof input?.content !== "string" || typeof input.path !== "string" || !okCalls.has(c.callId)) continue;
			const p = normPath(input.path);
			if (!laterCopy.has(p) && !replaced.has(c.callId)) laterCopy.add(p);
			else if (i !== last) old.set(c.callId, `${callChange(c.name, c.input)}, changed since`);
		}
	}
	if (!old.size) return [...messages];
	return messages.map((m) => (m.kind === "assistant" && m.toolCalls.some((c) => old.has(c.callId)) ? { ...m, toolCalls: m.toolCalls.map((c) => (old.has(c.callId) ? { ...c, input: gone(asRecord(c.input)!.path as string, old.get(c.callId)) } : c)) } : m));
}

export function compactHistory(messages: readonly Message[], keepFrom?: number): Message[] {
	// The model's last FULL_TURNS turns stay as it wrote them: its reasoning (solar has no separate reasoning
	// channel — the text IS its thinking) and its edits in full. Older turns take their replay form. Measured
	// v18: with only a 120-char intent line per turn, the model lost what it had already concluded and re-read
	// the file to work it out again.
	// The boundary moves FULL_TURNS turns at a time, so between FULL_TURNS and 2×FULL_TURNS−1 turns stay whole and a
	// turn's form changes once, ten turns at a time. Sliding it one turn per request broke the cached prefix at the
	// eleventh turn back on every request (v18 replay: 79% → 70% reusable, ~450k more uncached tokens).
	const assistantIdx = messages.flatMap((m, i) => (m.kind === "assistant" ? [i] : []));
	const compacted = assistantIdx.length <= FULL_TURNS ? 0 : Math.floor((assistantIdx.length - FULL_TURNS) / FULL_TURNS) * FULL_TURNS;
	// With a boundary (historyBoundary) every turn from it on is whole, and every turn before it takes its replay form.
	const atBoundary = keepFrom === undefined ? -1 : assistantIdx.find((i) => (messages[i] as { seq: number }).seq >= keepFrom) ?? messages.length;
	const fullFrom = keepFrom !== undefined ? atBoundary : compacted > 0 ? assistantIdx[compacted]! : 0;
	const longText = keepFrom !== undefined ? KEPT_CAP_CHARS : LONG_REASONING_CHARS;
	const lastAssistant = assistantIdx.at(-1) ?? -1;
	return messages.map((m, i) => {
		// A "[earlier: tool …]" line in a reply is the model's own text claiming a call that never ran: replaying it
		// would keep telling the model an edit happened (solar v21-r1). The harness never writes such lines.
		if (m.kind === "assistant" && m.text.includes("[earlier: ")) m = { ...m, text: stripFabricatedCallLines(m.text) };
		if (m.kind === "assistant" && i >= fullFrom && i !== lastAssistant && m.text.length > longText) return { ...m, text: conclusionOf(m.text, m.seq) };
		if (m.kind !== "assistant" || i >= fullFrom) return m;
		// Older calling turns keep a one-line intent: their decisions live in the calls, the code, the board
		// and Current state. Measured (qwen 2m-r2): 29k- and 25k-char monologues replayed on every request.
		if (m.toolCalls.length) return { ...m, text: intentLine(m.text), toolCalls: compactCalls(m.toolCalls) };
		const text = m.text.length > COMPACT_OVER_CHARS ? compactText(m.text, m.seq) : trimNarration(m.text);
		return { ...m, text, toolCalls: compactCalls(m.toolCalls) };
	});
}

/** A model turn's text past this many chars is reasoning aloud: once a later turn exists, it keeps its conclusion. */
export const LONG_REASONING_CHARS = 3000;
const CONCLUSION_CHARS = 1200;

/** The last paragraph(s) of a long reply, up to CONCLUSION_CHARS, behind a pointer to the whole text. Measured
 *  nemotron adv-v10-plan-r26: T10's reply was 11.7k chars of reasoning in circles ("wait no", "Actually wait…") and was
 *  still sent at T15; only its last paragraph was the decision. The latest turn stays whole. */
export function conclusionOf(text: string, seq: number): string {
	const paras = text.trim().split(/\n\s*\n/);
	const kept: string[] = [];
	for (let i = paras.length - 1; i >= 0; i--) {
		const next = [paras[i]!, ...kept].join("\n\n");
		if (next.length > CONCLUSION_CHARS && kept.length) break;
		kept.unshift(paras[i]!);
		if (next.length > CONCLUSION_CHARS) break;
	}
	let tail = kept.join("\n\n");
	if (tail.length > CONCLUSION_CHARS) tail = `…${tail.slice(-CONCLUSION_CHARS)}`;
	return `[${text.length - tail.length} chars of reasoning at seq ${seq} left out; log_slice from ${seq} to ${seq} recovers them. Its conclusion:]\n${tail}`;
}

/** Inside the kept history, one reply or one result past this many chars still takes its short form. */
export const KEPT_CAP_CHARS = 12_000;

/** Where the history that stays whole starts: the turn that finished the latest task (its own results are the new task's
 *  starting point), or the first turn while no task is finished. Everything before it takes its short form: what was
 *  tried, what changed, what passed. It moves only when a task finishes, so in between nothing already sent is rewritten
 *  except copies of a file that has changed since. */
export function historyBoundary(state: HarnessState): number {
	const done = Math.max(-1, ...Object.values(state.ledger.tasks).filter((t) => t.origin !== "divergence" && !investigationSketch(t)).map((t) => t.doneSeq ?? -1));
	if (done < 0) return 0;
	return state.messages.filter((m) => m.kind === "assistant" && m.seq < done).at(-1)?.seq ?? 0;
}

/** Later boundaries to fall back to when the request is nearly full, FULL_TURNS turns at a time, the last FULL_TURNS never. */
function laterBoundaries(state: HarnessState, from: number): number[] {
	const turns = state.messages.flatMap((m) => (m.kind === "assistant" ? [m.seq] : []));
	return turns.filter((seq, i) => i % FULL_TURNS === 0 && seq > from && i <= turns.length - FULL_TURNS);
}

/** Model turns kept whole (text and tool-call inputs) at the end of history. */
export const FULL_TURNS = 10;

export const INTENT_LINE_CHARS = 120;
/** An intent line whose first sentence ends in `:` keeps the sentence after it, up to this many chars. */
export const INTENT_CONTINUED_CHARS = 200;

/** The first sentence of a calling turn's narration, ≤120 chars: what the model meant to do. */
export function intentLine(text: string): string {
	const flat = text.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/\s+/g, " ").trim();
	if (!flat) return "";
	let sentence = /^.*?[.!?:](?=\s|$)/.exec(flat)?.[0] ?? flat;
	// "The issue is clear:" says nothing by itself; what was clear is the next sentence (nemotron adv-v10-plan-r28:
	// six older turns reached T34 as "The issue is clear:" or "I need to fix two issues:").
	if (sentence.endsWith(":")) {
		const rest = /^.*?[.!?](?=\s|$)/.exec(flat.slice(sentence.length).trim())?.[0] ?? flat.slice(sentence.length).trim();
		if (rest) sentence = `${sentence} ${rest}`;
		return sentence.length <= INTENT_CONTINUED_CHARS ? sentence : `${sentence.slice(0, INTENT_CONTINUED_CHARS - 1)}…`;
	}
	return sentence.length <= INTENT_LINE_CHARS ? sentence : `${sentence.slice(0, INTENT_LINE_CHARS - 1)}…`;
}

/** Older assistant narration ("I see the issue. Let me fix…") keeps its opening only: the
 *  decisions that matter live in the code, the board and build memory. Measured on qwen r3:
 *  49 narration messages = 10.6k chars replayed every turn by turn 50. */
export const NARRATION_KEEP_CHARS = 160;
function trimNarration(text: string): string {
	if (text.length <= NARRATION_KEEP_CHARS) return text;
	const cut = text.slice(0, NARRATION_KEEP_CHARS);
	const sentence = cut.lastIndexOf(". ");
	return `${sentence > 80 ? cut.slice(0, sentence + 1) : cut}…`;
}

/* ------------------------------------------------------------------ */
/* Notes: shown once, then a marker. Facts: one deduplicated block.     */
/* ------------------------------------------------------------------ */

/** Notes whose content is ground truth about the project (signatures, symbol facts, research
 *  excerpts) — aggregated into the Facts block instead of piling up in history. */
/** Fact notes (ground truth derived from the project). The classification lives in ingest/noteKinds.ts. */
export const FACT_RULES: ReadonlySet<string> = FACT_RULE_IDS;
/** Model turns a harness note stays in full before it becomes a one-line marker. */
export const NOTE_KEEP_TURNS = 1;
const FACTS_CAP_CHARS = 3500;

function noteMarker(m: Extract<Message, { kind: "system" }>): string {
	const first = m.text.split("\n")[0]!;
	const sentence = first.length > 140 ? `${first.slice(0, 140)}…` : first;
	return `[earlier harness note${m.rule ? ` (${m.rule})` : ""}, seq ${m.seq}: ${sentence}]`;
}

/** Fact notes derived from a failing build's error sites — true about THAT failure, stale once
 *  a later verification passes. Measured (qwen 2m-r1): symbol facts from a fixed compile error
 *  stayed in the block after the build went green, and the model spent 30 turns "fixing" the
 *  non-error they described. Classpath signatures and research stay: they describe the API. */
const FAILURE_SCOPED_FACT_RULES: ReadonlySet<string> = new Set(["implementation.symbol-facts", "implementation.assertion-source", "implementation.unapplied-declaration"]);

/** A fact's `File.java:137` references to a file changed since the fact was written lose the line number: the
 *  fact (a contract, a signature) is still true, the line is not (v18: getSheetAt "at line 137" was at 153). */
function withoutStaleLines(text: string, seq: number, lastWrite: Map<string, number>): string {
	const changedAfter = new Set<string>();
	for (const [p, w] of lastWrite) if (w > seq) changedAfter.add(p.split("/").pop() ?? p);
	if (!changedAfter.size) return text;
	return text.replace(/\b([\w./-]+\.(?:java|kt|ts|js|py|go|rs|cs)):(\d+)\b/g, (whole, file: string) =>
		changedAfter.has(file.split("/").pop() ?? file) ? `${file} (line changed since)` : whole);
}

/** Fact notes about the shape one write left a file in (`<file>: …`). v17: a signature conflict the next write had
 *  already resolved stayed in the block for 40 turns. */
const WRITE_SCOPED_FACT_RULES: ReadonlySet<string> = new Set(["implementation.signature-conflict"]);

/** The newest successful write (tool or observed change made by a call) per normalized path. */
function lastWriteSeqs(state: HarnessState): Map<string, number> {
	const out = new Map<string, number>();
	const inputs = toolInputsByCallId(state);
	const bump = (p: string, seq: number) => out.set(normPath(p), Math.max(out.get(normPath(p)) ?? -1, seq));
	for (const m of state.messages) {
		if (m.kind !== "tool" || !m.ok) continue;
		const input = inputs.get(m.callId);
		if (isWriteToolCall(m.name, input)) for (const p of pathsOfInput(input)) bump(p, m.seq);
		const cmd = RUN_COMMAND_TOOLS.test(m.name) ? asRecord(input)?.command : undefined;
		if (typeof cmd === "string") {
			for (const p of shellWriteTargets(cmd)) bump(p, m.seq);
			// A scripted write to a path no parser can name may have changed any file.
			if (shellWriteUnknown(cmd)) bump(ANY_FILE, m.seq);
		}
	}
	for (const r of state.fileChanges ?? []) for (const c of r.changes) bump(c.path, r.seq);
	return out;
}

/** Key in `lastWriteSeqs` for a write whose target is unknown: it may have changed any file. */
const ANY_FILE = "\u0000any";

/** A file-content result (a read, or an edit's echo of the new text) whose file nothing changed since. */
function currentFileContent(m: Extract<Message, { kind: "tool" }>, input: unknown, lastWrite: Map<string, number>): boolean {
	if (!m.ok || m.output.startsWith("[")) return false;
	const isRead = READ_TOOLS.test(m.name) || (m.name === "file_editor" && !isWriteToolCall(m.name, input));
	if (!isRead && !m.output.includes("Current content of ")) return false;
	const paths = pathsOfInput(input).map(normPath);
	if (!paths.length) return false;
	// The write that produced an echo is the result itself, so only later changes count.
	return (lastWrite.get(ANY_FILE) ?? -1) <= m.seq && paths.every((p) => (lastWrite.get(p) ?? -1) <= m.seq);
}

/** An edit's echo of a file that a later write changed. Reads have their own rule, by the lines the write touched (supersededResultSeqs). */
function changedEcho(m: Extract<Message, { kind: "tool" }>, input: unknown, lastWrite: Map<string, number>): boolean {
	return m.ok && !READ_TOOLS.test(m.name) && m.output.includes("Current content of ") && pathsOfInput(input).map(normPath).some((p) => (lastWrite.get(p) ?? -1) > m.seq);
}

/** When a long test file of the facts is wanted: from the first task about tests, or the first failing test run. In
 *  adv-focus-r1 the 14,000-character ExcelReaderTest went along with all 38 requests, and no test was ever reached. Once
 *  wanted it stays, at that place in the conversation: put back into the facts at the start, it made the provider read the
 *  whole request again (adv-focus-r31 T38: 37,842 tokens, none cached). Undefined while it is not. */
function testsUpSince(state: HarnessState): number | undefined {
	const failed = verificationTimeline(state, toolInputsByCallId(state)).runs.find((r) => !r.ok && runsTests(r.command) && /Tests run:[^\n]*(?:Failures|Errors): [1-9]/.test(r.output));
	const live = state.ledger.order.map((id) => state.ledger.tasks[id]!).filter((t) => t && t.status !== "stale");
	const writesTests = (t: (typeof live)[number]) => t.steps.some((s) => isTestWritingStep(s.text) || (!!s.signal?.path && isTestSourcePath(s.signal.path)))
		// The last task that covers a requirement is the one it is worked on in.
		|| (state.requirements?.items ?? []).some((r) => asksForTests(r.text) && live.filter((x) => x.covers?.includes(r.id)).at(-1) === t);
	const seqs = [...(failed ? [failed.seq] : []), ...live.filter((t) => t.startedSeq !== undefined && writesTests(t)).map((t) => t.startedSeq!)];
	return seqs.length ? Math.min(...seqs) : undefined;
}

const longTestFile = (file: { path: string; block: string }): boolean => file.block.length >= 4000 && isTestSourcePath(file.path);

/** The first build that passed after the run changed source: from then on the run's code uses what the facts told it. */
function firstGreenSince(state: HarnessState): number | undefined {
	const { runs, writes } = verificationTimeline(state, toolInputsByCallId(state));
	const wrote = writes.find((w) => isSourceEditPath(w.path));
	return wrote ? runs.find((r) => r.ok && !r.masked && r.seq > wrote.seq)?.seq : undefined;
}

/** A facts file whose copy has done its work, and what the facts still say about it: a build file (its settings are listed
 *  under "Build"), and a class that must stay unchanged once code that uses it compiles (what it offers, what it prints and how to
 *  read that are listed under "Files that must stay unchanged"). They were about 1,800 of every request's tokens. */
function factsUsedUp(text: string, file: { path: string; block: string }): string | undefined {
	if (isBuildFile(file.path)) return `${file.path}: its settings are under "Build" above; read_file shows the file.`;
	if (file.block.length > 2000 && text.includes(`(${file.path}, must stay unchanged) — what other classes can call:`)) return `${file.path}: unchanged; what it offers is under "Files that must stay unchanged" above, and read_file shows the file.`;
	return undefined;
}

/** Whether a facts file's copy is left out of the request now, so that a read of it is a real read. */
export function factsHeldBack(state: HarnessState, file: { path: string; block: string }): boolean {
	if (!focusOf(state.ledger, state.requirements, state.requirements?.runId)) return false;
	if (longTestFile(file)) return testsUpSince(state) === undefined;
	const facts = state.messages.find((m) => m.kind === "user" && m.factsFiles?.some((f) => f.path === file.path));
	return !!facts && "text" in facts && firstGreenSince(state) !== undefined && factsUsedUp(facts.text, file) !== undefined;
}

/** The initial facts with each core file's copy as it stands: a file changed since run start (tool write, shell write,
 *  observed change) shows a pointer instead of its old text, which would otherwise read as current (r27). The
 *  message changes once per file's first change, so the cached prefix breaks at most that often. */
function currentFacts(m: Extract<Message, { kind: "user" }>, lastWrite: Map<string, number>, state: HarnessState, inputs: Map<string, unknown>): Message {
	let text = m.text;
	const focused = !!focusOf(state.ledger, state.requirements, state.requirements?.runId);
	const green = focused ? firstGreenSince(state) : undefined;
	// Whole reads of a facts file later in the conversation (any path form: providers send absolute paths).
	const rereadAt = new Map<string, number>();
	for (const t of state.messages) {
		if (t.kind !== "tool" || !t.ok || t.seq <= m.seq || !READ_TOOLS.test(t.name) || t.output.startsWith("[")) continue;
		if (!/\(lines 1-(\d+) of \1\b/.test(t.output.slice(0, 400))) continue;
		for (const p of pathsOfInput(inputs.get(t.callId)).map(normPath)) {
			const f = m.factsFiles?.find((x) => p === x.path || p.endsWith(`/${x.path}`));
			if (f && !rereadAt.has(f.path)) rereadAt.set(f.path, t.seq);
		}
	}
	for (const f of m.factsFiles ?? []) {
		const changed = (lastWrite.get(normPath(f.path)) ?? -1) > m.seq || (lastWrite.get(ANY_FILE) ?? -1) > m.seq;
		if (changed) text = text.replace(f.block, `${f.path}: changed since run start — this copy was removed; its current text is in your latest edit result or a fresh read_file.`);
		// The model's own read carries the same text: one copy is enough, and the read is the one it works from.
		else if (rereadAt.has(f.path)) text = text.replace(f.block, `${f.path}: you read it again at seq ${rereadAt.get(f.path)}; that copy is the one shown.`);
		else if (focused && longTestFile(f)) text = text.replace(f.block, `${f.path}: shown whole further down once the tests come up; read_file shows it before then.`);
		else if (green !== undefined && factsUsedUp(m.text, f)) text = text.replace(f.block, factsUsedUp(m.text, f)!);
	}
	const { factsFiles: _files, ...rest } = m;
	return { ...rest, text };
}

/** The facts' long test files, at the place in the conversation where the tests came up (testsUpSince). */
function withTestFiles(messages: readonly Message[], state: HarnessState, lastWrite: Map<string, number>): Message[] {
	const since = testsUpSince(state);
	const facts = state.messages.find((m): m is Extract<Message, { kind: "user" }> => m.kind === "user" && !!m.factsFiles?.length);
	if (since === undefined || !facts || !focusOf(state.ledger, state.requirements, state.requirements?.runId)) return [...messages];
	const blocks = facts.factsFiles!.filter((f) => longTestFile(f) && (lastWrite.get(normPath(f.path)) ?? -1) <= facts.seq && (lastWrite.get(ANY_FILE) ?? -1) <= facts.seq)
		// The model's own whole read of it is the copy.
		.filter((f) => !messages.some((m) => m.kind === "tool" && m.ok && [...fullFileBlocks(m.output).keys()].some((p) => normPath(p) === f.path || normPath(p).endsWith(`/${f.path}`))))
		.map((f) => f.block);
	if (!blocks.length) return [...messages];
	const at = messages.findIndex((m) => m.kind === "assistant" && m.seq > since);
	const note: Message = { kind: "system", text: `Project facts, continued: the tests come up now, so here is the project's existing test code.\n${blocks.join("\n\n")}`, seq: since };
	return at < 0 ? [...messages, note] : [...messages.slice(0, at), note, ...messages.slice(at)];
}

/** What the plan's author worked out about the code, from the newest plan that says it: a later plan for the tasks that
 *  are left need not write it again. */
export function planAnalysis(state: HarnessState): ReturnType<typeof parseAnalysis> {
	const inputs = toolInputsByCallId(state);
	for (const m of [...state.messages].reverse()) {
		const found = m.kind === "tool" && m.name === "task_replace" && m.ok ? parseAnalysis(inputs.get(m.callId)) : undefined;
		if (found) return found;
	}
	return undefined;
}

/** The request, whole, with one line on how it is worked through. What is up now is said by the board and Next, which
 *  change with the task; this text does not, so the cached start of the request holds. The later requirements used to be
 *  left out, because shown all eight the model wrote all eight in its first call (nemotron adv-focus-r9, r10). With them
 *  hidden (adv-focus-r11 to r23) --format=csv, the summary and exit 2 passed less often than before. A message that does not list the requirements stays as the user wrote it. */
export function requestForTask(text: string, state: HarnessState): string {
	const items = (state.requirements?.items ?? []).filter((r) => r.id !== "done");
	const plain = (s: string) => s.replace(/\s+/g, " ").trim();
	const listed = text.split("\n").filter((l) => { const m = /^\s*(?:\d+[.)]|[-*])\s+(.*)$/.exec(l); return m && plain(m[1]!).length >= 12 && items.some((x) => plain(x.text).startsWith(plain(m[1]!).slice(0, 60))); });
	if (listed.length < 2 || listed.length !== items.length) return text;
	return `${text.trimEnd()}\n(These requirements are done one at a time: the task board and the Next line say which one is up. The others are here so that the code you write now leaves room for them.)`;
}

/** Identifiers in the latest failing check's error lines — the symbols a repair is about. */
export function failureFocus(run: { ok: boolean; output: string } | undefined): Set<string> {
	if (!run || run.ok) return new Set();
	const lines = run.output.split("\n").filter((l) => /\[ERROR\]|error:|symbol:|location:|cannot|incompatible|does not exist/.test(l)).slice(0, 20).join("\n");
	const ids = factIdentifiers(lines);
	for (const generic of ["ERROR", "error", "cannot", "find", "symbol", "location", "class", "method", "variable", "java", "src", "main", "type", "of", "the", "and"]) ids.delete(generic);
	return ids;
}

/** The Facts block: newest fact notes first, deduplicated by line, capped. A failure-scoped fact is
 *  dropped once it no longer describes the code: a later check passed, or the code was edited after
 *  it AND re-checked (the new result carries its own facts). A number is read as "the newest
 *  passing verification seq" for callers that only know that.
 *
 *  API lookups (hover/signature/get_type_api answers) join as facts too — they are ground truth about
 *  the classpath that generic compression otherwise cuts into pointers (audit F3). When `focus`
 *  names the identifiers in the current failure, facts mentioning them are kept first, so the cap
 *  evicts unrelated facts rather than the ones the repair needs. */
export function factsNote(state: HarnessState, stale: number | ((factSeq: number) => boolean) = -1, focus: ReadonlySet<string> = new Set()): string | undefined {
	const isStale = typeof stale === "number" ? (seq: number) => seq < stale : stale;
	const entries: { seq: number; text: string }[] = [];
	const lastWrite = lastWriteSeqs(state);
	for (const m of state.messages) {
		if (m.kind === "system" && m.rule && WRITE_SCOPED_FACT_RULES.has(m.rule)) {
			// About the file as one write left it: the next write to that file answers it, or brings its own note.
			const file = /^(?:Decision needed for )?(\S+?):\s/.exec(m.text)?.[1];
			if (file && (lastWrite.get(normPath(file)) ?? -1) > (m.seq ?? -1)) continue;
		}
		// A test the run has changed since pins nothing any more: what the note quotes may not be in it (nemotron
		// tiers-r9-java-billing: "assertEquals(16900, Totals.sum(…))" beside a file that had no such line).
		if (m.kind === "system" && m.rule === "implementation.existing-contract" && [...m.text.matchAll(/([\w./-]+\.\w+):\d+ \(/g)].some((x) => (lastWrite.get(normPath(x[1]!)) ?? -1) > (m.seq ?? -1))) continue;
		if (m.kind === "system" && !!m.rule && !GUIDES.has(m.rule) && FACT_RULES.has(m.rule) && !(FAILURE_SCOPED_FACT_RULES.has(m.rule) && isStale(m.seq ?? -1))) entries.push({ seq: m.seq ?? -1, text: withoutStaleLines(m.text, m.seq ?? -1, lastWrite) });
		else if (m.kind === "tool" && m.ok) {
			const lines = apiFactLines(m.name, m.output);
			if (lines.length) entries.push({ seq: m.seq, text: `API you looked up (${m.name}):\n${lines.join("\n")}` });
		}
	}
	if (!entries.length) return undefined;
	const mentionsFocus = (text: string) => focus.size > 0 && [...factIdentifiers(text)].some((id) => focus.has(id));
	// Newest first; under a focus, failure-relevant facts move ahead of the rest (stable otherwise).
	const ordered = [...entries].reverse().map((e, i) => ({ ...e, i, hot: mentionsFocus(e.text) })).sort((a, b) => Number(b.hot) - Number(a.hot) || a.i - b.i);
	const seen = new Set<string>();
	const kept: { seq: number; block: string }[] = [];
	let total = 0;
	for (const n of ordered) {
		const lines = n.text.split("\n").filter((l) => {
			const k = l.trim();
			if (!k || seen.has(k)) return false;
			seen.add(k);
			return true;
		});
		const block = lines.join("\n");
		if (!block || block.endsWith(":") || total + block.length > FACTS_CAP_CHARS) continue;
		kept.push({ seq: n.seq, block });
		total += block.length;
	}
	// Presentation stays newest-first regardless of eviction priority.
	kept.sort((a, b) => b.seq - a.seq);
	return kept.length ? `Facts about this project (read from its real classes and sources — authoritative, use them exactly):\n${kept.map((k) => k.block).join("\n\n")}` : undefined;
}

/* ------------------------------------------------------------------ */
/* Build memory: the last verification and the failures already hit.    */
/* ------------------------------------------------------------------ */

const ERROR_LINE = /(\[ERROR\]\s+\S+\.\w+:\[\d+,\d+\].*|\berror(?:\[\w+\])?:.*|REQUIREMENT NOT MET.*|Tests run:.*(?:Failures|Errors): [1-9].*|\bFAIL(?:ED)?\b.*|AssertionError.*|Exception in .*)/;
const BUILD_MEMORY_CAP = 1800;

function errorLines(output: string, max: number): string[] {
	const out: string[] = [];
	for (const raw of output.split("\n")) {
		// The tool's own exit banner ("tool error: exit 1") and harness annotations are not the
		// build's error — matching them left Build memory with a content-free "error: exit 1".
		if (/^\s*(?:tool error:\s*exit\b|\[harness:)/i.test(raw)) continue;
		const m = ERROR_LINE.exec(raw);
		if (!m) continue;
		const line = m[1]!.replace(/\/\S*?\/(src|test|lib|app)\//g, "$1/").trim().slice(0, 220);
		if (!out.includes(line)) out.push(line);
		if (out.length >= max) break;
	}
	return out;
}

/** What the last build/test said, and every distinct failure already hit — the working memory a
 *  repair loop needs. Measured on qwen r3: the model re-made a mistake it had named two turns
 *  earlier ("XSSFReader is not auto-closeable") because that error had been digested away. */
/** A run that proves the code compiled when it ran: it passed, or it got as far as running tests (v18: a
 *  `mvn test` with one assertion failure ran 12 tests, yet the compile errors before it stayed listed). */
function provesCompile(r: { ok: boolean; output?: string }): boolean {
	return r.ok || /Tests run:\s*\d+,\s*Failures:/.test(r.output ?? "");
}

export function buildMemoryNote(state: HarnessState, inputs: Map<string, unknown>): string | undefined {
	const runs: { seq: number; ok: boolean; family: string; command: string; errors: string[]; output: string }[] = [];
	for (const m of state.messages) {
		if (m.kind !== "tool" || !RUN_COMMAND_TOOLS.test(m.name) || /^(Refused by|Blocked:|Refused:)/.test(m.output)) continue;
		const cmd = asRecord(inputs.get(m.callId))?.command;
		if (typeof cmd !== "string" || !isVerificationCommand(cmd)) continue;
		const segment = verificationSegment(cmd).replace(/^\s*cd\s+\S+\s*&&\s*/, "").trim();
		runs.push({ seq: m.seq, ok: m.ok, family: verificationFamily(segment), command: segment, errors: m.ok ? [] : errorLines(m.output, 4), output: m.output });
	}
	if (!runs.length) return undefined;
	// A failure is no longer a mistake to avoid once a later run of the same check passes (or, for a
	// compile-only failure, any later pass — the rule Current state applies). Measured r24: a compile
	// error fixed at seq 118 was still listed "do not repeat" at seq 149.
	const resolved = (r: (typeof runs)[number]): boolean =>
		runs.some((x) => x.seq > r.seq && ((x.ok && x.family === r.family && [undefined, testFilter(r.command)].includes(testFilter(x.command))) || (isCompileOnly(r.family) && provesCompile(x))));
	for (let i = runs.length - 1; i >= 0; i--) if (!runs[i]!.ok && resolved(runs[i]!)) runs[i] = { ...runs[i]!, errors: [] };
	if (!runs.some((r) => r.errors.length)) return undefined;
	// The latest result per check lives in Current state; Build memory is the history of distinct
	// failures already hit, so a repair loop doesn't re-make a mistake it already made.
	const latest = runs[runs.length - 1]!;
	const scrub = (e: string) => e.replace(/\d+/g, "#");
	const seen = new Set(latest.errors.map(scrub));
	const earlier: string[] = [];
	for (const r of [...runs].reverse().slice(1)) {
		const e = r.errors[0];
		if (!e || seen.has(scrub(e))) continue;
		seen.add(scrub(e));
		earlier.push(`    seq ${r.seq}: ${e}`);
		if (earlier.length >= 5) break;
	}
	if (!earlier.length) return undefined;
	const lines = ["Build memory — failures already hit this run (do not repeat these mistakes):", ...earlier];
	const text = lines.join("\n");
	return text.length <= BUILD_MEMORY_CAP ? text : `${text.slice(0, BUILD_MEMORY_CAP - 40)}\n[… build memory truncated]`;
}

/** First exposure: the result of the model's latest call, which it has not seen yet. It goes whole
 *  (user direction, measured on qwen 2m-r2: a 7.7k test log head/tail-elided at first sight lost the
 *  failure summary, and the model spent turns trying to recover it). Reduction happens only on
 *  LATER turns. Two guards keep the request inside the window: a pathological result over
 *  FIRST_EXPOSURE_CAP_CHARS, or graduated reduction under real budget pressure, lead with the
 *  distilled failure lines so the cut can never remove the diagnosis. */
export const FIRST_EXPOSURE_CAP_CHARS = 60_000;
export function firstExposure(m: Extract<Message, { kind: "tool" }>, level: { recentCapChars: number }): Message {
	const underPressure = level.recentCapChars < RECENT_RESULT_CAP_CHARS;
	const cap = underPressure ? Math.floor(level.recentCapChars * 1.5) : FIRST_EXPOSURE_CAP_CHARS;
	if (m.output.length <= cap) return m;
	const digest = m.ok ? "" : renderFailureDigest(m.output);
	if (!digest) return capResult(m, cap);
	const lead = `[diagnosis — distilled from the full output below]\n${digest}\n[/diagnosis]\n`;
	const rest = capResult(m, Math.max(600, cap - lead.length)) as typeof m;
	return { ...m, output: `${lead}${rest.output}` };
}

/* ------------------------------------------------------------------ */
/* Current state: the latest change and what is known about it now.    */
/* ------------------------------------------------------------------ */

export interface VerificationRun {
	seq: number;
	ok: boolean;
	command: string;
	family: string;
	output: string;
	/** The shell line can hide the build's own exit (`cmd; echo EXIT`): the output is real, the status is not. */
	masked?: boolean;
	/** The harness ran it itself (the post-edit build), not the model. */
	harness?: boolean;
}

/** Verification runs (not refused) and successful writes, in log order. Exit-masked runs stay in: their output is the
 *  model's own build result, and leaving it out of Current state sent the model back to rerun the same build blind. */
export function verificationTimeline(state: HarnessState, inputs: Map<string, unknown>): { runs: VerificationRun[]; writes: Array<{ seq: number; path: string }> } {
	const runs: VerificationRun[] = [];
	const writes: Array<{ seq: number; path: string }> = [];
	for (const m of state.messages) {
		if (m.kind !== "tool") continue;
		const input = inputs.get(m.callId);
		if (RUN_COMMAND_TOOLS.test(m.name) && !/^(Refused by|Blocked:|Refused:)/.test(m.output)) {
			const cmd = asRecord(input)?.command;
			// A run whose tool could not be downloaded built nothing: it is no result, good or bad.
			if (typeof cmd === "string" && isVerificationCommand(cmd) && !fetchFailure(m.output)) {
				const segment = verificationSegment(cmd).replace(/^\s*cd\s+\S+\s*&&\s*/, "").trim();
				const masked = verificationExitCanBeMasked(cmd, m.output);
				runs.push({ seq: m.seq, ok: m.ok, command: segment, family: verificationFamily(segment), output: m.output, ...(masked ? { masked: true } : {}) });
			}
		}
		if (m.ok && isWriteToolCall(m.name, input)) for (const p of pathsOfInput(input)) writes.push({ seq: m.seq, path: p });
	}
	// Observed disk changes (scripts, formatters, the editor) change what the next build sees. Unsaved
	// buffers do not: the build reads the disk.
	for (const r of state.fileChanges ?? []) for (const c of r.changes) if (!c.unsaved) writes.push({ seq: r.seq, path: c.path });
	writes.sort((a, b) => a.seq - b.seq);
	// The harness's own post-edit build is a check like the model's (r7: a failed one read "Not compiled or tested yet").
	for (const b of state.harnessBuilds ?? []) {
		const segment = verificationSegment(b.command).replace(/^\s*cd\s+\S+\s*&&\s*/, "").trim() || b.command;
		runs.push({ seq: b.seq, ok: b.ok, command: segment, family: verificationFamily(segment), output: b.output, harness: true });
	}
	runs.sort((a, b) => a.seq - b.seq);
	return { runs, writes };
}

/** The writes that still stand: an edit the model took back with undo_edit is no work done, and neither is taking it back
 *  (nemotron tiers-r9-java-billing-1: each of three tasks was started, undone, and closed on the old green tests). */
export function standingWrites(state: HarnessState, writes: ReadonlyArray<{ seq: number; path: string }>): Array<{ seq: number; path: string }> {
	const tools = new Map(state.messages.flatMap((m) => (m.kind === "tool" && m.ok && !RUN_COMMAND_TOOLS.test(m.name) ? [[m.seq, m.name] as const] : [])));
	if (![...tools.values()].includes("undo_edit")) return [...writes];
	const stacks = new Map<string, Array<{ seq: number; path: string }>>();
	for (const w of writes) {
		const key = normPath(w.path);
		const stack = stacks.get(key) ?? [];
		stacks.set(key, stack);
		if (tools.get(w.seq) !== "undo_edit") { stack.push(w); continue; }
		// What the harness put right on top of an edit goes with it.
		while (stack.length && !tools.has(stack.at(-1)!.seq)) stack.pop();
		stack.pop();
	}
	return [...stacks.values()].flat().sort((a, b) => a.seq - b.seq);
}

/** The latest run, or the one before it on the same code that names the errors: a failed run cut down by `| tail -5` or a
 *  filter says less than the harness's own build did a turn earlier, and Next read "Check your code and dependencies to fix
 *  the compilation error(s)" (eval:walk, java-gradle with recorded replies). */
function tellingFailure(runs: readonly VerificationRun[], lastWrite: number): VerificationRun | undefined {
	const last = runs.at(-1);
	const names = (r: VerificationRun) => buildErrors(r.output).length > 0;
	if (!last || last.ok || last.masked || names(last) || failedTests(last.output).length) return last;
	const same = runs.filter((r) => r.seq > lastWrite && r.seq < last.seq && !r.masked).at(-1);
	return same && !same.ok && names(same) ? same : last;
}

/** The builds that count as rounds. The harness builds after every change with one command, so after one of its builds
 *  only its own count: the model's build in between prints other errors (main sources only, or a cut output), which read
 *  as a new failure, and made a round of no change (nemotron adv-pkg-r41, solar adv-v18-r3). */
const roundBuilds = (runs: readonly VerificationRun[], state: HarnessState): readonly VerificationRun[] => lastPerReply(runs.at(-1)?.harness ? runs.filter((r) => r.harness) : runs, state);

/** Of the harness's builds between two replies of the model, the last. The ones before it are the harness's own: it makes a
 *  fix and builds again. Counted as tries, they told the model after its first edit that "small edits have not reached" an
 *  error it had never been shown. */
function lastPerReply<T extends { seq: number; harness?: boolean }>(runs: readonly T[], state: HarnessState): readonly T[] {
	const replies = state.messages.flatMap((m) => (m.kind === "assistant" && m.seq !== undefined ? [m.seq] : []));
	return runs.filter((r, i) => !r.harness || !runs[i + 1]?.harness || replies.some((q) => q > r.seq && q < runs[i + 1]!.seq));
}

/** Whether the edits between two builds were a try at an error in `path`: they touched that file, or one the run had written
 *  before. Files written for the first time are the change going on. Without this every further file of a change of twelve
 *  counted as another failed try at the same error, and a correct solution was paused as stuck at its tenth file (eval:walk
 *  half, java-billing). Every rule that counts tries asks here. */
export function triedAt(writes: ReadonlyArray<{ seq: number; path: string }>, from: number, to: number, path: string): boolean {
	const between = writes.filter((w) => w.seq > from && w.seq < to && isSourceEditPath(w.path));
	if (!between.length) return true;
	return between.some((w) => samePath(w.path, path) || writes.some((x) => x.seq < from && samePath(x.path, w.path)));
}

/** Tries at one build error before the approach changes. */
export const STUCK_ATTEMPTS = 3;
/** Turns without progress on it, and tries, before the run stops to ask. Measured on 300 recorded runs: at 6 turns alone 44
 *  of 84 builds were mended later; at 6 turns and 8 tries, 3 of 14. */
export const STUCK_BUILD_TURNS = 6;
export const STUCK_BUILD_ATTEMPTS = 8;
export const STUCK_OUTPUT_TOKENS = 6000;

type SourceError = ReturnType<typeof buildErrors>[number];
const errorKey = (e: SourceError): string => `${e.path.split("/").pop()}|${e.message}|${e.detail.symbol ?? ""}`.replace(/\d+/g, "#");

/** The build error that has lasted longest, while the build is broken. A try is a build that still has it, or a turn
 *  whose edits were all refused: in adv-focus-r28 17 of 27 edits were refused, and counting builds alone saw one try in
 *  ten turns. `turns` counts from the last build that left fewer errors than any before it. */
export function stuckBuild(state: HarnessState, inputs: Map<string, unknown>, after = -1): { key: string; error: SourceError; attempts: number; turns: number; round: number } | undefined {
	const { runs: timeline, writes } = verificationTimeline(state, inputs);
	const builds = roundBuilds(timeline.filter((r) => !r.masked), state).map((r) => ({ seq: r.seq, errors: r.ok ? [] : buildErrors(r.output) }));
	const streak: typeof builds = [];
	for (let i = builds.length - 1; i >= 0 && builds[i]!.errors.length; i--) streak.unshift(builds[i]!);
	const last = streak.at(-1);
	if (!last) return undefined;
	// An error that only follows from another is not the one to work on, however long it lasts (excel-focus-r1: `@Override`
	// under a class that does not exist).
	const hints = state.compileHints?.[last.seq] ?? [];
	const own = last.errors.filter((e) => !/^This follows from/.test(hintOf(e, last.errors, hints)?.fix ?? ""));
	const lasted = (e: SourceError) => { let n = 0; for (let i = streak.length - 1; i >= 0 && streak[i]!.errors.some((x) => errorKey(x) === errorKey(e)); i--) n++; return n; };
	const error = (own.length ? own : last.errors).slice(0, 6).reduce((a, b) => (lasted(b) > lasted(a) ? b : a));
	const held = streak.slice(streak.length - lasted(error));
	let least = Infinity;
	let since = held[0]!.seq;
	for (const b of held) {
		const n = new Set(b.errors.map((e) => `${errorKey(e)}|${e.line}`)).size;
		if (n < least) { least = n; since = b.seq; }
	}
	// A further file of the same change is progress too.
	held.forEach((b, i) => { if (i && !triedAt(writes, held[i - 1]!.seq, b.seq, error.path)) since = Math.max(since, b.seq); });
	// Tries count from the last progress. An error that waits its turn while others are fixed is not one that resists
	// (nemotron tiers-r9-java-billing-1: the classes of one changed interface, mended one a turn, read as "6 tries").
	let turns = 0;
	let refused = 0;
	// Which of two ways Next asks for: it changes with every build and with every turn after one. By tries alone two
	// builds with a refusal between them got the same words (adv-focus-r1 T13).
	let sinceBuild = 0;
	let turn: { failed: boolean; wrote: boolean } | undefined;
	const close = () => { if (turn?.failed && !turn.wrote) refused++; };
	for (const m of state.messages) {
		if (m.seq === undefined || m.seq <= since) continue;
		if (m.kind === "assistant") {
			close();
			turn = { failed: false, wrote: false };
			if (m.seq > last.seq) sinceBuild++;
			if (m.seq > Math.max(since, after)) turns++;
		} else if (m.kind === "tool" && turn && isWriteToolCall(m.name, inputs.get(m.callId))) {
			if (m.ok) turn.wrote = true;
			else turn.failed = true;
		}
	}
	close();
	return { key: errorKey(error), error, attempts: held.filter((b) => b.seq >= since).length + refused, turns, round: held.length + sinceBuild };
}

const isCompileOnly = (family: string): boolean => {
	const [tool, goal] = family.split(" ");
	return goal ? COMPILE_ONLY_GOALS.has(goal) : tool === "tsc" || tool === "javac";
};

const CURRENT_STATE_CAP = 1800;

/** What is true NOW about the work: files changed since the last check, the latest result of each
 *  check (marked when it predates later edits), and the current failure list. Rendered LAST in the
 *  request — the most recent thing the model reads. Omitted when nothing was written or checked. */
/**
 * A failed run's error lines point at positions in the files as they were then. Once such a file has
 * changed, its `path:[line,col]` lines name positions that no longer match the current copy (Working
 * files shows the new text) — measured r24: the same 8 errors at old line numbers sat beside three
 * successive rewrites of the file, and the model rewrote it again each turn instead of rebuilding.
 * Those lines collapse to one count that says to rebuild; errors in unchanged files stay verbatim.
 */
function staleAwareDigest(lines: readonly string[], laterWrites: ReadonlyArray<{ seq: number; path: string }>, runSeq: number): string[] {
	if (!laterWrites.length) return [...lines];
	const changed = new Map<string, number>();
	for (const w of laterWrites) {
		const key = w.path.replace(/\\/g, "/");
		changed.set(key, Math.max(changed.get(key) ?? 0, w.seq));
	}
	const fileOf = (line: string): string | undefined => {
		for (const p of changed.keys()) {
			const base = p.split("/").pop()!;
			if (line.includes(`${p}:`) || new RegExp(`(^|[/\\s])${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`).test(line)) return p;
		}
		return undefined;
	};
	const out: string[] = [];
	const staleCount = new Map<string, number>();
	for (const l of lines) {
		const p = fileOf(l);
		if (p) staleCount.set(p, (staleCount.get(p) ?? 0) + 1);
		else out.push(l);
	}
	for (const [p, n] of staleCount) out.push(`${n} error line${n === 1 ? "" : "s"} in ${p} reported against an earlier version — it changed at seq ${changed.get(p)}; their line numbers no longer match. Rebuild to see which remain (log_slice from ${runSeq} to ${runSeq} has the old list).`);
	return out;
}

/** Requirements judged by their checks (PLAN-026): one line each — id, status, the request's words, and
 *  why — so the plan's `covers` can name them and the model sees which ones its checks have not shown. */
export { shortCommand } from "../../harness/tools/commandText";
import { shortCommand } from "../../harness/tools/commandText";
import { auditFailure, testDiagnosis } from "../../harness/verification/integrity";
import { asksForTests, besidesTests, blankStringsAndComments, isTestPath, isTestWritingStep, runsTests } from "../../harness/tools/requirementCheck";
import { caseSensitiveKeyLines } from "../../harness/tools/caseOrder";
import { findingsForRequirement, renderFinding } from "../../languages/findings";
import type { CodeFinding, StartedProgram } from "../../languages";

const shortenCommands = (text: string): string => text.replace(/`([^`]{71,})`/g, (_, c: string) => `\`${shortCommand(c)}\``);

function requirementLines(state: HarnessState, runId = state.requirements?.runId): string[] {
	const reqs = state.requirements;
	if (!reqs?.keyed || !reqs.items.length) return [];
	const lines = ["- Requirements (a task's covers lists the ids it delivers; each needs a run or test check, the build ones a build check):"];
	const focus = focusOf(state.ledger, reqs, runId);
	for (const r of reqs.items) {
		const st = reqs.status[r.id];
		const later = focus?.later.get(r.id);
		if (later) {
			const aside = state.ledger.tasks[later]?.parked;
			if (!aside) continue;
			lines.push(`  ${r.id} [${aside ? "set aside" : "later"}, ${later}] ${r.text.length > 90 ? `${r.text.slice(0, 87)}…` : r.text}`);
			continue;
		}
		const status = st?.status === "met" ? "met" : st?.status === "unmet" ? "NOT MET" : st?.status === "unconfirmed" ? "not confirmed" : "open";
		const words = r.text.length > 90 ? `${r.text.slice(0, 87)}…` : r.text;
		lines.push(`  ${r.id} [${status}] ${words}${st && st.status !== "met" ? ` — ${shortenCommands(st.reason).slice(0, 160)}` : ""}`);
	}
	return lines;
}

/** The request's own example as the harness last ran it (example.result): the command, whether it exited 0, and
 *  what the program printed, with whether a source edit came after. Kept outside the cap like the requirements:
 *  it is the one place the model sees the program's real output. */
/** The project's files the run holds or wrote, workspace-relative. */
export function knownFiles(state: HarnessState, inputs: Map<string, unknown>): string[] {
	return [...new Set([
		...state.messages.flatMap((m) => (m.kind === "user" ? (m.factsFiles ?? []).map((f) => f.path) : m.kind === "tool" && m.ok && isWriteToolCall(m.name, inputs.get(m.callId)) ? pathsOfInput(inputs.get(m.callId)).map(normPath) : [])),
		...(state.fileChanges ?? []).flatMap((r) => r.changes.map((c) => c.path)),
	])].filter((p) => p && !p.startsWith("/"));
}

/** What runs of single tests have shown since a run of all of them failed. */
function passedAlone(run: VerificationRun, runs: readonly VerificationRun[]): string | undefined {
	if (run.ok || testFilter(run.command) !== undefined) return undefined;
	const said = failedTests(run.output).flatMap((f) => {
		const own = runs.filter((r) => r.seq > run.seq && r.family === run.family && !r.masked && filterRuns(testFilter(r.command) ?? "", f)).at(-1);
		return own ? [`${f.name} ${own.ok ? "passes" : "still fails"} (seq ${own.seq})`] : [];
	});
	return said.length ? `Run on its own after that: ${said.join(", ")}. The other tests below were not run again.` : undefined;
}

/** The builds and tests the harness ran through its verifier: the project's tests after an edit, an acceptance command. */
function ownCheckRuns(state: HarnessState): VerificationRun[] {
	const segment = (command: string) => verificationSegment(command).replace(/^\s*cd\s+\S+\s*&&\s*/, "").trim() || command;
	return state.messages.flatMap((m) => (m.kind === "system" && m.check && m.seq !== undefined ? [{ seq: m.seq, ok: m.check.ok, command: segment(m.check.command), family: verificationFamily(segment(m.check.command)), output: m.text, harness: true }] : []));
}

/** Failing check results that no later run of the same check has replaced: the text the next fix is made from. */
function openFailures(state: HarnessState, inputs: Map<string, unknown>): Set<number> {
	const runs = [...ownCheckRuns(state), ...verificationTimeline(state, inputs).runs.filter((r) => !r.harness)].sort((a, b) => a.seq - b.seq);
	return new Set(standingRuns(runs).filter((r) => !r.ok).map((r) => r.seq));
}

function exampleLines(state: HarnessState, writes: ReadonlyArray<{ seq: number; path: string }>, files: readonly string[]): string[] {
	const held = state.requirements?.example;
	if (!held) return [];
	const ex = { ...held, output: limitOutput(cleanCommandOutput(held.command, held.output, files), RESENT_LIMIT) };
	const stale = writes.some((w) => w.seq > ex.seq && isSourceEditPath(w.path));
	const by = ex.stderr ? byStream(ex.command, ex.output, ex.stderr) : undefined;
	const body = by?.stderr.length ? [...by.stdout.map((l) => `    ${l}`), ...by.stderr.map((l) => `    [stderr] ${l}`)] : ex.output ? ex.output.split("\n").map((l) => `    ${l}`) : ["    (no output)"];
	return [
		`- The request's own example, run by the harness after your build passed (seq ${ex.seq})${stale ? " — ran before your later edits" : ""}: \`${ex.command.length > 220 ? `${ex.command.slice(0, 217)}…` : ex.command}\` ${ex.ok ? "exited 0" : "exited non-zero"}. Its output${by?.stderr.length ? ", stdout first, then what came on stderr" : " (stdout and stderr)"} — compare it with what the request says it must print:`,
		...body,
	];
}

/** How many tests the project's files hold, where the harness counted them for this run. */
const testsHeld = (output: string): string => { const n = /\((\d+) tests? in the project's files\)/.exec(output)?.[1]; return n ? `Every test passes: the project's files hold ${n}. ` : "Every test passes. "; };

export function currentStateNote(state: HarnessState, inputs: Map<string, unknown>): string | undefined {
	const { runs: seen, writes } = verificationTimeline(state, inputs);
	// The harness's own test runs stand here too. Left out, a green run after the last edit was never said, seven old failures
	// stayed as the latest result, and the model ran the tests for twenty turns (nemotron excel-focus-r5 T54-T75).
	const all = [...seen, ...ownCheckRuns(state).filter((o) => isVerificationCommand(o.command) && !seen.some((r) => r.seq === o.seq))].sort((a, b) => a.seq - b.seq);
	// A run whose shell line hides the result does not take the place of one on the same code that told it.
	const telling = (m: VerificationRun) => all.some((r) => !r.masked && r.family === m.family && r.seq !== m.seq && !writes.some((w) => (w.seq > r.seq) !== (w.seq > m.seq)));
	const runs = all.filter((r) => !r.masked || !telling(r));
	if (!runs.length && !writes.length) {
		const req = requirementLines(state);
		return req.length ? ["Current state:", ...req].join("\n") : undefined;
	}
	const lastRunSeq = runs.at(-1)?.seq ?? -1;
	const changed = new Map<string, number>();
	for (const w of writes) if (w.seq > lastRunSeq) changed.set(w.path, w.seq);
	// Latest run per check; a compile-only failure is resolved by any later passing run.
	const entries = standingRuns(runs)
		.filter((r) => !(isCompileOnly(r.family) && !r.ok && runs.some((x) => x.seq > r.seq && provesCompile(x))))
		.sort((a, b) => a.seq - b.seq);
	const lines = ["Current state (after your latest change):"];
	// Requirements of the request the evidence says are not met (the request's own words, then why).
	const reqs = state.requirements;
	// Requirement lines are bounded per line and kept whole; the cap below applies to the rest, so a long
	// requirement list never pushes the failure lines out.
	const reqLines = [...requirementLines(state), ...exampleLines(state, writes, knownFiles(state, inputs))];
	const withReqs = (rest: string[]) => [rest[0]!, ...reqLines, ...rest.slice(1)].join("\n");
	for (const r of reqs?.keyed ? [] : (reqs?.items ?? [])) {
		const st = reqs!.status[r.id];
		if (st?.status !== "unmet") continue;
		const words = r.text.length > 100 ? `${r.text.slice(0, 97)}…` : r.text;
		lines.push(`- Requirement not met: "${words}" — ${st.reason}`);
	}
	if (changed.size) {
		const list = [...changed.entries()].map(([p, seq]) => `${p} (seq ${seq})`).join(", ");
		lines.push(`- Changed since the last build/test: ${list}`);
		lines.push(runs.length ? "- Not verified since these changes — run the build/test; results below predate them." : "- Not compiled or tested yet.");
	}
	for (const r of entries) {
		const stale = writes.some((w) => w.seq > r.seq);
		const status = r.masked ? "EXIT MASKED by the shell line — read its output below for the real result" : r.ok ? "PASSED" : "FAILED";
		lines.push(`- \`${r.command.slice(0, 80)}\` (seq ${r.seq}${r.harness ? ", run by the harness after your edit" : ""}): ${status}${stale ? " — ran before your later edits" : " — after your latest change"}${r.ok && !r.masked && !stale && runsTests(r.command) && testFilter(r.command) === undefined ? `. ${testsHeld(r.output)}Nothing has changed since, so another run says the same` : ""}`);
		// A main-only compile passing says nothing about test sources edited after it.
		const unchecked = r.ok ? [...new Set(writes.filter((w) => w.seq > r.seq && isTestSourcePath(w.path)).map((w) => w.path))] : [];
		if (unchecked.length && compilesTestSources(r.command) === false) lines.push(`    does not compile test sources — ${unchecked.join(", ")} changed after it and is unchecked. Run a command that compiles tests (e.g. \`mvn test\`).`);
		if (!r.ok || r.masked) {
			const digest = renderFailureDigest(r.output, 10);
			const since = passedAlone(r, runs);
			if (since) lines.push(`    ${since}`);
			if (digest) lines.push(...staleAwareDigest(digest.split("\n"), writes.filter((w) => w.seq > r.seq), r.seq).map((l) => `    ${l}`));
		}
	}
	const text = lines.join("\n");
	if (text.length <= CURRENT_STATE_CAP) return withReqs(lines);
	// Over the cap, whole lines go and the rest stays whole: a message cut mid-line hid the cause in solar v20-r1
	// ("ThreadEstimatorTest.malfo…" — the "Input file not found" clue was past the cut).
	const kept: string[] = [];
	let used = 0;
	const room = CURRENT_STATE_CAP - 80;
	for (const l of lines) {
		if (used + l.length + 1 > room) break;
		kept.push(l);
		used += l.length + 1;
	}
	const dropped = lines.length - kept.length;
	return withReqs([...kept, `[… ${dropped} more line(s) not shown: log_slice from ${lastRunSeq} to ${lastRunSeq} has the full output]`]);
}

/** A tool result over the cap keeps its head and tail, with a log_slice pointer to the full text. */
export const capResult = (m: Extract<Message, { kind: "tool" }>, capChars = RECENT_RESULT_CAP_CHARS): Message =>
	m.output.length <= capChars
		? m
		: {
				...m,
				output: `${m.output.slice(0, Math.floor(capChars * 0.7))}\n[... ${m.output.length - Math.floor(capChars * 0.7) - Math.floor(capChars * 0.13)} chars elided at seq ${m.seq}. log_slice from ${m.seq} to ${m.seq} recovers the full result.]\n${m.output.slice(-Math.floor(capChars * 0.13))}`,
			};

/* ------------------------------------------------------------------ */
/* Projection assembly with graduated, purpose-aware budget reduction.  */
/* ------------------------------------------------------------------ */

interface ReductionLevel {
	/** Context is tight (any level past the first): only then do current file reads give up their text. */
	tight: boolean;
	/** Digest head for old results; 0 collapses them to bare pointers. */
	digestHead: number;
	/** Whether purpose-emphasized categories keep their digests at this level. */
	protectEmphasized: boolean;
	/** Recent-window size and per-result cap. */
	keepRecentResults: number;
	recentCapChars: number;
}

const REDUCTION_LEVELS: ReductionLevel[] = [
	{ tight: false, digestHead: DIGEST_HEAD_CHARS, protectEmphasized: true, keepRecentResults: KEEP_RECENT_RESULTS, recentCapChars: RECENT_RESULT_CAP_CHARS },
	{ tight: true, digestHead: 0, protectEmphasized: true, keepRecentResults: KEEP_RECENT_RESULTS, recentCapChars: RECENT_RESULT_CAP_CHARS },
	{ tight: true, digestHead: 0, protectEmphasized: false, keepRecentResults: 3, recentCapChars: 2500 },
	{ tight: true, digestHead: 0, protectEmphasized: false, keepRecentResults: 2, recentCapChars: 1200 },
];

export function buildHarnessContextProjection(state: HarnessState, tools: readonly ToolSpec[], system: string, runId?: string, budget: ProjectionBudget = DEFAULT_PROJECTION_BUDGET, workingFilesBudget?: WorkingFilesBudget, scope?: ContextScope, history: "task" | "recent" = "task"): ProjectedContext {
	const fixedTokens = countTokens(system) + countJsonTokens(tools);
	const messageBudget = Math.max(0, budget.inputTokens - fixedTokens);
	const purpose = inferHarnessPurpose(state);
	const emphasized = new Set(PURPOSE_EMPHASIS[purpose] ?? []);
	const superseded = supersededResultSeqs(state);
	const observedUpdates = observedReadUpdates(state, toolInputsByCallId(state));
	const resolutions = commandResolutions(state);
	// Evidence-consumed decay: calls that closed a step have served their purpose —
	// the closure is the durable fact, and the payload's replay value drops to
	// recovery-pointer regardless of size. Critical retention (failed commands)
	// is exempt: iteration continues past step closure and the error text is
	// still the working material.
	const consumedEvidence = new Set<string>();
	for (const id of state.ledger.order) {
		const task = state.ledger.tasks[id];
		for (const step of task?.steps ?? []) {
			if (step.status === "done") for (const c of step.callIds ?? []) consumedEvidence.add(c);
		}
	}

	const inputs = toolInputsByCallId(state);
	const files = knownFiles(state, inputs);
	const failing = openFailures(state, inputs);
	const lastWrite = lastWriteSeqs(state);
	const workingWhere = workingFilesBudget?.placement === "front" ? "at the start of this conversation" : "below";
	// Working files: pinned current content, computed once per projection —
	// level-independent, so the digested map below can collapse every result a
	// pinned path produced without re-walking the log per reduction level.
	const working = workingFilesBudget ? collectWorkingFiles(state, inputs, workingFilesBudget) : [];
	const pinnedPaths = new Set(working.map((f) => f.path));
	const workingNote = workingFilesNote(working);
	const memoryNote = buildMemoryNote(state, inputs);
	const currentNote = currentStateNote(state, inputs);
	const verificationSeqs = state.messages
		.filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool" && RUN_COMMAND_TOOLS.test(m.name) && typeof asRecord(inputs.get(m.callId))?.command === "string" && isVerificationCommand(asRecord(inputs.get(m.callId))!.command as string))
		.map((m) => m.seq);
	const olderVerification = new Set(verificationSeqs.slice(0, -1));
	const timeline = verificationTimeline(state, inputs);
	const lookedUp = factsNote(state, (factSeq) =>
		timeline.runs.some((r) => r.seq > factSeq && (r.ok || timeline.writes.some((w) => w.seq > factSeq && w.seq < r.seq))), failureFocus(timeline.runs.at(-1)));
	// Signatures of every source file the run holds whole, derived from current text each turn (r24:
	// the facts a call depended on were present only as 300+ lines of whole files).
	const signatures = signatureFacts(collectWorkingFiles(state, inputs, HELD_FILES));
	const facts = lookedUp && signatures ? `${lookedUp}\n\n${signatures}` : (lookedUp ?? signatures);
	// A failed check that predates later edits is history, not the current state of the code.
	const editedAfter = (seq: number): number | undefined => timeline.writes.find((w) => w.seq > seq)?.seq;
	const failedRunSeqs = new Set(timeline.runs.filter((r) => !r.ok).map((r) => r.seq));
	const markStale = (m: Message): Message => {
		// Pointers/markers ("[tool result elided…", "[resolved…") carry no claim to qualify.
		if (m.kind !== "tool" || !failedRunSeqs.has(m.seq) || m.output.startsWith("[")) return m;
		const after = editedAfter(m.seq);
		return after === undefined ? m : { ...m, output: `[ran before your edit at seq ${after} — the Current state section at the end says what is known now]\n${m.output}` };
	};
	const assembleAt = (level: ReductionLevel, keepFrom?: number): Message[] => {
		// Position-graded detail tiers: the answering turn is privileged. The
		// newest result keeps the full cap — the model is acting on it right now —
		// while positions further back decay: the same information is worth less
		// with every turn that doesn't use it. Position 0 is the newest.
		// Only the current turn's results keep their content: the tool results after the last
		// assistant message — what the model is acting on now. Anything older is a minimal line
		// (what ran, its verdict, a recovery pointer). Replaying the 2nd-6th most recent results at
		// decaying caps was still ~20k chars per request on a small run.
		const lastAssistant = state.messages.map((m) => m.kind).lastIndexOf("assistant");
		const currentTurn = new Set(state.messages.slice(lastAssistant + 1).filter((m) => m.kind === "tool").map((m) => m.seq));
		// Working set: files read in the last few model turns. A file the model is still working on
		// keeps every read it made, partial or whole, so it never re-reads what it already holds.
		// Model turns after each message index — notes decay by how many turns have seen them.
		const turnsAfterIdx: number[] = new Array(state.messages.length).fill(0);
		for (let i = state.messages.length - 1, seen = 0; i >= 0; i--) {
			turnsAfterIdx[i] = seen;
			if (state.messages[i]!.kind === "assistant") seen++;
		}
		// Error notes stay until the work they concern is complete: any run task still pending or in progress.
		const workOpen = Object.values(state.ledger.tasks).some((t) => t.origin !== "divergence" && (t.status === "pending" || t.status === "in_progress"));
		// A post-edit build note is the state of one build: the next build replaces it. Only the newest stays whole
		// (r16: ten superseded build failures, 12k chars, each with line numbers of a file edited since, rode every request).
		const latestBuildNote = Math.max(-1, ...state.messages.filter((m) => m.kind === "system" && m.rule === "implementation.build" && m.seq !== undefined).map((m) => m.seq!));
		const planOwed = planFirstOwed(state);
		const onTask = focusOf(state.ledger, state.requirements, state.requirements?.runId);
		const digested = state.messages.flatMap((m, idx): Message[] => {
			if (m.kind === "user" && m.factsFiles) return [currentFacts(m, lastWrite, state, inputs)];
			if (m.kind === "user" && onTask) return [{ ...m, text: requestForTask(m.text, state) }];
			// The plan and what the harness changed in it hold every later task: the board shows what is due.
			if (m.kind === "system" && onTask && m.rule === "plan.checks" && !m.text.includes("Still open")) return [];
			if (m.kind === "assistant" && onTask && m.toolCalls.some((c) => c.name === "task_replace")) return [{ ...m, toolCalls: m.toolCalls.map((c) => (c.name === "task_replace" ? { ...c, input: gone(undefined) } : c)) }];
			if (m.kind === "system" && m.check && !m.check.ok && m.seq !== undefined) {
				// What a check the harness ran printed is kept like the model's own runs, until the check runs again
				// (nemotron adv-focus-r36: `mvn test` was one line from the second turn on, for 6 of 18 turns, with nothing newer).
				if (!failing.has(m.seq)) return [{ ...m, text: noteMarker(m) }];
				const text = cleanCommandOutput(m.check.command, m.text, files);
				if (level.tight) return [{ ...m, text: text.length > level.recentCapChars ? `${text.split("\n")[0]}\n${renderFailureDigest(text) || limitOutput(text, level.recentCapChars)}` : text }];
				const after = editedAfter(m.seq);
				return [{ ...m, text: `${after === undefined ? "" : `[ran before your edit at seq ${after}]\n`}${limitOutput(text)}` }];
			}
			if (m.kind === "system" && m.seq !== undefined) {
				// Facts live in the Facts block. Errors (output of a failing check) stay in full until the work is complete:
				// dropping them makes the model re-derive the failure and re-run the check. Steer notes are shown in full
				// for NOTE_KEEP_TURNS, then a marker.
				const kind = noteKind(m.rule);
				// Long, and its example is code: it stays where it came up, whole, so the cached start keeps it.
				if (GUIDES.has(m.rule ?? "")) return [m];
				if (kind === "fact") return [];
				if (m.rule === "implementation.test-conflict" && [...state.verdicts, ...timeline.runs.filter((v) => !v.masked)].some((v) => v.seq > m.seq! && v.ok && runsTests(v.command))) return [];
				if (m.rule === "implementation.build" && (m.seq < latestBuildNote || (state.harnessBuilds ?? []).some((b) => b.seq > m.seq!))) return [{ ...m, text: earlierBuildMarker(m.text, m.seq) }];
				if (kind === "error" && workOpen) return [m];
				// What a plan must hold stays whole while the plan is owed: a plan that went back is corrected from it.
				if (m.rule === "plan.returned" && planOwed) return [{ ...m, text: m.text.replace(/\nSend the whole plan again[^\n]*$/, "") }];
				if (m.rule === "plan.first" && planOwed) return [m];
				return [turnsAfterIdx[idx]! >= NOTE_KEEP_TURNS ? { ...m, text: noteMarker(m) } : m];
			}
			return [markStale(digestOne(m))];
		});
		function digestOne(m: Message): Message {
			if (m.kind !== "tool") return m;
			const command = RUN_COMMAND_TOOLS.test(m.name) ? asRecord(inputs.get(m.callId))?.command : undefined;
			if (typeof command === "string") m = { ...m, output: cleanCommandOutput(command, m.output, files) };
			// A read stays as the model received it until its file changes or context is tight: it is the text
			// the model reasons and edits from, and a pointer in its place sent solar back to re-read (v18: 97
			// reads of one file). Appended once and never rewritten, it also stays in the cached prefix.
			if (!level.tight && currentFileContent(m, inputs.get(m.callId), lastWrite)) return m;
			// Pinned paths: the Working-files section carries the current content,
			// so every result that produced or re-read it (full or range, any age,
			// most recent included) is redundant — a pointer, not a replay.
			if (pinnedPaths.size && m.ok) {
				if (m.output.startsWith(WORKING_COPY_PREFIX) && currentTurn.has(m.seq)) return m;
				const pin = pathsOfInput(inputs.get(m.callId)).map(normPath).find((p) => pinnedPaths.has(p));
				if (pin && (READ_TOOLS.test(m.name) || (m.name === "file_editor" && !isWriteToolCall(m.name, inputs.get(m.callId))) || m.output.includes("Current content of "))) {
					// Say what is true: whether this copy is still the file's text, and where the current copy sits
					// (v18: 135 pointers said "current… below" for copies the file had since changed, about a block
					// placed 117k characters above them).
					const current = currentFileContent(m, inputs.get(m.callId), lastWrite);
					return { ...m, output: current
						? `[content of ${pin} is unchanged; the full current text is in Working files ${workingWhere}]`
						: `[earlier copy of ${pin} — the file changed after this; its current text is further down]` };
				}
			}
			// A resolved or diagnostically stale failure collapses the moment the
			// verdict lands — even inside the recent window, its error log is dead.
			// An old copy of a file goes whatever its age: the model copies its next edit from the text it finds.
			if (keepFrom !== undefined && !currentTurn.has(m.seq) && changedEcho(m, inputs.get(m.callId), lastWrite)) return { ...m, output: supersededPointerFor(m, m.seq) };
			const whole = keepFrom !== undefined && ((m.seq >= keepFrom && m.output.length <= KEPT_CAP_CHARS) || (failing.has(m.seq) && !level.tight && m.output.length <= OUTPUT_LIMIT));
			const resolution = whole ? undefined : resolutions.get(m.seq);
			if (resolution) return { ...m, output: resolution };
			const update = observedUpdates.get(m.seq);
			if (update !== undefined) {
				if (update.startsWith("[stale read:")) return { ...m, output: update };
				// The current text replaces the stale copy and then ages like any read. The old envelope
				// summarized the stale text, so it goes.
				const { envelope: _stale, ...rest } = m;
				m = { ...rest, output: update };
			} else if (superseded.has(m.seq)) return { ...m, output: supersededPointerFor(m, m.seq) };
			const pos = currentTurn.has(m.seq) ? 0 : undefined;
			// Plan-admin results are management noise, not work: the authoritative
			// board renders fresh every turn as a trailing system component, so the
			// output that produced it is redundant the moment the turn passes — and
			// replaying big board echoes blurs the line between plan management and
			// the work itself, which small models demonstrably conflate. Only the
			// answering turn keeps the confirmation; everything older collapses to a
			// labeled mention that says what it was. read_plan is exempt: the plan
			// document's content is NOT in the board rendering — it's real work content.
			// A refused board call is not bookkeeping: its text is the reason the plan did not land, and the next plan
			// must answer it. The latest refusal of each board tool stays whole until a later call of that tool lands
			// (nemotron adv-v9-r1: four refused plans all read "plan management", and the board only said "no plan yet").
			if (BOARD_ADMIN_TOOLS.test(m.name) && !m.ok && pos !== 0) {
				const later = state.messages.some((x) => x.kind === "tool" && x.name === m.name && x.seq > m.seq);
				return later ? { ...m, output: `[${m.name} at seq ${m.seq} was refused; a later ${m.name} call followed — its result is below.]` } : m;
			}
			if (BOARD_ADMIN_TOOLS.test(m.name) && pos !== 0) {
				return { ...m, output: `[plan admin: ${m.name} at seq ${m.seq} — the authoritative current board is in the Task board section below. This was plan management, not work output.]` };
			}
			if (pos !== undefined) return firstExposure(m, level);
			// The current task's results stay as the model saw them.
			if (whole) return m;
			const retention0 = m.envelope?.retentionClass;
			if (consumedEvidence.has((m as { callId?: string }).callId ?? "") && retention0 !== "critical" && m.output.length > KEEP_WHOLE_CHARS) {
				const answer = answerOf(m);
				return { ...m, output: answer ? `[evidence consumed: ${answer} — this result closed its step; full output ${m.output.length} chars at seq ${m.seq}. Recover it with log_slice from ${m.seq} to ${m.seq} or recall_context.]` : pointerFor(m, m.seq) };
			}
			const len = m.output.length;
			if (len <= KEEP_WHOLE_CHARS) return m;
			// Older results collapse to a minimal line at every level: what ran and its verdict,
			// with a recovery pointer. Only the newest results carry their output; anything older
			// is recovered on demand (log_slice / recall_context). Replaying a digest of each older
			// result inflated every later request (solar: ~1k chars per old result, 30k by turn 18).
			// Failed results keep their error digest, since the error text is what the next fix needs.
			// Build memory carries every distinct verification error, so only the newest failed
			// verification keeps its error digest here; older ones are pointers.
			const keepErrorDigest = m.envelope?.retentionClass === "critical" && !m.ok && !RECOVERY_TOOLS.test(m.name) && !(olderVerification.has(m.seq));
			if (!keepErrorDigest) {
				const answer = m.ok && RUN_COMMAND_TOOLS.test(m.name) ? answerOf(m) : undefined;
				if (answer) return { ...m, output: `${answer}\n[command output compressed — verdict above is authoritative; full log recoverable with log_slice from ${m.seq} to ${m.seq}.]` };
				return { ...m, output: pointerFor(m, m.seq) };
			}
			const protect = level.protectEmphasized && emphasized.has(categorizeTool(m.name));
			// Retention-aware compression: the envelope's own criticality classification
			// steers the ladder. Critical results — failed commands, test failures —
			// keep their digest one level longer because the error text is the
			// highest-value replay content in the system (compile-test iteration
			// depends on it). Compactable results collapse to pointers one level
			// earlier: their content was never the point.
			const retention = m.envelope?.retentionClass;
			const effectiveHead = retention === "critical" && level.digestHead === 0 && protect !== true ? DIGEST_HEAD_CHARS : level.digestHead;
			// Compactable/ephemeral collapse regardless of purpose emphasis: the
			// envelope's own classification — this content was never the point —
			// is a stronger signal than the run-purpose heuristic.
			if (retention === "compactable" || retention === "ephemeral") return { ...m, output: pointerFor(m, m.seq) };
			if (level.digestHead === 0 && !protect && retention !== "critical") return { ...m, output: pointerFor(m, m.seq) };
			if (effectiveHead === 0 && !protect) return { ...m, output: pointerFor(m, m.seq) };
			// Verdict compression: a successful command's log is never needed again —
			// the answer tier carries the outcome, no head-slice noise.
			if (m.ok && RUN_COMMAND_TOOLS.test(m.name)) {
				const answer = answerOf(m);
				if (answer) return { ...m, output: `${answer}\n[command output compressed — verdict above is authoritative; full log recoverable with log_slice from ${m.seq} to ${m.seq}.]` };
			}
			return { ...m, output: digestFor(m, m.seq, effectiveHead) };
		}
		const cleaned = cleanedWriteCalls(digested, state.fileChanges);
		const compacted = compactHistory(elideSupersededWrites(dropFailedEdits(cleaned.messages), replacedWrites(state.messages, lastWrite)), keepFrom);
		// Messages covered by a recap are replaced by it; the recap boundary sits on a chunk edge, so the prefix stays stable.
		// User inputs of the active task are never compacted away (retention matrix: canonical user
		// requirements always retained) — anything a task-closeout recap covered belongs to a finished
		// task and stays compacted, but a pressure recap must not swallow the active objective or
		// steering constraints. They are re-injected verbatim right after the recap.
		let messages: Message[];
		if (state.recap) {
			const retained = compacted
				.slice(0, state.recap.covers)
				.filter((m, i) => m.kind === "user" && i >= state.closeoutCovers);
			messages = [
				{ kind: "system", text: `Recap of earlier work in this session:\n${state.recap.text}` },
				...retained,
				...compacted.slice(state.recap.covers),
			];
		} else {
			messages = compacted;
		}
		// Task scope: the active task's own turns behind a handoff of facts (no run history).
		if (scope) messages = scopeToTask(messages, state, inputs, scope, runId);
		messages = withTestFiles(messages, state, lastWrite);
		const sentCalls = new Map(cleaned.messages.flatMap((m) => (m.kind === "assistant" ? m.toolCalls.map((c) => [c.callId, c.input] as const) : [])));
		messages = wholeCallsOnly(messages, (id) => (goneLine(sentCalls.get(id)) === undefined ? sentCalls.get(id) : undefined), (m) => m.ok && !!currentFileContent(m, inputs.get(m.callId), lastWrite));
		// One copy per file: a file whose whole, current text the request already shows (a read or an edit's echo kept as
		// returned) is not repeated in Working files. Measured nemotron adv-v10-plan-r4: from turn 2 every read file was
		// in the request twice, and requests grew 17k → 114k chars in six turns. Under pressure those reads become
		// pointers, so the files return to the block.
		const shownWhole = new Set<string>();
		const shownAt = new Map<string, string>();
		const resultOf = new Map(state.messages.filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool").map((m) => [m.callId, m] as const));
		for (const m of messages) {
			// A write_file call carries the file's whole text in its own arguments: while nothing changed the file
			// since, that call is the copy (nemotron adv-v10-plan-r5: a 371-line write sat in the request as the call
			// and again in Working files, 44k → 77k chars).
			if (m.kind === "assistant") {
				for (const c of m.toolCalls ?? []) {
					const input = asRecord(c.input);
					if (c.name !== "write_file" || typeof input?.content !== "string" || typeof input.path !== "string") continue;
					const done = resultOf.get(c.callId);
					if (!done?.ok || !(cleaned.ids.has(c.callId) || writeCallIsCopy(input.content, done.output))) continue;
					const p = normPath(input.path);
					// The read-back that made this call's text the file's own is logged just after the call: it is not a later change
					// (nemotron adv-focus-r31 T5: the call, a read and Working files each held the same 317 lines).
					const landed = Math.max(done.seq, ...(cleaned.ids.has(c.callId) ? (state.fileChanges ?? []).filter((x) => x.callId === c.callId).map((x) => x.seq) : []));
					if ((lastWrite.get(p) ?? -1) <= landed && (lastWrite.get(ANY_FILE) ?? -1) <= landed) {
						shownWhole.add(p);
						shownAt.set(p, `in your write_file call for it (seq ${done.seq})`);
					}
				}
				continue;
			}
			if (m.kind !== "tool" || !currentFileContent(m, inputs.get(m.callId), lastWrite)) continue;
			for (const p of fullFileBlocks(m.output).keys()) {
				shownWhole.add(normPath(p));
				shownAt.set(normPath(p), `in the ${m.name} result at seq ${m.seq}`);
			}
		}
		const shown = (p: string) => [...shownWhole].some((q) => q === p || q.endsWith(`/${p}`) || p.endsWith(`/${q}`));
		const levelWorkingNote = workingNote && working.some((f) => shown(f.path)) ? workingFilesNote(working.filter((f) => !shown(f.path))) : workingNote;
		// A pointer must lead to a copy this request holds (r7: "its current text is in Working files at the start of
		// this conversation" while the block was left out, because the write_file call already showed the file).
		const leftOut = working.filter((f) => shown(f.path)).map((f) => f.path);
		if (leftOut.length) {
			const where = (p: string): string | undefined => shownAt.get(p) ?? [...shownAt.entries()].find(([q]) => q.endsWith(`/${p}`) || p.endsWith(`/${q}`))?.[1];
			messages = messages.map((m) => {
				if (m.kind !== "tool") return m;
				const hit = /^\[(content of) (\S+) (is unchanged; the full current text is) in Working files [^\]]*\]$/.exec(m.output);
				const at = hit && leftOut.includes(hit[2]!) ? where(hit[2]!) : undefined;
				return at ? { ...m, output: `[${hit![1]} ${hit![2]} ${hit![3]} ${at}]` } : m;
			});
		}
		// The block goes with the trailing state (below). In front of the history, every edit of a pinned file, and the block's
		// coming and going, changed the text the whole history is cached behind (adv-focus-r31 T9, T10).
		if (levelWorkingNote && workingFilesBudget?.placement === "front") {
			const firstTurn = messages.findIndex((m) => m.kind === "assistant" || m.kind === "tool");
			const at = firstTurn === -1 ? messages.length : firstTurn;
			messages = [...messages.slice(0, at), { kind: "system", text: levelWorkingNote }, ...messages.slice(at)];
		}
		// Structured execution state, then the board — trailing system components in canonical order.
		// Trailing state, rebuilt every turn after the cached prefix: what is true now.
		const note = executionStateNote(state);
		if (note) messages.push({ kind: "system", text: note });
		if (memoryNote) messages.push({ kind: "system", text: memoryNote });
		if (facts) messages.push({ kind: "system", text: facts });
		if (levelWorkingNote && workingFilesBudget?.placement !== "front") messages.push({ kind: "system", text: levelWorkingNote });
		const board = taskBoard(state, runId);
		if (board) messages.push({ kind: "system", text: board });
		const pin = pinnedRefusedPlan(state.messages, inputs);
		if (pin) messages.push({ kind: "system", text: pin });
		// Last: the most recent thing the model reads is what is true now about its latest change.
		if (currentNote) messages.push({ kind: "system", text: currentNote });
		// Task scope closes the request with one explicit instruction for the next call.
		// It is also the only one: the notes and refusals above it keep their facts (context/ingest/oneVoice.ts).
		const voiced = oneVoice(messages, scope ? nextStepLine(state, inputs, runId) : nextMoveLine(state, inputs, runId));
		return voiced.next ? [...voiced.messages, { kind: "system", text: voiced.next }] : voiced.messages;
	};

	let reductionLevel = 0;
	// Everything since the last finished task stays whole. When the request is nearly full the boundary moves on, and when
	// that is not enough the history takes the form it has without a boundary.
	let keepFrom = history === "task" && !scope ? historyBoundary(state) : undefined;
	let messages = assembleAt(REDUCTION_LEVELS[0]!, keepFrom);
	let messageTokens = countMessagesTokens(messages);
	if (keepFrom !== undefined) {
		const full = budget.inputTokens * PRESSURE_SHARE;
		for (const next of [...laterBoundaries(state, keepFrom), undefined]) {
			if (fixedTokens + messageTokens < full) break;
			keepFrom = next;
			messages = assembleAt(REDUCTION_LEVELS[0]!, keepFrom);
			messageTokens = countMessagesTokens(messages);
		}
	}
	// Pressure decisions measure the level-0 cost — before graduated reduction.
	// Otherwise the lossy hard collapse would mask utilization and preempt the
	// higher-quality recap compaction the pressure trigger exists to fire.
	const unreducedInputTokens = fixedTokens + messageTokens;
	while (messageTokens > messageBudget && reductionLevel < REDUCTION_LEVELS.length - 1) {
		reductionLevel++;
		messages = assembleAt(REDUCTION_LEVELS[reductionLevel]!);
		messageTokens = countMessagesTokens(messages);
	}
	const estimatedInputTokens = fixedTokens + messageTokens;
	return {
		system,
		tools: [...tools],
		messages,
		prefixHash: prefixHash(system, tools),
		estimatedInputTokens,
		unreducedInputTokens,
		overBudget: estimatedInputTokens > budget.inputTokens,
		reductionLevel,
		purpose,
	};
}

/* ------------------------------------------------------------------ */
/* Task-scoped context (contextScope "task"): one task at a time.      */
/* ------------------------------------------------------------------ */

/** Task-scoped context: the model sees the active task's own turns, not the run's whole history.
 *  Everything before the task starts is replaced by a handoff of facts (finished tasks, files
 *  changed and read, the last build verdict); turns older than `recentTurns` inside the task
 *  become one ledger line each; a single "Next step" line closes the request. Measured motive
 *  (solar csv-r4): by turn 101 the request was 296 items, two-thirds old calls, outputs and
 *  narration, and the part saying what to do now was ~5%. */
export interface ContextScope {
	mode: "task";
	/** Model turns inside the active task kept as-is; older ones become ledger lines. */
	recentTurns?: number;
}
export const SCOPE_RECENT_TURNS = 4;

/** Investigation sketches (`inv*`) are never a scope boundary. This is the rule scope shipped with; the
 *  write-step and pending-task boundary changes were reverted after adv-solar-v3 read and ran tests for 37+ turns. */
const investigationSketch = (t: HarnessState["ledger"]["tasks"][string]): boolean => /^inv\d/.test(t.id);

/** The active task the scope is cut at, or undefined (no work task in progress — an investigation
 *  sketch and between-task moments keep the full projection). */
export function activeScopeTask(state: HarnessState, runId?: string): { id: string; since: number } | undefined {
	const ids = runId ? tasksOfRun(state.ledger, runId) : state.ledger.order;
	let best: { id: string; since: number } | undefined;
	for (const id of ids) {
		const t = state.ledger.tasks[id];
		if (!t || t.status !== "in_progress" || t.origin === "divergence" || investigationSketch(t)) continue;
		const since = t.startedSeq ?? t.createdSeq;
		if (since === undefined) continue;
		if (!best || since < best.since) best = { id, since };
	}
	return best;
}

const targetOf = (name: string, input: unknown): string => {
	const r = asRecord(input);
	if (typeof r?.command === "string") return `\`${r.command.replace(/^cd \S+ && /, "").slice(0, 80)}\``;
	const p = pathsOfInput(input)[0];
	return p ? normPath(p) : "";
};

/** The facts that carry across a task boundary — no history, no narration. */
export function taskHandoff(state: HarnessState, inputs: Map<string, unknown>, active: { id: string; since: number }, runId?: string): string {
	const ids = runId ? tasksOfRun(state.ledger, runId) : state.ledger.order;
	const task = state.ledger.tasks[active.id]!;
	const acc = task.acceptance.kind === "command" ? `\`${task.acceptance.command}\`` : "none";
	const done = ids
		.map((id) => state.ledger.tasks[id])
		.filter((t) => t && t.status === "done" && t.origin !== "divergence" && !investigationSketch(t))
		.map((t) => `- ${t!.title}`);
	const timeline = verificationTimeline(state, inputs);
	const changed = [...new Set(timeline.writes.filter((w) => w.seq < active.since).map((w) => normPath(w.path)))];
	const read = new Set<string>();
	for (const m of state.messages) {
		if (m.kind !== "tool" || m.seq >= active.since || !m.ok || !READ_TOOLS.test(m.name)) continue;
		for (const p of pathsOfInput(inputs.get(m.callId))) read.add(normPath(p));
	}
	for (const p of changed) read.delete(p);
	const lastRun = timeline.runs.filter((r) => r.seq < active.since).at(-1);
	const verdict = lastRun
		? `\`${lastRun.command.replace(/^cd \S+ && /, "")}\` ${lastRun.ok ? "PASSED" : `FAILED — ${(failureDigest(lastRun.output, 1).lines[0]?.trim() ?? renderFailureDigest(lastRun.output).split("\n")[0] ?? "").slice(0, 200)}`}`
		: "none yet";
	return [
		`Task handoff — you are working on ONE task now: "${task.title}" (acceptance: ${acc}).`,
		"The history before this task is not shown. What carries over:",
		done.length ? `Finished earlier:\n${done.join("\n")}` : "Finished earlier: nothing yet.",
		changed.length ? `Files this run changed (current content is in the Working files section, or read_file it): ${changed.join(", ")}` : "Files this run changed: none yet.",
		read.size ? `Files read earlier (read again only what this task needs): ${[...read].slice(0, 12).join(", ")}` : "",
		`Last build/test before this task: ${verdict}`,
		"Any earlier output is recoverable with log_slice by its seq.",
	]
		.filter(Boolean)
		.join("\n");
}

/** Cuts the projected history at the active task: handoff first, then the task's own turns —
 *  turns older than `recentTurns` collapse to one ledger line each. Calls and their results are
 *  dropped or kept together, so the wire pairing stays intact. */
export function scopeToTask(messages: readonly Message[], state: HarnessState, inputs: Map<string, unknown>, scope: ContextScope, runId?: string): Message[] {
	const active = activeScopeTask(state, runId);
	if (!active) return [...messages];
	const recentTurns = scope.recentTurns ?? SCOPE_RECENT_TURNS;
	const kept: Message[] = [];
	const userBefore: Message[] = [];
	for (const m of messages) {
		const seq = (m as { seq?: number }).seq;
		if (seq === undefined) continue; // the recap: the handoff replaces it
		if (seq < active.since) {
			if (m.kind === "user") userBefore.push(m);
			continue;
		}
		kept.push(m);
	}
	// Group the task's messages into turns: an assistant message and the results that answer it.
	const turns: Message[][] = [];
	const loose: Array<{ at: number; m: Message }> = [];
	for (const m of kept) {
		if (m.kind === "assistant") turns.push([m]);
		else if (m.kind === "tool" && turns.length) turns.at(-1)!.push(m);
		else if (m.kind === "system" && turns.length) turns.at(-1)!.push(m);
		// A result whose call was issued before the boundary has no call left on the wire: drop it, or the
		// request carries an unpaired result (adv-solar-v1 replay: the get_type_api result at seq 107).
		else if (m.kind === "tool") continue;
		else loose.push({ at: turns.length, m });
	}
	const oldCount = Math.max(0, turns.length - recentTurns);
	const original = new Map(state.messages.filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool").map((m) => [m.callId, m]));
	// The current step's start: the latest step closure in this task. Turns before it served steps
	// that are finished — they collapse to one summary line; turns since it get a ledger line each.
	const task = state.ledger.tasks[active.id]!;
	const stepSince = Math.max(active.since, ...task.steps.map((st) => (st as { closedSeq?: number }).closedSeq ?? 0));
	const outcomeOf = (callId: string): string => {
		const r = original.get(callId);
		if (!r) return "no result";
		if (r.ok) return "ok";
		const refused = /^Refused by ([\w.-]+)/.exec(r.output) ?? /^(Blocked): this call repeats/.exec(r.output);
		if (refused) return `refused (${refused[1]})`;
		return `FAILED: ${(failureDigest(r.output, 1).lines[0]?.trim() || renderFailureDigest(r.output).split("\n")[0] || r.output.split("\n").find((l) => l.trim()) || "").slice(0, 140)}`;
	};
	const oldTurns = turns.slice(0, oldCount);
	const priorStep = oldTurns.filter((t) => (t[0] as Message & { seq: number }).seq < stepSince);
	const inStep = oldTurns.filter((t) => (t[0] as Message & { seq: number }).seq >= stepSince);
	// What a span of collapsed turns did, as counts: the "already tried" record that stands in for them.
	const tally = (span: Message[][]): string => {
		const edits = new Map<string, number>();
		let passed = 0;
		let failed = 0;
		let refused = 0;
		let shell = 0;
		for (const t of span) {
			for (const c of (t[0] as Extract<Message, { kind: "assistant" }>).toolCalls) {
				const input = inputs.get(c.callId) ?? c.input;
				const result = original.get(c.callId);
				if (result && /^(Refused by|Blocked:)/.test(result.output)) {
					refused++;
					continue;
				}
				if (isWriteToolCall(c.name, input)) for (const p of pathsOfInput(input)) edits.set(normPath(p), (edits.get(normPath(p)) ?? 0) + 1);
				const cmd = asRecord(input)?.command;
				if (typeof cmd === "string" && isVerificationCommand(cmd)) {
					if (result?.ok) passed++;
					else failed++;
				} else if (typeof cmd === "string") shell++;
			}
		}
		return `edits: ${[...edits].map(([p, n]) => `${p} ×${n}`).join(", ") || "none"}; builds/tests: ${passed} passed, ${failed} failed (distinct errors are in Build memory)${shell ? `; other shell commands: ${shell}` : ""}${refused ? `; refused calls: ${refused}` : ""}`;
	};
	const summary: string[] = [];
	if (priorStep.length) {
		const doneSteps = task.steps.filter((st) => st.status === "done").map((st) => st.text.slice(0, 90));
		summary.push(`Steps already finished in this task: ${doneSteps.length ? doneSteps.map((t) => `"${t}"`).join("; ") : "none"}.`);
		summary.push(`Before the current step: ${priorStep.length} turns — ${tally(priorStep)}.`);
	}
	const LEDGER_CAP = 12;
	const lines = inStep.map((turn) => {
		const a = turn[0] as Extract<Message, { kind: "assistant" }>;
		const calls = a.toolCalls.map((c) => `${c.name} ${targetOf(c.name, inputs.get(c.callId) ?? c.input)} → ${outcomeOf(c.callId)}`);
		const intent = intentLine(a.text);
		return `- seq ${a.seq}: ${intent ? `${intent} ` : ""}${calls.length ? calls.join("; ") : "(text only)"}`;
	});
	if (lines.length > LEDGER_CAP) summary.push(`Earlier in this step: ${lines.length - LEDGER_CAP} turns — ${tally(inStep.slice(0, lines.length - LEDGER_CAP))}. Their detail is recoverable with log_slice.`);
	const ledgerLines = [...summary, ...lines.slice(-LEDGER_CAP)];
	const out: Message[] = [...userBefore, { kind: "system", text: taskHandoff(state, inputs, active, runId) }];
	for (const l of loose.filter((x) => x.at === 0)) out.push(l.m);
	if (ledgerLines.length) out.push({ kind: "system", text: `Earlier in this task (oldest first; full detail via log_slice):\n${ledgerLines.join("\n")}` });
	turns.forEach((turn, i) => {
		if (i >= oldCount) out.push(...turn);
		for (const l of loose.filter((x) => x.at === i + 1)) out.push(l.m);
	});
	return out;
}

/** One explicit instruction for the next call, derived from facts: an unbuilt change → build it;
 *  a failed build → fix its first error; open steps → the first one; else finish. */
/** The one next move, last in every request: what the evidence says to do now. Every request answers "what now?"
 *  (nemotron adv-v10-plan-r7 T2: with the plan accepted and nothing saying what came next, the model re-read five
 *  files the facts already held). Order: a plan owed, a failed build, an unbuilt change, a requirement shown not met,
 *  the next open step, a requirement with no check, then finishing. State-derived, about 30-80 tokens. */
/** The method `name` as the run's newest refused edit declared it, completed with the `}` it lacked: the model already
 *  wrote the fix (nemotron adv-v10-plan-r22 T6/T7 declared `isValidFileSize`; both edits were refused for a brace, and
 *  T10–T15 were told only "declare it"). undefined when no refused edit declares it. */
export function ownRefusedDeclaration(state: HarnessState, inputs: Map<string, unknown>, name: string): { seq: number; text: string } | undefined {
	if (!/^[A-Za-z_$][\w$]*$/.test(name)) return undefined;
	const decl = new RegExp(`[\\w>\\]]\\s+${name}\\s*\\([^;{}]*\\)\\s*(?:throws\\s+[\\w.,\\s]+)?\\{`);
	for (let i = state.messages.length - 1; i >= 0; i--) {
		const m = state.messages[i]!;
		if (m.kind !== "tool" || m.ok || !/^(?:edit_file|file_editor|str_replace_editor|replace_lines|search_replace)$/.test(m.name)) continue;
		const input = inputs.get(m.callId) as Record<string, unknown> | undefined;
		const texts = [input?.new_text, input?.new_str, ...(Array.isArray(input?.edits) ? (input!.edits as Array<Record<string, unknown>>).map((e) => e?.new_text ?? e?.new_str) : [])].filter((t): t is string => typeof t === "string");
		for (const t of texts) {
			const hit = decl.exec(t);
			if (!hit) continue;
			const lines = t.slice(t.lastIndexOf("\n", hit.index) + 1).split("\n");
			const indent = (l: string) => l.length - l.trimStart().length;
			// The method's lines: up to the next member declaration at its own indentation or less. A new_text that starts
			// mid-line (old_text began after the indentation) carries no indentation of its own there, so any member ends it.
			const base = t.lastIndexOf("\n", hit.index) < 0 && indent(lines[0]!) === 0 ? Infinity : indent(lines[0]!);
			let end = lines.length;
			for (let j = 1; j < lines.length; j++) {
				const l = lines[j]!;
				if (indent(l) <= base && /^\s*(?:public|private|protected|static|final|abstract|synchronized|@\w|(?:class|record|interface|enum)\b)/.test(l)) { end = j; break; }
			}
			// The method ends where its own braces close: a new_text that goes on to close the class (`…}\n\n}`, r24
			// T11–T14) still holds the whole method.
			for (let j = 0; j < end; j++) {
				if (bracketBalance(lines.slice(0, j + 1).join("\n")).brace <= 0 && /\{/.test(lines.slice(0, j + 1).join("\n"))) { end = j + 1; break; }
			}
			let body = lines.slice(0, end).join("\n").trimEnd();
			const b = bracketBalance(body);
			if (b.brace < 0 || b.paren !== 0 || b.square !== 0 || b.openStrings !== 0) continue;
			// A new_text that held only the header (r27 seq 132): completing it would be an empty method, not the fix.
			if (/\{\s*$/.test(body) && bracketBalance(body).brace === 1 || /\{\s*\}\s*$/.test(body) && !/\bvoid\b/.test(body.split("(")[0]!)) continue;
			body += " }".repeat(b.brace);
			return { seq: m.seq, text: body.trim() };
		}
	}
	return undefined;
}

/** An undeclared variable named like one of the request's options (`formatCsv` for `--format=csv`): the code that
 *  uses it is that option's behavior, so the fix is to declare it from the arguments, never to remove the use (r25 T9
 *  turned `if (formatCsv)` into `if (false)`, and --format=csv never worked). */
function withOptionVariable(state: HarnessState, symbol: string | undefined, fix: string): string {
	const name = /^variable\s+(\w+)\s*$/.exec(symbol ?? "")?.[1];
	if (!name) return fix;
	const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[\s_]+/).filter(Boolean);
	const flags = [...new Set((state.requirements?.items ?? []).flatMap((r) => [...r.text.matchAll(/(?<![\w-])--([a-z][\w-]*)(?:=([\w<>-]+))?/gi)].map((m) => ({ flag: `--${m[1]}${m[2] ? `=${m[2]}` : ""}`, words: [m[1]!.toLowerCase(), ...(m[2] ? [m[2].toLowerCase()] : [])] }))))];
	const flag = flags.find((f) => words.length && words.every((w) => f.words.some((x) => x === w || x.startsWith(w) || w.startsWith(x))));
	if (!flag) return fix;
	return `${fix} \`${name}\` reads like the request's \`${flag.flag}\` option: declare it where main reads its arguments (set from whether \`${flag.flag}\` was passed) and keep the code that uses it — that code is the option's behavior.`;
}

/** A missing method's fix with the model's own refused declaration of it, completed, and where it goes. */
function withOwnDeclaration(state: HarnessState, inputs: Map<string, unknown>, symbol: string | undefined, fix: string): string {
	const name = /^method\s+(\w+)/.exec(symbol ?? "")?.[1];
	if (!name || !/declares no method/.test(fix)) return fix;
	const own = ownRefusedDeclaration(state, inputs, name);
	if (!own) return fix;
	const close = /closing `}` at line (\d+)/.exec(fix)?.[1];
	return `This file declares no method \`${name}\`; the line that calls it is fine. Your edit at seq ${own.seq} wrote the method but was not applied. If the program needs it, add it ${close ? `before the class's closing \`}\` at line ${close} (replace_lines ${close}-${close} with the method followed by \`}\`)` : "inside the class, after another method"}:\n${own.text}`;
}

/** For an edit refused because it changes nothing: the fix of the latest failing build's error on the lines it
 *  targeted (or in its file), stated as the change to make instead (nemotron adv-v10-plan-r22 T11–T14: line 55 sent
 *  back unchanged three times, each answered "Change the lines, or move on"). */
export function noOpEditFix(state: HarnessState, inputs: Map<string, unknown>, path: string, from?: number, to?: number, texts: readonly string[] = [], runId?: string): string | undefined {
	const last = verificationTimeline(state, inputs).runs.filter((r) => !r.masked).at(-1);
	if (!last) return undefined;
	// The build passed: a fix for an old failure is stale (nemotron adv-v10-plan-r27 T13: "Line 195 as it is fails the build"
	// four builds after it last failed). The refusal names what the run needs instead: the same Next line the model
	// reads in its request, which names the failing check and its output (nemotron adv-r36 full-c: five refused re-sends
	// of lines 21-44 answered only "Change the lines, or move on" while the failing check was --badopt).
	if (last.ok) {
		const next = nextMoveLine(state, inputs, runId);
		return next ? `The build passed, so these lines are not what fails. ${next}` : undefined;
	}
	const base = path.split("/").pop();
	const hints = (state.compileHints?.[last.seq] ?? []).filter((h) => h.path.split("/").pop() === base);
	// The hint for a line the unchanged edit carries (edit_file), else for the lines it targets (replace_lines).
	const carried = texts.length ? hints.find((x) => x.source && texts.some((t) => t.includes(x.source!.trim()))) : undefined;
	const h = carried ?? (from !== undefined ? hints.find((x) => x.line >= from && x.line <= (to ?? from)) : undefined) ?? hints[0];
	if (!h) return undefined;
	const method = /declares no method `(\w+)`/.exec(h.fix)?.[1];
	const fix = withOwnDeclaration(state, inputs, method ? `method ${method}` : undefined, h.fix);
	return `Line ${h.line} as it is fails the build (${h.error}), and sending it again cannot change that. ${fix}`;
}

/** A failed edit while the build fails keeps the build's fixes in view: the edit was an attempt at them (nemotron
 *  adv-v10-plan-r22 T8: after the refused method edit, Next showed only the region, and the missing method's fix
 *  never came back). */
function editThenBuild(edit: string | undefined, build: string | undefined): string | undefined {
	if (!edit || !build) return edit ?? build;
	return `${edit}\nThe build still fails: ${build.replace(/^Next: /, "")}`;
}

/** The model's latest edit left a file broken that read or built before it: Next says what is wrong, and that the edit can
 *  be corrected or taken back. The choice is the model's; the harness puts nothing back. */
function brokenByEdit(state: HarnessState, inputs: Map<string, unknown>, move: string | undefined): string | undefined {
	const last = [...state.messages].reverse().find((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool" && m.ok && isWriteToolCall(m.name, inputs.get(m.callId)));
	const path = last && pathsOfInput(inputs.get(last.callId))[0];
	if (!last || !path || last.name === "undo_edit" || RUN_COMMAND_TOOLS.test(last.name)) return move;
	const comment = last.output.split("\n").find((l) => l.includes(LEFT_BROKEN));
	const runs = verificationTimeline(state, inputs).runs.filter((r) => !r.masked);
	const after = runs.filter((r) => r.seq > last.seq).at(-1);
	if (after?.ok) return move;
	const wasGreen = !!after && runs.filter((r) => r.seq < last.seq).at(-1)?.ok === true;
	if (!comment && !(wasGreen && move)) return move;
	const name = path.split("/").pop()!;
	// Every error is in a file that still uses what the edit changed on purpose: those lines are the work, and taking the edit
	// back would only bring the old form again (nemotron tiers-r9-java-billing-1 T19, T32, T37).
	const behind = new Set((state.requirements?.callers ?? []).flatMap((c) => c.calls.map((p) => normPath(p.path))));
	const broken = after ? buildErrors(after.output) : [];
	if (!comment && broken.length && broken.every((e) => behind.has(normPath(e.path)) || [...behind].some((b) => samePath(b, e.path)))) return move;
	// Nor is it offered for an edit that brought what the request asks for, or for errors about another file of the project:
	// there the change is not finished, and going back would undo the finished part (eval:walk half: gradle-planner T5,
	// java-billing T4).
	if (!comment && broken.length) {
		const held = collectWorkingFiles(state, inputs, HELD_FILES).find((f) => samePath(f.path, path));
		const how = languageOf(path)?.declares;
		const text = held?.lines.join("\n");
		if (how && text && hasStated((state.requirements?.items ?? []).flatMap((r) => statedShapes(r.text)), { path, text }, how)) return move;
		const others = knownFiles(state, inputs).filter((f) => languageOf(f) && !samePath(f, path)).flatMap((f) => sourceName(f) ?? []);
		if (broken.every((e) => !samePath(e.path, path) || /^(?:class|variable) [A-Z]/.test(e.detail.symbol ?? "") || others.some((n) => new RegExp(`(?<![\\w$])${n.replace(/\W/g, "\\$&")}(?![\\w$])`).test(`${e.message} ${e.detail.symbol ?? ""} ${e.detail.location ?? ""}`)))) return move;
	}
	// A file this edit made has nothing to go back to.
	const known = state.messages.some((m) => (m.seq ?? 0) < last.seq && (m.kind === "tool" ? m.ok && pathsOfInput(inputs.get(m.callId)).some((q) => samePath(q, path)) : m.kind === "user" && m.text.includes(name)));
	const back = known ? `Or take your last edit of ${name} back with undo_edit (path ${JSON.stringify(path)}): the file ${wasGreen ? "built" : "read without this error"} before it.` : "";
	const wrong = comment ? comment.slice(comment.indexOf(LEFT_BROKEN) + LEFT_BROKEN.length).replace(/ Correct it with another edit, or take this edit back.*$/, "").replace(/\]$/, "").trim() : "";
	return [move ?? `Next: your last edit of ${name} is written, and ${wrong} Correct that with another edit.`, back].filter(Boolean).join("\n");
}

/** A requirement's reasons cut at whole entries, never inside one (r25: "`java com.t. It printed:" ended a reason
 *  mid-command). */
export function clipReasons(reason: string, max = 360): string {
	const parts = reason.split("; ");
	const out: string[] = [];
	let len = 0;
	for (const p of parts) {
		if (out.length && len + p.length + 2 > max) break;
		out.push(p);
		len += p.length + 2;
	}
	const rest = parts.length - out.length;
	return `${out.join("; ")}${rest ? `; and ${rest} more (Current state lists ${rest === 1 ? "it" : "them"})` : ""}`;
}

const buildFailure = (output: string): string | undefined => {
	const errors = buildErrors(output).map((e) => `${e.path.split("/").pop()} ${e.message} ${e.detail.symbol ?? ""}`.replace(/\d+/g, "#"));
	return errors.length ? [...new Set(errors)].sort().join(" | ") : undefined;
};

/** Whether a move is about this check: it names its command and quotes why it failed. */
const saidIn = (core: string, c: { command: string; detail: string }): boolean => core.includes(shortCommand(c.command)) && core.includes(c.detail.split("\n")[0]!.trim().slice(0, 80));

/** The failure Next is about, back again after further edits: another approach than last round (repeatLadder.ts).
 *  Undefined when the failure is new, or when this round's approach is what Next says already. */
export function repeatedFailureMove(state: HarnessState, inputs: Map<string, unknown>, core: string): string | undefined {
	if (core.startsWith(APPROACH_ASKS)) return undefined;
	const { runs, writes } = verificationTimeline(state, inputs);
	const sourceWrites = writes.filter((w) => isSourceEditPath(w.path)).map((w) => w.seq);
	// The harness builds only after a change, so each of its builds ends a round even when the change came another way (a
	// script, a restore) and left no counted edit: two rounds read as one gave the same Next twice (nemotron adv-pkg-r39).
	const edits = [...sourceWrites, ...(state.harnessBuilds ?? []).map((b) => b.seq - 0.5)];
	const held = collectWorkingFiles(state, inputs, HELD_FILES).filter((f) => languageOf(f.path));
	const shown = (file: (typeof held)[number], line: number) => {
		const source = file.lines.join("\n");
		const b = blockAround(source, line);
		return b ? { b, name: file.path.split("/").pop()!, text: renderBlock(source, b) } : undefined;
	};

	// One error through three tries, refused edits counted: the block it is in, whole, and every other time a way that
	// does without what fails (nemotron adv-focus-r28: "replace only line 305" for 29 turns; the fault was that the
	// constant had no body, which no reading of that line shows).
	const stuck = stuckBuild(state, inputs);
	const ownFix = /failed only because| builds in a row on the same error|Make the call with start_line/.test(core);
	if (stuck && stuck.attempts >= STUCK_ATTEMPTS && !ownFix && /failed|was not written|did not apply|unchanged/.test(core)) {
		const said = stuckBuildMove(state, stuck, held, shown);
		if (said) return said;
	}

	// A build. The wording is failedBuildMove's; a refused edit or a planned class says something else, and stays.
	const lastRun = runs.filter((x) => !x.masked).at(-1);
	if (/^Next: `[^`]+` (?:has )?failed/.test(core)) {
		if (!lastRun || lastRun.ok) return undefined;
		const all = roundBuilds(runs.filter((x) => !x.masked), state);
		const builds = all.filter((x, i) => !i || x.ok || triedAt(writes, all[i - 1]!.seq, x.seq, buildErrors(x.output)[0]?.path ?? ""));
		const rounds = roundsOf(builds.map((x) => ({ seq: x.seq, failure: x.ok ? undefined : buildFailure(x.output) })), edits);
		// "Send the whole file" comes every third failed build: that round's new approach.
		if (/ builds in a row on the same error/.test(core)) return undefined;
		// "Replace only the line the error names" first appears at the third failed build; the block comes a round later.
		const newAtThree = / has stayed through /.test(core);
		if (rungFor(rounds - (newAtThree ? 1 : 0), false) !== "block") return undefined;
		const first = buildErrors(lastRun.output)[0]!;
		const file = held.find((f) => f.path.split("/").pop() === first.path.split("/").pop());
		const at = file && shown(file, first.line);
		const name = first.path.split("/").pop()!;
		const hint = (state.compileHints?.[lastRun.seq] ?? []).find((h) => h.line === first.line && h.path.split("/").pop() === name);
		// No block to show (the braces around the line do not pair up, or the text is not here): still one error, by line.
		// Saying nothing here sent the round-before order again (nemotron adv-pkg-r41: "send the whole file" twice).
		if (!at) {
			const source = file?.lines[first.line - 1]?.trim();
			return `Next: the same build error is back after ${rounds} rounds of edits: ${name} line ${first.line}, ${first.message}${first.detail.symbol ? ` (${first.detail.symbol})` : ""}.${source ? ` The line is \`${source.slice(0, 160)}\`.` : ""}${hint ? ` ${hint.fix}` : ""} Fix only this error, with one replace_lines on the lines it needs; the others are for after it. The harness builds again.`;
		}
		return `Next: the same build error is back after ${rounds} rounds of edits: ${at.name} line ${first.line}, ${first.message}${first.detail.symbol ? ` (${first.detail.symbol})` : ""}.${hint ? ` ${hint.fix}` : ""} Fix only this one, by replacing the block it is in: replace_lines with start_line ${at.b.from} and end_line ${at.b.to}, and the complete new lines. The block as it is now:\n${at.text}`;
	}

	// A program check: the failing one Next names.
	const editSeq = Math.max(-1, ...sourceWrites);
	// "Work on another check instead" stays inside the task: moving to another task is the harness's call (setAsideWhenStuck).
	const focus = focusOf(state.ledger, state.requirements, state.requirements?.runId);
	const failing = Object.entries(state.requirements?.checks ?? {}).filter(([k, c]) => !c.ok && c.seq > editSeq && !runsTests(c.command) && (!focus || focus.now.has(k.split("#")[0]!) || saidIn(core, c)));
	// By its reason too: two checks can run one command (adv-focus-r22: the duplicates and the summary).
	const named = failing.find(([, c]) => saidIn(core, c)) ?? failing.find(([, c]) => core.includes(shortCommand(c.command)));
	if (!named) return undefined;
	const reasonOf = (c: { detail: string }) => c.detail.split("\n")[0]!.trim();
	const since = focus ? state.requirements?.focusSince ?? 0 : 0;
	const roundsFor = (key: string, command: string) => roundsOf((state.requirements?.checkHistory ?? []).filter((h) => h.seq > since && (!h.key || h.key === key) && h.command === command).map((h) => ({ seq: h.seq, failure: h.ok ? undefined : reasonOf(h).replace(/\d+/g, "#") })), edits);
	const [mineKey, mine] = named;
	const rounds = roundsFor(mineKey, mine.command);
	const others = failing.filter(([, c]) => c.command !== mine.command).sort((a, b) => roundsFor(a[0], a[1].command) - roundsFor(b[0], b[1].command));
	const rung = rungFor(rounds, others.length > 0);
	// The task is back from being set aside and its rounds start again, with the result as it was: every other result says
	// so, counted over all of them (solar adv-focus-r14 @1133, r15 @1508: the words of the round before).
	const results = (state.requirements?.checkHistory ?? []).filter((h) => h.command === mine.command && (!h.key || h.key === mineKey));
	const before = results.filter((h) => h.seq < mine.seq).at(-1);
	const ever = roundsOf(results.map((h) => ({ seq: h.seq, failure: h.ok ? undefined : reasonOf(h).replace(/\d+/g, "#") })), edits);
	const same = !!before && before.detail.trim() === mine.detail.trim();
	// The cause is measured, not guessed: no other line and no other check is offered in its place.
	const known = knownCause(state, inputs, (k) => k === mineKey);
	if (known?.keys.includes(mineKey) && core.includes(known.text)) {
		// A task back from being set aside starts its rounds again; the cause has been there all along.
		const n = rounds > 1 ? rounds : since > 0 ? ever : 0;
		if (n < 2) return undefined;
		const p = state.requirements?.optionProbe;
		const loop = p?.first?.differs && known.text.startsWith("The cause: the options") && p.from && p.end;
		// Its lines are given as they have to read: "written another way" would ask for something else.
		const ask = n === 2 ? "" : p && !p.first?.differs && known.text.includes(" nothing. The harness ran ") ? (n % 2 ? " In the next edit make the option change what is printed, and nothing else." : " The edits so far did not reach the output: start at the line that prints it and work back to the option.") : /does not fit its type|is two variables with one name/.test(known.text) ? " Make exactly these changes and no others." : n % 2 ? (loop ? ` Rewrite lines ${p.from}-${p.end} as one loop over all the arguments: an option sets its variable, and anything else is an input file.` : " Correct the lines shown, and nothing else, in the next edit.") : " The edits so far went to other lines, or left these doing the same: replace the lines shown as one block, written another way.";
		return `${core} This cause was still there after ${n - 1} ${n === 2 ? "edit" : "rounds of edits"}.${ask}`;
	}
	if (rounds <= 1 && since > 0 && ever > 1 && ever % 2 === 0 && same) {
		return `${core} The last edit before this result left it exactly as it was: read the line that prints it, or the one that ends the program, before the next edit.`;
	}
	// The second round: what the edit between them proved.
	if (rounds === 2) {
		const edited = [...new Set(writes.filter((w) => isSourceEditPath(w.path) && w.seq < mine.seq && w.seq > (before?.seq ?? -1)).map((w) => w.path.split("/").pop()!))];
		const edit = `Your last edit${edited.length ? ` (${edited.slice(0, 3).join(", ")})` : ""}`;
		// The same reason with other output: the edit did reach it (adv-focus-r29 T23: "line bad value" had become "line 2",
		// and four turns read that it changed nothing).
		if (!same && before) return `${core} ${edit} changed the output${outputChange(before.detail, mine.detail)}, and the check still fails for the same reason. That code does reach this output; something else in it is still missing.`;
		return `${core} ${edit} left this output exactly as it was: either this run does not go through the lines it changed, or they still give the same value. Follow the value to those lines before changing more.`;
	}
	if (rung === "core") return undefined;
	// "Not changed" is said only of output that is the same, word for word.
	const history = results.filter((h) => h.seq > since).slice(-rounds);
	const fixed = history.every((h) => h.detail.trim() === mine.detail.trim());
	const still = (what: string) => (fixed ? `${rounds} rounds of ${what} have not changed this result` : `after ${rounds} rounds of ${what} this check still fails for the same reason`);
	const aside = () => {
		const [key, other] = others[0]!;
		return `Next: leave \`${shortCommand(mine.command)}\` for now; ${fixed ? `${rounds} rounds of edits have not changed it` : `it still fails after ${rounds} rounds of edits`}, and the harness will check it again. Work on \`${shortCommand(other.command)}\` instead: ${reasonOf(other).slice(0, 300)}.${failedCheckDetail(state, [], inputs, key)}`;
	};
	if (rung === "aside") return aside();
	const words = wordsOf(mine.command, reasonOf(mine));
	// The value's trace names the place, or rules some out: `Your code prints these rows at … line 94` came first in the text and was
	// taken for the likely place, while the same text said the failure is not in the lines both inputs share (r27 T35: the
	// model rewrote the print loop and the summary printed twice).
	const traced = tracedPlace(state, inputs, mine);
	if (traced === "elsewhere") {
		if (others.length) return aside();
		return `Next: ${still("edits")}, and the lines that print it are right for another input, so leave them as they are. \`${shortCommand(mine.command)}\`: ${reasonOf(mine).slice(0, 300)}.${failedCheckDetail(state, [], inputs, mineKey)} Fix the code that reads this input.`;
	}
	// A message: the place is where its text is put together. Not found means no place is named, never the nearest guess.
	const message = messageCause(state, mine, inputs);
	const places = message ? (message.place ? held.filter((f) => normPath(f.path) === normPath(message.place!.path)).flatMap((f) => { const x = shown(f, message.place!.line); return x ? [{ ...x, line: message.place!.line }] : []; }) : []) : traced ? held.filter((f) => normPath(f.path) === normPath(traced.path)).flatMap((f) => { const s = shown(f, traced.line); return s ? [{ ...s, line: traced.line }] : []; }) : held.filter((f) => !isTestSourcePath(f.path)).flatMap((f) => { const traced = new RegExp(`\\b${f.path.split("/").pop()!.replace(/\./g, "\\.")} line (\\d+)`).exec(core)?.[1]; const line = traced && Number(traced) <= f.lines.length ? Number(traced) : lineFor(f.lines.join("\n"), words); const at = line ? shown(f, line) : undefined; return at ? [{ ...at, line: line! }] : []; });
	const at = places.find((x) => core.includes(x.name)) ?? places[0] ?? (message ? [] : held).filter((f) => !isTestSourcePath(f.path)).flatMap((f) => {
		// The result's words are in no literal (a URL, `.txt`, an option's own name): the code that handles options for a
		// failure about one, else the code that printed what the run showed. Silence here gave the last round's Next again (adv-rules-full-r36-b, -c).
		const line = fallbackLine(f.lines.join("\n"), /\bthe option\b/.test(core), mine.detail.split("\n").slice(1, 6).join("\n"));
		const s = line ? shown(f, line) : undefined;
		return s ? [{ ...s, line: line! }] : [];
	})[0];
	// Nothing to show at all: another failing check, or this one traced before it is changed again.
	if (!at) {
		if (others.length) return aside();
		return `Next: ${still("edits")}, so find where it is made before changing more. \`${shortCommand(mine.command)}\`: ${reasonOf(mine).slice(0, 300)}.${message?.text ?? ""} Read the file that prints this output once, from its main method to the print, and send the one method that decides it, complete.`;
	}
	const printed = mine.detail.split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
	const lacks = [...lackedIn(reasonOf(mine)).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
	return `Next: ${still("small edits")}, so replace the code behind it as one block. \`${shortCommand(mine.command)}\`: ${reasonOf(mine).slice(0, 300)}.${message ? message.text : rowGapFacts(lacks, printed)}${message?.text ? "" : numberCause(state, mine, printed, inputs)} The likely place is ${at.name} line ${at.line}; if it is not, say which line it is. Send replace_lines with start_line ${at.b.from} and end_line ${at.b.to}, and the complete new lines. The block as it is now:\n${at.text}`;
}

/** The first line that differs between two results of one check. */
function outputChange(was: string, now: string): string {
	const lines = (d: string) => d.split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
	const gone = lines(was).find((l) => !lines(now).includes(l));
	const come = lines(now).find((l) => !lines(was).includes(l));
	return gone && come ? ` (\`${gone.slice(0, 140)}\` is now \`${come.slice(0, 140)}\`)` : come ? ` (it now prints \`${come.slice(0, 140)}\`)` : gone ? ` (\`${gone.slice(0, 140)}\` is gone)` : "";
}

/** The line on stderr that names the row by its other values and none of what is asked for (nemotron adv-focus-r41 T10-T20:
 *  "Skipped eta in https://…: bad filesize value"). */
function rowMessage(state: HarnessState, has: readonly string[], read: readonly string[], stderr: string | undefined): string | undefined {
	const facts = state.messages.find((m) => m.kind === "user" && m.text.startsWith("Project facts"));
	if (!stderr || !facts || !("text" in facts)) return undefined;
	const data = new Map([...fullFileBlocks(facts.text)].filter(([p]) => read.some((r) => normPath(r) === p)));
	const cells = has.map((h) => inputRow(data, h)).find(Boolean)?.cells.map((c) => c.value).filter((v) => v.length >= 3 && !has.includes(v)) ?? [];
	const lines = stderr.split("\n").map((l) => l.trim()).filter((l) => cells.some((c) => new RegExp(`(?<![\\w-])${c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(l)));
	return lines.length === 1 ? lines[0] : undefined;
}

/** A check that lacks one message: where that message is made and which value in it is wrong. Undefined when the check is
 *  about something else; without a place when the code that makes it is not found. */
export function messageCause(state: HarnessState, failing: { command: string; detail: string; stderr?: string }, inputs?: Map<string, unknown>): { text: string; place?: { path: string; line: number } } | undefined {
	const want = wantedMessage(failing.detail.split("\n")[0] ?? "");
	if (!want || !inputs) return undefined;
	const printed = failing.detail.split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
	const files = collectWorkingFiles(state, inputs, HELD_FILES).filter((f) => languageOf(f.path) && !isTestSourcePath(f.path));
	const read = inputsOf(failing.command);
	const near = nearMessage(want, printed) ?? rowMessage(state, want.has, read, failing.stderr);
	if (!near) return { text: "" };
	const site = siteForInput(messageSites(near, files), files, read.length === 1 ? read[0]!.split(".").pop() : undefined);
	if (!site) return { text: "" };
	const facts = state.messages.find((m) => m.kind === "user" && m.text.startsWith("Project facts"));
	const known = facts && "text" in facts ? fullFileBlocks(facts.text) : new Map<string, string[]>();
	const data = new Map([...known].filter(([p]) => read.some((r) => normPath(r) === p)));
	const row = want.has.map((h) => inputRow(data, h)).find(Boolean);
	return { text: renderMessage(want, near, site, files.find((f) => f.path === site.path)!.lines, row), place: { path: site.path, line: site.line } };
}

const FIX_ELSEWHERE = /\badd `import |declares no method `|Pass it in: |has no field `|[Ll]ine \d+ becomes `|Replace the line with: `/;

/** While a build or test fails: statements the edits since the last green one took out of a file and that are still not back, as the edit's own result
 *  said them. Said in that result alone, `return values;` stayed out for three turns while Next explained the compiler's
 *  words about a function that returns nothing (nemotron tiers-r7-node-settings T19-T21). */
function takenOut(state: HarnessState, inputs: Map<string, unknown>): string {
	// The harness's own test runs too.
	const runs = [...verificationTimeline(state, inputs).runs.filter((r) => !r.masked), ...state.verdicts].sort((a, b) => a.seq - b.seq);
	if (!runs.length || runs.at(-1)!.ok) return "";
	const since = runs.filter((r) => r.ok).at(-1)?.seq ?? -1;
	const held = collectWorkingFiles(state, inputs, HELD_FILES);
	const flat = (t: string) => t.replace(/\/\/.*$/, "").replace(/\s+/g, "");
	const gone = new Map<string, Set<string>>();
	for (const m of state.messages) {
		if (m.kind !== "tool" || !m.ok || (m.seq ?? 0) <= since) continue;
		const said = /^Replaced lines \d+-\d+ of (\S+) [^\n]* The replaced lines held [^\n]*? that your new_text does not: ([^\n]*?)(?: and \d+ more)?\. If you did not mean/m.exec(m.output);
		if (!said) continue;
		const lines = held.find((f) => normPath(f.path) === normPath(said[1]!))?.lines.map(flat);
		if (!lines) continue;
		for (const [, s] of said[2]!.matchAll(/`((?:[^`]|`(?!, `|$))+)`/g)) if (s && !s.endsWith("...") && !lines.includes(flat(s))) gone.set(said[1]!, (gone.get(said[1]!) ?? new Set()).add(s));
	}
	return [...gone].map(([p, s]) => `\nYour earlier edits took ${[...s].slice(0, 4).map((x) => `\`${x}\``).join(", ")} out of ${p.split("/").pop()}, and ${s.size === 1 ? "it is" : "they are"} not back. If that was not meant, put ${s.size === 1 ? "it" : "them"} back: the error may come from it.`).join("");
}

/** The move for a build error that small edits do not reach: its whole block to rewrite, with everything known about it. */
function stuckBuildMove(state: HarnessState, stuck: NonNullable<ReturnType<typeof stuckBuild>>, held: ReadonlyArray<{ path: string; lines: readonly string[] }>, shown: (file: never, line: number) => { b: { from: number; to: number }; name: string; text: string } | undefined): string | undefined {
	const { error: e, attempts, round } = stuck;
	const name = e.path.split("/").pop()!;
	const file = held.find((f) => f.path.split("/").pop() === name);
	const at = file && shown(file as never, e.line);
	const last = (state.harnessBuilds ?? []).at(-1);
	const seqs = Object.keys(state.compileHints ?? {}).map(Number);
	const seq = seqs.length ? Math.max(...seqs) : -1;
	if (!file || !at) return undefined;
	const fixes = state.compileHints?.[seq] ?? [];
	const errors = last && !last.ok ? buildErrors(last.output) : [e];
	const owed = requestedClassMove(state, last?.command ? `\`${shortCommand(last.command)}\`` : "the build", errors, fixes);
	if (owed) return owed;
	const own = hintOf(e, errors, fixes);
	// The fix is known and is not in this block (an import, a method to declare, a parameter to pass in), or is one given
	// line: rewriting the block is not the fix.
	if (own && (FIX_ELSEWHERE.test(own.fix) || /The harness compiled it this way/.test(own.fix))) return undefined;
	// The block's other errors go in the same rewrite.
	// The compiler's second message about a line it already has a fix for only follows from the first.
	const also = errors.filter((x) => errorKey(x) !== errorKey(e) && x.path.split("/").pop() === name && x.line >= at.b.from && x.line <= at.b.to)
		.filter((x, i, all) => !all.slice(0, i).some((y) => y.line === x.line && hintOf(y, errors, fixes))).slice(0, 4)
		.map((x) => `\n- line ${x.line}: ${x.message}${x.detail.symbol ? ` (${x.detail.symbol})` : ""}.${hintOf(x, errors, fixes) ? ` ${hintOf(x, errors, fixes)!.fix}` : ""}`);
	const away = errors.filter((x, i) => errors.findIndex((y) => errorKey(y) === errorKey(x) && y.line === x.line) === i && (x.path.split("/").pop() !== name || x.line < at.b.from || x.line > at.b.to)).slice(0, 4)
		.map((x) => { const h = hintOf(x, errors, fixes); return `\n- ${x.path.split("/").pop()} line ${x.line}: ${x.message}.${h ? ` ${h.fix}` : ""}`; });
	const send = `Send it as one replace_lines with start_line ${at.b.from} and end_line ${at.b.to}, and the complete new lines.`;
	const how = round % 2 === 1
		? `Changing single lines has not worked, so rewrite the whole block it is in, lines ${at.b.from}-${at.b.to}. ${send}`
		: `Rewriting it the same way has not worked, so write lines ${at.b.from}-${at.b.to} a simpler way that does without what the compiler rejects. Keep the names the rest of the file uses. ${send}`;
	return `Next: ${name} line ${e.line} still fails the build after ${attempts} tries: ${e.message.replace(/\.$/, "")}${e.detail.symbol ? ` (${e.detail.symbol})` : ""}.${own ? ` ${own.fix.replace(/; rewrite the line, not the lines around it/, "")}` : ""} ${how}${also.length ? `\nAlso wrong in this block:${also.join("")}` : ""}${away.length ? `\nOther errors, outside this block:${away.join("")}` : ""}${usesOutside(file.lines, at.b)}\nThe block as it is now:\n${at.text}`;
}

/** The lines outside a block that use the type or method it declares: what a rewrite has to keep working. */
function usesOutside(lines: readonly string[], b: { from: number; to: number }): string {
	const head = lines.slice(b.from - 1, b.from + 2).join(" ").split("{")[0]!;
	const name = /\b(?:class|enum|record|interface)\s+(\w+)/.exec(head)?.[1] ?? /(\w+)\s*\([^()]*\)\s*(?:throws[\w.,\s]+)?$/.exec(head.trim())?.[1];
	if (!name || /^(?:if|for|while|switch|catch|try|synchronized)$/.test(name)) return "";
	const uses = lines.flatMap((l, i) => (i + 1 < b.from || i + 1 > b.to) && new RegExp(`\\b${name}\\b`).test(blankStringsAndComments(l)) ? [`${i + 1}| ${l.trim().slice(0, 140)}`] : []).slice(0, 6);
	return uses.length ? `\nUsed outside it:\n${uses.join("\n")}` : "";
}

/** Where a wrong value's trace puts the fix: the method that makes it, else the last step it reached. "elsewhere" when it ended in
 *  lines that print the same row right for another input, so no line it saw is the place. Undefined without a trace. */
function tracedPlace(state: HarnessState, inputs: Map<string, unknown>, failing: { command: string; detail: string; seq: number }): { path: string; line: number } | "elsewhere" | undefined {
	const data = valueTraceForCheck(state, inputs, failing);
	// No step at all: what is known is only whether another input prints the same row right.
	if (!data) return valueAnalysis(state, failing, failing.detail.split("\n").slice(1).map((l) => l.trim()).filter(Boolean), inputs)?.cause.rightIn ? "elsewhere" : undefined;
	const { t, file } = data;
	const probes = Object.values(state.requirements?.valueProbes ?? {}).filter((p) => p.command === failing.command && p.path === file.path && p.seq > failing.seq);
	const probe = probes.find((p) => p.method === t.source?.method);
	const wrong = t.calls.find((c) => probes.some((p) => p.method === c.method && !p.right));
	// The trace went on past that method, to what is passed to it.
	const last = t.steps.at(-1);
	const beyond = !!t.source && !!last && last.line !== t.source.line;
	if (wrong) return { path: file.path, line: wrong.declared };
	if (probe && !(beyond && t.stopped)) return { path: file.path, line: beyond ? last!.line : t.source!.line };
	if (!probe && t.source && !t.stopped && !beyond) return { path: file.path, line: t.source.declared };
	if (!t.stopped && t.steps.length) return { path: file.path, line: t.steps.at(-1)!.line };
	return data.otherInputRight ? "elsewhere" : undefined;
}

/** Every requirement of the request is shown met, by results newer than the last change to what a run gives. */
export function allRequirementsMet(state: HarnessState, inputs: Map<string, unknown>): boolean {
	const reqs = state.requirements;
	if (!reqs?.keyed || !reqs.items.length) return false;
	const lastWrite = Math.max(-1, ...verificationTimeline(state, inputs).writes.filter((w) => changesRun(w.path)).map((w) => w.seq));
	return lastWrite >= 0 && reqs.items.every((r) => isSettled(reqs.status[r.id]?.status) && reqs.status[r.id]!.seq > lastWrite);
}

/** The stop was answered with requirements no check looks at on their own: the model compares them with its code, once. */
function compareMove(state: HarnessState, inputs: Map<string, unknown>, editSeq: number): string | undefined {
	const reqs = state.requirements;
	if (!reqs?.keyed || !state.messages.some((m) => m.kind === "system" && m.rule === "finish.requirements-unmet" && (m.seq ?? 0) > editSeq)) return undefined;
	const left = reqs.items.filter((r) => r.id !== "done" && !isSettled(reqs.status[r.id]?.status));
	if (!left.length || !left.every((r) => isWordOnly(reqs.status[r.id]?.reason))) return undefined;
	return `Next: compare your code with these, point by point: ${left.map((r) => `${r.id} ${inParts(reqs, r, 700)}${lacking(reqs.status[r.id]!.reason)}`).join("; ")}.${alphabetNote(state, inputs)}${libraryWarning(state, inputs)} Add what is missing, with a test for it. ${left.some((r) => /does not have|nothing reads|no code or test has|has not changed/.test(lacking(reqs.status[r.id]!.reason))) ? "What stands after it in brackets was looked up in the project just now. If the request is met without it, reply with the file and line that does it, and the run ends." : "If the code already does all of it, reply with a short summary and the run ends."}`;
}

/** What a held requirement names and no file has, for a sentence beside its words. */
function lacking(reason: string): string {
	const said = reason.startsWith(`${COMPARE_FIRST}; `) ? reason.slice(COMPARE_FIRST.length + 2) : "";
	return said ? ` (${said})` : "";
}

/** A requirement with what the plan said it comes down to. */
const inParts = (reqs: NonNullable<HarnessState["requirements"]>, r: { id: string; text: string }, cap: number): string =>
	`"${clip(r.text, cap)}"${reqs.points?.[r.id]?.length ? `\n  Your plan says it comes down to: ${reqs.points[r.id]!.map((p) => clip(p, 240)).join("; ")}` : ""}`;

/** The tests this run wrote, by the project's own names, of the test files the request holds. */
function testsOfRun(state: HarnessState, inputs: Map<string, unknown>): string[] {
	const before = state.requirements?.testsBefore ?? {};
	return collectWorkingFiles(state, inputs, HELD_FILES).flatMap((f) => {
		const had = Object.entries(before).find(([p]) => normPath(p) === normPath(f.path))?.[1];
		return had ? (languageOf(f.path)?.tests?.names(f.lines.join("\n")) ?? []).filter((n) => !had.includes(n)) : [];
	});
}

/** What the project's own tests saw before the run's edits and see now, where the two differ. */
function comparedOutput(state: HarnessState, inputs: Map<string, unknown>): string {
	const found = state.requirements?.compared;
	return found?.text && !verificationTimeline(state, inputs).writes.some((w) => w.seq > found.seq && changesRun(w.path)) ? `\n${found.text}\nHold each difference against the request: one that it asks for is right, any other is behaviour that went missing.` : "";
}

/** Lines of the old code with no counterpart, while the code is the one they were looked for in. */
function lostLines(state: HarnessState, inputs: Map<string, unknown>): string {
	const found = state.requirements?.compared;
	return found?.lost && !verificationTimeline(state, inputs).writes.some((w) => w.seq > found.seq && changesRun(w.path)) ? found.lost : "";
}
const ON_LOST = "For each line: what does your code do now in the case it was there for? Where that is something else, and the request does not ask for it, correct your code and show it with a test.";

/** The tests are green, and only they show the requirement that is up: the model holds it against them part by part, once.
 *  nemotron tiers-r7-node-settings: ten green tests, none of a name of several words, of a wrong type in the file or of the
 *  error class the request names, and all four requirements closed on them. */
function partsMove(state: HarnessState, inputs: Map<string, unknown>, focus: Focus | undefined): string | undefined {
	const reqs = state.requirements;
	const r = focus && reqs?.items.find((x) => focus.owned.includes(x.id) && reqs.status[x.id]?.reason.startsWith(COMPARE_FIRST));
	if (!r) return undefined;
	const said = lacking(reqs!.status[r.id]!.reason).replace(/^ \((.*)\)$/, "$1");
	const tests = testsOfRun(state, inputs);
	// The others that wait for the same and lack nothing go along; one with a missing name gets its own turn.
	const along = reqs!.items.filter((x) => x !== r && x.id !== "done" && !isSettled(reqs!.status[x.id]?.status) && reqs!.status[x.id]?.reason === COMPARE_FIRST);
	const ids = [r, ...along].map((x) => x.id);
	// r8: `maxRetries` is `APP_MAX_RETRIES` was tested with just that name, and a name of three words came out wrong.
	const shown = [r, ...along].flatMap((x) => [...x.text.matchAll(/`([^`\n]+)` (?:is|becomes|gives|stands for|turns into|is (?:printed|written|shown) as) `([^`\n]+)`/g)].filter((m) => !/\(/.test(m[1]! + m[2]!)).map((m) => m[0])).slice(0, 2);
	const example = shown.length ? `\nThe request gives ${shown.join(" and ")} as an example only. Work the rule out for another value too, a longer one, and test that.` : "";
	const edited = Math.max(-1, ...verificationTimeline(state, inputs).writes.filter((w) => changesRun(w.path)).map((w) => w.seq));
	const names = ids.length > 1 ? `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)} are` : `${r.id} is`;
	const close = `reply without a tool call: one line for each part with the file and line that does it, then \`DONE ${ids.join(", ")}\`.`;
	const notes = `${alphabetNote(state, inputs, r.id)}${libraryWarning(state, inputs)}${keptValues(state, inputs)}${comparedOutput(state, inputs)}`;
	const names2 = said ? `\nOn ${r.id}: in the project's files, ${said}. A name or a value that is only an example belongs in a test; anything else the request asks for belongs in the code.` : "";
	// What is known to be gone leads; "part by part" alone was answered 14 times by three models, and none found it.
	const lost = lostLines(state, inputs);
	// Asked, and answered neither with a change nor with the word that closes it: only what is still to be looked at, not the
	// same long question again (qwen excel-qwen-kimi-r1: three times word for word).
	const first = reqs!.comparedFrom?.[r.id];
	const since = Math.max(first ?? Infinity, edited, ...[focus!.active.startedSeq ?? -1]);
	if (first !== undefined && state.messages.some((m) => m.kind === "assistant" && m.seq > since)) return `Next: ${names} still open, and nothing was changed since you were asked about ${ids.length > 1 ? "them" : "it"}.${lost ? ` ${lost}\n${ON_LOST}` : ""}${names2}${notes}${example}\n${lost || names2 || notes ? "Change what is not right there" : "If a part of it is not in the code, or no test shows it, add that now"}, or say why it is right as it is: ${close}`;
	if (lost) return `Next: the tests pass. Before ${names} closed, look at what your change left out. ${lost}\n${ON_LOST}${names2}${notes}${example}\nWhen nothing is left to correct, ${close}`;
	// Asked before, and answered with an edit: the whole question again would only be more to read.
	const asked = reqs!.comparedFrom?.[r.id];
	if (asked !== undefined && edited > asked && state.messages.some((m) => m.kind === "assistant" && m.seq > asked && m.seq < edited)) return `Next: the tests pass on your last edit too.${names2}${notes}${example}\nIf something that ${ids.join(", ")} ask${ids.length > 1 ? "" : "s"} for is still missing in the code, or no test shows it, add that now. If not, ${close}`;
	return `Next: the tests pass. Before ${ids.length > 1 ? `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)} are` : `${r.id} is`} closed, go through ${ids.length > 1 ? "each" : "it"} part by part, in the code and not from the names of your tests:${ids.length > 1 ? `\n${r.id}` : ""} ${inParts(reqs!, r, 900)}${along.map((x) => `\n${x.id} ${inParts(reqs!, x, 900)}`).join("")}${said ? `\nOn ${r.id}: in the project's files, ${said}. A name or a value that is only an example belongs in a test; anything else the request asks for belongs in the code.` : ""}${tests.length ? `\nThe tests you wrote: ${tests.slice(0, 16).map((t) => `"${t}"`).join(", ")}${tests.length > 16 ? ", …" : ""}.` : ""}${notes}${example}\nIf a part is not in the code, or no test shows it, add that now. If every part is there, reply without a tool call: one line for each part with the file and line that does it, then \`DONE ${ids.join(", ")}\`.`;
}

/** The requirements are the finish line, not the plan's own steps. csv-nemotron-r40 met all of them at T23 with the tests
 *  green; Next went on with "2 a … run the tests and fix the first failing test", and 17 turns later the budget ended a
 *  finished run. */
const FINISH_HEAD = "Next: the work is done. ";
/** The ones that nothing confirmed are named: the summary is where the user learns of them. */
export const finishMove = (state: HarnessState): string => {
	const unsure = (state.requirements?.items ?? []).filter((r) => r.id !== "done" && state.requirements!.status[r.id]?.status === "unconfirmed");
	const why = (id: string) => /, but (.*)$/.exec(state.requirements!.status[id]!.reason)?.[1] ?? "";
	return `${FINISH_HEAD}${unsure.length ? `The tests pass, and nothing has changed since. No check and no test confirms this yet:\n${unsure.map((r) => `- ${r.id} "${clip(r.text, 200)}"${why(r.id) ? `: ${why(r.id)}` : ""}`).join("\n")}\nIn the summary, tell the user that in plain words, without the ids.` : "Every requirement is shown met by its check, and nothing has changed since."} ${FINISH}`;
};
const FINISH = "Reply with a short summary of what you changed, as text and with no tool call: the run ends with it. Say in it what you chose where the request left something open, and what no test shows, so that the user knows what to look at.";

/** Reasons that only a test can settle. */
export const TEST_MISSING = /^no test (?:written in this run shows it yet|was added)/;

/** The program builds, its tests pass, and what is left of every task that has come up is a test: one job, whichever task the
 *  board has up. Handed out one task at a time, each of three tasks waited for the same edit and was set aside for the next
 *  (nemotron excel-focus-r5 T54-T75: 1.5 million tokens without a change to a file). */
export function missingTestsMove(state: HarnessState, inputs: Map<string, unknown>, focus: Focus | undefined, tasks: readonly Task[]): string | undefined {
	const reqs = state.requirements;
	if (!focus || !reqs?.keyed || !testsGreenNow(state, inputs)) return undefined;
	const cameUp = (id: string) => focus.owned.includes(id) || tasks.some((t) => t.covers?.includes(id) && t.status !== "stale" && t.startedSeq !== undefined);
	const left = reqs.items.filter((r) => r.id !== "done" && !isSettled(reqs.status[r.id]?.status) && cameUp(r.id));
	const reason = (id: string) => reqs.status[id]?.reason ?? "";
	if (!left.length || !left.some((r) => TEST_MISSING.test(reason(r.id))) || !left.every((r) => TEST_MISSING.test(reason(r.id)) || reason(r.id) === NOT_WORKED_ON)) return undefined;
	const planned = tasks.flatMap((t) => [...(t.checks ?? []).flatMap((c) => (c.kind === "test" ? [c.file] : [])), ...t.steps.flatMap((st) => (st.signal?.path ? [normPath(st.signal.path)] : []))]).find((p) => isTestSourcePath(p) && p !== "*");
	const file = planned ?? collectWorkingFiles(state, inputs, HELD_FILES).map((f) => f.path).find((p) => isTestSourcePath(p));
	return `Next: write the missing tests${file ? `, in ${file}` : ""}, in one edit. The program builds and every test there is passes on this code, so no run is needed first. No test written in this run shows ${left.length > 1 ? "these" : "this"} yet:\n${left.map((r) => `- ${r.id} ${inParts(reqs, r, 700)}`).join("\n")}\nOne test for each thing the request names there, each with the exact value that has to come out: a test that only looks for a name stays green over a wrong value. Where such a test shows that the code does not do it yet, correct the code.${alphabetNote(state, inputs)}${exitTestAsk(state)}${testIsolation(state, inputs)} The harness runs the tests after your edit.`;
}

/** All the project's tests passed on the code as it is now. */
export function testsGreenNow(state: HarnessState, inputs: Map<string, unknown>): boolean {
	const { runs, writes } = verificationTimeline(state, inputs);
	const edit = Math.max(-1, ...writes.filter((w) => changesRun(w.path)).map((w) => w.seq));
	const told = [...runs.filter((r) => !r.masked), ...ownCheckRuns(state)].filter((r) => r.seq > edit && runsTests(r.command) && testFilter(r.command) === undefined).sort((a, b) => a.seq - b.seq);
	return !!told.at(-1)?.ok;
}

/** The task in focus was set aside before: what did not work then, so the same edits are not tried again. */
function secondTry(state: HarnessState, runId?: string): string {
	const active = focusOf(state.ledger, state.requirements, runId)?.active;
	if (!active?.parkedTimes) return "";
	const aside = [...active.evidence].reverse().find((e) => e.startsWith(SET_ASIDE));
	const why = aside && withoutPressure(aside.slice(SET_ASIDE.length)).trim();
	// Set aside over a build that has passed since: that trouble is over, and "a different way" would start it again.
	const last = verificationTimeline(state, toolInputsByCallId(state)).runs.filter((r) => !r.masked).at(-1);
	if (why?.includes(BUILD_FAILED_WAS) && last?.ok) return "";
	// The edits since have made every test pass: "did not get there" would send the model away from code that works.
	if (testsGreenNow(state, toolInputsByCallId(state))) return "";
	// Set aside for evidence nobody here can give: its code was not what failed.
	if (why && /^Missing (?:evidence for conditional exit|independent evidence)/.test(why)) return "";
	return ` You are back on ${active.id} after it was set aside${active.parkedTimes > 1 ? ` ${active.parkedTimes} times` : ""}${why ? ` (${why.slice(0, 260).replace(/\.$/, "")})` : ""}. The edits before that did not get there, so do not send them again.`;
}

/** A check that lacks only what the plan itself expected. The model can be wrong about its program or about its plan, and the
 *  harness knows which in neither case, so it shows both beside the request and asks. A real failure comes first. */
function guessMove(state: HarnessState, focus: Focus | undefined, editSeq: number): string | undefined {
	const reqs = state.requirements;
	const now = (key: string) => { const id = key.split("#")[0]!; return state.ledger.tasks[id]?.status !== "stale" && (!focus || focus.now.has(id)); };
	if (!reqs || Object.entries(reqs.checks ?? {}).some(([k, r]) => !r.ok && r.seq > editSeq && now(k))) return undefined;
	for (const [key, g] of Object.entries(reqs.guesses ?? {})) {
		if (g.seq < editSeq || !now(key)) continue;
		const [taskId, index] = key.split("#");
		const task = state.ledger.tasks[taskId!];
		const check = task?.checks?.[Number(index)];
		const about = reqs.items.filter((r) => r.id !== "done" && (check?.kind === "run" && check.for ? check.for === r.id : task?.covers?.includes(r.id)) && !isSettled(reqs.status[r.id]?.status) && reqs.status[r.id]?.reason.includes(PLAN_GUESS));
		if (!about.length) continue;
		const [reason, ...out] = g.detail.split("\n");
		const lines = out.filter((l) => l.trim());
		const shown = lines.length > 12 ? [...lines.slice(0, 8), `… (${lines.length - 11} more lines)`, ...lines.slice(-3)] : lines;
		// "r1 is right" answers a comparison; it does not say that the work is done.
		const done = state.messages.some((m) => m.kind === "assistant" && m.seq > g.seq && !m.toolCalls.length && m.text.trim() && !/\br\d+\b/i.test(m.text));
		const expected = reason!.split(", which the request does not state")[0]!;
		return `Next: ${done ? `check. You said the work is done, but ${expected}` : `compare. ${expected.replace(/^your/, "Your")}`} from \`${shortCommand(g.command)}\`. ${lines.length ? `The program printed:\n${shown.map((l) => `  ${l}`).join("\n")}\n` : "The program printed nothing. "}The expected text is your plan's, not the request's, so either one may be wrong. The request says: ${about.map((r) => `${r.id} "${clip(r.text, 400)}"`).join("; ")}. If the program does not do that, correct the program. If it does, reply "${about[0]!.id} is right" with the reason, in one line: the plan's text then no longer counts.`;
	}
	return undefined;
}

export function nextMoveLine(state: HarnessState, inputs: Map<string, unknown>, runId?: string): string | undefined {
	const plain = plainNext(state, inputs, runId);
	return plain && withRepeat(plain, state.said, sinceSaid(state, inputs));
}

/** What came of the message the model was given last: a source edit, or what its reply did instead. */
export function sinceSaid(state: HarnessState, inputs: Map<string, unknown>): SinceThen {
	const from = state.said?.seq ?? Infinity;
	const edits = verificationTimeline(state, inputs).writes.filter((w) => w.seq > from);
	if (edits.length) return { edited: [...new Set(edits.map((w) => `\`${w.path.split("/").pop()}\``))].slice(0, 3).join(", ") };
	const reply = state.messages.filter((m): m is Extract<Message, { kind: "assistant" }> => m.kind === "assistant" && (m.seq ?? 0) > from).at(-1);
	const calls = reply?.toolCalls ?? [];
	if (!calls.length) return {};
	if (calls.some((c) => isWriteToolCall(c.name, c.input ?? inputs.get(c.callId)))) return { did: "sent an edit that was not made" };
	const c = calls.at(-1)!;
	const input = asRecord(c.input ?? inputs.get(c.callId));
	const file = typeof input?.path === "string" ? input.path : undefined;
	return { did: RUN_COMMAND_TOOLS.test(c.name) && typeof input?.command === "string" ? `only ran \`${shortCommand(input.command)}\`` : file ? `only read \`${file.split("/").pop()}\`` : "only looked something up" };
}

/** Next without what is added when it is said again. */
export function plainNext(state: HarnessState, inputs: Map<string, unknown>, runId?: string): string | undefined {
	const chosen = nextMove(state, inputs, runId);
	const callers = callersBehind(state, inputs);
	if (chosen?.startsWith(FINISH_HEAD)) return callers ? `Next: one thing before the summary. ${callers}\nIf those lines are right as they are, say so and reply with the summary.` : chosen;
	const move = chosen && chosen + takenOut(state, inputs) + (callers && `\n${callers}`);
	const looks = looksNow(state, inputs);
	if (!looks.length) return move;
	return `${move ?? "Next: the last command failed. Correct what it names."}\nThe harness looked this up for the failure:\n${looks.join("\n")}`;
}

/** Lines that still use what an edit took away or changed. Those the failed build names already are left to the build. */
function callersBehind(state: HarnessState, inputs: Map<string, unknown>): string {
	const left = state.requirements?.callers ?? [];
	if (!left.length) return "";
	const build = tellingFailure(verificationTimeline(state, inputs).runs, -1);
	const named = new Set(build && !build.ok ? buildErrors(build.output).map((e) => `${e.path.split("/").pop()}:${e.line}`) : []);
	const rest = left.map((c) => ({ ...c, calls: c.calls.filter((p) => !named.has(`${p.path.split("/").pop()}:${p.line}`)) })).filter((c) => c.calls.length);
	return rest.length ? sayCallersLeft(rest, rest.every((c) => asksForForm(state, c))) : "";
}

/** The request states this function with its new parameters or return type. */
const asksForForm = (state: HarnessState, c: { name: string; owner?: string }): boolean =>
	(state.requirements?.items ?? []).some((r) => statedShapes(r.text).some((x) => !x.type && x.name === c.name && (!x.owner || !c.owner || x.owner === c.owner)));

/** A requirement whose code is known to be missing, with what is missing (completionChecks `notThere`). */
function notThereNow(state: HarnessState, focus: Focus | undefined): { id: string; text: string; lacks: string } | undefined {
	const reqs = state.requirements;
	const r = focus && reqs?.items.find((x) => focus.owned.includes(x.id) && reqs.status[x.id]?.reason.startsWith(NOT_THERE));
	return r && { id: r.id, text: r.text, lacks: reqs!.status[r.id]!.reason.slice(NOT_THERE.length) };
}

/** Replies since the last edit, or since this task came up, that only read, searched or ran something. */
function onlyLooked(state: HarnessState, inputs: Map<string, unknown>, since: number): number {
	let n = 0;
	for (let i = state.messages.length - 1; i >= 0; i--) {
		const m = state.messages[i]!;
		if ((m.seq ?? 0) <= since) break;
		if (m.kind !== "assistant" || !m.toolCalls.length) continue;
		if (m.toolCalls.some((c) => isWriteToolCall(c.name, c.input ?? inputs.get(c.callId)))) break;
		n++;
	}
	return n;
}
const LOOKED = 3;

/** What the request states and the code does not have. It leads once the build and the tests have had their say: green old
 *  tests are no reason to look again (nemotron tiers-r9-java-billing-3: 12 test runs, 10 replies without an edit). */
function notThereMove(state: HarnessState, inputs: Map<string, unknown>, focus: Focus | undefined): string | undefined {
	const r = notThereNow(state, focus);
	if (!r) return undefined;
	const looked = onlyLooked(state, inputs, focus!.active.startedSeq ?? 0) >= LOOKED;
	return `Next: write the code for ${r.id}. Looked up in the project just now: ${r.lacks}. The request says: "${clip(r.text.replace(/\s+/g, " ").trim(), 900)}"${looked ? "\nReading or running the tests again shows nothing new: they test the code as it was. Start with the first thing named above, in this reply." : ""}${/returns `|takes `/.test(r.lacks) ? " Change the lines that use it in the same reply." : ""} The harness builds and runs the tests after your edit.`;
}

/** The tool a reply has to use: what is missing is known for certain, and the last replies only looked. */
export function mustWrite(state: HarnessState, inputs: Map<string, unknown>, runId?: string): "write_file" | "edit_file" | undefined {
	const focus = focusOf(state.ledger, state.requirements, runId);
	const r = notThereNow(state, focus);
	// A failed build whose fix has been said three times with no edit since: what is missing is known here too.
	const again = state.said && state.said.idle >= LOOKED - 1 && !sinceSaid(state, inputs).edited ? plainNext(state, inputs, runId) : undefined;
	if (again && nextKey(again) === state.said!.key && /^Next: \S.* failed (?:at|with) /.test(again) && /becomes `|hange (?:\S+ )?line|line \d+ to `/.test(again)) return "edit_file";
	if (!focus || onlyLooked(state, inputs, focus.active.startedSeq ?? 0) < LOOKED) return undefined;
	// Only tests are missing, and Next asks for them: an edit of their file, when the run holds it.
	if (!r) {
		const file = /^Next: write the missing tests, in (\S+), in one edit/.exec(nextMove(state, inputs, runId) ?? "")?.[1];
		return !file ? undefined : collectWorkingFiles(state, inputs, HELD_FILES).some((f) => normPath(f.path) === normPath(file)) ? "edit_file" : undefined;
	}
	const last = verificationTimeline(state, inputs).runs.filter((x) => !x.masked).at(-1);
	return last && !last.ok ? undefined : /^no file declares /.test(r.lacks) ? "write_file" : "edit_file";
}

/** What was looked up on the code as it is, for a command that has not passed since. */
function looksNow(state: HarnessState, inputs: Map<string, unknown>): string[] {
	if (!state.looks?.length) return [];
	const { runs, writes } = verificationTimeline(state, inputs);
	const last = Math.max(-1, ...writes.filter((w) => changesRun(w.path)).map((w) => w.seq));
	const passed = [
		...runs.filter((r) => r.ok),
		...state.messages.flatMap((m) => (m.kind === "tool" && m.ok && RUN_COMMAND_TOOLS.test(m.name) ? [{ seq: m.seq, command: String(asRecord(inputs.get(m.callId))?.command ?? "") }] : [])),
		...Object.values(state.requirements?.checks ?? {}).filter((c) => c.ok),
	];
	return [...new Set(state.looks.filter((l) => l.seq > last && !passed.some((p) => p.seq > l.seq && p.command === l.after)).map((l) => l.text))].slice(-3);
}

function nextMove(state: HarnessState, inputs: Map<string, unknown>, runId?: string): string | undefined {
	if (allRequirementsMet(state, inputs)) {
		// One thing at a time: a known fault is corrected first, else the run ends (nemotron tiers-r4: told that the work is done
		// and to read the request once more, both solved runs spent two more turns on calls and ended without a summary).
		const left = alphabetNote(state, inputs) || libraryWarning(state, inputs, state.requirements?.items.map((r) => r.text).join(" ") ?? "") || (lostLines(state, inputs) && `\n${lostLines(state, inputs)}\n${ON_LOST}`) || keptValues(state, inputs) || comparedOutput(state, inputs);
		return left ? `Next: the checks pass, and one thing is left to look at.${left} If the request does not mean that, reply with a short summary and the run ends.` : `${finishMove(state)}${owedNote(state)}`;
	}
	const core = nextMoveCore(state, inputs, runId);
	if (!core) return core;
	// Classify only after selecting the recovery step. Changing the build
	// prefix earlier would bypass the repeated-failure ladder.
	const selected = repeatedFailureMove(state, inputs, core) ?? core;
	let diagnosis = "";
	if (/^Next: `[^`]+` (?:has )?failed/.test(core)) {
		const latest = verificationTimeline(state, inputs).runs.filter(r => !r.masked).at(-1);
		const errors = latest && !latest.ok ? buildErrors(latest.output) : [];
		if (errors.length && errors.every(e => isTestSourcePath(e.path))) diagnosis = " The errors are in test compilation. No test verdict is available from this build.";
	}
	// Beside a cause that is known there is one thing to do, not another way to look for (adv-focus-r34 T18-T24).
	const move = `${selected}${diagnosis}${/one known cause|Make exactly these changes/.test(selected) ? "" : secondTry(state, runId)}`;
	const again = repeatedCommand(state, inputs);
	// Not beside a red test run: there the tests are what failed, and the sentence is about another check.
	const elsewhere = /^Next: the test run /.test(core) ? undefined : testedElsewhere(state, inputs, core);
	const spent = programRunsSpent(state, inputs, runId, core);
	if (spent) return move.replace(/^Next: /, `Next: you have run the program ${spent} times since your last change, and the code is the same, so another run shows nothing new: change the code first. `);
	// A build or test that passed asks for no change (nemotron tiers-r2-java-slug T12-T16: "Change the code first" over
	// right code, five turns in turn, while the question was whether the code already does it).
	if (again?.ok && isVerificationCommand(again.command) && !verificationExitCanBeMasked(again.command) && !/ failed| fails| is red|is not met/.test(core.split("\"")[0]!)) return move.replace(/^Next: /, `Next: \`${shortCommand(again.command)}\` passes on the current code, and another run will say the same, so it need not run again. `);
	if (again) return move.replace(/^Next: /, `Next: you ran \`${shortCommand(again.command)}\` ${again.times} times since your last change and it printed the same each time, so running it again will print the same.${elsewhere ? ` ${elsewhere}` : ""} ${/^Next: (?:what is left of \S+ is a test|write the tests)/.test(core) ? "The next thing is" : "Change the code first."} `).replace("The next thing is what is left of", "What is left of").replace("The next thing is write the tests", "Write the tests");
	return elsewhere ? move.replace(/^Next: /, `Next: ${elsewhere} `) : move;
}

/** How many times the model started the program since the last change, once that is enough and a check the harness ran on
 *  the same code says what is wrong. The harness runs every check after an edit, so a third run shows nothing new.
 *  Undefined while Next itself asks for a run. */
export function programRunsSpent(state: HarnessState, inputs: Map<string, unknown>, runId?: string, core = nextMoveCore(state, inputs, runId)): number | undefined {
	if (!core || !/ is not met — |not changed this result|took away|the same check failed the same way|fails for one known cause/.test(core)) return undefined;
	const tools = state.messages.filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool");
	const lastWrite = Math.max(-1, ...verificationTimeline(state, inputs).writes.map((w) => w.seq));
	if (!Object.values(state.requirements?.checks ?? {}).some((r) => !r.ok && r.seq > lastWrite)) return undefined;
	const runs = tools.filter((m) => m.seq > lastWrite && RUN_COMMAND_TOOLS.test(m.name) && programStartedBy(String(asRecord(inputs.get(m.callId))?.command ?? ""))).length;
	return runs >= 2 ? runs : undefined;
}

/** The model's own latest run, when it is not a failing check's command and none of its inputs is one the failing
 *  check reads: what it shows is right, and the failure is elsewhere (nemotron adv-v10-plan-r30 T14–T26: it ran
 *  repos.csv ten times, saw right rows and blamed stale classes, while the failing check read tech_debt.xlsx). */
export function testedElsewhere(state: HarnessState, inputs: Map<string, unknown>, core?: string): string | undefined {
	const tools = state.messages.filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool");
	const lastWrite = Math.max(-1, ...tools.filter((m) => m.ok && isWriteToolCall(m.name, inputs.get(m.callId))).map((m) => m.seq));
	const mine = [...tools].reverse().find((m) => m.seq > lastWrite && RUN_COMMAND_TOOLS.test(m.name) && typeof asRecord(inputs.get(m.callId))?.command === "string" && /\bjava\b/.test(String(asRecord(inputs.get(m.callId))!.command)));
	if (!mine) return undefined;
	const failing = Object.values(state.requirements?.checks ?? {}).filter((r) => !r.ok && r.seq > lastWrite);
	if (!failing.length) return undefined;
	const files = (c: string) => [...c.matchAll(/(?:^|\s)([\w./-]+\.(?:csv|xlsx|xls|tsv|txt|json))(?=\s|$)/g)].map((m) => m[1]!);
	const ran = files(String(asRecord(inputs.get(mine.callId))!.command));
	if (!ran.length) return undefined;
	// It ran what one of the failing checks reads: that is the failure, and another check's input is no better (nemotron
	// adv-focus-r7, r8: with two checks red each run was answered with the other one's file, twelve turns in turn).
	if (failing.some((f) => files(f.command).length > 0 && files(f.command).every((x) => ran.includes(x)))) return undefined;
	const apart = failing.filter((f) => files(f.command).some((x) => !ran.includes(x)));
	const theirs = core ? apart.find((f) => core.includes(shortCommand(f.command))) : apart[0];
	if (!theirs) return undefined;
	const missing = files(theirs.command).filter((x) => !ran.includes(x));
	return `Your run of ${ran.map((r) => `\`${r}\``).join(", ")} does not show the failure: the failing check runs \`${shortCommand(theirs.command)}\`, on ${missing.map((r) => `\`${r}\``).join(", ")}.`;
}

/** The check results Next may be about: with one task in focus, that task's and the closed ones'. */
const checksNow = (state: HarnessState, focus: Focus | undefined) =>
	Object.entries(state.requirements?.checks ?? {}).filter(([k]) => !focus || focus.now.has(k.split("#")[0]!)).map(([, r]) => r);

interface KnownCause { text: string; keys: string[]; /** Every check with an option after an input fails for it, run or not. */ order?: boolean }

/** The cause of one check's failure when that is known, else the first cause known of any (`knownCauses`). */
export function knownCause(state: HarnessState, inputs: Map<string, unknown>, about?: (key: string) => boolean): KnownCause | undefined {
	const all = knownCauses(state, inputs);
	return (about && all.find((c) => c.keys.some(about))) ?? all[0];
}

/** The causes the harness has measured on the current code, each with the failing checks it explains:
 *  - options.probe: the options are not read where the checks put them;
 *  - a run stopped where it gave up, for every check that ended with the same line. Only one run in a round is stopped, so
 *    another check of the same failure used to be answered without it (nemotron adv-focus-r30 T15-T24: `path = "--sort=size"`
 *    was logged for one check while Next was about its neighbour, and said "trace the first differing value").
 *  - a method that gives a wrong value for the right input, for every check that printed that value (nemotron
 *    adv-focus-r31: the wrong size was chased once per check).
 *  - a row with an unreadable value that was kept, and a printing method called twice (`badRowKept`, `printedTwice`). */
function knownCauses(state: HarnessState, inputs: Map<string, unknown>): KnownCause[] {
	const reqs = state.requirements;
	const lastWrite = Math.max(-1, ...verificationTimeline(state, inputs).writes.filter((w) => isSourceEditPath(w.path)).map((w) => w.seq));
	const failing = Object.entries(reqs?.checks ?? {}).filter(([k, r]) => !r.ok && r.seq > lastWrite && state.ledger.tasks[k.split("#")[0]!]?.status !== "stale");
	const same = (keys: readonly string[]) => {
		const ids = [...new Set(keys.flatMap((k) => {
			const [id, i] = k.split("#");
			const task = state.ledger.tasks[id!];
			const def = task?.checks?.[Number(i)];
			return (def?.kind === "run" && def.for ? [def.for] : task?.covers ?? []).filter((r) => r !== "done");
		}))];
		return ids.length > 1 ? ` ${ids.slice(0, -1).join(", ")} and ${ids.at(-1)} all fail for this one reason: correct it once.` : "";
	};
	const out: KnownCause[] = [];
	const probe = reqs?.optionProbe;
	if (probe && probe.seq > lastWrite && failing.some(([, r]) => r.command === probe.command)) {
		const names = probe.options.map((o) => `\`${o}\``).join(" and ");
		const name = probe.path?.split("/").pop();
		const source = probe.path ? programFiles(state, inputs).find((f) => normPath(f.path) === normPath(probe.path!)) : undefined;
		const loop = source && probe.from && probe.end && probe.end - probe.from < 40 ? `\n${source.lines.slice(probe.from - 1, probe.end).map((l, i) => `${probe.from! + i === probe.stop ? "> " : "  "}${probe.from! + i}| ${l}`).join("\n")}\n` : "";
		const heard = `The harness ran \`${shortCommand(probe.command)}\` without ${names} and it printed exactly the same.`;
		if (probe.first?.differs) {
			const keys = failing.filter(([, r]) => optionsAfterInputs(r.command)).map(([k]) => k);
			const where = probe.stop
				? ` ${name} line ${probe.stop} ends the loop that reads them (lines ${probe.from}-${probe.end}) at the first argument that is not an option. Go on to the next argument there, so an option is read wherever it stands.`
				: probe.from ? ` The loop that reads them is at ${name} lines ${probe.from}-${probe.end}: have it look at every argument, wherever the options stand.` : " Have the code that reads them look at every argument, wherever the options stand.";
			out.push({ keys, order: true, text: `The cause: the options are read only in front of the input files. ${heard} With them in front it prints something else${probe.first.passes ? " and passes this check" : ""}.${where}${same(keys)}${loop}` });
		} else {
			const keys = failing.filter(([, r]) => r.command === probe.command).map(([k]) => k);
			out.push({ keys, text: `The cause: ${names} ${probe.options.length === 1 ? "changes" : "change"} nothing. ${heard}${probe.first ? " Putting them in front of the files makes no difference." : ""}${optionPath(state, inputs, probe.options, failing.find(([, r]) => r.command === probe.command)![1].detail) || ` Follow the option's value from where it is read${probe.from ? ` (${name} lines ${probe.from}-${probe.end})` : ""} to where it should be used.${loop}`}` });
		}
	}
	const crash = (r: { detail: string }) => /^Exception in thread "[^"]*" (.*)$/m.exec(r.detail)?.[1];
	// A run that gave up without a word gave up all the same (adv-focus-r40: exit 2, and nothing printed).
	const ended = (r: { detail: string }) => /non-zero exit/.test(r.detail.split("\n")[0]!) ? crash(r) ?? r.detail.split("\n").slice(1).map((l) => l.trim()).find((l) => l && !RUNTIME_NOISE.test(l) && !/^at\s/.test(l)) ?? "nothing printed" : undefined;
	const squeezed = tooSmallType(state, inputs, failing);
	if (squeezed) out.push({ keys: squeezed.keys, text: `${squeezed.text}${same(squeezed.keys)}` });
	// A crash is where its stack trace says, not at a message printed before it (recorded before `thrown`: four of four wrong).
	const stop = failing.find(([, r]) => r.stopped && ended(r) && (!crash(r) || r.stopped.thrown));
	// It gave up because a field was empty, and a method keeps the rows meant for that field in a list of its own (nemotron
	// adv-focus-r40 T58-T78: `rows.isEmpty()` ended the run, and `rows` was not among the variables shown).
	const field = stop && freshJavaFindings(state, inputs).find((f) => f.kind === "result-dropped" && f.type && !isTestSourcePath(f.path) && stop[1].stopped!.lines.some((l) => new RegExp(`\\bif\\s*\\(.*\\b${f.type!.split(":")[0]}\\s*\\.\\s*(?:isEmpty|size)\\s*\\(`).test(l)));
	if (stop && field) {
		const own = field.type!.split(":")[0]!;
		const keys = failing.filter(([k, r]) => k === stop[0] || r.stopped?.line === stop[1].stopped!.line || ended(r) === ended(stop[1])).map(([k]) => k);
		out.push({ keys, text: `The cause: the harness ran \`${shortCommand(stop[1].command)}\` again, and it ended at ${stop[1].stopped!.path.split("/").pop()} line ${stop[1].stopped!.line} because \`${own}\` was empty. ${renderFinding(field)}${same(keys)}` });
	} else if (stop) {
		const keys = failing.filter(([k, r]) => k === stop[0] || ended(r) === ended(stop[1])).map(([k]) => k);
		const own = `The harness ran \`${shortCommand(stop[1].command)}\` again and stopped it`;
		out.push({ keys, text: `${stop[1].stopped!.thrown && stop[1].traced ? stop[1].traced : renderStop(stop[1].stopped!).replace("The harness ran it again and stopped it", own)}${same(keys)}` });
	}
	// The followed row was gone after the method that read it, and what that method returns is thrown away.
	const gone = field ? [] : failing.filter(([, r]) => /After them nothing held it any more/.test(r.traced ?? ""));
	const thrownAway = gone.length ? freshJavaFindings(state, inputs).find((f) => f.kind === "result-dropped" && !isTestSourcePath(f.path)) : undefined;
	if (thrownAway) {
		const keys = gone.map(([k]) => k);
		const row = /followed the row of (`[^`]*`)/.exec(gone[0]![1].traced!)?.[1];
		out.push({ keys, text: `The cause: the harness ran \`${shortCommand(gone[0]![1].command)}\` again${row ? `, and the row of ${row} was read and then gone` : " and followed a missing row"}. ${renderFinding(thrownAway)}${same(keys)}` });
	}
	// The followed row went into a list, and another variable of the same name is the one that is read.
	for (const f of freshJavaFindings(state, inputs).filter((x) => x.kind === "hides-field" && !isTestSourcePath(x.path))) {
		const mine = failing.filter(([, r]) => (r.traced?.includes(`put it into \`${f.name}\``) || r.traced?.includes(`It is in \`${f.name}\`,`)));
		const keys = mine.map(([k]) => k);
		const row = /followed the row of (`[^`]*`)/.exec(mine[0]?.[1].traced ?? "")?.[1];
		if (keys.length) out.push({ keys, text: `The cause: the harness ran \`${shortCommand(mine[0]![1].command)}\` again${row ? ` and followed ${row}` : ""}: it went into \`${f.name}\` and never came out. ${renderFinding(f)}${same(keys)}` });
	}
	const wrong = stop ? undefined : wrongMethodCause(state, inputs, failing, lastWrite, same);
	for (const c of [wrong, badRowKept(state, inputs, failing), printedTwice(state, inputs, failing)]) if (c) out.push(c === wrong ? c : { ...c, text: `${c.text}${same(c.keys).replace("all fail for this one reason: correct it once.", "all show it: correct it once.")}` });
	// A recorded run says more than any reading of the source, and less than a cause measured for certain.
	// A message that is printed and says too little: the line that makes it, not the way of the value it leaves out.
	for (const [k, r] of failing) {
		const said = out.some((c) => c.keys.includes(k)) || !r.traced ? undefined : messageCause(state, r, inputs);
		if (said?.place) out.push({ keys: [k], text: said.text.trim() });
	}
	for (const [k, r] of failing) if (r.traced && !out.some((c) => c.keys.includes(k))) out.push({ keys: [k], text: r.traced });
	return out;
}

/** A row whose value cannot be read, printed as if it could: which row, what the program made of it, and the lines that turn
 *  an unreadable text into an ordinary number (nemotron adv-focus-r37 T24-T33, T43-T50: `not-a-size` came out as `0 B`; Next
 *  named a counter nobody reads, and not the row). */
function badRowKept(state: HarnessState, inputs: Map<string, unknown>, failing: ReadonlyArray<[string, { command: string; detail: string; stderr?: string }]>): KnownCause | undefined {
	const facts = state.messages.find((m) => m.kind === "user" && m.text.startsWith("Project facts"));
	if (!failing.length || !facts || !("text" in facts)) return undefined;
	const blocks = [...fullFileBlocks(facts.text)].filter(([p]) => /\.csv$/i.test(p));
	const bad = new Map(Object.values(state.ledger.tasks).filter((t) => t.status !== "stale").flatMap((t) => (t.checks ?? []).flatMap((c) => (c.kind === "run" && c.message && !c.message.count && c.message.has.length > 1 ? [[c.message.has[0]!, c.message.has[1]!] as const] : []))));
	for (const [value, file] of bad) {
		const block = blocks.find(([p]) => p.split("/").pop() === file);
		const row = block && csvData(file, block[1].join("\n"))?.rows.find((r) => Object.values(r.values).includes(value));
		const cells = row ? Object.values(row.values).filter((v) => v && v !== value) : [];
		if (!row || !cells.length) continue;
		// The same row with a good value in another file is printed rightly.
		if (blocks.some(([p, ls]) => csvData(p, ls.join("\n"))?.rows.some((r) => { const v = Object.values(r.values); return !v.includes(value) && cells.every((c) => v.includes(c)); }))) continue;
		// The row itself, all its other cells in one line, and never the bad value: with it the line is the message about it.
		// What came on stderr is a message about the row, not the row (nemotron adv-focus-r41 T10-T19: "Skipped eta in …: bad
		// filesize value" was quoted as the row printed as a good one). With both streams in one, a line that says so in words
		// and has no number is taken for a message too.
		const lineOf = (r: { command: string; detail: string; stderr?: string }) => {
			const body = r.detail.split("\n").slice(1).join("\n");
			const by = byStream(r.command, body, r.stderr);
			const numbered = (l: string) => /\d/.test(cells.reduce((t, c) => t.split(c).join(" "), l));
			return (by?.stdout ?? body.split("\n").map((l) => l.trim()).filter((l) => numbered(l) || !/\b(?:skip\w*|invalid|bad|malformed|cannot|could not|unparse\w*|error|warn\w*|ignor\w*)\b/i.test(l))).find((l) => cells.every((c) => l.includes(c)) && !l.includes(value));
		};
		const hits = failing.flatMap(([k, r]) => { const line = lineOf(r); return line ? [{ k, line }] : []; });
		if (!hits.length) continue;
		const line = hits[0]!.line;
		const rest = cells.reduce((l, c) => l.split(c).join(" "), line);
		const made = [...rest.matchAll(/(?<![\w.])-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
		const files = programFiles(state, inputs).map((f) => ({ path: f.path, text: f.lines.join("\n") }));
		const from = files.length ? (languageOf(files[0]!.path)?.fallbacks?.(files) ?? []).filter((f) => made.includes(f.value)) : [];
		const at = (p: string) => p.split("/").pop()!;
		const quote = (p: string, n: number) => files.find((f) => f.path === p)!.text.split("\n")[n - 1]!.trim();
		const head = `\`${value}\` (${file} line ${row.line}) cannot be read, and the program prints its row as a good one: "${clip(line, 200)}".`;
		if (!from.length) return { keys: hits.map((h) => h.k), text: `${head} The code took the value for ${made.length === 1 ? `\`${made[0]}\`` : "an ordinary number"}; the lines that do it could not be told from the text. Find where that column is turned into a number, and report the row there instead of keeping it.` };
		const f = from[0]!;
		const where = from.map((x) => `\`${x.method}\` in ${at(x.path)} line${x.lines.length === 1 ? "" : "s"} ${x.lines.join(", ")} (\`${quote(x.path, x.lines[0]!)}\`)`);
		const test = from.length === 1 ? f.tests[0] : undefined;
		return { keys: hits.map((h) => h.k), text: `The cause: ${head} ${from.length === 1 ? `${where[0]} answers \`${f.value}\` for a text it cannot read` : `Each of these answers \`${f.value}\` for a text it cannot read: ${where.join("; ")}. One of them reads this value, and it`}, so nothing after it can tell the row from a real ${f.value}.${test ? ` ${at(test.path)} line ${test.line} \`${test.text}\` is the program's test for a bad value, and ${f.value} does not meet it: return a negative number instead.` : " Return a value no good row can have, or throw, and leave the row out where that value arrives."}` };
	}
	return undefined;
}

/** Rows that come out twice because the method that prints them is called twice (nemotron adv-focus-r37 T16-T23: once in
 *  front of the capture and once inside it; Next said "printed 2 times" and named no place). */
function printedTwice(state: HarnessState, inputs: Map<string, unknown>, failing: ReadonlyArray<[string, { command: string; detail: string }]>): KnownCause | undefined {
	const keys = failing.filter(([, r]) => /" printed [2-9] times, expected once/.test(r.detail.split("\n")[0]!)).map(([k]) => k);
	const files = keys.length ? programFiles(state, inputs).map((f) => ({ path: f.path, text: f.lines.join("\n") })) : [];
	if (!files.length) return undefined;
	// A class the run left as it was is held only in the project facts.
	const facts = state.messages.find((m) => m.kind === "user" && m.text.startsWith("Project facts"));
	const written = verificationTimeline(state, inputs).writes;
	const others = facts && "text" in facts ? [...fullFileBlocks(facts.text)].filter(([p]) => languageOf(p) && !files.some((f) => samePath(f.path, p)) && !written.some((w) => samePath(w.path, p))).map(([p, ls]) => ({ path: p, text: ls.join("\n") })) : [];
	const calls = languageOf(files[0]!.path)?.repeatedPrints?.(files, others) ?? [];
	// Two such places: the output does not say which.
	if (calls.length !== 1) return undefined;
	const c = calls[0]!;
	const at = (p: string) => p.split("/").pop()!;
	return { keys, text: `The cause: ${c.texts ? `${c.texts.map((t, i) => `\`${t}\` (line ${c.lines[i]})`).join(" and ")} in ${at(c.path)} make the same call` : `\`${c.text}\` stands in ${at(c.path)} at lines ${c.lines.join(" and ")}`}, and both run. \`${c.method}\` prints its rows itself (${at(c.prints.path)} line ${c.prints.line}), so each call puts them out once more. ${c.drop ? `Delete line ${c.drop.line}: ${c.drop.why}.` : "Keep the one whose output the program uses, and delete the other."}` };
}

/** What becomes of options that change nothing: nothing looks for them, their branch is empty, or what they set is not used. The
 *  loop that reads them is right in the last case and is not what to correct (nemotron adv-focus-r35 T16-T20). */
function optionPath(state: HarnessState, inputs: Map<string, unknown>, options: readonly string[], detail: string): string {
	const files = programFiles(state, inputs);
	const said = options.map((o) => {
		const word = o.replace(/^--/, "").split("=")[0]!;
		if (files.length && !files.some((f) => f.lines.some((l) => [...l.matchAll(/"((?:[^"\\]|\\.)*)"/g)].some((m) => new RegExp(`(?:^|[^\\w])${word}(?:$|[^\\w])`).test(m[1]!))))) return `Nothing in the program looks for \`--${word}\`: read it where the arguments are read, and use it.`;
		for (const f of files) {
			const use = languageOf(f.path)?.program?.optionUse?.(f.lines.join("\n"), o);
			const name = f.path.split("/").pop()!;
			if (!use) continue;
			if (use.kind === "empty") return `${name} line ${use.line} looks for \`${o}\`, and its branch does nothing: keep the choice in a variable there, and use it where it matters.`;
			const own = `${name} line ${use.line} sets \`${use.name}\` for \`${o}\``;
			return use.kind === "unused" ? `${own}, which is right, and nothing reads \`${use.name}\` after it: use it in the code that has to act on it.` : `${own}, which is read again on line${use.uses!.length === 1 ? "" : "s"} ${use.uses!.slice(0, 6).join(", ")}: what is wrong is there or after it, not in the lines that read the arguments.`;
		}
		return "";
	});
	if (said.some((x) => !x)) return "";
	const printed = detail.split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
	const printer = printed.map((l) => rowPrinters(l, files.map((f) => ({ path: f.path, lines: f.lines, own: true })))[0]).find(Boolean);
	return ` ${said.join(" ")}${printer ? ` What the run printed comes from ${printer.file.split("/").pop()} line ${printer.line}.` : ""}`;
}

/** A right number that does not fit the type it goes through. The data says which type that is, so the harness names it and
 *  every line on the value's way that has to change (nemotron adv-focus-r34 T20-T25: a total of 2.16 billion went through
 *  `int` in two places; the lines were in the request, and what made them wrong was not). Only lines the printed value
 *  really passes are named: they are followed back from the print. */
const saturated = (files: ReadonlyArray<{ path: string; text: string }>) => (files.length ? languageOf(files[0]!.path)?.saturating?.(files) ?? [] : []);

function tooSmallType(state: HarnessState, inputs: Map<string, unknown>, failing: ReadonlyArray<[string, { command: string; detail: string }]>): { text: string; keys: string[] } | undefined {
	const files = programFiles(state, inputs).map((f) => ({ path: f.path, lines: f.lines, text: f.lines.join("\n") }));
	for (const [key, r] of failing) {
		const printed = r.detail.split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
		for (const want of missingOf(r.detail)) {
			// The same line with other numbers: an overflow makes the number much longer, too far off for closestLine.
			const words = (l: string) => l.replace(/-?\d+(?:\.\d+)?(?:E[+-]?\d+)?(?:\s*[KMGT]?B\b)?/gi, "#");
			const got = closestLine(want, printed) ?? printed.find((l) => l !== want && /[a-z]{3}/i.test(words(l)) && words(l) === words(want));
			const data = got ? neededType(want, got) : undefined;
			if (!got || !data) continue;
			const sites = [
				...messageSites(got, files).map((s) => ({ path: s.path, line: s.line, exprs: s.values.filter((v) => !want.includes(v.printed) || v.printed.trim() === data.got || data.got.startsWith(`${v.printed.trim()} `)).map((v) => v.expr) })),
				...rowPrinters(want, files.map((f) => ({ ...f, own: true }))).map((p) => ({ path: p.file, line: p.line, exprs: printPattern(statementAt(files.find((f) => f.path === p.file)!.lines, p.line))?.args ?? [] })),
			];
			// Exactly the largest `int`: a decimal number was turned into one, which stops there; a sum would have wrapped round.
			// The value may have gone through a printed text since, so the places are looked for in the whole program.
			const stopped = data.need === "long" && /(?<!\d)2147483647(?!\d)/.test(data.got);
			for (const site of stopped ? [...sites, undefined] : sites) {
				const places = !site ? saturated(files) : site.exprs.flatMap((expr) => languageOf(site.path)?.narrowings?.(files, { path: site.path, line: site.line, expr }, data.need) ?? []);
				const unique = places.filter((p, i) => places.findIndex((x) => x.path === p.path && x.line === p.line) === i);
				if (!unique.length) continue;
				const size = data.need === "long" ? `about ${Math.round(data.value).toLocaleString("en-US")}, and an \`int\` holds at most 2,147,483,647` : `${data.value}, and a whole-number type cuts off what is after the point`;
				const why = unique.every((p) => p.why === unique[0]!.why) ? unique[0]!.why : undefined;
				const list = unique.slice(0, 6).map((p) => `${p.path.split("/").pop()} line ${p.line}${!site && why ? "" : ` ${p.why}`}: \`${clip(p.text, 160)}\` → \`${clip(p.fixed, 160)}\``).join("\n");
				const keys = failing.filter(([k, x]) => k === key || x.detail.split("\n").slice(1).some((l) => l.trim() === got)).map(([k]) => k);
				return { keys, text: `The cause: \`${data.got}\` is printed where \`${data.want}\` belongs, because the number does not fit its type. The right number is ${size}. ${site ? "On its way to the print it goes through" : `The program turns a decimal number into an \`int\`${why ? `: each of these lines ${why}` : " here"}`}:\n${list}\n${site ? `Use \`${data.need}\` in ${unique.length === 1 ? "that place" : "all of these places, in one edit"}.` : `Change ${unique.length === 1 ? "it" : "all of these, in one edit per file"}.`}` };
			}
		}
	}
	return undefined;
}

function wrongMethodCause(state: HarnessState, inputs: Map<string, unknown>, failing: ReadonlyArray<[string, { command: string; detail: string }]>, lastWrite: number, same: (keys: readonly string[]) => string): { text: string; keys: string[] } | undefined {
	const p = Object.values(state.requirements?.valueProbes ?? {}).filter((x) => !x.right && x.seq > lastWrite && failing.some(([, r]) => r.command === x.command)).sort((a, b) => b.seq - a.seq)[0];
	if (!p) return undefined;
	// A bare number (`0`) can be in any output: then only the check it was measured for.
	const shown = /\d[\d.]*\s*[A-Za-z]/.test(p.returned) && !p.returned.startsWith("threw ") ? p.returned.trim() : undefined;
	const token = shown && new RegExp(`(?<![\\w.])${shown.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\w)`);
	const keys = failing.filter(([, r]) => r.command === p.command || (token && r.detail.split("\n").slice(1).some((l) => token.test(l)) && !lackedIn(r.detail.split("\n")[0]!).includes(shown!))).map(([k]) => k);
	// The method itself, so the fix needs no read.
	const lines = collectWorkingFiles(state, inputs, HELD_FILES).find((f) => normPath(f.path) === normPath(p.path))?.lines ?? [];
	const from = lines.findIndex((l) => new RegExp(`\\bstatic\\b[^=;(]*\\b${p.method}\\s*\\(`).test(l)) + 1;
	const block = from ? blockAround(lines.join("\n"), from) : undefined;
	const code = block && block.to - from < 40 ? `\n${lines.slice(from - 1, block.to).map((l, i) => `  ${from + i}| ${l}`).join("\n")}\n` : "";
	const good = Object.values(state.requirements?.valueProbes ?? {}).filter((x) => x.right && x.seq > lastWrite && x.command === p.command && x.path === p.path).map((x) => `\`${x.method}(${x.input})\` returned \`${x.returned}\``);
	return { keys, text: `The cause: ${wrongMethod(p, `${p.path.split("/").pop()}${from ? ` line ${from}` : ""}`)}${good.length ? ` ${good.join(" and ")}, which is right: leave that as it is.` : ""}${same(keys)}${code}` };
}

/** Two runs on the current code with the same arguments in another order that printed different things: the order is what
 *  the program gets wrong (nemotron adv-focus-r30 T44-T45: it saw both outputs and went on reading the sort). */
function orderOfArguments(state: HarnessState, inputs: Map<string, unknown>, failing: { command: string; detail: string; seq: number }): string {
	if (failing.detail.length > 1150) return "";
	const lastWrite = Math.max(-1, ...verificationTimeline(state, inputs).writes.map((w) => w.seq));
	const theirs = printedText(failing.detail.split("\n").slice(1).join("\n"));
	for (const m of state.messages) {
		if (m.kind !== "tool" || m.seq <= lastWrite || !RUN_COMMAND_TOOLS.test(m.name)) continue;
		const command = String(asRecord(inputs.get(m.callId))?.command ?? "").split(/\s*;\s*echo\b/)[0]!;
		if (!reordered(command, failing.command) || printedText(m.output) === theirs) continue;
		return ` You ran the same arguments in another order, \`${shortCommand(command)}\`, and it printed something else: \`${clip(m.output.split("\n").filter((l) => l.trim() && !/^exit \d+$/.test(l)).slice(-2).join(" / "), 200)}\`. The program depends on the order of its arguments, and the check's order is the one it has to take.`;
	}
	return "";
}

/** A failing check or the request's example, run on the current code, whose output reports one of its own `--`
 *  options as a file it could not use: the printed line, the command, and the code lines that take that option only
 *  as a whole argument (`equals("--top")`, `case "--top":`) when the command writes it with `=`. */
export function optionMisreadMove(state: HarnessState, inputs: Map<string, unknown>, editSeq: number, focus?: Focus): string | undefined {
	const runs: Array<{ command: string; output: string }> = [];
	const ex = state.requirements?.example;
	if (ex && !ex.ok && ex.seq > editSeq && !focus?.later.size) runs.push({ command: ex.command, output: ex.output });
	for (const r of checksNow(state, focus)) if (!r.ok && r.seq > editSeq) runs.push({ command: r.command, output: r.detail });
	for (const run of runs) {
		const options = [...new Set([...run.command.matchAll(/(?<![\w-])(--[a-z][\w-]*(?:=[^\s'"|;&]*)?)/gi)].map((m) => m[1]!))];
		for (const line of run.output.split("\n").map((l) => l.trim())) {
			const option = options.find((o) => line.includes(o));
			if (!option || !PATH_REJECTED.test(line)) continue;
			const name = option.split("=")[0]!;
			const held = collectWorkingFiles(state, inputs, HELD_FILES).filter((f) => languageOf(f.path));
			const whole = held.flatMap((f) => f.lines.map((text, i) => ({ file: f.path.split("/").pop()!, n: i + 1, text: text.trim() })))
				.filter((x) => new RegExp(`(?:equals(?:IgnoreCase)?\\(\\s*"${name}"\\s*\\)|case\\s+"${name}"\\s*:)`).test(x.text))
				.slice(0, 2);
			const code = option.includes("=") && whole.length
				? ` ${whole.map((x) => `${x.file} line ${x.n} (\`${x.text.slice(0, 120)}\`)`).join(" and ")} take${whole.length === 1 ? "s" : ""} \`${name}\` only as a whole argument, so \`${option}\`, written with \`=\` as the request writes it, does not match and goes on as a path.`
				: " The code that collects input paths took it: handle options (arguments starting with `--`) first, and pass only the others on as paths.";
			return `Next: \`${shortCommand(run.command)}\` printed \`${line.slice(0, 200)}\`: the program read the option \`${option}\` as an input file.${code} Every check that passes \`${option}\` fails on this.`;
		}
	}
	return undefined;
}

/** The model's latest commands, when it ran the same one 2+ times with the same output and nothing changed a file in
 *  between (nemotron adv-v10-plan-r29 T11–T13: the same `java … repos.csv` three times, printing no rows each time). */
const NOT_RERUN = "\u0000not-rerun";

export function repeatedCommand(state: HarnessState, inputs: Map<string, unknown>): { command: string; times: number; ok: boolean } | undefined {
	const changed = new Set((state.fileChanges ?? []).filter((r) => r.changes.some((c) => !c.unsaved && !c.ownTool)).map((r) => r.seq));
	const same = (o: string) => o.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds)\b/g, "").replace(/\s+/g, " ").trim();
	let first: { command: string; output: string; ok: boolean } | undefined;
	let times = 0;
	const tools = state.messages.filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool");
	for (let i = tools.length - 1; i >= 0; i--) {
		const m = tools[i]!;
		const input = inputs.get(m.callId);
		if (m.ok && isWriteToolCall(m.name, input)) break;
		if ([...changed].some((seq) => seq >= m.seq && (i === tools.length - 1 || seq < tools[i + 1]!.seq))) break;
		if (!RUN_COMMAND_TOOLS.test(m.name)) continue;
		if (/^(Refused by|Blocked:|Refused:)/.test(m.output)) continue;
		const cmd = asRecord(input)?.command;
		if (typeof cmd !== "string") break;
		// The harness's own answer to an identical re-send ("Not re-run: … identical earlier call") is a repeat of that
		// command, not a different output: counting it by its text broke the streak after every answer (nemotron adv-r36
		// minimal-c: seven re-sends of one check, the repeat note only in the last request).
		if (/^Not re-run:/.test(m.output)) {
			if (!first) {
				first = { command: cmd.trim(), output: NOT_RERUN, ok: m.ok };
				times = 1;
			} else if (cmd.trim() === first.command) times++;
			else break;
			continue;
		}
		if (!first) {
			first = { command: cmd.trim(), output: same(m.output), ok: m.ok };
			times = 1;
		} else if (cmd.trim() === first.command && (first.output === NOT_RERUN || same(m.output) === first.output)) times++;
		else break;
	}
	return first && times >= 2 ? { command: first.command, times, ok: first.ok } : undefined;
}

/** What stands between the program and the method the plan's later tasks build on. */
export function sharedMissing(d: { status: string; name?: string; path?: string; line?: number }): string {
	const at = `\`${d.name}\` (${d.path?.split("/").pop()} line ${d.line})`;
	return d.status === "private" ? `${at} is private, so the program cannot call it` : d.status === "unused" ? `${at} is there, but the program does not call it` : "no method like it is there yet";
}

/** The first task works, and what the later ones build on is not in place: that comes before any new feature. */
function sharedMove(state: HarnessState, focus: Focus | undefined): string | undefined {
	const d = state.requirements?.design;
	if (!d || !focus || d.taskId !== focus.active.id || !["missing", "private", "unused"].includes(d.status)) return undefined;
	if (focus.owned.some((r) => !isSettled(state.requirements!.status[r]?.status))) return undefined;
	const how = d.status === "missing" ? "Write it" : d.status === "private" ? "Make it callable" : "Keep it";
	return `Next: ${focus.active.id} does what it should. The tasks after it build on \`${d.signature}\` from your plan, and ${sharedMissing(d)}. ${how}, and have the code that needs this data take it from what the method returns, so that the result stays the same. The harness builds and checks again after your edit, then brings up the next task.`;
}

/** A default can constrain the first task even when the option belongs to a later one. */
function defaultOrder(state: HarnessState): string {
	for (const item of state.requirements?.items ?? []) {
		const clause = item.text.split(/(?<=[.!?;])\s+/).find(s =>
			/\bdefault\b/i.test(s) && /\b(?:keep|preserve|retain)s?\s+(?:the\s+)?(?:original\s+)?input order\b/i.test(s));
		if (clause) return ` ${item.id}: ${clip(clause, 160)}`;
	}
	return "";
}

/** Quote a unique current sort call as a location to inspect. Its reachability is unknown. */
function orderDetail(state: HarnessState, inputs: Map<string, unknown>, command: string): string {
	if (/(?:^|\s)["']?--(?:sort|order)\b/i.test(command)) return "";
	const rule = defaultOrder(state);
	if (!rule) return "";
	const sites = collectWorkingFiles(state, inputs, HELD_FILES).flatMap(f => {
		if (!languageOf(f.path) || isTestSourcePath(f.path)) return [];
		return blankStringsAndComments(f.lines.join("\n")).split("\n").flatMap((line, i) =>
			/\.\s*sort(?:ed)?\s*\(/.test(line) ? [` ${f.path.split("/").pop()} line ${i + 1}: \`${clip(f.lines[i]!.trim(), 140)}\`.`] : []);
	});
	return rule + (sites.length === 1 ? sites[0] : "");
}

/** The first piece of code is what the later tasks build on, so its Next says what they need from it. */
function sharedPart(state: HarnessState): string {
	if (!focusOf(state.ledger, state.requirements, state.requirements?.runId) || Object.values(state.ledger.tasks).some((t) => t.status === "done")) return "";
	const shared = planAnalysis(state)?.shared;
	if (!shared) return "";
	// Only a method is asked for by name. The plan's prose holds the later tasks' work too ("merged, deduped, sorted"), and
	// quoting it here had the first task sort rows that must keep their order (nemotron adv-focus-r20 T2, T12-T21).
	const paths = [
		...state.messages.flatMap((m) => (m.kind === "user" ? (m.factsFiles ?? []).map((f) => f.path) : [])),
		...Object.values(state.ledger.tasks).flatMap((t) => t.steps.flatMap((s) => [s.signal?.path ?? "", ...s.text.split(/[\s`"'(),]+/)])),
	];
	const method = paths.map((p) => languageOf(p)?.shared).find(Boolean)?.signature(shared);
	const order = /\b(?:sort|order)(?:ed|ing|s)?\b/i.test(shared) ? defaultOrder(state) : "";
	return `${method ? ` The later tasks get their data from \`${method.text}\`, from your plan: write that method now, have it return the data, and let the code that needs the data take it from there.` : ""}${order ? ` Keep the shared data in input order until sorting is requested.${order}` : ""}`;
}

/** The build tool, or something it needs, could not be downloaded: nothing can be built, so that comes before the code. It
 *  holds until something was built, or a file changed. */
function unavailableMove(state: HarnessState, inputs: Map<string, unknown>): string | undefined {
	const note = [...state.messages].reverse().find((m) => m.kind === "system" && m.rule === "tool.unavailable");
	if (note?.kind !== "system" || !note.move) return undefined;
	const { runs, writes } = verificationTimeline(state, inputs);
	return [...runs, ...writes].some((x) => x.seq > note.seq!) ? undefined : `Next: ${note.move}`;
}

/** The latest run, on the code as it is, did not end: where it stood is what to change, and a longer limit is not. */
function stuckMove(state: HarnessState, inputs: Map<string, unknown>): string | undefined {
	const last = Math.max(-1, ...verificationTimeline(state, inputs).writes.filter((w) => changesRun(w.path)).map((w) => w.seq));
	const verdicts = new Map(state.verdicts.map((v) => [v.seq, v.command]));
	const runs = state.messages.flatMap((m) => {
		if (m.kind === "tool" && RUN_COMMAND_TOOLS.test(m.name) && m.seq > last) return [{ seq: m.seq, command: String(asRecord(inputs.get(m.callId))?.command ?? ""), output: m.output }];
		return m.kind === "system" && m.seq !== undefined && m.seq > last && verdicts.has(m.seq) ? [{ seq: m.seq, command: verdicts.get(m.seq)!, output: m.text }] : [];
	});
	for (const c of Object.values(state.requirements?.checks ?? {})) if (c.seq > last) runs.push({ seq: c.seq, command: c.command, output: c.detail });
	const run = runs.sort((a, b) => a.seq - b.seq).at(-1);
	const at = run?.output.indexOf(STUCK_MARK) ?? -1;
	if (!run || at < 0) return undefined;
	const said = run.output.slice(at + STUCK_MARK.length).replace(/^\. ?/, "").split("]\n")[0]!.replace(/\]$/, "");
	const after = /timed out after (\d+s)/.exec(run.output)?.[1];
	const slow = said.startsWith("It was still printing");
	return `Next: \`${shortCommand(run.command)}\` did not end by itself${after ? ` and was stopped after ${after}` : ""}. ${said}\n${slow ? "If it is to go on that long, run a smaller part of it (one test file). Else find what repeats." : "A longer limit does not help. Change the code, or the test, so that this ends; then run it again."}`;
}

/** The way the harness last chose for a file that small edits do not mend, until that file is written again. */
function anotherWay(state: HarnessState, inputs: Map<string, unknown>, last: { ok: boolean; output: string; seq: number } | undefined): string | undefined {
	const way = last && !last.ok ? approachesGiven(state).at(-1) : undefined;
	if (!last || !way || verificationTimeline(state, inputs).writes.some((w) => w.seq > way.seq && samePath(w.path, way.file))) return undefined;
	const errors = buildErrors(last.output);
	const hints = state.compileHints?.[last.seq] ?? [];
	const said = new Set<string>();
	const lines = errors.flatMap((e) => {
		const h = hintOf(e, errors, hints);
		const text = `${e.message}${e.detail.symbol ? ` (${e.detail.symbol})` : ""}.${h ? ` ${h.fix}` : ""}`;
		if (said.has(text)) return [];
		said.add(text);
		return [`- ${e.path.split("/").pop()} line ${e.line}: ${text}`];
	});
	return lines.length ? approachMove(way.file, way.how, lines.slice(0, 6).join("\n")) : undefined;
}

function nextMoveCore(state: HarnessState, inputs: Map<string, unknown>, runId?: string): string | undefined {
	const missing = unavailableMove(state, inputs) ?? stuckMove(state, inputs);
	if (missing) return missing;
	const ids = (runId === undefined ? state.ledger.order : tasksOfRun(state.ledger, runId)).filter((id) => state.ledger.tasks[id]?.origin !== "divergence");
	const hasFacts = state.messages.some((m) => m.kind === "user" && m.text.startsWith("Project facts"));
	// No board: a plan owed, or a failed build (its fix is the next move with or without a plan), or nothing.
	// A plan is owed, but files have changed and the build is broken: the build comes first. The turns in which only a plan
	// can be sent are over by then (nothing could be written in them), and asking again changed nothing (nemotron
	// adv-v8-r1: "send your plan" through six failed builds).
	const broken = (): boolean => {
		const { runs, writes } = verificationTimeline(state, inputs);
		const last = runs.filter((r) => !r.masked).at(-1);
		return !!last && !last.ok && writes.some((w) => isSourceEditPath(w.path)) && !!failedBuildMove(state, inputs, 0);
	};
	const form = !ids.length ? [...state.messages].reverse().find((m) => m.kind === "system" && (m.rule === "plan.first" || m.rule === "plan.returned")) : undefined;
	if (form?.kind === "system" && form.text === SHARED_ASKED && planFirstOwed(state)) return "Next: reply with the one SHARED line asked for above; the plan itself is kept.";
	if (form?.kind === "system" && form.rule === "plan.returned" && planFirstOwed(state)) return "Next: correct the issues listed above and resend the complete plan in the same form.";
	if (!ids.length) return planFirstOwed(state) && !broken() ? `Next: ${planIsText(state) ? "write your plan, in the form shown above" : "send your plan — one task_replace call"}.${hasFacts ? " The project facts above hold every file and input it needs; no read comes first." : ""}` : anotherWay(state, inputs, verificationTimeline(state, inputs).runs.at(-1)) ?? brokenByEdit(state, inputs, editThenBuild(failedEditMove(state, inputs), failedBuildMove(state, inputs, 0)));
	const tasks = ids.map((id) => state.ledger.tasks[id]!).filter((t) => t.status !== "stale");
	const library = libraryMove(state);
	if (library) return library;
	const since = Math.min(...tasks.map((t) => t.createdSeq ?? 0));
	const { runs, writes } = verificationTimeline(state, inputs);
	const myRuns = runs.filter((r) => r.seq >= since);
	const lastRun = myRuns.at(-1);
	const sourceWrites = writes.filter((w) => w.seq >= since && isSourceEditPath(w.path));
	const lastWrite = sourceWrites.at(-1);
	const acceptance = tasks.map((t) => (t.acceptance?.kind === "command" ? t.acceptance.command : undefined)).find(Boolean);
	const buildCmd = lastRun?.command ?? acceptance;
	const cmd = buildCmd ? `\`${shortCommand(buildCmd)}\`` : "the build";
	// An edit that did not apply is the model's latest move, newer than the build it was fixing.
	// A red test run is named before the build moves: failedBuildMove reads any failing run as a build (r39 T16–T26).
	// A program check that fails on the current code comes before both: the tests judge the program, and are fixed after it.
	// One task at a time: a requirement whose task has not come up yet is not the move, however its check stands.
	const focus = focusOf(state.ledger, state.requirements, runId);
	const programFails = failingProgramRequirement(state, tasks, lastWrite?.seq ?? -1, focus);
	const redFirst = programFails ? undefined : redTestMove(state, inputs, since);
	// An edit that did not apply is newer than the red run it was for: its lines lead (for builds too, editThenBuild).
	const missed = redFirst ? failedEditMove(state, inputs) : undefined;
	if (redFirst) return missed ? `${missed}\nThe tests are still red: ${redFirst.replace(/^Next: /, "")}` : redFirst;
	const redTestsLast = !!programFails && !!lastRun && !lastRun.ok && !lastRun.harness && runsTests(lastRun.command);
	const anew = programFails && lastRun?.ok ? undefined : anotherWay(state, inputs, lastRun);
	if (anew) return anew;
	const failed = brokenByEdit(state, inputs, editThenBuild(failedEditMove(state, inputs), redTestsLast ? undefined : failedBuildMove(state, inputs, since, buildCmd)));
	if (failed) return failed;
	// A test-file edit that no test run has seen: the results above are from before it (review of r39; the old run was
	// chased for six edits). Only after a build that compiles, since a failing build leads above.
	const owed = programFails ? undefined : sharedMove(state, focus);
	if (owed && lastRun?.ok && lastWrite && lastRun.seq > lastWrite.seq) return owed;
	const stale = programFails ? undefined : staleTestMove(state, inputs, since);
	if (stale) return stale;
	const testedSince = state.verdicts.some((v) => v.ok && v.seq > (lastWrite?.seq ?? -1) && runsTests(v.command));
	if (lastWrite && (!lastRun || lastWrite.seq > lastRun.seq) && !testedSince) {
		// No build has run and no plan names one: the request's own check does, and it may be the tests of a language nothing
		// builds ("run the build" for plain JavaScript, tiers-r6 node-pages).
		const own = buildCmd ? undefined : (state.requirements?.items ?? []).flatMap((r) => r.checks).find((c) => runsTests(c));
		if (own) return `Next: run \`${shortCommand(own)}\`; your change to ${normPath(lastWrite.path)} has not been checked yet.`;
		return `Next: build — run ${cmd}; your change to ${normPath(lastWrite.path)} has not been built yet.`;
	}
	const notThere = lastWrite ? notThereMove(state, inputs, focus) : undefined;
	if (notThere) return notThere;
	const guess = guessMove(state, focus, lastWrite?.seq ?? -1);
	if (guess) return guess;
	const compare = compareMove(state, inputs, lastWrite?.seq ?? -1);
	if (compare) return compare;
	const parts = partsMove(state, inputs, focus);
	if (parts) return parts;
	const onlyTests = missingTestsMove(state, inputs, focus, tasks);
	if (onlyTests) return onlyTests;
	// A task that has just come up has no code yet: its red check is the work to do, not a failure to look into.
	const up = focus?.active;
	const upStep = up?.steps.find((st) => st.signal?.tool !== "run_command");
	// A task introduction is useful once. Once the program has been run
	// under this focus, lead with its failing check instead (r21 T16–30).
	const checkedHere = programFails && state.messages.some(m => m.kind === "tool" && m.name === "run_command" && m.seq > (state.requirements?.focusSince ?? up?.startedSeq ?? state.lastSeq));
	// The only task there is did not come up after another one: it is the work from the start.
	const others = tasks.some((t) => t.id !== up?.id && t.status !== "stale" && t.origin !== "divergence" && !RUNS_ONLY.test(t.id));
	if (others && !checkedHere && up && upStep && !up.parkedTimes && !RUNS_ONLY.test(up.id) && sourceWrites.length && !sourceWrites.some((w) => w.seq > (up.startedSeq ?? Infinity)) && focus.owned.some((r) => !isSettled(state.requirements!.status[r]?.status))) {
		// The last write may belong to a different task (adv-focus-r16 T11).
		const target = upStep.signal?.path;
		// A file the request keeps unchanged is no place to add anything (adv-focus-r34 T6: "in ExcelReader.java").
		const kept = target && state.requirements!.items.some((r) => r.protects?.some((p) => normPath(p.path) === normPath(target)));
		const file = target && !kept && isSourceEditPath(target) ? normPath(target).split("/").pop() : undefined;
		const tests = (!!target && isTestSourcePath(target)) || isTestWritingStep(upStep.text) || asksForTests(upStep.text) || up.checks?.some((c) => c.kind === "test" && upStep.text.includes(c.file.split("/").pop()!));
		// A step may do one part of its requirement (adv-focus-r24: "Return 0 … 2 if none" for the whole bad-row rule).
		const flat = (t: string) => t.replace(/\s+/g, " ").trim();
		const whole = focus.owned.flatMap((id) => { const r = state.requirements!.items.find((x) => x.id === id); return r && !flat(upStep.text).includes(flat(r.text)) ? [` The task is done when all of ${id} holds: "${clip(flat(r.text), 400)}"`] : []; }).join("");
		// Written already, or stopped by something else that is known: that is the work, not adding it again.
		const known = tests ? undefined : knownCause(state, inputs, (k) => k.split("#")[0] === up.id);
		if (known?.keys.some((k) => k.split("#")[0] === up.id)) return `Next: ${up.id}, the task that is up now, fails for one known cause.${whole || ` ${flat(upStep.text).replace(/[.]?$/, ".")}`} ${known.text}`;
		// Its line is printed already, with something wrong on it: adding it again is not the work (nemotron adv-focus-r31
		// T32-T34: "Add it to the code that is there" about a summary line that printed with a wrong total).
		const there = tests ? undefined : Object.entries(state.requirements?.checks ?? {}).find(([k, r]) => k.split("#")[0] === up.id && !r.ok && r.seq > (lastWrite?.seq ?? -1) && missingOf(r.detail).some((want) => closestLine(want, r.detail.split("\n").slice(1).map((l) => l.trim()))));
		if (there) return `Next: ${up.id}, the task that is up now. ${flat(upStep.text).replace(/[.]?$/, ".")}${whole} The code already prints it, but not right, so correct what is there: ${clip(there[1].detail.split("\n")[0]!, 300)}.${rowGapFacts(missingOf(there[1].detail), there[1].detail.split("\n").slice(1).map((l) => l.trim()))}${failedCheckDetail(state, [up.id], inputs, there[0])} The harness builds and runs its check after your edit.`;
		// The code shows why its check fails: a branch to add, not the whole task again (nemotron adv-focus-r32 T45-T47).
		const missed = tests ? [] : Object.entries(state.requirements?.checks ?? {}).flatMap(([k, r]) => {
			const why = k.split("#")[0] === up.id && !r.ok && r.seq > (lastWrite?.seq ?? -1) ? noBranchFor(state, inputs, r, r.detail.split("\n").slice(1).map((l) => l.trim()).filter(Boolean)) : "";
			return why ? [`\`${shortCommand(r.command)}\`: ${clip(r.detail.split("\n")[0]!, 300)}.${why}`] : [];
		});
		if (missed.length) return `Next: ${up.id}, the task that is up now, is not done yet.${whole || ` ${flat(upStep.text).replace(/[.]?$/, ".")}`} ${missed[0]} The harness builds and runs its check after your edit.`;
		return `Next: ${up.id}, the task that is up now. ${flat(upStep.text).replace(/[.]?$/, ".")}${whole} ${tests ? testIsolation(state, inputs).trim() || "Write it now." : `Add it to the code that is there${file && !upStep.text.includes(file) ? ` in ${file}` : ""} and keep what works.`}${tests ? exitTestAsk(state) : sharedPart(state)} The harness builds and runs its check after your edit.${wholeStep(state, tests)}${up.checks?.some(isSuiteCheck) && !tests ? `  If the code already does all of this, reply with \`DONE ${focus.owned.join(", ")}\` and no tool call: the harness then closes this task.` : ""}`;
	}
	const reqs = state.requirements?.keyed ? state.requirements : undefined;
	// What the harness already ran on the current code, so the model does not run it again (r13 T13-14: it rebuilt
	// with `mvn -q compile` and re-ran the example the harness had just run).
	const editSeq = lastWrite?.seq ?? -1;
	const harnessBuilt = lastRun?.harness && lastRun.ok && lastRun.seq > editSeq ? lastRun : undefined;
	const exampleRan = state.requirements?.example && state.requirements.example.seq > editSeq;
	const checksRan = Object.values(state.requirements?.checks ?? {}).some((r) => r.seq > editSeq);
	const already = harnessBuilt || exampleRan || checksRan
		? ` The harness already ran ${[harnessBuilt ? `the build (\`${shortCommand(harnessBuilt.command)}\` passed)` : "", exampleRan ? "the request's example" : "", checksRan ? "the plan's checks" : ""].filter(Boolean).join(", ")} on your latest change; their results are in Current state — do not run them again.`
		: "";
	// The active task's own requirement first: the example covers `done`, which waits on every other requirement, and
	// the first unmet requirement may belong to a task nobody is working on (adv-solar-v10-plan-r1: r1 quoted while the
	// work was on t9).
	const act = activeTask(state.ledger, runId);
	const stepMove = (t: (typeof tasks)[number], step: NonNullable<(typeof tasks)[number]["steps"]>[number]) => {
		const words = step.text.length > 140 ? `${step.text.slice(0, 137)}…` : step.text;
		const run = step.signal?.tool === "run_command" && step.signal.path ? ` — run \`${shortCommand(step.signal.path)}\`` : "";
		const fresh = !sourceWrites.length && hasFacts ? " The files and inputs it needs are shown whole in Project facts: write the code now, as this response's tool call." : "";
		const whole = step.signal?.tool !== "run_command" ? wholeRewriteMove(state, step.signal?.path ?? inferStepSignal(step.text)?.path ?? "", writes) : "";
		return `Next: ${t.id} ${step.id} "${words}"${run}.${isTestWritingStep(step.text) || asksForTests(step.text) ? exitTestAsk(state) : ""}${sharedPart(state)}${fresh}${!sourceWrites.length ? newFeature(state) : ""}${whole}${step.signal?.tool === "run_command" ? "" : wholeStep(state, isTestWritingStep(step.text) || asksForTests(step.text))}${givenNote(state)}${already}`;
	};
	// The program the checks run has not been written yet in this run: its checks fail because the plan is not done,
	// so the step that writes it comes first (r25 T3–T4: after the parser step, Next quoted "r1 is not met" for the
	// untouched main class, and the model read it twice before writing it at T5).
	const mainClass = programOf(state);
	// Written in the run, not since the current plan: a replan does not unwrite the program (nemotron adv-v10-plan-r30
	// T28–T35: after the T27 replan, Next was "t2 s1 Fix formatSize … write the code now" for code written at T2).
	const runStart = Math.min(...ids.map((id) => state.ledger.tasks[id]?.createdSeq ?? 0));
	if (act && mainClass && !writes.some((w) => w.seq >= runStart && isSourceEditPath(w.path) && sourceName(normPath(w.path)) === mainClass)) {
		// The task's first open step, as long as one of its open steps writes the program (an earlier step, like the
		// parser it calls, comes first).
		const open = (act.steps ?? []).filter((st) => st.status !== "done" && st.status !== "failed");
		const writesMain = open.some((st) => st.signal?.tool !== "run_command" && (new RegExp(`\\b${mainClass}\\b`).test(st.text) || sourceName(st.signal?.path ?? "") === mainClass));
		if (writesMain && open[0]) return stepMove(act, open[0]);
	}
	// An option read as an input file breaks every check that passes it, whichever requirement Next would name: it
	// leads (nemotron adv-v10-plan-r30: the example printed `Error: unknown file extension: --top=3` from T4 on, and
	// Next named r1's check every turn).
	const misread = optionMisreadMove(state, inputs, editSeq, focus);
	if (misread) return `${misread}${already}`;
	// Option 1 (nemotron adv-tdd-r37): once the program compiles, the open step that writes the tests is named even
	// while a functional check fails. Every Next in r37 from T2 to T34 pointed at the main class, so the tests task
	// (in progress from T1) never got a turn and ThreadEstimatorTest.java was never written. A failed build still
	// leads, above this.
	const compiles = !!lastRun?.ok && (!lastWrite || lastRun.seq > lastWrite.seq);
	// A requirement check that fails on the current code comes first: its requirement is the move (r39 T21–T26: the
	// sort, csv and duplicate-count checks failed while Next named the test step).
	// A requirement still unmet by its last evidence, even when that check ran before the last edit, comes first too
	// (review of r39: the three program fixes sat behind the test step while their checks were stale).
	const checkFailsNow = checksNow(state, focus).some((r) => !r.ok && r.seq > editSeq) || Object.entries(state.requirements?.status ?? {}).some(([id, r]) => r.status === "unmet" && !focus?.later.has(id) && !(focus?.later.size && id === "done"));
	if (compiles && !checkFailsNow) {
		for (const t of focus ? [focus.active] : tasks) {
			if (t.status === "done" || t.status === "stale") continue;
			const step = (t.steps ?? []).find((st) => (st.status === "in_progress" || st.status === "pending") && (isTestWritingStep(st.text) || isTestSourcePath(st.signal?.path ?? "")));
			if (step) {
				// "Write the tests" only while the file does not exist (review of r39: the move said it after the file was written).
				const exists = writes.some((w) => isTestSourcePath(normPath(w.path)));
				return exists
					? `${stepMove(t, step)} The test file exists: run the tests and fix the first failing test.`
					: `${stepMove(t, step)} The program compiles, so write the tests now.${testIsolation(state, inputs)}`;
			}
		}
	}
	// A requirement that was met and is not since a later edit: that edit took it away (nemotron adv-v10-plan-r31 T29:
	// the edit at seq 488 removed the summary's print, r6 went from met to not met, and Next said only "r6 is not met").
	const back = regressionMove(state, inputs);
	if (back) return `${back}${already}`;
	const same = sameFailureMove(state, inputs, focus);
	if (same) return `${same}${already}`;
	const activeUnmet = act && reqs ? reqs.items.find((r) => r.id !== "done" && act.covers?.includes(r.id) && reqs.status[r.id]?.status === "unmet") : undefined;
	// The example needs every part of the program: until the later tasks are in, its failure says nothing about this one.
	const example = activeUnmet || focus?.later.size ? undefined : exampleFailedMove(state, lastWrite?.seq ?? -1, inputs);
	if (example) return `${example}${already}`;
	const activeProgram = activeUnmet && failingCheckOf(state, tasks, activeUnmet);
	const unmet = (programFails && !activeProgram ? programFails : activeUnmet) ?? reqs?.items.find((r) => reqs.status[r.id]?.status === "unmet" && !focus?.later.has(r.id) && !(focus?.later.size && r.id === "done"));
	const unmetMove = (unmet: { id: string; text: string }): string => {
		// One failure: the first failing check that judges this requirement, its reason, its output and its fix (r25: Next
		// named r3's "line 3" check, then showed another check's output and the hint for that one).
		const one = failingCheckOf(state, tasks, unmet);
		const detail = failedCheckDetail(state, tasks.filter((t) => t.covers?.includes(unmet.id)).map((t) => t.id), inputs, one?.key);
		// A traced cause already says where to change the code; "change the code so it does what rN says" would send
		// the model back to the line that prints it.
		const audit = one && one.reason.startsWith("output lacks ") ? checkAudit(state, one.key, one.reason) : undefined;
		const close = audit ? ` ${audit}` : / where `[^`]*` belongs|The cause: |Change what line \d+ passes/.test(detail) ? "" : ` Change the code so it does what ${unmet.id} says.`;
		const why = one ? `\`${shortCommand(one.command)}\`: ${one.reason}` : clipReasons(shortenCommands(reqs!.status[unmet.id]!.reason));
		const more = one && one.others ? ` (${one.others} more of its checks fail; Current state lists them)` : "";
		// A sort the request says is case-insensitive, with a case-sensitive String key (nemotron adv-pkg-r39: the
		// tie-breaker was case-insensitive, the key was not, and the check failed for 10+ turns).
		const caseNote = /case-insensitive/i.test(unmet.text) ? caseOrderNote(state, inputs) : "";
		// A counter or list the program keeps for this requirement and never reads: the likely cause, not only the symptom
		// ("output lacks "1 duplicate"" while `duplicateCount` is counted and never printed).
		// A result thrown away explains missing output whatever it is called (adv-focus-r24: `rows = readCsv(…)`, never used).
		const cause = likelyCause(state, inputs, unmet.text, !!one && /(?:^|; )output lacks /.test(one.reason), unwritten(one ? reqs?.checks?.[one.key] : undefined));
		const fresh = cause.split(" Likely cause: ").filter((c) => c && !detail.includes(c.trim())).map((c) => ` Likely cause: ${c}`).join("");
		return `Next: ${unmet.id} is not met — ${why}${more}.${detail}${caseNote}${fresh}${close}${already}`;
	};
	if (unmet) return unmetMove(unmet);
	// The program does its part and what is left of this task only a test can show: that, not the first step again (nemotron
	// adv-focus-r34 T44-T45: the task came back for its exit code 2, and Next said "Add parseRow…", written 38 turns before).
	const onlyByTest = focus && sourceWrites.length ? reqs?.items.find((r) => focus.owned.includes(r.id) && !isSettled(reqs.status[r.id]?.status) && BY_TEST.test(reqs.status[r.id]?.reason ?? "")) : undefined;
	const gapLeft = onlyByTest && (up!.parkedTimes || !up!.steps.some((st) => st.status !== "done" && st.status !== "failed")) ? onlyByTest : undefined;
	if (gapLeft) return branchMove(state, inputs, gapLeft.id);
	// A step held open by working-out or placeholders left in its file: say so, with the lines (nemotron adv-v10-plan-r8:
	// Next repeated "t2 s1 Rewrite ThreadEstimator.main…" after a good build, and the model rewrote the whole file).
	const leftovers = [...state.messages].reverse().find((m): m is Extract<Message, { kind: "system" }> => m.kind === "system" && m.rule === "implementation.leftovers");
	if (leftovers) {
		const file = /^(\S+) now has/.exec(leftovers.text)?.[1];
		const rewritten = file && writes.some((w) => w.seq > (leftovers.seq ?? -1) && normPath(w.path) === normPath(file));
		const lines = [...leftovers.text.matchAll(/^\s+(\d+): /gm)].map((m) => m[1]!);
		if (file && !rewritten && lines.length) return `Next: the step for ${file.split("/").pop()} stays open only because lines ${lines.join(", ")} hold working-out or placeholders. Delete or replace just those lines (replace_lines), change nothing else; the build already passed.`;
	}
	const settled = (id: string) => ["done", "stale"].includes(state.ledger.tasks[id]?.status ?? "done");
	// The task in hand has a check of its own that fails on this code, and no requirement above named it (a check of the
	// request's "done", held back while later tasks are open): that check, not the step's words again (adv-solar-v10-plan-r1).
	const failingOwn = focus && Object.entries(state.requirements?.checks ?? {}).find(([k, r]) => k.split("#")[0] === focus.active.id && !r.ok && r.seq > editSeq);
	if (failingOwn) return `Next: ${focus.active.id}'s check fails — \`${shortCommand(failingOwn[1].command)}\`: ${failingOwn[1].detail.split("\n")[0]!.trim().slice(0, 300)}.${failedCheckDetail(state, [focus.active.id], inputs, failingOwn[0])} Change the code so this check passes.${already}`;
	// The program does what the task asks and only its test is missing: say that, not the step's words again.
	const ran = focus ? Object.entries(state.requirements?.checks ?? {}).filter(([k]) => k.split("#")[0] === focus.active.id).map(([, r]) => r) : [];
	const untested = focus && ran.length && ran.every((r) => r.ok && r.seq > editSeq) ? focus.owned.find((id) => /does not exist yet|has no tests? (?:named|yet)|no test was added/.test(reqs?.status[id]?.reason ?? "")) : undefined;
	// Edits went elsewhere since it was asked for: say so, and ask for less each other time (solar adv-solar-v10-plan-r1: three
	// edits of the program under the same words).
	const strayed = untested ? writes.filter((w) => w.seq > (focus!.active.startedSeq ?? 0) && isSourceEditPath(w.path) && !isTestSourcePath(w.path)).length : 0;
	if (untested && strayed) {
		const why = clipReasons(reqs!.status[untested]!.reason);
		const names = `Your last ${strayed === 1 ? "edit" : `${strayed} edits`} changed the program, which already does what ${focus!.active.id} asks.`;
		return strayed % 2 === 1
			? `Next: ${why}. ${names} The next call is the write_file that creates the test file, with one test method; add the others once it passes.${testIsolation(state, inputs)}${already}`
			: `Next: leave the program as it is and write the missing test: ${why}. ${names} One write_file with the whole test class closes this task.${exitTestAsk(state)}${testIsolation(state, inputs)}${already}`;
	}
	if (untested) return `Next: ${focus!.active.id} runs as it should; only its test is missing: ${clipReasons(reqs!.status[untested]!.reason)}. Write that test now, then the harness runs it.${exitTestAsk(state)}${testIsolation(state, inputs)}${already}`;
	const ready = focus ? [focus.active] : tasks.filter((t) => t.status === "in_progress" || (t.status === "pending" && (t.dependsOn ?? []).every(settled)));
	for (const t of ready) {
		const step = (t.steps ?? []).find((st) => st.status !== "done" && st.status !== "failed");
		if (!step) continue;
		return stepMove(t, step);
	}
	const unchecked = reqs?.items.find((r) => r.id !== "done" && !isSettled(reqs.status[r.id]?.status) && /no check|no task covers/.test(reqs.status[r.id]?.reason ?? ""));
	if (unchecked) return `Next: ${unchecked.id} has no check — give the task covering it a run or test check (one task_replace for that task).${already}`;
	// Steering is one requirement at a time: one whose task is not up is not named without its words (nemotron
	// adv-focus-r21 T32-T41, r23 T12-T17: "r2 is not shown met yet" beside a request that held only r1 and r3).
	const left = reqs?.items.filter((r) => !isSettled(reqs.status[r.id]?.status)) ?? [];
	const gap = (id: string) => /^Missing evidence for conditional exit ([\d, ]+)\./.exec(reqs!.status[id]?.reason ?? "")?.[1];
	const open = left.find((r) => !focus?.later.has(r.id) && !(focus?.later.size && (r.id === "done" || gap(r.id))));
	const after = left.find((r) => focus?.later.has(r.id));
	// Its check has already run on this code: what fails, not only its words (r25 T46).
	if (!open && after && state.ledger.tasks[focus!.later.get(after.id)!]?.startedSeq !== undefined && failingCheckOf(state, tasks, after)) return unmetMove(after);
	// Named by its words before, edited for, and its check still fails: what fails (adv-focus-r22 @231, @268: the same words after each edit).
	const stillFails = !open && after ? failingCheckOf(state, tasks, after) : undefined;
	if (stillFails && (state.requirements?.checkHistory ?? []).filter((h) => !h.ok && h.key === stillFails.key && h.seq > (state.requirements?.focusSince ?? 0)).length > 1) return unmetMove(after!);
	if (!open && after) return `Next: ${after.id}, which comes after the task that is up now: ${clip(after.text, 400).replace(/[.]?$/, ".")} Add it to the code that is there and keep what works.${already}`;
	// No input of the project reaches this branch, so no run of the program can show it here. Asked to find one, solar
	// adv-focus-r23 probed its own files for ten turns (T23-T32) on a program that was right.
	const branch = open && gap(open.id);
	if (open && branch && BY_TEST.test(reqs!.status[open.id]!.reason)) return branchMove(state, inputs, open.id);
	if (open && branch) return `Next: ${open.id} says when the program exits with ${branch}, and no input of this project makes it do that, so the harness cannot check it by a run. Read the code that sets the exit status once, correct it if it is wrong, and finish with a short summary that says this part was not checked. Runs on inputs you make yourself do not change this.`;
	// Nothing is written yet, whatever the steps say: a read or a run had ticked the only step of r24's first task, and
	// four turns were told that r1 "is not shown met yet" without being told to write anything.
	if (open && !sourceWrites.length && hasFacts) return `Next: ${open.id}, and no code has been written for it yet: ${clip(open.text, 400).replace(/[.]?$/, ".")}${sharedPart(state)} The files and inputs it needs are shown whole in Project facts: write the code now, as this response's tool call.${newFeature(state)}${wholeStep(state)}${givenNote(state)}`;
	if (open && reqs!.status[open.id]?.reason?.includes(NO_TEST_SHOWS)) return `Next: the code for ${open.id} is written and builds. Write a test that shows it, in the project's style: "${clip(open.text, 400)}"${alphabetNote(state, inputs, open.id)}${testIsolation(state, inputs)} The harness runs the tests after your edit.`;
	// What is missing is a test: in the request's words, with how to write it ("r8 is not shown met yet — no test was added"
	// said neither, nemotron adv-focus-r34 T27-T31).
	if (open && /no test was added|has no tests? yet|does not exist yet/.test(reqs!.status[open.id]?.reason ?? "")) return `Next: write the tests ${open.id} asks for: "${clip(open.text, 400)}" So far: ${clipReasons(shortenCommands(reqs!.status[open.id]!.reason))}. One write_file or edit with the test methods, now.${wholeStep(state, true)}${exitTestAsk(state)}${testIsolation(state, inputs)}`;
	if (open) return `Next: ${open.id} is not shown met yet — ${clipReasons(shortenCommands(reqs!.status[open.id]?.reason ?? "no passing check since the latest edit"))}.`;
	return `Next: the plan's steps and the requirements are done — reply with a short summary to finish.${owedNote(state)}`;
}

/** Notes that show how a part of a library is used. */
const GUIDES: ReadonlySet<string> = new Set(["library.guide", "library.beside"]);
/** The names a library guide was given for: its first line has them. */
export const guideNames = (text: string): string[] => [...text.split("\n")[0]!.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);

/** A library that is to be added comes before the code that uses it. */
function libraryMove(state: HarnessState): string | undefined {
	const l = Object.values(state.libraries ?? {}).find((x) => x.status === "needed");
	if (!l) return undefined;
	return `Next: the plan uses \`${l.name}\`, which this project does not have yet. Add it before any code uses it: ${l.add}.${l.about ? ` (${l.registry}: ${l.about.replace(/\.$/, "")}.)` : ""}${l.needs ? ` It needs ${l.needs}.` : ""}${l.version ? "" : ` ${l.registry} was not reached, so its version is not looked up.`} This reply does only that; what it offers is looked up for you once it is there.`;
}

/** Said in the summary: what could not be tried. */
const owedNote = (state: HarnessState): string => (state.userOwes?.length ? ` Say too that this was not tried, because only the user can give it: ${state.userOwes.join("; ")}.` : "");

/** What the user has not given, or has said no to, where the code is asked for. */
function givenNote(state: HarnessState): string {
	const no = Object.values(state.libraries ?? {}).filter((l) => l.status === "declined").map((l) => `\`${l.name}\``);
	return `${no.length ? ` The user does not want ${no.join(" or ")} added: do it as the answer says, or with what the project has.` : ""}${state.userOwes?.length ? ` Only the user can give this, and it is not here yet: ${state.userOwes.join("; ")}. Read it from the environment or the project's settings, stop with a clear message when it is missing, and never make one up.` : ""}`;
}

/**
 * How much one reply is asked for: the whole step, for a model that was measured to get that many files right in one reply
 * (behaviors/modelLevels.ts). The harness builds once after a reply, however many files it holds. Nothing is said for a
 * level of one, while a new library feature is begun small, and once two such replies in a row had a call that failed.
 */
export function wholeStep(state: HarnessState, tests = false): string {
	const files = state.replyFiles ?? 1;
	if (files < 2) return "";
	const failed = new Set(state.messages.flatMap((m) => (m.kind === "tool" && !m.ok ? [m.callId] : [])));
	const replies = state.messages.flatMap((m) => (m.kind === "assistant" ? [m.toolCalls.filter((c) => isWriteToolCall(c.name, c.input))] : []));
	if (newFeature(state) && !replies.flat().some((c) => !failed.has(c.callId))) return "";
	const several = replies.filter((calls) => calls.length > 1).slice(-2);
	if (several.length === 2 && several.every((calls) => calls.some((c) => failed.has(c.callId)))) return "";
	const test = !tests && (state.requirements?.items ?? []).some((r) => asksForTests(r.text)) ? ", the test that shows it" : "";
	return ` ${askForAll(files, `${tests ? "the tests" : "the code"}${test} and any other file it changes`)}`;
}
/** The words that ask for several files at once: the ones the stress test measures a model with (eval/stress.ts). */
export const askForAll = (files: number, what: string): string => `Send everything this step needs in this one reply, one call for each file, up to ${files} files: ${what}. The harness builds and tests once, after all of them.`;

/** The plan says which code of the project the feature goes into. Asked for "the smallest piece" all the same, solar wrote a
 *  probe of its own beside it and spent eight turns on that (excel-solar-r8). */
function placeNamed(state: HarnessState): boolean {
	const own = new Set(state.messages.flatMap((m) => (m.kind === "user" ? (m.factsFiles ?? []).flatMap((f) => (languageOf(f.path) && !isTestSourcePath(f.path) ? [f.path.split("/").pop()!, sourceName(f.path) ?? ""] : [])) : [])).filter((n) => n.length > 2));
	const step = activeTask(state.ledger, state.requirements?.runId)?.steps.find((s) => s.status !== "done");
	return !!step && (own.has(step.signal?.path?.split("/").pop() ?? "") || step.text.split(/[\s`"'(),;:#]+/).some((w) => own.has(w.replace(/\.$/, "")) || own.has(w.split("/").pop()!) || (/^[A-Z]/.test(w) && own.has(w.split(".")[0]!))));
}

/** The first code on a library feature the project never used: small, real, and with something to look at. A whole program
 *  written around calls nobody has tried fails in many places at once (nemotron excel-focus-r1). */
function newFeature(state: HarnessState): string {
	const names = [...new Set(state.messages.flatMap((m) => (m.kind === "system" && m.rule === "library.guide" ? guideNames(m.text) : [])))].slice(0, 3);
	return names.length ? ` ${names.map((n) => `\`${n}\``).join(", ").replace(/, (?=[^,]*$)/, " and ")} ${names.length > 1 ? "are" : "is"} new to this project ("New to this project" above has the calls and an example).${placeNamed(state) ? " Write it in the code your plan names, and keep what that code does today." : " Start with the smallest piece of this step that runs: in the project's own code, use it on the real input or for one real call, with a result to look at. Build the rest on it once that works."}` : "";
}

/** Edit tools whose failure says old_text was not found. */
const OLD_TEXT_EDIT_TOOLS = /^(edit_file|file_editor)$/;

/**
 * The lines a failed edit was aimed at, as the file is now: the region most like the first old_text that was not found,
 * with 2 lines either side (at most 40), read from the tool's own result (its whole echo when other edits applied, else
 * the current text it quoted). undefined when the result holds no copy of the file or nothing in it is similar.
 * Shared by the projection (the next move) and the loop (which registers the lines for replace_lines).
 */
export function failedEditRegion(name: string, input: unknown, output: string): { path: string; from: number; lines: string[] } | undefined {
	if (!OLD_TEXT_EDIT_TOOLS.test(name) || !/old_text was not found in /.test(output)) return undefined;
	const o = asRecord(input);
	const file = typeof o?.path === "string" ? normPath(o.path) : undefined;
	if (!file) return undefined;
	const raw = Array.isArray(o!.edits) ? (o!.edits as unknown[]) : [o];
	const failed = /Edit (\d+) NOT applied: Edit \1: [^\n]*?old_text was not found in /.exec(output);
	const idx = failed ? Number(failed[1]) - 1 : 0;
	const e = asRecord(raw[idx]);
	const oldText = [e?.old_text, e?.old_str, e?.original_text].find((v): v is string => typeof v === "string");
	if (!oldText?.trim()) return undefined;
	// The file as it is after the call: the echo when some edits applied; else the text the failure quoted.
	const echoed = [...fullFileBlocks(output).entries()].find(([q]) => q === file || q.endsWith(`/${file}`) || file.endsWith(`/${q}`))?.[1];
	let text: string | undefined = echoed?.join("\n");
	let offset = 0;
	if (text === undefined && !/applied [1-9]\d* of /.test(output)) {
		const whole = /The current content of \S+ is below[^\n]*\n<<<\n([\s\S]*?)\n>>>/.exec(output);
		const part = /is lines (\d+)-\d+ of the current file:\n<<<\n([\s\S]*?)\n>>>/.exec(output);
		if (whole) text = whole[1];
		else if (part) {
			text = part[2];
			offset = Number(part[1]) - 1;
		}
	}
	if (text === undefined) return undefined;
	const region = mostSimilarRegion(text, oldText);
	if (!region || region.score <= 0.5) return undefined;
	const all = text.split("\n");
	const n = region.text.split("\n").length;
	const from = Math.max(1, region.startLine - 2);
	const to = Math.min(all.length, region.startLine + n - 1 + 2, from + 39);
	return { path: file, from: from + offset, lines: all.slice(from - 1, to) };
}

/** The next move after an edit that did not apply, from the model's latest turn, to a file nothing changed since:
 *  the lines it was aimed at, numbered, as the request's last copy of them. The request also holds the model's own
 *  earlier drafts of those lines, and the newest copy is the one models copy from (2026-12-24 audit of 140 wrong
 *  old_text lines: 91 had 2+ versions of the line in the request, in 27 the newest was wrong). */
/** Files at most this long are rewritten whole on their first change rather than edited. */
const WHOLE_REWRITE_LINES = 80;

/** A short file the request holds whole and unchanged: the facts' copy, while no write or observed change touched it
 *  since. Where that copy is, and its line count. */
function shortWholeFile(state: HarnessState, path: string): { lines: number; where: string } | undefined {
	const want = normPath(path).split("/").pop()!;
	const facts = [...state.messages].reverse().find((m): m is Extract<Message, { kind: "user" }> => m.kind === "user" && !!m.factsFiles?.length);
	const f = facts?.factsFiles?.find((x) => normPath(x.path).split("/").pop() === want);
	if (!facts || !f) return undefined;
	const n = Number(/\(lines 1-(\d+) of \1\)/.exec(f.block.split("\n")[0] ?? "")?.[1] ?? 0);
	if (!n || n > WHOLE_REWRITE_LINES) return undefined;
	const changed = [...lastWriteSeqs(state).entries()].some(([q, seq]) => seq > facts.seq && (q === ANY_FILE || normPath(q).split("/").pop() === want));
	return changed ? undefined : { lines: n, where: "Project facts" };
}

/** The new_text strings of an edit call's input. */
function editNewTexts(input: unknown): string[] {
	const i = (input ?? {}) as { edits?: unknown };
	const list = Array.isArray(i.edits) ? (i.edits as Array<Record<string, unknown>>) : [i as Record<string, unknown>];
	return list.map((e) => [e?.new_text, e?.new_str].find((v): v is string => typeof v === "string") ?? "").filter(Boolean);
}

/** The old_text strings of an edit call's input. */
function editOldTexts(input: unknown): string[] {
	const i = (input ?? {}) as { edits?: unknown; old_text?: unknown; old_str?: unknown };
	const list = Array.isArray(i.edits) ? (i.edits as Array<Record<string, unknown>>) : [i as Record<string, unknown>];
	return list.map((e) => [e?.old_text, e?.old_str].find((v): v is string => typeof v === "string") ?? "").filter(Boolean);
}

/** For a step's first change to a short file the request holds whole: say to send the file whole with write_file. Only
 *  then: once the run has written the file, changes go back to edits (rewrite.checkpoint), and a long file is edited. */
function wholeRewriteMove(state: HarnessState, target: string, writes: ReadonlyArray<{ path: string }>): string {
	const file = /[\w./-]+\.(?:java|kt|ts|tsx|js|py|go|rs|cs|scala)\b/.exec(target)?.[0];
	if (!file) return "";
	const base = file.split("/").pop()!;
	if (writes.some((w) => normPath(w.path).split("/").pop() === base)) return "";
	const short = shortWholeFile(state, file);
	return short ? ` ${base} is ${short.lines} lines, shown whole in ${short.where}: send it whole with write_file (path and its complete new text) rather than edits, so there is no old_text to copy.` : "";
}

/** Whether the line a refusal quotes is one the edit itself wrote. */
function sentLine(input: unknown, said: string): boolean {
	const line = /would be `([^`]*)`/.exec(said)?.[1]?.trim();
	return !line || editNewTexts(input).concat(String(asRecord(input)?.new_text ?? "")).some((t) => t.split("\n").some((l) => l.trim() === line));
}

export function failedEditMove(state: HarnessState, inputs: Map<string, unknown>): string | undefined {
	return editRecovery(state, inputs)?.move;
}

export function editRecovery(state: HarnessState, inputs: Map<string, unknown>): { move: string; tool?: "edit_file" | "replace_lines" | "write_file" } | undefined {
	const msgs = state.messages;
	let lastTurn = -1;
	for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]!.kind === "assistant") { lastTurn = i; break; }
	if (lastTurn < 0) return undefined;
	const results = msgs.slice(lastTurn + 1).filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool");
	for (const m of [...results].reverse()) {
		// A repeat answered from the held result ("Not re-run …") carries no copy of the file: the identical earlier call does,
		// and the file has not changed since (that is when a repeat is held).
		const same = m.output.startsWith("Not re-run:") ? JSON.stringify(inputs.get(m.callId)) : undefined;
		const original = same ? [...msgs].reverse().find((x): x is Extract<Message, { kind: "tool" }> => x.kind === "tool" && x.seq < m.seq && x.name === m.name && !x.output.startsWith("Not re-run:") && JSON.stringify(inputs.get(x.callId)) === same) : undefined;
		// A range refused for unbalanced brackets names the range that keeps the file balanced (the refusal's own text,
		// from the file as it is). Quote that call while nothing has changed since (nemotron adv-pkg-r40: the model was
		// told "start_line 93 and end_line 97" and sent 93-98 instead, three times).
		const refusal = m.name === "replace_lines" && !m.ok ? original?.output ?? m.output : "";
		const suggested = /Send the same new_text with start_line (\d+) and end_line (\d+) instead/.exec(refusal);
		// The file has that text already: whatever is next is not this edit.
		if (/ already reads? exactly like your new_text/.test(refusal)) return undefined;
		if (suggested || refusal.includes("nothing was written. No range of the file fits this new_text")) {
			const lastWriteAny = lastWriteSeqs(state);
			const input = inputs.get(m.callId) as { path?: string; new_text?: string } | undefined;
			const path = input?.path;
			const changedSince = !!path && [...lastWriteAny.entries()].some(([q, seq]) => seq > m.seq && (q === path || q.endsWith(`/${path}`) || path.endsWith(`/${q}`) || q === ANY_FILE));
			if (path && !changedSince) {
				if (!suggested) return { tool: "edit_file", move: `Next: replace_lines left ${path} unchanged. No range fits that replacement while keeping blocks balanced. Use edit_file with the smallest unique old_text from the current file and preserve the surrounding blocks.` };
				const from = suggested[1], to = suggested[2];
				return { tool: "replace_lines", move: `Next: your last replace_lines was refused for unbalanced brackets, and the file is unchanged. Make the call with start_line ${from} and end_line ${to} and the same new_text: replace_lines is line-numbered, so the lines outside ${from}-${to} stay as they are.` };
			}
		}
		// Held back because the file would stop parsing: Next names the line and the error, not old_text, which matched.
		const wouldBreak = /Nothing was written: with this edit (\S+) would no longer parse, and it does now\. (Line \S+ would be [^\n]*)/.exec(original?.output ?? m.output);
		if (wouldBreak) {
			const target = wouldBreak[1]!;
			if ([...lastWriteSeqs(state).entries()].some(([q, seq]) => seq > m.seq && (q === target || q.endsWith(`/${target}`) || target.endsWith(`/${q}`) || q === ANY_FILE))) return undefined;
			return { move: `Next: your edit to ${target.split("/").pop()} was not written, and the file is unchanged: it would no longer parse. ${wouldBreak[2]} ${sentLine(inputs.get(m.callId), wouldBreak[2]!) ? "Send the same edit again with that line corrected." : "That line is not one you sent: your new text does not fit in front of it, so the change has to be a different one."}` };
		}
		const output = original?.output ?? m.output;
		const region = failedEditRegion(m.name, inputs.get(m.callId), output);
		if (!region) continue;
		// Nothing else changed the file after the failed call (a later edit in the same turn, an observed change).
		const lastWrite = lastWriteSeqs(state);
		const changed = [...lastWrite.entries()].some(([q, seq]) => seq > m.seq && (q === region.path || q.endsWith(`/${region.path}`) || region.path.endsWith(`/${q}`) || q === ANY_FILE));
		if (changed) return undefined;
		const to = region.from + region.lines.length - 1;
		const name = region.path.split("/").pop();
		// A successful batch can still have misses. Only the final echo reflects all
		// siblings, including edits applied after the failed match shifted lines.
		const batch = /^Edited [^\n]+: applied (\d+) of (\d+) edits\./.exec(output);
		if (batch && Number(batch[1]) > 0 && Number(batch[1]) < Number(batch[2])) {
			const report = output.split("\n\nCurrent content of ", 1)[0]!;
			const applied = [...report.matchAll(/^Edit (\d+): replaced /gm)].map(hit => hit[1]);
			const rejected = [...report.matchAll(/^Edit (\d+) NOT applied:/gm)].map(hit => hit[1]);
			const landed = applied.length === Number(batch[1]) ? `Applied edits ${applied.join(", ")}` : `Applied ${batch[1]} of ${batch[2]} edits`;
			const retry = rejected.length === 1 ? `edit ${rejected[0]}` : `the rejected edits (${rejected.join(", ")})`;
			return { tool: "replace_lines", move: `Next: ${landed} to ${name}. Retry only ${retry}. Current lines ${region.from}-${to}:\n${renderExcerpts([region])}\nUse replace_lines for the missed change shown here. Preserve applied edits.` };
		}
		// An edit whose old_text spans most of a short file is a rewrite: the whole file with write_file has no old_text
		// to copy (nemotron adv-v10-plan-r21 T3: old_text was the first 20 lines of a 31-line file, from memory).
		const short = shortWholeFile(state, region.path);
		const oldLines = editOldTexts(inputs.get(m.callId)).reduce((n, t) => n + t.split("\n").length, 0);
		const newLines = editNewTexts(inputs.get(m.callId)).reduce((n, t) => n + t.split("\n").length, 0);
		const scale = oldLines * 2 >= (short?.lines ?? Infinity) ? `It covered ${oldLines} of the file's ${short?.lines} lines` : newLines >= (short?.lines ?? Infinity) ? `Its new_text is ${newLines} lines, longer than the whole ${short?.lines}-line file` : undefined;
		if (short && scale) return { tool: "write_file", move: `Next: your edit to ${name} did not apply — its old_text is not the file's text (the result above names the first difference). ${scale}, so it is a rewrite: send ${region.path} whole with write_file (path and its complete new text), which needs no old_text. The file as it is now is in ${short.where}.` };
		return { tool: "replace_lines", move: `Next: your edit to ${name} did not apply — its old_text is not the file's text (the result above names the first difference). Lines ${region.from}-${to} of ${region.path} as they are now:\n${renderExcerpts([region])}\nReplace the lines you mean by number with replace_lines (path, start_line, end_line, and new_text: those lines as they should read), so there is no old_text to copy: this turn edits by line number.` };
	}
	return undefined;
}

/** Logging-setup noise a run prints before its own output (Log4j/SLF4J defaults): never the program's error. */
const RUNTIME_NOISE = /StatusLogger|SLF4J|log4j|Picked up JAVA_TOOL_OPTIONS|WARNING: (?:An illegal|A terminally deprecated)/i;

/** What a runtime error line means, where it is unambiguous. */
/** A test-file write after the last test run: the run's results predate it, so Next asks for a run. */
function staleTestMove(state: HarnessState, inputs: Map<string, unknown>, since: number): string | undefined {
	const { runs, writes } = verificationTimeline(state, inputs);
	// Also a file the tests read, when they failed before it was written (csv-input run, 2026-12-27).
	const lastRed = runs.filter((r) => r.seq >= since && !r.harness && runsTests(r.command)).at(-1);
	const testWrite = writes.filter((w) => w.seq >= since && ((isTestSourcePath(normPath(w.path)) && isSourceEditPath(w.path)) || (!!lastRed && !lastRed.ok && !isSourceEditPath(w.path) && changesRun(w.path)))).at(-1);
	if (!testWrite) return undefined;
	const lastTest = runs.filter((r) => r.seq >= since && !r.harness && runsTests(r.command)).at(-1);
	// The harness ran the tests itself since (nemotron adv-focus-r34 T43 asked for the run it had just made).
	if (state.verdicts.some((v) => v.seq > testWrite.seq && runsTests(v.command))) return undefined;
	if (lastTest && lastTest.seq > testWrite.seq) return undefined;
	return `Next: run ${lastTest ? `\`${shortCommand(lastTest.command)}\`` : "the project's tests"}: your edit to ${normPath(testWrite.path)} at seq ${testWrite.seq} has not been run since your edit, so the results above are from before it.`;
}

/** The compiler API's findings that still describe the files: none of a file written after the check read it. */
export function freshJavaFindings(state: HarnessState, inputs: Map<string, unknown>): CodeFinding[] {
	const found = state.javaFindings;
	if (!found?.findings.length) return [];
	const { writes } = verificationTimeline(state, inputs);
	return found.findings.filter((f) => !writes.some((w) => w.seq > found.seq && samePath(w.path, f.path)));
}

/** One path may be absolute, the other workspace-relative. */
const samePath = (a: string, b: string): boolean => {
	const [x, y] = [normPath(a), normPath(b)];
	return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
};

/** Lists and counters the file changes and never reads. From the compiler API's check when it read this version of the
 *  file, else from the file's current text; never from an older copy (`cmd` stayed "never read" after the edit that
 *  passed it on, because the text came from the last write_file). */
function unreadNotes(state: HarnessState, inputs: Map<string, unknown>, test: boolean): string[] {
	const checked = state.javaFindings;
	const { writes } = verificationTimeline(state, inputs);
	return collectWorkingFiles(state, inputs, HELD_FILES).filter((f) => languageOf(f.path) && isTestSourcePath(f.path) === test).flatMap((f) => {
		if (checked && !writes.some((w) => w.seq > checked.seq && samePath(w.path, f.path))) return checked.findings.filter((x) => x.kind !== "no-method" && samePath(x.path, f.path)).map(renderFinding);
		return unreadLocals(f.lines.join("\n")).map((u) => `\`${u.name}\` (line ${u.declared}) is filled at lines ${u.filled.join(", ")} and never read: nothing it holds reaches ${test ? "the test's run" : "the output"}.`);
	}).slice(0, 4);
}

/** The case-sensitive sort key in the program's current text. */
/** The request limits a text to a to z or 0 to 9, and code of this run uses a call that takes every alphabet. No test the
 *  model thinks of shows it (nemotron tiers-r1 java-slug kept the é in a slug; its own tests passed). */
const A_TO_Z = /\ba\s*(?:to|through|[-–])\s*z\b|\b0\s*(?:to|through|[-–])\s*9\b|\bASCII\b/i;
/** "Sorted a to z" is an order, not a limit. */
export const limitsToAtoZ = (text: string): boolean => text.split(/[.;\n]/).some((s) => A_TO_Z.test(s) && /\b(?:only|just|nothing (?:but|else)|except|other than|anything else|allowed|consists? of|limited|restrict\w*)\b/i.test(s));
function alphabetNote(state: HarnessState, inputs: Map<string, unknown>, id?: string): string {
	if (!state.requirements?.items.some((r) => (!id || r.id === id) && limitsToAtoZ(r.text))) return "";
	const written = new Set(verificationTimeline(state, inputs).writes.map((w) => normPath(w.path)));
	const said = collectWorkingFiles(state, inputs, HELD_FILES)
		.filter((f) => written.has(normPath(f.path)) && !isTestSourcePath(f.path))
		.flatMap((f) => (languageOf(f.path)?.alphabets?.(f.lines.join("\n")) ?? []).slice(0, 2).map((a) => `${f.path.split("/").pop()} line ${a.line}: ${a.say}.`));
	return said.length ? ` The request limits the characters, and the code takes more: ${said.slice(0, 3).join(" ")}` : "";
}

/** The code this run wrote, as it is now, and the library guides the run was given. */
function codeAndGuides(state: HarnessState, inputs: Map<string, unknown>): { files: Array<{ path: string; text: string }>; guides: string[] } {
	const guides = state.messages.flatMap((m) => (m.kind === "system" && GUIDES.has(m.rule ?? "") ? [m.text] : []));
	const written = new Set(verificationTimeline(state, inputs).writes.map((w) => normPath(w.path)));
	const files = collectWorkingFiles(state, inputs, HELD_FILES).filter((f) => written.has(normPath(f.path)) && !!languageOf(f.path) && !isTestSourcePath(f.path)).map((f) => ({ path: f.path, text: f.lines.join("\n") }));
	return { files, guides };
}

const lineOf = (text: string) => (text ? `\n${text}` : "");
/** Nothing came out: what the code opens and never reads, and the calls of the library's example it does not have. */
function missingLinkNote(state: HarnessState, inputs: Map<string, unknown>): string {
	const { files, guides } = codeAndGuides(state, inputs);
	return linkNote(files, guides);
}

/** What the library's own documentation warns of in a call the code makes. `about`: only what shares a word with it. */
function libraryWarning(state: HarnessState, inputs: Map<string, unknown>, about?: string): string {
	const { files, guides } = codeAndGuides(state, inputs);
	const said = guides.length ? warnNote(files, guides) : "";
	const words = (t: string) => new Set(t.toLowerCase().match(/[a-z]{5,}/g) ?? []);
	if (!said || (about !== undefined && ![...words(/says of it: "(.*)"/.exec(said)?.[1] ?? "")].some((w) => words(about).has(w)))) return "";
	return `\n${said}\nIf that goes against what the request asks for, or does more than the code needs, use another form. What it says of the others counts too.`;
}

/** Values the run's code keeps from one record to the next, and what the library says of the methods it calls. Both are read
 *  from the text; whether a part can be missing is for the model to say. */
function keptValues(state: HarnessState, inputs: Map<string, unknown>): string {
	const { files, guides } = codeAndGuides(state, inputs);
	const kept = files.flatMap((f) => { const how = languageOf(f.path)?.declares; const found = how ? carried(f.text, how) : []; return found.length ? [sayCarried(f.path, found)] : []; }).slice(0, 2).join("\n");
	const relies = guides.length ? implementedNote(files, guides) : "";
	return `${kept ? `\n${kept} Where a part can be missing, set them back before the next one starts, and show it with a test.` : ""}${relies ? `\n${relies}\nHold your code against that: what does it do then?` : ""}`;
}

function caseOrderNote(state: HarnessState, inputs: Map<string, unknown>): string {
	for (const f of collectWorkingFiles(state, inputs, HELD_FILES)) {
		if (!languageOf(f.path) || isTestSourcePath(f.path)) continue;
		const found = caseSensitiveKeyLines(f.lines.join("\n"))[0];
		if (found) return ` Line ${found.line} orders \`${found.key}\` case-sensitively: ${found.fix}.`;
	}
	return "";
}

/** The requirement whose own program check fails on the current code. It comes before the tests: a red or unrun test
 *  file kept Next off three one-line program fixes for 24 turns (nemotron, 2026-12-26). `mvn test` is not such a
 *  check: r7 and r8 are judged by the tests themselves. */
function failingProgramRequirement(state: HarnessState, tasks: ReadonlyArray<Task>, editSeq: number, focus?: Focus): { id: string; text: string } | undefined {
	const reqs = state.requirements?.keyed ? state.requirements : undefined;
	return reqs?.items.find((r) => {
		if (r.id === "done" || focus?.later.has(r.id) || reqs.status[r.id]?.status !== "unmet") return false;
		const one = failingCheckOf(state, tasks, r);
		return !!one && !runsTests(one.command) && (reqs.checks?.[one.key]?.seq ?? -1) > editSeq;
	});
}

/** The failing test Next is about to take up alone, for the harness to follow it before the request is made. */
export function testUpNext(state: HarnessState, inputs: Map<string, unknown>): { cls: string; name: string } | undefined {
	const named: { cls?: string; name?: string } = {};
	const live = Object.values(state.ledger.tasks).filter((t) => t.status !== "stale").map((t) => t.createdSeq ?? 0);
	redTestMove(state, inputs, live.length ? Math.min(...live) : 0, named);
	return named.cls && named.name ? { cls: named.cls, name: named.name } : undefined;
}

/** A red test run is named with every failing test, its project frame and what each exception means. It is never
 *  shadowed by the test-step move (nemotron adv-pkg-r39 T16–T26: Next said "reqr8 s1" while the cause sat in Current
 *  state, and the model edited the stream handling for ten turns). */
function redTestMove(state: HarnessState, inputs: Map<string, unknown>, since: number, named: { cls?: string; name?: string } = {}): string | undefined {
	const { runs, writes } = verificationTimeline(state, inputs);
	const lastWrite = writes.filter((w) => w.seq >= since && changesRun(w.path)).at(-1);
	// A test run the harness made to settle a task counts like the model's own; a later one that passed ends the red.
	const own = state.verdicts.filter((v) => v.seq >= since && runsTests(v.command)).map((v) => ({ seq: v.seq, ok: v.ok, command: v.command, output: state.messages.flatMap((m) => (m.kind === "system" && m.seq === v.seq ? [m.text] : [])).join("\n") }));
	const tests = [...runs.filter((r) => r.seq >= since && !r.masked && !r.harness && runsTests(r.command)), ...own].sort((a, b) => a.seq - b.seq);
	const last = tests.at(-1);
	if (!last || (lastWrite && lastWrite.seq > last.seq)) return undefined;
	// A run of one test answers for that test. What else failed in the last run of all of them still has to pass.
	const whole = testFilter(last.command) === undefined ? undefined : tests.filter((r) => testFilter(r.command) === undefined).at(-1);
	const ofWhole = whole && !whole.ok ? failedTests(whole.output) : [];
	const lately = (f: FailedTest) => tests.filter((r) => r.seq > whole!.seq && filterRuns(testFilter(r.command)!, f)).at(-1);
	const waiting = ofWhole.filter((f) => { const r = lately(f); return !r || (!r.ok && r !== last); });
	if (last.ok && !waiting.length) return undefined;
	const red = last.ok ? whole! : last;
	// The tests did not compile, so none ran: the build move names the line and the fix (a compiled fix was lost here when
	// the model ran the tests itself after the harness had named it).
	if (runs.at(-1) === red && !failedTests(red.output).length && buildErrors(tellingFailure(runs, lastWrite?.seq ?? -1)!.output).length) return undefined;
	const before = whole && lastWrite && lastWrite.seq > whole.seq ? ", from before your later edits" : "";
	const names = (fs: readonly FailedTest[]) => fs.map((f) => `${f.name} (line ${f.line})`).join(", ");
	const lead = last.ok ? `\`${shortCommand(last.command)}\` passes, and it ran only what it names. The last run of all the tests${before} had more to correct. ` : "";
	const tail = !last.ok && waiting.length ? `\nAlso failing in the last run of all the tests${before}, and not run again: ${names(waiting)}.` : "";
	// The run's own totals; the markers appear once per class and again per test (csv-input run: "7 tests fail" over
	// "Tests run: 4, Failures: 0, Errors: 2").
	const totals = [...red.output.matchAll(/Tests run:\s*\d+,\s*Failures:\s*(\d+),\s*Errors:\s*(\d+)/g)].at(-1);
	const failing = last.ok ? waiting.length : totals ? Number(totals[1]) + Number(totals[2]) : (red.output.match(/<<< (?:ERROR|FAILURE)!/g) ?? []).length;
	const passed = last.ok ? ofWhole.filter((f) => !waiting.includes(f)) : [];
	const digest = renderFailureDigest(red.output, 80).split("\n").filter((l) => !passed.some((f) => new RegExp(`\\b${f.name}\\b`).test(l))).join("\n");
	const hints = failureMeanings(state, inputs, red.output, digest, passed);
	// A list the test file fills and never reads: nothing it holds reaches the run (review of r39: `cmd` was never passed
	// to ProcessBuilder, so the test ran with no arguments).
	hints.push(...unreadNotes(state, inputs, true));
	// Tests that cannot see the program's output fail whatever the program does: said first, before any of its results.
	hints.unshift(...heldTestFiles(state, inputs).filter((f) => digest.includes(f.path.split("/").pop()!.replace(/\.\w+$/, ""))).flatMap((f) => {
		const why = languageOf(f.path)?.tests?.blind?.(f.lines.join("\n"), digest);
		return why ? [`${f.path.split("/").pop()} ${why} Fix the test file, not the program.`] : [];
	}));
	const right = programShownRight(state, inputs);
	const launch = launchFacts(state, inputs, red.output, lastWrite?.seq ?? since, right);
	hints.unshift(...launch.facts);
	const previous = tests[tests.indexOf(red) - 1];
	const diagnosis = previous && !previous.ok && previous.command === red.command && lastWrite && lastWrite.seq > previous.seq
		? testDiagnosis(digest, renderFailureDigest(previous.output, 80)) : undefined;
	const tested = testFindings(state, inputs, red.output, right).filter((t) => !passed.some((f) => f.name === t.name && f.cls === t.cls));
	const faults = new Map(tested.flatMap((t) => { const p = programFaultOf(state, inputs, t, writes); return p ? [[t, p] as const] : []; }));
	// Tests that cannot reach the program or its output fail for that alone; so does a run that ended early.
	const setup = launch.facts.length > 0 || !!diagnosis || hints.some((h) => h.includes("Fix the test file, not the program."));
	// A test that fails for what a requirement's own check fails for is right: the program is what to change (nemotron
	// adv-focus-r42 T54-T62: the test of the bad-row message was rewritten five times, and r3 was not met all along).
	const theirs = setup ? undefined : [...faults][0];
	if (theirs?.[1].exit && tested.length > 1 && !failedTests(red.output).some((f) => f.threw)) return `Next: ${lead}${programFaultText(theirs[0], theirs[1])}\nAlso failing, for after it: ${tested.filter((t) => t !== theirs[0]).map((t) => `${t.name} (line ${t.line})`).join(", ")}.${tail}`;
	if (theirs && tested.every((t) => faults.has(t))) return `Next: ${lead}${programFaultText(theirs[0], theirs[1])}${tested.length > 1 ? `\nAlso red, and for the program too: ${tested.filter((t) => t !== theirs[0]).map((t) => t.name).join(", ")}.` : ""}${tail}`;
	for (const [t, p] of setup ? [] : faults) hints.push(p.exit ? programFaultText(t, p) : `${t.name}: leave this test as it is. ${p.id}'s own check fails for the same reason: the program is what to change there.`);
	const again = setup ? undefined : repeatedTest(tests, tested.filter((t) => !faults.has(t)), writes.filter((w) => changesRun(w.path)), (t) => right && !exitAsked(state, t), (t) => whoseTest(state, t), named);
	// The failing test followed through the project's code, when the harness could: the lines that ran and their values.
	const followed = (state.requirements?.followedTests ?? []).filter((x) => x.seq > (lastWrite?.seq ?? since) && !passed.some((f) => f.name === x.test && f.cls === x.cls) && !setup);
	const comesAndGoes = followed.find((x) => x.passed && !x.alone);
	if (comesAndGoes) return `Next: ${lead}the test run \`${shortCommand(red.command)}\` was red, and the harness ran the same command again on the same code: it passed. ${comesAndGoes.test} fails only sometimes, so it depends on something that changes from run to run: the time, a random value, the order of things that run at once, or what an earlier run left behind. Find that in the test or in the code it calls and make it the same each time. What failed:\n${digest}${tail}`;
	const inPlace = followed.some((x) => x.alone) ? collectWorkingFiles(state, inputs, HELD_FILES).filter((f) => !isTestSourcePath(f.path)).flatMap((f) => changedInPlace(f.lines.join("\n"), languageOf(f.path)?.declares?.inPlace ?? []).map((c) => `${f.path.split("/").pop()} line ${c.line} \`${clip(f.lines[c.line - 1]!.trim(), 160)}\``)).slice(0, 6).join("; ") : "";
	// Nothing of the test itself is wrong then, and its own values say nothing: what ran before it left something behind.
	hints.push(...followed.filter((x) => x.alone).map((x) => `${x.test} passes when it runs by itself and fails when all the tests run, so a test before it, or the code that test ran, leaves something changed: a list or object changed in place, a variable kept at the top of a file, a file or page not cleaned up. Look for what the code changes that it did not make itself.${inPlace ? ` Calls in the code that may do that: ${inPlace}.` : ""}`));
	// The test that is up comes with its own record. Another test's record beside it says nothing about it (nemotron
	// excel-focus-r4 T63); it is named, and shown when its test is up.
	const followedThrough = followed.filter((x) => !x.passed);
	const upNow = again && named.name ? followedThrough.filter((x) => x.test === named.name && x.cls === named.cls) : followedThrough;
	const shownRecord = upNow.slice(0, 1);
	const alsoRecorded = followedThrough.filter((x) => !shownRecord.includes(x));
	for (const x of again ? [] : alsoRecorded) if (shownRecord.length && shownRecord.concat(x).reduce((n, r) => n + r.text.length, 0) <= RESENT_LIMIT) shownRecord.push(x);
	const later = alsoRecorded.filter((x) => !shownRecord.includes(x)).map((x) => x.test);
	const link = shownRecord.some((x) => /nothing came out|never run by this test/.test(x.text)) ? lineOf(missingLinkNote(state, inputs)) : "";
	const inCode = shownRecord.length ? `${link}\n${shownRecord.map((x) => `The harness ran ${x.test} again and followed it through the project's code (line number: code   → what the line set):\n${x.text}`).join("\n")}${later.length ? `\nFollowed too, and shown when it is up: ${[...new Set(later)].join(", ")}.` : ""}\nFind the first line whose value is not what the test needs. Hold the test against the request too: it can be the test that is wrong.` : "";
	if (again) return `Next: ${lead}${again.replace("%RUN%", `\`${shortCommand(red.command)}\``)}${tail}${hints.length ? `\n${hints.map((h) => `What it means: ${h}`).join("\n")}` : ""}${inCode}`;
	hints.push(...tested.filter((t) => setup || !faults.has(t)).flatMap((t) => (t.finding ? [`${t.name}: ${t.finding}`] : [])));
	const proven = right && !launch.nameless ? "The program checks passed for their inputs. Compare the failing test's setup, inputs and expectations with the request before deciding which code to change." : "";
	if (proven) hints.push(...failingCalls(state, inputs, digest, new Set(tested.filter((t) => t.finding).map((t) => t.name))));
	// Whose tests they are, once for all of them, and the request's own words on up to three.
	const mine = tested.filter((t) => ownTest(state, t) === true);
	const theirsToo = tested.filter((t) => ownTest(state, t) === false);
	const askedFor = [...new Set(tested.flatMap((t) => askedOf(state, t)))].slice(0, 3);
	const whose = [
		mine.length ? `You wrote ${mine.length === tested.length ? (mine.length === 1 ? "this test" : "these tests") : mine.map((t) => t.name).join(", ")} in this run: hold what ${mine.length === 1 ? "it expects" : "each expects"} against the request, since the test can be what is wrong.` : "",
		theirsToo.length ? `${theirsToo.map((t) => t.name).join(", ")} ${theirsToo.length === 1 ? "was" : "were"} in the project before.` : "",
		mine.length && askedFor.length ? `What the request says closest to ${tested.length === 1 ? "it" : "them"}: ${askedFor.map((r) => `${r.id} "${clip(r.text.replace(/\s+/g, " ").trim(), 600)}"`).join("; ")}.` : "",
	].filter(Boolean).join(" ");
	const listed = digest.split("\n").filter((l) => /^(?:[\w$-]+\.)*[\w$-]+(?::\d+)?(?:->\S+)?:?\s\S/.test(l) && !/^(?:Tests run:|\d+ tests?:)/.test(l)).length;
	const count = failing ? `${failing} test${failing === 1 ? " fails" : "s fail"}` : "the run failed";
	return `Next: ${lead}${lead ? "The" : "the"} test run \`${shortCommand(red.command)}\` is red: ${count}. ${diagnosis ? diagnosis + " " : ""}${listed && listed < failing ? `The output was cut: ${listed} of the ${failing} failures are listed` : "Every failure, with its project frame"}:\n${digest}${tail}${whose ? `\n${whose}` : ""}${hints.length ? `\n${hints.map((h) => `What it means: ${h}`).join("\n")}` : ""}${proven ? `\n${proven.trim()}` : ""}${inCode}`;
}

interface ProgramFault { id: string; text: string; detail: string; /** The test asks for an exit code the program has nowhere. */ exit?: string }

/** The requirement a failing test is about, when that requirement's own run check fails on the program as it is now. */
function programFaultOf(state: HarnessState, inputs: Map<string, unknown>, t: TestFinding, writes: ReadonlyArray<{ path: string; seq: number }>): ProgramFault | undefined {
	const items = (state.requirements?.keyed ? state.requirements.items : []).filter((r) => r.id !== "done" && !asksForTests(r.text));
	const asked = exitAsked(state, t);
	if (asked && t.expected === asked.code && /^\d+$/.test(t.was ?? "")) {
		const main = programFiles(state, inputs).find((f) => f.path.split("/").pop()!.replace(/\.\w+$/, "") === programOf(state));
		const exits = main && languageOf(main.path)?.program?.exitCodes?.(main.lines.join("\n"));
		if (main && exits && !exits.open && !exits.codes.includes(Number(asked.code))) return { id: asked.id, text: asked.text, exit: asked.code, detail: `The program ended with ${t.was}, and no line of ${main.path.split("/").pop()} exits with ${asked.code}. Write that line where the program knows the case has come up.${t.finding ? ` ${t.finding}` : ""}` };
	}
	const since = Math.max(-1, ...writes.filter((w) => isSourceEditPath(w.path) && !isTestSourcePath(w.path)).map((w) => w.seq));
	const about = `${t.name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ")} ${t.message.join(" ")} ${t.code}`;
	const own = aboutWhich(items, about);
	if (!own || state.requirements!.status[own.id]?.status !== "unmet") return undefined;
	const one = failingCheckOf(state, Object.values(state.ledger.tasks).filter((x) => x.status !== "stale"), own);
	const result = one && state.requirements!.checks?.[one.key];
	if (!one || !result || result.ok || runsTests(one.command) || result.seq <= since) return undefined;
	const cause = knownCause(state, inputs, (k) => k === one.key);
	const detail = `\`${shortCommand(result.command)}\`: ${clip(result.detail.split("\n")[0]!, 300)}. ${cause?.keys.includes(one.key) ? cause.text : failedCheckDetail(state, [one.key.split("#")[0]!], inputs, one.key).trim()}`;
	return { id: own.id, text: own.text, detail };
}

/** The requirement whose exit code this test is to show, while it has not. */
function exitAsked(state: HarnessState, t: { name: string }): { id: string; text: string; code: string } | undefined {
	for (const r of state.requirements?.keyed ? state.requirements.items : []) {
		const s = state.requirements!.status[r.id];
		const m = s?.status === "met" ? null : /exit (\d+) is checked by a test that has not passed yet: (\w+)/.exec(s?.reason ?? "");
		if (m && m[2] === t.name) return { id: r.id, text: r.text, code: m[1]! };
	}
	return undefined;
}

const programFaultText = (t: TestFinding, p: ProgramFault): string =>
	p.exit ? `${t.name} is right, and red: it expects exit code ${p.exit}, which is what ${p.id} asks for ("${clip(p.text.replace(/\s+/g, " ").trim(), 300)}"). Change the program, not the test. ${p.detail}` :
	`${t.name} is red because the program does not do what ${p.id} says yet ("${clip(p.text.replace(/\s+/g, " ").trim(), 300)}"), and ${p.id}'s own check shows the same. Change the program, not the test. ${p.detail}`;

/** The harness's own mark behind a failure's message. */
const RAISED_AT = / \[raised at [^\]]*\]$/m;

/** What each failure means, once per meaning. The whole text of a failure is read: Mockito's and a text comparison's
 *  messages go over several lines, and the digest keeps one. */
function failureMeanings(state: HarnessState, inputs: Map<string, unknown>, output: string, digest: string, passed: readonly FailedTest[]): string[] {
	const out = new Set<string>();
	const blocks = output.split(/^(?=.*<<< (?:ERROR|FAILURE)!)/m).filter((b) => /<<< (?:ERROR|FAILURE)!/.test(b.split("\n")[0]!) && !/Tests run:/.test(b.split("\n")[0]!));
	for (const b of blocks) {
		const head = b.split("\n")[0]!;
		if (passed.some((f) => new RegExp(`\\b${f.name}\\b`).test(head))) continue;
		const h = outputHint(b);
		if (h) out.add(h + mendOf(state, inputs, b));
	}
	// A runner without those marks: each failure's own message, as its exception was printed.
	const all = failedTests(output), said: string[] = [];
	// Where every failure is the same one, the whole output is about it: it shows the library the error came from.
	const context = new Set(all.map((f) => f.message.join("\n").replace(RAISED_AT, ""))).size === 1 ? output : undefined;
	if (!blocks.length) for (const f of all) {
		if (passed.some((p) => p.name === f.name && p.cls === f.cls)) continue;
		const h = explainFailure(f.message.join("\n").replace(/^»\s*/, "").replace(RAISED_AT, ""), undefined, context);
		if (h) { out.add(h); said.push(f.message[0]!.replace(/^»\s*/, "").replace(RAISED_AT, "")); }
	}
	for (const l of digest.split("\n").filter((x) => !said.some((m) => x.includes(m)))) { const h = runtimeErrorHint(l.replace(RAISED_AT, "")); if (h && ![...out].some((o) => o.startsWith(h))) out.add(h); }
	// What a library printed beside the failure, whichever test it was.
	const beside = explainFailure(output, "beside");
	if (beside && ![...out].some((o) => o.includes(beside))) out.add(beside);
	return [...out].slice(0, 6);
}

interface TestFinding extends FailedTest { path: string; from: number; to: number; code: string; printed: string[]; finding?: string }

/** Each failing test the run holds the code of, with what its assertion and the printed output say together. */
function testFindings(state: HarnessState, inputs: Map<string, unknown>, output: string, right: boolean): TestFinding[] {
	const items = state.requirements?.items.filter((r) => r.id !== "done") ?? [];
	const asks = (line: string) => items.find((r) => requirementFeatures(r.text).literals.some((l) => l.length >= 4 && line.trim().startsWith(l)))?.id;
	const files = testFilesNamed(state, inputs, output);
	const lastWrite = Math.max(-1, ...verificationTimeline(state, inputs).writes.filter((w) => changesRun(w.path)).map((w) => w.seq));
	const helpers = new Set<string>();
	return failedTests(output).flatMap((f) => {
		const file = files.find((x) => baseOf(x.path) === f.cls) ?? files.find((x) => holdsTest(x.path, x.lines.join("\n"), f));
		const text = file?.lines.join("\n") ?? "";
		const at = file ? languageOf(file.path)?.tests?.assertion?.(text, f.name, f.line) : undefined;
		if (!file || !at) return [];
		const code = file.lines.slice(at.from - 1, at.to);
		// A test that writes its own input decides what is in it, whatever the file is called.
		const data = right && !f.threw && !at.not && !/\b(?:write\w*|create(?!Director)\w*|\w*Writer)\s*\(/i.test(code.join("\n")) ? withoutRepeat(state, at.files, `${at.text ?? ""} ${at.said ?? ""}`) : undefined;
		const record = (state.requirements?.testRecords ?? []).filter((r) => r.path === file.path && r.test === f.name && r.seq > lastWrite).at(-1);
		// With more than one start, which one the assertion is about is not known.
		const run = record?.runs.length === 1 ? record.runs[0] : undefined;
		const asserted = file.lines.slice(f.line - 1, f.line + 2).join(" ").split(";")[0]!;
		const stream = /\bstderr|\berr\b|errOut|errorOutput/i.test(asserted) ? "stderr" as const : /\bstdout|\bout\b|\boutput\b/i.test(asserted) || at.count !== undefined ? "stdout" as const : undefined;
		const linesOf = (t: string) => t.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
		const own = failureFinding(f, at, { right, asks, ...(run && stream ? { recorded: { stream, lines: linesOf(run[stream]) } } : {}) });
		// The program is right and printed nothing like what the test looks for: its input is the next thing to look at.
		const wrote = run && (!own || /has nothing like it/.test(own)) ? writtenBy(file, f.name, run, linesOf, helpers, right) : "";
		const started = run ? startedFact(run, own, linesOf) + acceptedInput(state, run, `${at.text ?? ""} ${at.said ?? ""} ${f.message.join(" ")}`) + wrote : "";
		return [{ ...f, path: file.path, from: at.from, to: at.to, code: renderExcerpts([{ path: file.path, from: at.from, lines: code }]), printed: printedIn(f, at.said), ...(started ? { finding: `${own ? `${own}\n` : ""}${data ? `${data}\n` : ""}${started}` } : data ? { finding: `${own ? `${own.replace(/ The program's own checks pass: correct the test\.$/, "")} ` : ""}${data}` } : own ? { finding: own } : {}) }];
	});
}

/** The helper that wrote a test's input files, with its lines, and what became of the values the test gave it. Each helper's
 *  code once. */
function writtenBy(file: { path: string; lines: string[] }, test: string, run: StartedProgram, linesOf: (t: string) => string[], told: Set<string>, right: boolean): string {
	for (const x of run.files) {
		const w = languageOf(file.path)?.tests?.writer?.(file.lines.join("\n"), test, x.name);
		if (!w || told.has(w.method)) continue;
		const lost = lostValues(w.given, linesOf(x.text), x.name.split("/").pop()!);
		// While the program is not shown right, only what the file itself shows to be wrong.
		if (!right && !lost) continue;
		told.add(w.method);
		const name = x.name.split("/").pop()!;
		return `\n\`${w.method}\` (lines ${w.from}-${w.to}) wrote ${name}. Line ${w.line} calls it: \`${w.call.slice(0, 300)}\`.${lost}\n${renderExcerpts([{ path: file.path, from: w.from, lines: file.lines.slice(w.from - 1, w.to) }])}`;
	}
	return "";
}

/** Values given one by one, written in the same order, whose lines do not come out even or which are not all there: the places
 *  where the helper starts and stops are off. Nothing when the file is anything else than those values. */
export function lostValues(given: readonly string[] | undefined, lines: readonly string[], name: string): string {
	if (!given || lines.length < 2) return "";
	const sep = [",", ";", "\t", "|"].find((s) => lines.some((l) => l.includes(s)));
	const rows = lines.map((l) => (sep ? l.split(sep) : [l]).map((v) => v.trim()));
	const flat = rows.flat();
	if (!flat.every((v, i) => v === given[i]?.trim())) return "";
	const lost = given.slice(flat.length);
	const uneven = rows.findIndex((r) => r.length !== rows[0]!.length);
	if (uneven < 0) return "";
	const count = (n: number) => `${n} value${n === 1 ? "" : "s"}`;
	return ` The cause: line 1 of ${name} got ${count(rows[0]!.length)} and line ${uneven + 1} got ${count(rows[uneven]!.length)}, so every later value stands one line or column off${lost.length ? `, and ${lost.slice(0, 4).map((v) => `\`${v}\``).join(", ")} ${lost.length === 1 ? "was" : "were"} not written` : ""}. Correct how many values the first line takes and where the next line starts.`;
}

/** What the test gave the program and what came back, as the harness recorded it. */
function startedFact(run: StartedProgram, finding: string | undefined, linesOf: (t: string) => string[]): string {
	const short = (a: string) => (a.includes("/") ? `…/${a.split("/").pop()}` : a);
	const stream = (name: string, text: string) => { const l = linesOf(text); return `on ${name} ${l.length ? clipLines(l, (x) => `"${x.slice(0, 160)}"`) : "nothing"}`; };
	const files = run.files.map((f) => `  ${short(f.name)} holds:\n${linesOf(f.text).slice(0, 12).map((l) => `    ${l.slice(0, 200)}`).join("\n")}`);
	return `The harness ran this test again and recorded the program: it was started with ${run.args.length ? `\`${run.args.map(short).join(" ")}\`` : "no arguments"}${finding?.includes("\n    1. ") ? "" : `, and printed ${stream("stdout", run.stdout)}; ${stream("stderr", run.stderr)}`}.${files.length ? `\n${files.join("\n")}` : ""}`;
}

/** A test of a refused kind of file that hands the program a kind the request accepts (nemotron adv-focus-r40 T64-T78: its
 *  helper names every file `.csv`). */
export function acceptedInput(state: HarnessState, run: StartedProgram, about: string): string {
	const rule = (state.requirements?.items ?? []).find((r) => refusedExtension(r.text, "a.kronyx"));
	const files = run.args.filter((a) => !a.startsWith("-") && /\.[a-z0-9]+$/i.test(a));
	if (!rule || !/\bextension|\bunsupported|\bunknown (?:file|type|format)|file (?:type|format)/i.test(about) || !files.length || files.some((a) => refusedExtension(rule.text, a))) return "";
	const ext = [...new Set(files.map((a) => a.slice(a.lastIndexOf("."))))].join(" and ");
	return `\nThe input is the reason: the file it gives the program ends in \`${ext}\`, which ${rule.id} accepts, so the program is right to read it. Correct the test: give it a file whose name has an extension the request does not name.`;
}

/** A test that waits for a duplicate its input files do not hold (nemotron adv-focus-r36: `repos_dupes.csv` alone). */
function withoutRepeat(state: HarnessState, named: readonly string[], about: string): string | undefined {
	const key = programRules((state.requirements?.items ?? []).map((r) => r.text)).dedupe;
	if (!key || !/duplicat|dedup/i.test(about) || /\b(?:no|not|without|never|zero|0)\b/i.test(about)) return undefined;
	const facts = state.messages.find((m) => m.kind === "user" && m.text.startsWith("Project facts"));
	const files = facts && "text" in facts ? [...fullFileBlocks(facts.text)].filter(([p]) => /\.csv$/i.test(p)) : [];
	const rowsOf = (f: string) => { const lines = files.find(([p]) => p === f)?.[1]; return lines ? csvData(f, lines.join("\n")) : undefined; };
	const request = (state.requirements?.items ?? []).map((r) => r.text).join("\n");
	const at = (p: string) => { const i = request.indexOf(p.split("/").pop()!); return i < 0 ? Infinity : i; };
	const all = files.map(([p]) => p).sort((a, b) => at(a) - at(b));
	const said = noRepeats(rowsOf, all.filter((p) => named.some((n) => n.split("/").pop() === p.split("/").pop())), all, key);
	return said ? `The input is the reason: ${said} Give the test an input that has one.` : undefined;
}

/** From the second run in which the same test fails the same way after an edit: that one test, its code, its output and
 *  what is wrong, in one place. The others are named and wait (nemotron adv-focus-r36: the same three failures were listed
 *  in the same words for 14 runs, while the model reworded their messages). Each further run takes up the next one. */
/** Whether the run wrote a failing test itself. Undefined when the log does not say. */
function ownTest(state: HarnessState, t: { path: string; name: string }): boolean | undefined {
	const had = Object.entries(state.requirements?.testsBefore ?? {}).find(([p]) => normPath(p) === normPath(t.path))?.[1];
	const same = (x: string) => x.replace(/\W+/g, "_").toLowerCase();
	return had && !had.some((n) => same(n) === same(t.name) || same(t.name).endsWith(`_${same(n)}`));
}

/** The requirements a failing test is about: the one whose code words stand in the failing lines, and the one its name is
 *  about. */
function askedOf(state: HarnessState, t: TestFinding): { id: string; text: string }[] {
	const items = (state.requirements?.keyed ? state.requirements.items : []).filter((r) => r.id !== "done" && besidesTests(r.text));
	const words = (text: string) => new Set([...text.matchAll(/`([^`\n]+)`/g)].flatMap((m) => m[1]!.match(/[A-Za-z_]\w{3,}/g) ?? []));
	// A name that another requirement uses too, in code marks or as a plain word, does not tell them apart.
	const each = items.map((r) => ({ r, w: words(r.text) }));
	const at = t.code.split("\n").filter((l) => new RegExp(`^\\s*${t.line}\\|`).test(l)).join(" ");
	const byCode = each.filter((x) => [...x.w].some((w) => new RegExp(`\\b${w}\\b`).test(at) && !each.some((y) => y !== x && new RegExp(`\\b${w}s?\\b`, "i").test(y.r.text))));
	const byName = aboutWhich(items, t.name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " "));
	return [...new Set([...(byCode.length === 1 ? [byCode[0]!.r] : []), ...(byName ? [byName] : [])])];
}

/** Whose test it is, and what the request says on it. The model took its own wrong test for one the request says to keep, and
 *  changed a right program to fit it (nemotron tiers-r7-node-settings T22: `problems` is a list in the request, a text in its
 *  test). */
function whoseTest(state: HarnessState, t: TestFinding): { own?: boolean; text: string } {
	const own = ownTest(state, t);
	const asked = askedOf(state, t);
	const quote = asked.length ? ` What the request says closest to it: ${asked.map((r) => `${r.id} "${clip(r.text.replace(/\s+/g, " ").trim(), 600)}"`).join("; ")}.` : "";
	return { ...(own === undefined ? {} : { own }), text: `${own === undefined ? "" : own ? "You wrote this test in this run, so it can be the test that is wrong: it is not one of the tests the project had." : "This test was in the project before your first change to its file."}${quote}` };
}

function repeatedTest(runs: ReadonlyArray<{ seq: number; ok: boolean; output: string; command: string }>, now: readonly TestFinding[], edits: ReadonlyArray<{ path: string; seq: number }>, right: (t: TestFinding) => boolean, whose: (t: TestFinding) => { own?: boolean; text: string }, named?: { cls?: string; name?: string }): string | undefined {
	const read = runs.map((r) => ({ seq: r.seq, filter: testFilter(r.command), keys: new Set(r.ok ? [] : failedTests(r.output).map(failureKey)) }));
	const rounds = (f: TestFinding) => {
		// Only the runs that ran this test, and of several without an edit between them the last.
		const mine = read.filter((r) => r.filter === undefined || filterRuns(r.filter, f));
		// Another test file written in between was no try at this one.
		const tries = edits.filter((e) => !isTestPath(e.path) || normPath(e.path) === normPath(f.path));
		const past = mine.filter((r, i) => !mine[i + 1] || tries.some((e) => e.seq > r.seq && e.seq < mine[i + 1]!.seq)).map((r) => r.keys);
		let n = 0; for (let i = past.length - 1; i >= 0 && past[i]!.has(failureKey(f)); i--) n++;
		return n;
	};
	const stuck = now.map((t) => ({ t, n: rounds(t) })).filter((x) => x.n >= 2 && !x.t.threw).sort((a, b) => Number(!!b.t.finding) - Number(!!a.t.finding));
	if (!stuck.length) return undefined;
	const most = Math.max(...stuck.map((x) => x.n));
	const { t, n } = stuck[(most - 2) % stuck.length]!;
	if (named) Object.assign(named, { cls: t.cls, name: t.name });
	const others = now.filter((x) => x !== t);
	const origin = whose(t);
	const message = t.finding ? "" : `\nIts whole message:\n${t.message.slice(0, 14).map((l) => `  ${l.slice(0, 300)}`).join("\n")}${t.expected !== undefined ? `\n  expected: ${t.expected.slice(0, 200)}, but was: ${t.was!.slice(0, 200)}` : ""}`;
	const ask = /Correct the test|Count the rows without/.test(t.finding ?? "") ? "The test is what to change; the program is right here."
		: n % 2 ? (right(t) ? "The wording and the order of its messages do not matter: change what it looks for, or the input it gives the program." : "Hold what it expects against the request first: that says whether the program or the test is to change.") : `${origin.own ? "Hold what it expects against the request, and correct whichever of the two is wrong" : "Correct this one now"}, in one edit; the edits so far did not change its result.`;
	return `${t.cls}.${t.name} fails the same way in the last ${n} runs of %RUN%, with edits in between. ${ask}${origin.text ? ` ${origin.text}` : ""}\n${t.finding ? `What is wrong: ${t.finding}` : ""}${message}\nIts code (numbered for replace_lines):\n${t.code}${others.length ? `\nAlso failing, for after it: ${others.map((x) => `${x.name} (line ${x.line})`).join(", ")}.` : ""}`;
}

/** The program the plan's run checks start, by its full name. */
function fullProgramOf(state: HarnessState): string | undefined {
	return Object.values(state.ledger.tasks).flatMap((t) => (t.checks ?? []).map((c) => (c.kind === "run" ? programNameIn(c.command.split(/\s+&&\s+/).at(-1)!) : undefined))).find(Boolean);
}
const programOf = (state: HarnessState): string | undefined => { const full = fullProgramOf(state); return full && (sourceName(full) ?? full.split(".").pop()); };

/** The test files the run holds that a test run's output names. */
const testFilesNamed = (state: HarnessState, inputs: Map<string, unknown>, output: string) =>
	heldTestFiles(state, inputs).filter((f) => output.includes(baseOf(f.path)) || failedTests(output).some((t) => holdsTest(f.path, f.lines.join("\n"), t)));
/** The test files whose text is at hand: opened or written in the run, or shown by the project facts and unchanged since. A
 *  long one is only named by the facts at first, and the model may never open it (nemotron excel-focus-r6: seven red tests for
 *  twelve turns, and none of them was followed or explained). */
function heldTestFiles(state: HarnessState, inputs: Map<string, unknown>): Array<{ path: string; lines: string[] }> {
	const held: Array<{ path: string; lines: string[] }> = collectWorkingFiles(state, inputs, HELD_FILES).filter((f) => isTestSourcePath(f.path));
	const facts = state.messages.find((m): m is Extract<Message, { kind: "user" }> => m.kind === "user" && !!m.factsFiles?.length);
	const last = facts && lastWriteSeqs(state);
	for (const f of facts?.factsFiles ?? []) {
		if (!isTestSourcePath(f.path) || held.some((h) => normPath(h.path) === normPath(f.path)) || (last!.get(normPath(f.path)) ?? -1) > facts!.seq || (last!.get(ANY_FILE) ?? -1) > facts!.seq) continue;
		const lines = [...fullFileBlocks(f.block).values()][0];
		if (lines) held.push({ path: f.path, lines });
	}
	return held;
}
const baseOf = (path: string): string => path.split("/").pop()!.replace(/\.\w+$/, "");
/** Whether a file declares a failing test: by the file's name, or by the class in it, which in many languages has another
 *  name than its file (`SpanTest` in test_span.py: nothing about a failing unittest reached Next). */
export const holdsTest = (path: string, text: string, t: { cls: string; name: string }): boolean =>
	baseOf(path) === t.cls || (new RegExp(`\\bclass\\s+${t.cls.replace(/[^\w]/g, "\\$&")}\\b`).test(text) && !!languageOf(path)?.tests?.names(text).includes(t.name));
export const testFilesIn = (state: HarnessState, inputs: Map<string, unknown>, output: string): string[] => testFilesNamed(state, inputs, output).map((f) => f.path);

/** How the failing tests start the program, and what it prints for that command when the harness runs it (test.probe).
 *  nemotron adv-focus-r33 T24-T40: the helper left the program's name out of `java -cp …`; every test saw empty output and
 *  Next repeated "expected: <true> but was: <false>". Undefined when the text does not say it for certain. */
function launchFacts(state: HarnessState, inputs: Map<string, unknown>, output: string, since: number, right: boolean): { facts: string[]; nameless: boolean } {
	const program = fullProgramOf(state);
	let nameless = false;
	if (!program) return { facts: [], nameless };
	const probes = (state.requirements?.testProbes ?? []).filter((p) => p.seq > since);
	const q = (l: string) => `"${l.slice(0, 160)}"`;
	const facts = testFilesNamed(state, inputs, output).flatMap((f) => {
		const file = f.path.split("/").pop()!;
		const launches = (languageOf(f.path)?.tests?.launches?.(f.lines.join("\n"), program) ?? []).filter((l) => new RegExp(`\\b${l.test}\\b`).test(output));
		const lone = launches.find((l) => l.noRuntime);
		if (lone?.noRuntime) {
			const n = lone.noRuntime;
			nameless = true;
			return [`${file} line ${n.line}: \`${n.method}\` starts \`${n.first}\` itself as the command: the call has only the program's arguments, not what runs it. Put the start of the command in front of them: ${n.add}. Change nothing in the program for this.`];
		}
		const bare = launches.find((l) => l.nameless);
		if (bare?.nameless) {
			const n = bare.nameless;
			nameless = true;
			const first = bare.args?.[0];
			const ran = probes.find((p) => p.path === f.path && p.nameless);
			const said = ran?.output.split("\n").map((l) => l.trim()).find(Boolean);
			return [`${file}: the command in \`${n.method}\` does not name the program, so Java takes ${first ? `\`${first}\`` : "the first argument"} for it and the program never runs.${said ? ` Run that way it prints: ${q(said)}.` : ""} That is why these tests find no output. ${n.own ? `After line ${n.line} add the line \`${n.add}\`` : `On line ${n.line} put \`${n.add}\` right after the class path`}, before any argument. Change nothing in the program for this.`];
		}
		if (!right) return [];
		return probes.filter((p) => p.path === f.path && !p.nameless).flatMap((p) => {
			const l = launches.find((x) => x.test === p.test);
			if (!l) return [];
			const lines = p.output.split("\n").map((x) => x.trim()).filter(Boolean);
			const absent = p.wants.filter((w) => !p.output.includes(w));
			const how = `run with that test's arguments (${p.args.length ? `\`${p.args.join(" ")}\`` : "none"}) the program prints ${lines.length ? clipLines(lines, q) : "nothing"}`;
			// The program is shown right for its own checks, so a text it does not print here is the test's to correct.
			if (absent.length) return [`${p.test} looks for ${absent.slice(0, 3).map(q).join(", ")}, and ${how}. The program's own checks pass: correct what the test expects, or the input it uses.`];
			return p.wants.length ? [`${how[0]!.toUpperCase()}${how.slice(1)}. That holds every text ${p.test} looks for with assertTrue: compare its other assertions, and how the test starts the program and reads it.`] : [];
		});
	});
	return { facts, nameless };
}

/** What a failing test asks the program, when the program is shown right: the call itself, and the request's options it
 *  leaves out. nemotron adv-focus-r26 T28-T35: a test expected rows sorted by size and passed only `--top=2`; Next quoted
 *  the assertion eight times and never the call. */
function failingCalls(state: HarnessState, inputs: Map<string, unknown>, digest: string, explained: ReadonlySet<string> = new Set()): string[] {
	const reqs = state.requirements?.items.filter((r) => r.id !== "done") ?? [];
	const known = [...new Set(reqs.flatMap((r) => requirementFeatures(r.text).flags.map((f) => f.split("=")[0]!)))];
	const program = programOf(state);
	if (!program) return [];
	return collectWorkingFiles(state, inputs, HELD_FILES).filter((f) => isTestSourcePath(f.path)).flatMap((f) => {
		const cls = f.path.split("/").pop()!.replace(/\.\w+$/, "");
		return (languageOf(f.path)?.tests?.calls?.(f.lines.join("\n"), program) ?? []).filter((c) => !explained.has(c.name) && new RegExp(`(?:\\b${cls}\\.|^[\\s-]*)${c.name}\\b`, "m").test(digest)).map((c) => {
			const missing = known.filter((o) => !c.options.includes(o));
			// The requirement that names an option the test passes says what the other options of it would do.
			const about = missing.length ? reqs.find((r) => c.options.some((o) => r.text.includes(o)) && missing.some((o) => r.text.includes(o))) : undefined;
			return `${c.name} runs the program at line ${c.line}: \`${clip(c.call, 300)}\`. ${!known.length ? "" : missing.length ? `It passes ${c.options.length ? `only ${c.options.map((o) => `\`${o}\``).join(", ")}` : "no option"}, not ${missing.map((o) => `\`${o}\``).join(", ")}: if an assertion needs one of them, the test's call is what to change.` : "It passes every option the request names."}${about ? ` ${about.id} says: "${clip(about.text, 300)}"` : ""}`.trim();
		});
	}).slice(0, 2);
}

/** Every requirement a run of the program can show is met; what is open is the tests and the build (solar adv-focus-r6:
 *  ten rounds on five tests that compared half a row with two thirds of one). */
function programShownRight(state: HarnessState, inputs: Map<string, unknown>): boolean {
	const reqs = state.requirements;
	if (!reqs?.keyed) return false;
	const tasks = Object.values(state.ledger.tasks);
	const shown = reqs.items.filter((r) => r.id !== "done" && tasks.some((t) => t.covers?.includes(r.id) && t.checks?.some((c) => c.kind === "run" && (!c.for || c.for === r.id) && !runsTests(c.command))));
	// A requirement can stay open for a part no project input shows (an exit code): then its own runs, all passed on the
	// program as it is, say the program is right (nemotron adv-focus-r33: r3 waited for exit 2, and the test advice with it).
	const written = Math.max(-1, ...verificationTimeline(state, inputs).writes.filter((w) => isSourceEditPath(w.path) && !isTestSourcePath(w.path)).map((w) => w.seq));
	const runsPass = (id: string) => tasks.filter((t) => t.status !== "stale").flatMap((t) => (t.covers?.includes(id) ? (t.checks ?? []).flatMap((c, i) => (c.kind === "run" && (!c.for || c.for === id) && !runsTests(c.command) ? [reqs.checks?.[`${t.id}#${i}`]] : [])) : [])).every((r) => !!r?.ok && r.seq > written);
	return shown.length >= 2 && shown.every((r) => isSettled(reqs.status[r.id]?.status) || (reqs.status[r.id]?.status === "open" && runsPass(r.id)));
}

export function runtimeErrorHint(line: string): string | undefined {
	// exitValue() asked before the process ended (nemotron adv-pkg-r39: `capture` read the exit code straight after
	// starting the program; nine tests failed on it for 10 turns). The frame that made the call is the last `name:line`.
	if (/process hasn't exited/.test(line)) {
		const frame = [...line.matchAll(/(\w+):(\d+)/g)].at(-1);
		return `${frame ? `${frame[1]} line ${frame[2]} calls` : "This code calls"} \`exitValue()\` before the process has ended, which throws "process hasn't exited". Call \`waitFor()\` on the process first, then read \`exitValue()\` and its output.`;
	}
	// POI reading a text file: the path went to the .xlsx reader.
	const text = /([\w./-]+\.(?:csv|tsv|txt))\b/i.exec(line)?.[1];
	if (text && /OOXML|Office Open XML|NotOfficeXml|not a valid (?:xlsx|zip)|ZipException|invalid (?:header|CEN)/i.test(line)) return `${text} was opened by the .xlsx reader (Apache POI): the code chose the Excel path for a ${text.split(".").pop()} file. Check how it picks the reader from the file's extension.`;
	// An option opened as a file: the argument loop treats every argument as a path (r25: "Error reading file:
	// --sort=size: --sort=size (No such file or directory)" was answered "check the path it builds").
	const option = /(?<![\w-])(--[a-z][\w-]*(?:=[^\s:,)]*)?)/i.exec(line)?.[1];
	if (option && PATH_REJECTED.test(line)) return `The program read the option \`${option}\` as an input file: the code that collects input paths takes every argument. Options start with \`--\`: handle them first and pass only the other arguments on as paths.`;
	// The operating system could not start a command: no file of the program is involved (nemotron adv-focus-r34 T35: `Cannot
	// run program "repos.csv"` was answered "the program opened a path that does not exist").
	const started = /Cannot run program "([^"]+)"/.exec(line)?.[1];
	if (started) return `\`${started}\` was started as a command of its own, and there is no such command. The first word of the command has to be what runs the program (\`java\`), with its arguments after it.`;
	if (/NoSuchFileException|FileNotFoundException|No such file or directory/.test(line)) {
		const file = /(?:NoSuchFileException|FileNotFoundException):\s*([^\s(]+)|([\w./-]+)\s*\(No such file or directory\)/.exec(line);
		const name = file?.[1] ?? file?.[2];
		return `${name ? `\`${name}\`` : "A path"} does not exist from where the program runs (the workspace root). Either the path is put together wrong, or the file was never made: compare it with the argument the run was given.`;
	}
	return explainFailure(line);
}

/** The same for a whole output: what a single line shows first, else the exception, assertion or tool message in it. */
function outputHint(output: string): string | undefined {
	// A line's own reading needs the program's words; the general one reads the whole text, where the cause stands last.
	for (const l of output.split("\n")) { const h = runtimeErrorHint(l); if (h && h !== explainFailure(l)) return h; }
	return explainFailure(output);
}

/** The exact edit for a failed run, read off the files the run holds; never in one the request keeps unchanged. */
function mendOf(state: HarnessState, inputs: Map<string, unknown> | undefined, output: string): string {
	if (!inputs) return "";
	let held: WorkingFile[] | undefined;
	const edit = mendFailure(output, (file) => {
		held ??= collectWorkingFiles(state, inputs, HELD_FILES);
		const named = held.filter((f) => f.path.split("/").pop() === file);
		const kept = state.requirements?.items.some((r) => r.protects?.some((p) => normPath(p.path) === normPath(named[0]?.path ?? "")));
		return named.length === 1 && !kept ? { path: named[0]!.path, text: named[0]!.lines.join("\n") } : undefined;
	});
	return edit ? ` ${edit}` : "";
}

/** Where a run failed in the project's own code: the frame of its trace that is in a file of the workspace. */
export function programErrorAt(output: string): string | undefined {
	const at = errorPlace(output);
	return at && `${at.path.split("/").pop()} line ${at.line}${at.name ? ` (in ${at.name.split(".").slice(-2).join(".")})` : ""}`;
}

/** The first failing run check (in plan order) that judges a requirement: a check made for another requirement and a
 *  check that never uses this requirement's flags or quoted output do not. Its reason is the result's first line. */
export function failingCheckOf(state: HarnessState, tasks: ReadonlyArray<{ id: string; covers?: string[]; checks?: CompletionCheck[] }>, req: { id: string; text: string }): { key: string; command: string; reason: string; others: number } | undefined {
	const results = state.requirements?.checks ?? {};
	const failing: Array<{ key: string; command: string; reason: string }> = [];
	const own = hasOwnCheck(tasks.filter((t) => t.covers?.includes(req.id)), req.id);
	for (const t of tasks) {
		if (!t.covers?.includes(req.id)) continue;
		(t.checks ?? []).forEach((c, i) => {
			if (c.kind !== "run" || (c.for ? c.for !== req.id : own) || !exercisesRequirement(c, req.text)) return;
			const r = results[`${t.id}#${i}`];
			if (r && !r.ok) failing.push({ key: `${t.id}#${i}`, command: c.command, reason: r.detail.split("\n")[0]!.trim() });
		});
	}
	const first = failing[0];
	return first ? { ...first, others: failing.length - 1 } : undefined;
}

const renderStop = (s: StoppedRun): string =>
	`The harness ran it again and stopped it where it gave up: ${s.path.split("/").pop()} line ${s.line}, in \`${s.method}\`. The variables there held:\n${s.values.map((v) => `  ${v.name} = ${v.value}`).join("\n")}\nThe lines that led there (numbered for replace_lines):\n${s.lines.map((l, i) => `${s.from + i === s.line ? "> " : "  "}${s.from + i}| ${l}`).join("\n")}\n${stopCause(s)}\n`;

/** An exit taken because there is nothing to print is right; what emptied the value is the cause. */
const stopCause = (s: StoppedRun): string => {
	if (s.thrown) return `The cause: line ${s.line} throws \`${clip(s.thrown, 240)}\` with these values.${runtimeErrorHint(s.thrown) ? ` ${runtimeErrorHint(s.thrown)}` : ""}`;
	const o = s.origin;
	if (!o) return `The cause: with these values the code takes the branch that ends at line ${s.line}. Change the lines so that these values go the right way.`;
	return o.call
		? `The cause: \`${o.name}\` is already empty when line ${s.line} is reached. It comes from \`${o.call}(…)\` on line ${o.line}, declared at ${o.path!.split("/").pop()} line ${o.declared}. Find where that method loses the data and correct it there, not at line ${s.line}.`
		: `The cause: \`${o.name}\` is still empty when line ${s.line} is reached. It should have been filled at line${o.fills!.length === 1 ? "" : "s"} ${o.fills!.slice(0, 5).join(", ")}. Find why nothing was added and correct that, not line ${s.line}.`;
};

/** The program's own files as they are now. */
/** The open reason of a requirement whose exit code a test may show (`judgeRequirement`). */
const BY_TEST = /^Missing evidence for conditional exit ([\d, ]+)\..* a test written in this run/;

/** An exit code no input of the project produces is shown by a test that makes such an input. Asked for while tests are
 *  being written, in the request's own words. */
function exitTestAsk(state: HarnessState, only?: string, code?: string): string {
	const reqs = state.requirements;
	const r = reqs?.items.find((x) => (!only || x.id === only) && BY_TEST.test(reqs.status[x.id]?.reason ?? ""));
	if (!r) return "";
	const exit = code ?? BY_TEST.exec(reqs!.status[r.id]!.reason)![1]!;
	const words = r.text.split(/(?<=[.;])\s+/).find((c) => /\bexits?\b/i.test(c) && exit.split(", ").some((n) => new RegExp(`\\b${n}\\b`).test(c))) ?? r.text;
	return ` Write a test for "${clip(words.trim(), 200)}" (${r.id}): make an input of that kind in a temporary folder, start the program on it as its own process, ${exit.includes(", ") ? `and assert its exit code, one test each for ${exit.split(", ").join(" and ")}` : `and assert that its exit code equals ${exit}`}.`;
}

/** A requirement whose open part is an exit code no project input produces. */
function branchMove(state: HarnessState, inputs: Map<string, unknown>, id: string): string {
	const code = BY_TEST.exec(state.requirements!.status[id]!.reason)![1]!;
	// Edits of the program since it was asked for: say so, in other words each time (adv-focus-r34 T45-T46, two of them).
	const since = Math.max(state.requirements?.focusSince ?? 0, focusOf(state.ledger, state.requirements, state.requirements?.runId)?.active.startedSeq ?? 0);
	const strayed = verificationTimeline(state, inputs).writes.filter((w) => w.seq > since && isSourceEditPath(w.path) && !isTestSourcePath(w.path)).length;
	const other = !strayed ? "" : strayed % 2 ? " Your last edit changed the program and added no test, so this is as open as before: the next edit goes to the test file." : ` ${strayed} edits have changed the program since this was asked for, and none of them can show it. Leave the program and send the test.`;
	return `Next: what is left of ${id} is a test.${other} The rest of it is shown by runs of the program; ${id} also says when the program exits with ${code.split(", ").join(" or ")}, and no input of this project makes it do that.${exitTestAsk(state, id, code)} Add it to the tests that are there. Then the harness runs them.${testIsolation(state, inputs)}`;
}

function testIsolation(state: HarnessState, inputs: Map<string, unknown>): string {
	for (const f of programFiles(state, inputs)) {
		const isolation = languageOf(f.path)?.tests?.isolation;
		const fact = isolation?.(blankStringsAndComments(f.lines.join("\n")));
		if (fact) {
			// A helper shown in startup facts may have been edited since.
			const facts = state.messages.find(m => m.kind === "user" && m.text.startsWith("Project facts"));
			const writes = lastWriteSeqs(state);
			const helpers = facts?.kind === "user" && !writes.has(ANY_FILE) ? facts.text.split("\n").flatMap(line => {
				const match = /^([^\s]+) (?:\(package [^)]+\))?:?\s*tests .*?; helpers: (.+)$/.exec(line);
				if (!match || writes.has(normPath(match[1]!))) return [];
				const helper = match[2]!.split("; ").find(h => /captur|stdout|stderr|process|command/i.test(h) && !h.includes("[private"));
				return helper && helper.length <= 160 ? [` Existing helper in ${match[1]!.split("/").pop()}: ${helper}.`] : [];
			}) : [];
			return ` ${f.path.split("/").pop()} ${fact}${helpers[0] ?? ""}`;
		}
	}
	return "";
}

const programFiles = (state: HarnessState, inputs: Map<string, unknown>) => collectWorkingFiles(state, inputs, HELD_FILES).filter((f) => languageOf(f.path) && !isTestSourcePath(f.path));

/** An option of the failing run that no text in the program names, with the line that looks for its value alone: `--sort=size`
 *  arrives as `sort=size`, and `flag.equals("size")` never sees it (nemotron adv-focus-r7: sorting and csv were wrong
 *  for 20 turns, and every message named the output). */
export function optionNeverRead(state: HarnessState, inputs: Map<string, unknown>, command: string): string {
	const files = programFiles(state, inputs);
	const options = [...command.matchAll(/(?<![\w-])--([a-z][\w-]*)=([^\s'"|;&]+)/gi)].map((m) => ({ name: m[1]!, value: m[2]! }));
	const texts = files.flatMap((f) => f.lines.flatMap((l, i) => [...l.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => ({ said: m[1]!, line: l.trim(), n: i + 1, file: f.path.split("/").pop()! }))));
	// A program that takes options at all: without one text about them it is not written yet.
	if (!texts.some((t) => /^--/.test(t.said))) return "";
	for (const o of options) {
		if (texts.some((t) => new RegExp(`(?:^|[^\\w])${o.name}(?:$|[^\\w])`).test(t.said))) continue;
		const alone = texts.find((t) => t.said === o.value && /equals|==|case/.test(t.line));
		return ` The cause: the program never looks for \`--${o.name}\`.${alone ? ` ${alone.file} line ${alone.n} is \`${alone.line.slice(0, 120)}\`, but the argument is the whole text \`--${o.name}=${o.value}\`, so it never matches.` : ""} Take arguments that start with \`--${o.name}=\` and use what follows the \`=\`.`;
	}
	return "";
}

/** No expected row came out, and the program reads its rows back from what other code prints: one such line, cut at its
 *  commas and numbered (nemotron adv-focus-r3, r5, r7, r8: the name taken for the size, "0 B" or no row at all, and
 *  about ten turns each time). */
function capturedRows(state: HarnessState, inputs: Map<string, unknown>, def: CompletionCheck | undefined, body: readonly string[]): string {
	const row = def?.kind === "run" ? def.expect.find((e) => /\]\(.*\),.*,/.test(e)) : undefined;
	// Rows of a text input are the program's own to parse; only what the other reader opens comes back through its output.
	if (!row || def?.kind !== "run" || /\.(?:csv|tsv|txt|json)\b/i.test(def.command.split("&&").at(-1)!.replace(/target\/\S+/g, "")) || body.some((l) => /\]\(/.test(l))) return "";
	if (!programFiles(state, inputs).some((f) => languageOf(f.path)?.program?.capturesOutput?.(f.lines.join("\n")))) return "";
	const parts = row.split(",");
	return ` The program reads its rows back from what the existing reader prints. One line of that is \`${row}\`. Split at the commas it is ${parts.map((p, i) => `[${i}] \`${p}\``).join(", ")}.`;
}

/** What a failing run check of these tasks printed (the one named by `key`, else the latest): the program's own lines
 *  (logging setup skipped), its failure place, and what that means where it is certain. */
function ignoredProgramInput(state: HarnessState, command: string): string {
	const facts = [...state.messages].reverse().find((m): m is Extract<Message, { kind: "user" }> => m.kind === "user" && !!m.factsFiles?.length);
	const entries = facts?.factsFiles?.filter(f => languageOf(f.path)?.program?.startedBy(command) === f.path.split("/").pop()?.replace(/\.[^.]+$/, ""));
	if (entries?.length !== 1) return "";
	const f = entries[0]!;
	if (!shortWholeFile(state, f.path)) return "";
	const lines = fullFileBlocks(f.block).get(f.path);
	const arg = lines && languageOf(f.path)?.program?.ignoredArguments?.(lines.join("\n"));
	return arg ? ` ${f.path.split("/").pop()} starts this command. Its entry point never reads \`${arg}\`. Pass the input arguments to the implementation from there.` : "";
}

/** A source file the run created that neither the program nor any file it leads to names: the check runs the program, so
 *  nothing in that file can change the result (nemotron adv-focus-r20 T4-T11: the whole report class was written and `main`
 *  still did only what it did before). Followed through the files the run wrote; said only when all of them are held. */
function unusedNewFile(state: HarnessState, inputs: Map<string, unknown>, command: string): string {
	const stem = (p: string) => p.split("/").pop()!.replace(/\.[^.]+$/, "");
	const source = (p: string) => !!languageOf(p) && !isTestSourcePath(p);
	const held = new Map(programFiles(state, inputs).map((f) => [normPath(f.path), f.lines.join("\n")]));
	const written = [...new Set(verificationTimeline(state, inputs).writes.map((w) => normPath(w.path)).filter(source))];
	const created = [...new Set(state.messages.flatMap((m) => (m.kind === "tool" && m.ok ? (/^Created (\S+)/.exec(m.output)?.[1] ?? []) : [])).map(normPath).filter(source))];
	if (!created.length || written.some((p) => !held.has(p))) return "";
	const program = [...held.keys(), ...state.messages.flatMap((m) => (m.kind === "user" ? (m.factsFiles ?? []).map((f) => normPath(f.path)) : []))].find((p) => source(p) && languageOf(p)?.program?.startedBy(command) === stem(p));
	if (!program || created.includes(program)) return "";
	// A file the run did not write was there before the new ones, so it names none of them.
	const reached = new Set([program]);
	for (const at of reached) for (const p of written) if (new RegExp(`\\b${stem(p).replace(/[^\w]/g, "\\$&")}\\b`).test(held.get(at) ?? "")) reached.add(p);
	const unused = created.filter((p) => !reached.has(p));
	return unused.length ? ` ${stem(program)} is what this command starts, and nothing it uses names ${unused.map((p) => `\`${stem(p)}\``).join(" or ")}, which you wrote in this run: call it from ${program.split("/").pop()}.` : "";
}

const clipLines = (lines: readonly string[], q: (l: string) => string): string =>
	lines.length <= 12 ? lines.map(q).join(", ") : `\n${limitOutput(lines.map((l) => `    ${l}`).join("\n"), RESENT_LIMIT)}\n`;

/** The requirement whose own words a line this run should not print starts with: it says when that line is printed (nemotron
 *  adv-focus-r32 T26-T38: "printed a row it should not: Processed 7 repos…" for --format=csv, never with r6's "(default
 *  format only)", and the model tried other streams and other counts for 300k tokens). */
export function forbiddenBy(state: HarnessState, failing: { detail: string; command: string }): string {
	const reason = failing.detail.split("\n")[0] ?? "";
	const unwanted = [.../it should not: ((?:"[^"]*"(?:, )?)+)/.exec(reason)?.[1]?.matchAll(/"([^"]*)"/g) ?? []].map((m) => m[1]!);
	for (const line of unwanted) {
		const req = (state.requirements?.items ?? []).find((r) => r.id !== "done" && requirementFeatures(r.text).literals.some((l) => { const head = l.split("<")[0]!.trim(); return head.length >= 4 && line.startsWith(head); }));
		if (!req) continue;
		const options = [...new Set([...failing.command.matchAll(/(?<![\w-])--[a-z][\w-]*(?:=[^\s'"|;&]*)?/gi)].map((m) => `\`${m[0]}\``))];
		return ` ${req.id} says when "${line}" is printed: "${clip(req.text, 400)}"${options.length ? ` This run has ${options.join(" ")}, so that line must not be printed in it, on either stream.` : ""}`;
	}
	return "";
}

/** A run the request wants an error from, that ended without one: the if/else chain none of whose texts fits its input, with
 *  no last `else` to catch it (nemotron adv-focus-r32: `.xlsx` and `.csv` branches, `input.txt` matched neither, and about 250k
 *  tokens went by on "it prints no error"). */
export function noBranchFor(state: HarnessState, inputs: Map<string, unknown> | undefined, failing: { detail: string; command: string }, printed: readonly string[]): string {
	if (!inputs || (printed.length && !/prints no error/.test(failing.detail.split("\n")[0] ?? ""))) return "";
	const last = failing.command.split(/\s+&&\s+/).at(-1)!;
	// Only what follows the program's own name (`com.x.Main`) is an input.
	const program = programStartedBy(last)?.name;
	const words = last.split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, ""));
	const at = program ? words.findIndex((w) => w === program || w.endsWith(`.${program}`)) : -1;
	if (at < 0) return "";
	const args = words.slice(at + 1).filter((w) => /^[\w./-]+\.\w+$/.test(w) && !w.startsWith("-"));
	for (const f of freshJavaFindings(state, inputs)) {
		if (f.kind !== "no-else" || isTestSourcePath(f.path)) continue;
		const texts = f.members ?? [];
		// The texts are of the input's kind (an extension, an ending), and this input has none of them.
		const lost = args.find((a) => texts.every((t) => /^\.?\w{1,8}$/.test(t) && !a.toLowerCase().endsWith(t.toLowerCase())));
		if (lost) return ` Likely cause: ${renderFinding(f)} \`${lost}\` fits none of them, so the program passes over it. Add a last \`else\` there that prints the error and exits as the request says.`;
	}
	return "";
}

function failedCheckDetail(state: HarnessState, taskIds: readonly string[], inputs?: Map<string, unknown>, key?: string): string {
	const results = Object.entries(state.requirements?.checks ?? {}).filter(([k, r]) => (key ? k === key : taskIds.includes(k.split("#")[0]!)) && !r.ok).sort((a, b) => b[1].seq - a[1].seq);
	const latest = results[0]?.[1];
	if (!latest) return "";
	const body = latest.detail.split("\n").slice(1).map((l) => l.trim()).filter((l) => l && !RUNTIME_NOISE.test(l) && !/^at\s/.test(l));
	const at = programErrorAt(latest.detail);
	const raw = latest.detail.split("\n").slice(1).join("\n");
	const meaning = outputHint(raw);
	const hint = meaning && meaning + mendOf(state, inputs, raw);
	// The whole output when it is short, else its start and its end: a missing last line (the summary) sits at the end,
	// and "… (5 more lines)" hid that it was never printed (nemotron adv-v10-plan-r31 T30–T35).
	const q = (l: string) => `"${l.slice(0, 1000)}"`;
	const shown = clipLines(body, q);
	const order = inputs && /lines out of order/i.test(latest.detail.split("\n")[0]!) ? orderDetail(state, inputs, latest.command) : "";
	const input = /\b(?:arguments?|args|input paths?|command.line|CLI)\b/i.test(state.requirements?.items.map(r => r.text).join(" ") ?? "") ? ignoredProgramInput(state, latest.command) : "";
	const beside = inputs ? unusedNewFile(state, inputs, latest.command) : "";
	// Which stream each line came on, when the host tells: the request sends some of it to one and some to the other.
	const by = latest.stderr ? byStream(latest.command, body.join("\n"), latest.stderr.split("\n").map((l) => l.trim()).filter((l) => body.includes(l)).join("\n")) : undefined;
	const listed = by?.stderr.length ? (by.stdout.length ? ` It printed on stdout: ${clipLines(by.stdout, q)}; and on stderr: ${clipLines(by.stderr, q)}.` : ` It printed nothing on stdout, and on stderr: ${clipLines(by.stderr, q)}.`) : body.length ? ` It printed: ${shown}.` : " It printed nothing.";
	const printed = input + beside + order + forbiddenBy(state, latest) + listed + noBranchFor(state, inputs, latest, body);
	// No row printed: a collection main fills and never reads is the cause, stated from the file as it is (r23: four
	// turns of "It printed nothing" while main returned right after filling allRows). Only for a check that expects
	// rows: a check of an error exit prints none by design (r31 T12: `flags` named for `input.txt`'s error).
	const [checkTask, checkIndex] = (results[0]?.[0] ?? "").split("#");
	const def = state.ledger.tasks[checkTask ?? ""]?.checks?.[Number(checkIndex)];
	const expectsRows = !def || def.kind !== "run" || (def.exit !== "nonzero" && (!!def.lines?.length || def.expect.some((e) => /\]\(|,/.test(e))));
	const rowless = expectsRows && !body.some((l) => /\]\(|,/.test(l) && !/^(?:error|warning|filesize|skipp|bad|line)\b/i.test(l));
	const unread = rowless && inputs ? collectWorkingFiles(state, inputs, HELD_FILES).flatMap((f) => languageOf(f.path)?.unread?.(f.path, f.lines.join("\n")) ?? []).slice(0, 2).join("") : "";
	// The example printed the same line and the harness found where (r19: every Next quoted "Error: Unknown file
	// extension:" from r1's check, while the example's site, the line and the option that reached it, went unshown).
	const ex = state.requirements?.example;
	const exLines = new Set((ex?.output ?? "").split("\n").map((l) => l.trim()).filter(Boolean));
	const site = ex && !ex.ok && ex.site && body.some((l) => exLines.has(l) && printedAt(ex.site!, l)) ? renderSite(ex.site) : "";
	// Where the rows went, traced and measured by the harness after this check (probe.result).
	const probe = state.requirements?.probes?.[results[0]![0]];
	const dropped = probe && probe.seq > latest.seq ? ` ${renderRowProbe(probe)}` : "";
	// What the harness measured on this code explains the failure: nothing guessed from the text stands beside it.
	const cause = inputs ? knownCause(state, inputs, (k) => k === results[0]![0]) : undefined;
	if (cause?.keys.includes(results[0]![0])) return `${printed}${latest.stopped && inputs ? lostMatches(state, inputs, latest.detail) : ""} ${cause.text}`;
	// The run itself, stopped where it gave up.
	if (latest.stopped && (latest.stopped.thrown || !/^Exception in thread "/m.test(latest.detail))) return `${printed}${inputs ? lostMatches(state, inputs, latest.detail) : ""} ${renderStop(latest.stopped)}`;
	const unheard = inputs ? `${orderOfArguments(state, inputs, latest)}${optionNeverRead(state, inputs, latest.command)}${capturedRows(state, inputs, def, body)}` : "";
	const oneMatch = inputs ? lostMatches(state, inputs, latest.detail) : "";
	const link = rowless && inputs && !body.length ? lineOf(missingLinkNote(state, inputs)) : "";
	return `${printed}${link}${unheard}${oneMatch}${at ? ` It failed at ${at}.` : ""}${hint ? ` ${hint}` : ""}${site}${dropped}${unread}${exitOnly(state, latest, body, inputs)}${messageCause(state, latest, inputs)?.text || numberCause(state, latest, body, inputs)}${valueCause(state, latest, body, inputs)}${sizeScale(missingOf(latest.detail), body)}`;
}

/** An expected literal with a number that printed with another number (`line 3` expected, `line 4` printed): the
 *  difference, the print call that builds that text, and the lines that set the counter it prints. nemotron
 *  adv-v10-plan-r27 T12-T14: Next said only "output lacks "line 3"" while the output read "line 4"; two no-op edits
 *  and a read went by before the model found `int lineNum = 2` above `lineNum++`. */
export function numberCause(state: HarnessState, failing: { detail: string }, printed: readonly string[], inputs?: Map<string, unknown>): string {
	const missing = [...lackedIn(failing.detail.split("\n")[0] ?? "").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
	// A message check ("one line naming "not-a-size" and "repos_dupes.csv" and line number 3"): the program's own
	// message line with its one other number put right is the line the check wants, in the program's wording.
	const lineNo = /\bline number (\d+)\b/.exec(failing.detail.split("\n")[0] ?? "")?.[1];
	if (lineNo) {
		const parts = missing.filter((m) => !/^\[/.test(m));
		const msg = printed.find((l) => parts.length > 0 && parts.every((p) => l.toLowerCase().includes(p.toLowerCase())));
		if (msg) {
			let masked = msg;
			for (const p of parts) masked = masked.split(p).join(" ".repeat(p.length));
			const nums = [...masked.matchAll(/(?<![\d.])\d+(?![\d.])/g)];
			if (nums.length === 1 && nums[0]![0] !== lineNo) missing.push(msg.slice(0, nums[0]!.index) + lineNo + msg.slice(nums[0]!.index! + nums[0]![0].length));
		}
	}
	for (const want of missing) {
		const num = /^(\D*?)(\d+)(\D*)$/.exec(want);
		if (!num || !num[1]!.trim()) continue;
		const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const near = new RegExp(`${esc(num[1]!)}(\\d+)${esc(num[3]!)}`);
		const line = printed.find((l) => near.test(l) && !l.includes(want));
		const got = line ? near.exec(line)![1]! : undefined;
		if (!line || got === undefined) continue;
		const diff = Number(got) - Number(num[2]);
		const head = ` It printed \`${num[1]}${got}${num[3]}\` where the check expects \`${want}\` (${Math.abs(diff)} ${diff > 0 ? "more" : "less"}): the number is off, the text around it is right.`;
		if (!inputs) return head;
		const written = new Set(verificationTimeline(state, inputs).writes.map((w) => normPath(w.path)));
		const own = collectWorkingFiles(state, inputs, HELD_FILES).filter((f) => languageOf(f.path) && [...written].some((w) => w === normPath(f.path) || w.endsWith(`/${normPath(f.path)}`) || normPath(f.path).endsWith(`/${w}`)));
		// The print call: a print line whose string literals (3+ chars) all occur in the printed line, in order.
		const sites = own.flatMap((f) => f.lines.map((text, i) => ({ path: f.path, n: i + 1, text, lines: f.lines }))).filter((x) => {
			if (!/\b(?:println|printf|print|format)\s*\(/.test(x.text)) return false;
			const lits = [...x.text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1")).filter((t) => t.trim().length >= 3);
			if (!lits.some((t) => t.includes(num[1]!.trim()))) return false;
			let at = 0;
			for (const t of lits) {
				const k = line.indexOf(t.replace(/%[sd]/g, ""), at);
				if (k < 0) return false;
				at = k + 1;
			}
			return true;
		});
		if (sites.length !== 1) return head;
		const site = sites[0]!;
		// The value printed after the literal: `", line " + row.lineNumber` → `lineNumber`; the lines that set a variable
		// sharing its stem (`lineNum`, `lineNumber`) as a counter: set to a number, incremented, or the field itself assigned.
		const operand = new RegExp(`${esc(num[1]!.trim())}\\s*"\\s*\\+\\s*([\\w.]+)`).exec(site.text)?.[1]?.split(".").pop();
		const stem = operand?.slice(0, Math.max(4, operand.replace(/(?:Number|Num|No|Count|Index|Idx)$/, "").length));
		const sets = stem
			? site.lines.map((text, i) => ({ n: i + 1, text })).filter((x) => new RegExp(`\\b${esc(stem)}\\w*\\s*(?:=\\s*-?\\d|\\+\\+|--|\\+=|-=)|(?:\\+\\+|--)\\s*${esc(stem)}\\w*|\\b${esc(operand!)}\\s*=(?!=)`).test(x.text)).slice(0, 5)
			: [];
		const name = site.path.split("/").pop();
		const setText = sets.length ? ` \`${operand}\` comes from these lines:\n${sets.map((x) => `${name} ${String(x.n).padStart(4)}| ${x.text.trim()}`).join("\n")}\nChange where the count starts or when it is incremented so the printed number is the one the check expects.` : "";
		return `${head} It is printed at ${name} line ${site.n}: \`${site.text.trim()}\`.${setText}`;
	}
	return "";
}

/** A check that failed on its exit code alone, after printing rows: where the program sets its exit code (r25: the
 *  .xlsx run printed its 4 rows and exited 2, and Next said only "it failed (non-zero exit)"). */
function exitOnly(state: HarnessState, failing: { detail: string }, printed: readonly string[], inputs?: Map<string, unknown>): string {
	if (failing.detail.split("\n")[0]?.trim() !== "it failed (non-zero exit)" || !inputs) return "";
	const rows = printed.filter((l) => /^\[.*\]\(.*\),/.test(l)).length;
	if (!rows) return "";
	const exits = collectWorkingFiles(state, inputs, HELD_FILES)
		.filter((f) => languageOf(f.path))
		.flatMap((f) => f.lines.map((l, i) => ({ f: f.path, n: i + 1, l })).filter((x) => /System\.exit\s*\(/.test(x.l)))
		.slice(0, 6);
	const where = exits.length ? ` It sets its exit code here:\n${exits.map((x) => `${x.f.split("/").pop()} ${String(x.n).padStart(4)}| ${x.l.trim()}`).join("\n")}\n` : " ";
	const says = (state.requirements?.items ?? []).some((r) => /exit 0 if at least one row printed/i.test(r.text));
	return ` It printed ${rows} row${rows === 1 ? "" : "s"} and still exited non-zero${says ? "; the request says exit 0 when at least one row printed" : ""}.${where}${says ? "Make the exit code follow the rows printed from every input." : ""}`;
}

/** A printed row that is near the expected one: which values differ, and when another check printed that row right
 *  from another input type, that the reader of this type is where the value goes wrong (adv-solar-v10-plan-r1). */
function valueCause(state: HarnessState, failing: { command: string; detail: string }, printed: readonly string[], inputs?: Map<string, unknown>): string {
	const a = valueAnalysis(state, failing, printed, inputs);
	if (!a) return "";
	return `${renderMismatch(a.cause, a.readers, a.printers, a.captures, valueTraceOf(state, a.cause, failing, printed, a.printers, a.held, a.factsText))}${a.cause.wrongExt ? readingBranch(a.cause.wrongExt, a.own, a.cause.want) : ""}`;
}

/** The run's own code that reads one kind of input, when it is a branch of a shared method and not a file of its own:
 *  the last block that tests for the extension, numbered. In adv-focus-r3 the rows of `.xlsx` lost their name in one
 *  `substring`, and the model rebuilt the whole path three times in files of its own instead of reading those lines. */
function readingBranch(ext: string, own: ReadonlyArray<{ path: string; lines: readonly string[] }>, want: string): string {
	const test = new RegExp(`\\b(?:if|case)\\b.*"\\.?${ext}"`, "i");
	const hits = own.flatMap((f) => f.lines.flatMap((l, i) => (test.test(l) && /\{\s*$/.test(l) && !/!/.test(l) ? [{ f, line: i + 1 }] : [])));
	const at = hits.at(-1);
	if (!at) return "";
	const code = blankStringsAndComments(at.f.lines.join("\n")).split("\n");
	let depth = 1;
	let to = at.line;
	while (to < code.length && depth > 0) for (const c of code[to++]!) depth += c === "{" ? 1 : c === "}" ? -1 : 0;
	const block = { from: at.line, to: Math.min(to, at.line + 45) };
	if (block.to - block.from < 4) return "";
	const name = at.f.path.split("/").pop()!;
	return `\n.${ext} rows are read here. Follow \`${want}\` through these lines, one cut at a time, and fix the one that loses a value (${name}, numbered for replace_lines):\n${at.f.lines.slice(block.from - 1, block.to).map((l, i) => `${String(block.from + i).padStart(4)}| ${l}`).join("\n")}\n`;
}

/** The trace of a failing run check's wrong value, as data, for the harness to measure (value.probe): the file,
 *  the trace and the values. `detail` is the check's result as logged (`reason\noutput`). */
export function valueTraceForCheck(state: HarnessState, inputs: Map<string, unknown>, failing: { command: string; detail: string }): ValueTraceData | undefined {
	const body = failing.detail.split("\n").slice(1).map((l) => l.trim()).filter((l) => l && !RUNTIME_NOISE.test(l) && !/^at\s/.test(l));
	const a = valueAnalysis(state, failing, body, inputs);
	return a ? valueTraceData(state, a.cause, failing, body, a.printers, a.held, a.factsText) : undefined;
}

function valueAnalysis(state: HarnessState, failing: { command: string; detail: string }, printed: readonly string[], inputs?: Map<string, unknown>) {
	const missing = [...lackedIn(failing.detail.split("\n")[0] ?? "").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
	if (!missing.length) return undefined;
	const checks = Object.values(state.requirements?.checks ?? {});
	const ex = state.requirements?.example;
	const others = [
		...checks.filter((c) => c.command !== failing.command).map((c) => ({ command: c.command, output: c.ok ? c.detail : c.detail.split("\n").slice(1).join("\n") })),
		...(ex && ex.command !== failing.command ? [{ command: ex.command, output: ex.output }] : []),
	];
	const facts = state.messages.find((m) => m.kind === "user" && m.text.startsWith("Project facts"));
	const defaultInput = facts && "text" in facts ? /With no arguments the program reads `([^`]+)`/.exec(facts.text)?.[1] : undefined;
	const cause = mismatchCause({ command: failing.command, missing, printed }, others, defaultInput);
	if (!cause) return undefined;
	const word = cause.wrongExt === "xlsx" || cause.wrongExt === "xls" ? /excel|xlsx|sheet|workbook/i : cause.wrongExt ? new RegExp(cause.wrongExt, "i") : undefined;
	const written = inputs ? [...new Set(verificationTimeline(state, inputs).writes.map((w) => normPath(w.path)).filter(isSourceEditPath))] : [];
	const readers = word ? written.filter((p) => word.test(p.split("/").pop() ?? "")) : [];
	const held: Array<{ path: string; lines: readonly string[] }> = inputs ? collectWorkingFiles(state, inputs, HELD_FILES).filter((f) => languageOf(f.path)) : [];
	// Files the run never wrote are whole in the project facts (ExcelReader, which prints its own rows).
	if (facts && "text" in facts) for (const [p, lines] of fullFileBlocks(facts.text)) if (languageOf(p) && !held.some((h) => normPath(h.path) === p)) held.push({ path: p, lines });
	// When the run's code captures System.out around the unchanged reader, that reader's rows reach the output through
	// the run's own print call (adv-solar-v10-plan-r1), so only the run's printers count.
	const ownFile = (path: string) => written.some((w) => w === normPath(path) || w.endsWith(`/${normPath(path)}`) || normPath(path).endsWith(`/${w}`));
	const captures = held.some((f) => ownFile(f.path) && f.lines.some((l) => /System\.setOut\s*\(/.test(l)));
	const printers = rowPrinters(cause.want, held.filter((f) => !captures || ownFile(f.path)).map((f) => ({ path: f.path, lines: f.lines, own: written.some((w) => w === normPath(f.path) || w.endsWith(`/${normPath(f.path)}`) || normPath(f.path).endsWith(`/${w}`)) })));
	return { cause, readers, printers, captures, held, own: held.filter((f) => ownFile(f.path) && !isTestSourcePath(f.path)), factsText: facts && "text" in facts ? facts.text : undefined };
}

/** Where the wrong value of a row is made: the path from the run's own print call back to the method that made it,
 *  the row's input value, and the input values that printed right through the same lines (nemotron adv-v10-plan-r28:
 *  `512KB` printed `0 B` while `700 KB` printed `700.00 KB`, and Next named only the print line). */
function valueTraceOf(state: HarnessState, cause: NonNullable<ReturnType<typeof mismatchCause>>, failing: { command: string }, printed: readonly string[], printers: readonly RowPrinter[], held: ReadonlyArray<{ path: string; lines: readonly string[] }>, factsText?: string): string | undefined {
	const data = valueTraceData(state, cause, failing, printed, printers, held, factsText);
	if (!data) return undefined;
	// The harness's calls of the trace's methods on the right value, when they ran after this check (value.probe).
	// Only a probe newer than this check's latest result: the code it measured is the code that check ran.
	const checkSeq = Math.max(-1, ...Object.values(state.requirements?.checks ?? {}).filter((c) => c.command === failing.command).map((c) => c.seq));
	const probes = Object.values(state.requirements?.valueProbes ?? {}).filter((p) => p.command === failing.command && p.path === data.file.path && p.seq > checkSeq);
	return renderTrace(data.file.path, data.t, data.d.got, data.d.want, data.raw, data.right, probes);
}

export interface ValueTraceData {
	file: { path: string; lines: readonly string[] };
	t: ValueTrace;
	d: { got: string; want: string };
	raw?: { value: string; where: string };
	right: Array<{ raw: string; printed: string }>;
	/** The trace's own inputs, for the trace corpus (eval/traceCorpus.ts): the print line, the printed row and the
	 *  branch preference the walk used. */
	printLine: number;
	row: string;
	prefer?: string;
	/** The expected row the failing check lacks. */
	wantRow: string;
	/** Another kind of input printed this row right, so the lines both share are not the place. */
	otherInputRight?: boolean;
}

/** The text of a source file as the request holds it now (Working files tracking, then the project facts' whole copy). */
export function heldFileLines(state: HarnessState, path: string): readonly string[] | undefined {
	const held = collectWorkingFiles(state, toolInputsByCallId(state), HELD_FILES);
	const hit = held.find((f) => normPath(f.path) === normPath(path) || normPath(f.path).endsWith(`/${normPath(path)}`) || normPath(path).endsWith(`/${normPath(f.path)}`));
	if (hit) return hit.lines;
	const facts = state.messages.find((m) => m.kind === "user" && m.text.startsWith("Project facts"));
	return facts && "text" in facts ? fullFileBlocks(facts.text).get(normPath(path)) : undefined;
}

function valueTraceData(state: HarnessState, cause: NonNullable<ReturnType<typeof mismatchCause>>, failing: { command: string }, printed: readonly string[], printers: readonly RowPrinter[], held: ReadonlyArray<{ path: string; lines: readonly string[] }>, factsText?: string): ValueTraceData | undefined {
	const own = printers.filter((p) => p.own);
	const d = cause.diffs[0];
	if (own.length !== 1 || !d) return undefined;
	const file = held.find((f) => normPath(f.path) === normPath(own[0]!.file) || normPath(f.path).endsWith(`/${normPath(own[0]!.file)}`) || normPath(own[0]!.file).endsWith(`/${normPath(f.path)}`));
	if (!file) return undefined;
	// Which branch to follow when a field is set in several: the failing input's type.
	const kinds = [...new Set(inputsOf(failing.command).map((i) => /\.(\w+)$/.exec(i)?.[1]?.toLowerCase()))];
	const oneKind = kinds.length === 1 ? kinds[0] : undefined;
	const prefer = cause.wrongExt === "xlsx" || cause.wrongExt === "xls" ? /ExcelReader|\.xlsx|Excel/i : cause.wrongExt ? new RegExp(`\\.${cause.wrongExt}\\b`, "i") : /ExcelReader|\.xlsx/i.test(failing.command) ? /ExcelReader|\.xlsx|Excel/i : oneKind ? new RegExp(`\\.${oneKind}\\b`, "i") : undefined;
	const t = traceValue(file.lines, own[0]!.line, cause.got, d.got, prefer);
	if (!t || (!t.steps.length && !t.source)) return undefined;
	// Input rows, by the check's input files, from the project facts' whole copies.
	const blocks = factsText ? fullFileBlocks(factsText) : new Map<string, string[]>();
	const inputs = inputsOf(failing.command);
	const field = (row: string) => row.split(",").findIndex((x) => x.includes(d.got));
	const urlOf = (row: string) => /\]\(([^)]+)\)/.exec(row)?.[1] ?? row.split(",")[0];
	const rawOf = (row: string, value: string): { value: string; where: string } | undefined => {
		const url = urlOf(row);
		const at = row.split(",").findIndex((x) => x.includes(value));
		if (!url || at < 0) return undefined;
		for (const input of inputs) {
			const lines = [...blocks.entries()].find(([p]) => p === input || p.endsWith(`/${input}`))?.[1];
			const i = lines?.findIndex((l) => l.split(",").includes(url)) ?? -1;
			// Line 1 of a csv is its header, never a row's value (r27: "`filesize` printed `filesize`").
			if (!lines || i < 1) continue;
			const cells = lines[i]!.split(",");
			if (cells.length !== row.split(",").length) return undefined;
			return { value: cells[at]!.trim(), where: `${input} line ${i + 1}` };
		}
		return undefined;
	};
	if (field(cause.got) < 0) return undefined;
	const raw = rawOf(cause.got, d.got);
	// Rows the same check expects and the output printed exactly: they came through the same print line.
	const task = Object.values(state.ledger.tasks).find((x) => x.checks?.some((c) => c.kind === "run" && c.command === failing.command));
	const check = task?.checks?.find((c) => c.kind === "run" && c.command === failing.command) as { lines?: string[]; expect?: string[] } | undefined;
	const expected = new Set([...(check?.lines ?? []), ...(check?.expect ?? [])]);
	const right = printed.filter((l) => expected.has(l) && l !== cause.got && field(l) < 0).flatMap((l) => {
		const cell = l.split(",")[field(cause.got)];
		const r = cell ? rawOf(l, cell) : undefined;
		return r && cell ? [{ raw: r.value, printed: cell.trim() }] : [];
	});
	return { file, t, d, ...(raw ? { raw } : {}), ...(cause.rightIn ? { otherInputRight: true } : {}), right, printLine: own[0]!.line, row: cause.got, ...(prefer ? { prefer: prefer.source } : {}), wantRow: cause.want };
}

/** A test run whose failure is an assertion (surefire's `expected: <…> but was: <…>`, JUnit's AssertionError). */
export function isAssertionFailure(output: string): boolean {
	return /\bexpected: <.*> but was: <|AssertionError|ComparisonFailure|AssertionFailedError|^E +assert\b/m.test(output) && !buildErrors(output).length;
}

function checkAudit(state: HarnessState, key: string, reason: string): string | undefined {
	const [taskId, index] = key.split("#");
	const check = state.ledger.tasks[taskId!]?.checks?.[Number(index)];
	if (check?.kind !== "run" || !check.sources) return undefined;
	return auditFailure(check, check.expect.filter((value) => reason.includes(`"${value}"`)));
}

/** The loop the stuck run showed (nemotron adv-v10-plan-r32 T17–T26: every edit changed the file, the failing check
 *  printed the same line each time). When a run check failed the same way on its last results and source files were
 *  written between them (2 or more edits), Next says so and shows the printed line next to the expected one. Counted
 *  from check results, not from file changes: the file changes every turn in such a loop. */
export function sameFailureMove(state: HarnessState, inputs: Map<string, unknown>, focus?: Focus): string | undefined {
	const hist = (state.requirements?.checkHistory ?? []).filter((h) => {
		if (!h.key) return !focus || checksNow(state, focus).some((r) => r.command === h.command);
		const id = h.key.split("#")[0]!;
		return (!focus || focus.now.has(id)) && state.ledger.tasks[id]?.status !== "stale";
	});
	const last = [...hist].reverse().find((h) => !h.ok && (!h.key || state.requirements?.checks?.[h.key]?.seq === h.seq));
	if (!last) return undefined;
	const first = (d: string) => d.split("\n")[0]!.trim();
	const runs = hist.filter((h) => h.key === last.key && h.command === last.command);
	if (runs.at(-1)?.ok) return undefined;
	// The streak: the failing results of this check since its last pass, all with the same first line.
	let k = runs.length - 1;
	while (k > 0 && !runs[k - 1]!.ok && first(runs[k - 1]!.detail) === first(last.detail)) k--;
	const streak = runs.slice(k);
	if (streak.length < 2) return undefined;
	const from = streak[0]!.seq;
	const writes = verificationTimeline(state, inputs).writes.filter((w) => isSourceEditPath(w.path) && w.seq > from && w.seq < last.seq);
	if (writes.length < 2) return undefined;
	const lacks = [...lackedIn(first(last.detail)).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
	const printed = last.detail.split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
	const audit = last.key && checkAudit(state, last.key, first(last.detail));
	const known = knownCause(state, inputs, (k) => k === last.key);
	if (last.key && known?.keys.includes(last.key)) return `Next: the same check failed the same way after your last ${writes.length} edits (${shortCommand(last.command)}): ${clip(first(last.detail), 200)}.${printed.length ? ` It printed: ${printed.slice(0, 3).map((l) => `"${l.slice(0, 120)}"`).join(", ")}${printed.length > 3 ? ", …" : ""}.` : ""} ${known.text}`;
	const message = messageCause(state, last, inputs)?.text;
	const value = message || rowGapFacts(lacks, printed);
	const [taskId, index] = (last.key ?? "").split("#");
	const task = state.ledger.tasks[taskId!];
	const def = task?.checks?.[Number(index)];
	const about = (def?.kind === "run" ? def.for : undefined) ?? (task?.covers?.length === 1 ? task.covers[0] : undefined);
	const req = state.requirements?.items.find((r) => r.id === about);
	const branch = noBranchFor(state, inputs, last, printed);
	return `Next: the same check failed the same way after your last ${writes.length} edits (${shortCommand(last.command)}): ${first(last.detail).slice(0, 200)}.${value}${message ? "" : numberCause(state, last, printed, inputs)}${orderOfArguments(state, inputs, last)}${req ? likelyCause(state, inputs, req.text, lacks.length > 0, unwritten(last.key ? state.requirements?.checks?.[last.key] : undefined)) : ""} ${audit ?? (branch.trim() || "Compare the actual output with the requirement and trace the first differing value before editing.")}`;
}

const missingOf = (detail: string): string[] => [...lackedIn(detail.split("\n")[0] ?? "").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);

/** A loop over a text's matches that can run only once, when rows are missing or printed by something else (nemotron
 *  adv-focus-r27 T30-T44: of four rows the existing reader printed, the program kept the last, and Next said only "printed 2 times"). */
function lostMatches(state: HarnessState, inputs: Map<string, unknown>, detail: string): string {
	const reason = detail.split("\n")[0] ?? "";
	if (missingOf(detail).length < 2 && !/printed \d+ times/.test(reason)) return "";
	const f = freshJavaFindings(state, inputs).find((x) => x.kind === "one-match" && !isTestSourcePath(x.path));
	return f ? ` Likely cause: ${renderFinding(f)}` : "";
}

/** The run was followed and nothing in the program prints the missing line: no list it loses is the reason. */
const unwritten = (r: { traced?: string } | undefined): boolean => /no line of the program prints /.test(r?.traced ?? "");

/** What the compiler's reading of the code says about a failing requirement: a list the program loses, or a variable it
 *  keeps for this requirement and never reads. */
function likelyCause(state: HarnessState, inputs: Map<string, unknown>, requirement: string, lacksOutput: boolean, toWrite: boolean): string {
	const found = freshJavaFindings(state, inputs).filter((f) => !isTestSourcePath(f.path));
	const lost = lacksOutput && !toWrite ? found.filter((f) => f.kind === "result-unread" || f.kind === "result-dropped" || f.kind === "hides-field") : [];
	const all = [...new Set([...lost, ...findingsForRequirement(found, requirement).filter((f) => !toWrite || f.kind === "updated-unread")])];
	// One number lost in several methods is one mistake.
	const twin = (f: CodeFinding, g: CodeFinding) => f.kind === "param-lost" && g.kind === f.kind && g.name === f.name && g.path === f.path;
	return all.filter((f, i) => !all.slice(0, i).some((g) => twin(f, g))).slice(0, 2).map((f) => {
		const more = all.filter((g) => g !== f && twin(f, g)).map((g) => `\`${g.type}\` (line ${g.line})`);
		return ` Likely cause: ${renderFinding(f)}${more.length ? ` The same in ${more.join(", ")}.` : ""}`;
	}).join("");
}

/** One computed fact per row the check wants and the output lacks (up to 3): the line the program printed where it
 *  belongs, or that no printed line matches it. Cause coverage (eval/causeCoverage.ts) found these notes naming only
 *  the advice: 76 of 112 failing checks in the recorded runs. */
export function rowGapFacts(lacks: readonly string[], printed: readonly string[]): string {
	const facts = [...new Set(lacks)].filter((want) => !printed.includes(want)).slice(0, 3).map((want) => {
		const near = closestLine(want, printed);
		if (near && near !== want) return `It prints \`${near}\` where \`${want}\` belongs.`;
		// A word of a message that is there: what the check misses is something else on that line (r25 T44).
		return printed.some((l) => l.includes(want)) ? "" : `No printed line matches \`${want}\`.`;
	}).filter(Boolean);
	return `${facts.length ? ` ${facts.join(" ")}` : ""}${sizeScale(lacks, printed)}`;
}

/** The latest requirement that was met and is unmet now, with a source edit between: what that edit removed, quoted
 *  from its own call (old_text lines its new_text dropped, the requirement's own words first). */
export function regressionMove(state: HarnessState, inputs: Map<string, unknown>): string | undefined {
	const reqs = state.requirements;
	if (!reqs?.metAt) return undefined;
	const writes = verificationTimeline(state, inputs).writes.filter((w) => isSourceEditPath(w.path));
	const hits = reqs.items.flatMap((r) => {
		const now = reqs.status[r.id];
		const met = reqs.metAt?.[r.id];
		if (r.id === "done" || !now || now.status !== "unmet" || met === undefined || met >= now.seq) return [];
		const between = writes.filter((w) => w.seq > met && w.seq < now.seq);
		return between.length ? [{ r, met, now, edits: between }] : [];
	}).sort((a, b) => b.now.seq - a.now.seq);
	const hit = hits[0];
	if (!hit) return undefined;
	const { literals } = requirementFeatures(hit.r.text);
	const words = literals.map((l: string) => l.split("<")[0]!.trim()).filter((l: string) => l.length >= 3);
	const removed: string[] = [];
	const calls = state.messages.filter((m): m is Extract<typeof m, { kind: "tool" }> => m.kind === "tool" && m.ok && /^(?:edit_file|file_editor|replace_lines|undo_edit|write_file)$/.test(m.name) && m.seq > hit.met && m.seq < hit.now.seq);
	for (const w of calls) {
		const input = inputs.get(w.callId) as { edits?: Array<{ old_text?: string; new_text?: string }>; old_text?: string; new_text?: string } | undefined;
		const pairs = input?.edits ?? (input?.old_text !== undefined ? [{ old_text: input.old_text, new_text: input.new_text }] : []);
		for (const e of pairs) {
			const kept = new Set((e.new_text ?? "").split("\n").map((l) => l.trim()));
			for (const l of (e.old_text ?? "").split("\n")) { const t = l.trim(); if (t && /\w/.test(t) && !kept.has(t) && !t.startsWith("//")) removed.push(t); }
		}
	}
	const own = removed.filter((l) => words.some((x) => l.toLowerCase().includes(x.toLowerCase())));
	// Lines without the requirement's own words prove nothing about it, and asking for them back undid later work (nemotron
	// adv-focus-r32 T23-T44: four lines of an old main were quoted five turns, and T32 wrote them back and lost the options).
	if (!own.length) return undefined;
	const quote = own.slice(0, 4);
	const last = hit.edits.at(-1)!;
	const which = hit.edits.length === 1 ? `your edit of ${normPath(last.path).split("/").pop()} at seq ${last.seq}` : `your ${hit.edits.length} edits since seq ${hit.met} (the last at seq ${last.seq})`;
	const what = quote.length ? ` It removed ${quote.map((l) => `\`${l.length > 140 ? `${l.slice(0, 137)}…` : l}\``).join(", ")}.` : "";
	return `Next: ${which} took away ${hit.r.id}: it was met before (seq ${hit.met}) and is not met after it: ${clipReasons(hit.now.reason.replace(/`([^`]+)`/, (_, c: string) => `\`${shortCommand(c)}\``))}.${what} The code has changed since, so do not bring the old lines back: write what ${hit.r.id} needs into the code as it is now.`;
}

/** After the request's own example failed and nothing has been edited since: its first real error line, and what it
 *  means where that is known (nemotron adv-v10-plan-r13: `Error reading file: repos.csv: … not a valid OOXML` sat in
 *  Current state while Next kept repeating the plan's step text). */
function exampleFailedMove(state: HarnessState, lastWriteSeq: number, inputs?: Map<string, unknown>): string | undefined {
	const ex = state.requirements?.example;
	if (!ex || ex.seq < lastWriteSeq) return undefined;
	if (ex.ok) {
		// It ran, but the harness's check of it (the rows the input gives) failed: what it lacks, and what it printed.
		const ids = Object.values(state.ledger.tasks).filter((t) => t.covers?.includes("done") && t.status !== "stale").map((t) => t.id);
		const failed = Object.entries(state.requirements?.checks ?? {}).find(([k, r]) => ids.includes(k.split("#")[0]!) && !r.ok && r.seq >= lastWriteSeq)?.[1];
		if (!failed) return undefined;
		return `Next: the request's own example (\`${shortCommand(ex.command)}\`) ran, but ${failed.detail.split("\n")[0]!.slice(0, 300)}.${failedCheckDetail(state, ids, inputs)} Fix the code so it prints those lines, then build again.`;
	}
	const first = ex.output.split("\n").map((l) => l.trim()).find((l) => l && !RUNTIME_NOISE.test(l));
	const meaning = outputHint(ex.output);
	const hint = meaning && meaning + mendOf(state, inputs, ex.output);
	const at = programErrorAt(ex.output);
	// Where that message is printed, with the lines that lead there (r15 T11-T14: "Fix the code that does this" and three
	// reads of the wrong 30 lines).
	const site = ex.site ? renderSite(ex.site) : "";
	return `Next: the request's own example (\`${shortCommand(ex.command)}\`, run by the harness after your build passed) failed${first ? `: ${first.slice(0, 240)}` : " with no output"}.${at ? ` It failed at ${at}.` : ""}${hint ? ` ${hint}` : ""}${site}${site ? "" : " "}Fix the code that does this, then build again.`;
}

/** Whether the request already holds a whole, numbered copy of `path` as it is now: the latest write to it was an
 *  edit whose result echoed the whole file (`Current content of … (lines 1-N of N)`). A whole-file write_file leaves
 *  only its unnumbered argument; a shell or outside change leaves nothing. */
function numberedCopyShown(state: HarnessState, inputs: Map<string, unknown>, path: string): boolean {
	const want = normPath(path);
	for (let i = state.messages.length - 1; i >= 0; i--) {
		const m = state.messages[i]!;
		if (m.kind !== "tool" || !m.ok) continue;
		const input = inputs.get(m.callId);
		if (!isWriteToolCall(m.name, input) || !pathsOfInput(input).some((p) => normPath(p).endsWith(want) || want.endsWith(normPath(p)))) continue;
		return /Current content of \S+ \(lines 1-(\d+) of \1\)/.test(m.output);
	}
	return false;
}

/** The numbered lines a failed build touches, for the files the request holds no numbered copy of. */
function excerptMove(state: HarnessState, inputs: Map<string, unknown>, seq: number): string {
	const excerpts = (state.compileExcerpts?.[seq] ?? []).filter((x) => !numberedCopyShown(state, inputs, x.path));
	if (!excerpts.length) return "";
	return `\nThose lines as the file is now (numbered for replace_lines; edit_file's old_text is the text after "| "):\n${renderExcerpts(excerpts)}`;
}

/** A hint that corrects a bracket count: javac's own message for that line is a parse message pointing elsewhere. */
const misleads = (h: { error: string; fix: string }): boolean => /expected$|^illegal start of/.test(h.error) && /has one `\)` too (?:many|few)/.test(h.fix);

/** The hint that belongs to an error. By the compiler's message and the symbol it names, then by either; and by the message
 *  alone when one error on the line has it (nemotron adv-focus-r28 T7-T14: the hint for `bytes` was about `r`, the line had a
 *  second error, and Next said "No hint for this one" and to declare `bytes`). */
function hintOf<H extends { path: string; line: number; error: string; fix: string }>(e: SourceError, errors: readonly SourceError[], fixes: readonly H[]): H | undefined {
	const base = e.path.split("/").pop();
	const sym = e.detail.symbol ? /(\w+)(?:\(.*\))?\s*$/.exec(e.detail.symbol)?.[1] : undefined;
	const names = (x: H) => !!sym && x.fix.includes(`\`${sym}\``);
	const onLine = fixes.filter((x) => x.line === e.line && x.path.split("/").pop() === base);
	const there = errors.filter((x) => x.line === e.line && x.path === e.path);
	return onLine.find((x) => x.error === e.message && (!sym || names(x)))
		?? onLine.find((x) => (sym ? names(x) : x.error === e.message))
		?? (new Set(there.filter((x) => x.message === e.message).map(errorKey)).size === 1 ? onLine.find((x) => x.error === e.message) : undefined)
		?? (onLine.length === 1 && there.length === 1 ? onLine[0] : undefined);
}

/** The next move after a build that failed and has not been edited since: the harness's fix when compile.hints has one
 *  (what the line means and the edit, not only where javac stopped — nemotron adv-v10-plan-r11: "';' expected" at line
 *  70, three reads, no edit), else the missing imports, else the first error and its place. */
export function failedBuildMove(state: HarnessState, inputs: Map<string, unknown>, since: number, command?: string): string | undefined {
	const { runs, writes } = verificationTimeline(state, inputs);
	const lastWrite = writes.filter((w) => w.seq >= since && changesRun(w.path)).at(-1);
	const lastRun = tellingFailure(runs.filter((r) => r.seq >= since), lastWrite?.seq ?? -1);
	if (!lastRun || lastRun.ok || lastRun.masked || (lastWrite && lastWrite.seq > lastRun.seq)) return undefined;
	const used = command ?? lastRun.command;
	const cmd = used ? `\`${shortCommand(used)}\`` : "the build";
	const all = state.compileHints?.[lastRun.seq] ?? [];
	const fixes = all.filter((h) => !h.behind);
	// What shows up once the listed errors are mended, compiled by the harness beforehand, so that it is settled in the same edit.
	const behind = all.filter((h) => h.behind).map((h) => `\n- ${h.path.split("/").pop()} line ${h.line} (${h.error.replace(/\.$/, "")}): ${h.fix}`).join("");
	const together = `${behind && `\nBehind these, the compiler then reports this; put it in the same edit:${behind}`}${sayTogether(state.compileTogether?.seq === lastRun.seq ? state.compileTogether.together : undefined)}`;
	// Several errors are fixed in one edit: edit_file takes several edits, so one turn per error is waste (nemotron
	// adv-v10-plan-r12: 5 listed errors, one fixed per turn). Each error is listed with its fix where a rule
	// explains it, else javac's own message.
	// A type that does not exist comes first, what only follows from another error last.
	const found = buildErrors(lastRun.output);
	const rank = (e: SourceError) => { const f = hintOf(e, found, fixes)?.fix ?? ""; return /^There is no class/.test(f) ? 0 : /^This follows from/.test(f) ? 2 : 1; };
	const errors = found.map((e) => ({ e, r: rank(e) })).sort((a, b) => a.r - b.r).map((x) => x.e);
	const excerpt = excerptMove(state, inputs, lastRun.seq);
	const stuck = stuckErrorMove(state, runs, writes, lastRun, since, errors);
	const planned = plannedClassMove(state, inputs, cmd, errors, fixes);
	if (planned) return planned;
	const owed = requestedClassMove(state, cmd, errors, fixes);
	if (owed) return owed;
	// javac reports one error at each use on a line (r24 T3: `ReportGenerator g = new ReportGenerator(args)` was listed
	// twice with the same hint); each is listed once.
	const same = (a: (typeof errors)[number], b: (typeof errors)[number]) => a.path === b.path && a.line === b.line && a.message === b.message && a.detail.symbol === b.detail.symbol;
	const distinct = errors.filter((e, i) => errors.findIndex((x) => same(x, e)) === i);
	if (distinct.length > 1) {
		const shown = distinct.slice(0, 6).map((e, i) => {
			// The symbol's bare name: `method isValidFileSize(java.lang.String)` is `isValidFileSize` (nemotron adv-v10-plan-r22:
			// matching with the parameter list found no hint, and the line read "No hint for this one").
			const sym = e.detail.symbol ? /(\w+)(?:\(.*\))?\s*$/.exec(e.detail.symbol)?.[1] : undefined;
			const h = hintOf(e, distinct, fixes);
			// Two errors on one line each get their own hint: by javac's message first, then by the symbol named.
			// One error and one hint on a line belong together whatever the hint names (r22 line 86: the typed-lambda hint is
			// about `r`, not the `fileSizeBytes` javac named, and the line read "No hint for this one").
			const where = `${e.path.split("/").pop()} line ${e.line}`;
			// An error another fix already covers (one fix adding several missing fields) points at it.
			const sameFile = (x: { path: string }) => x.path.split("/").pop() === e.path.split("/").pop();
			const covered = h ? -1 : fixes.findIndex((x) => sameFile(x) && x.also?.includes(e.line)) >= 0 ? fixes.findIndex((x) => sameFile(x) && x.also?.includes(e.line)) : sym ? fixes.findIndex((x) => x.fix.includes(`\`${sym}\``)) : -1;
			if (covered >= 0) {
				// The error that fix is about, not the first error on its line (nemotron adv-v10-plan-r29 T30: line 25 had a `Row`
				// error then a `readInputFile` one, and a later `readInputFile` error read "fixed by the same change as 1", the
				// `Row` one).
				const target = fixes[covered]!;
				const onFixLine = (x: (typeof distinct)[number]) => x.line === target.line && sameFile(x) && x.path.split("/").pop() === target.path.split("/").pop();
				const bare = (x: (typeof distinct)[number]) => (x.detail.symbol ? /(\w+)(?:\(.*\))?\s*$/.exec(x.detail.symbol)?.[1] : undefined);
				const bySymbol = distinct.findIndex((x) => onFixLine(x) && !!bare(x) && bare(x) === sym);
				const n = bySymbol >= 0 ? bySymbol : distinct.findIndex(onFixLine);
				return `${i + 1}. ${where}: ${e.message}${e.detail.symbol ? ` (symbol: ${e.detail.symbol})` : ""} — fixed by the same change as ${n >= 0 ? n + 1 : "above"}.`;
			}
			if (!h) return `${i + 1}. ${where}: ${e.message}${e.detail.symbol ? ` (symbol: ${e.detail.symbol})` : ""}${e.detail.cause ? ` — ${e.detail.cause}` : ""}. ${explainFailure(`${e.message}\n${e.detail.cause ?? ""}`) ?? "No hint for this one: that is the compiler's message as-is"}${excerpt ? `; line ${e.line} is in the numbered lines below` : ""}.`;
			const src = h.source && !h.fix.includes(h.source) ? ` Line ${h.line} is \`${h.source}\`.` : "";
			const fix = withOptionVariable(state, e.detail.symbol, withOwnDeclaration(state, inputs, e.detail.symbol, h.fix));
			return misleads(h) ? `${i + 1}. ${where}: ${fix}` : `${i + 1}. ${where} (${h.error.replace(/\.$/, "")}).${src} ${fix}`;
		});
		const more = distinct.length > 6 ? `\n…and ${distinct.length - 6} more in the build output.` : "";
		// A file that has failed several builds in a row is rebuilt whole, not patched again: range edits on a file whose
		// brackets are already off keep breaking them (nemotron adv-pkg-r40: 13 refused range edits, then a duplicated block).
		// "In a row" is the same error: a build that failed on other lines each time is getting somewhere, and a whole
		// rewrite throws that away (nemotron adv-focus-r31: three builds, each with other errors, then the whole file again).
		let streak = 0;
		const rounds = roundBuilds(runs, state);
		let kept: Set<string> | undefined;
		// Fewer errors than any build before is progress, and the count starts again there.
		const failed = rounds.slice(rounds.reduce((n, r, i) => (r.ok || r.masked ? i + 1 : n), 0)).map((r) => new Set(buildErrors(r.output).map((e) => `${errorKey(e)}|${e.line}`)).size);
		const best = Math.max(0, rounds.length - failed.length + failed.indexOf(Math.min(...failed)));
		for (let i = rounds.length - 1; i >= best && !rounds[i]!.ok && !rounds[i]!.masked; i--) {
			const keys = new Set(buildErrors(rounds[i]!.output).map(errorKey));
			kept = kept ? new Set([...kept].filter((k) => keys.has(k))) : keys;
			if (!kept.size) break;
			streak++;
		}
		// Once, then again every third round: a model that keeps sending small edits is not moved by the same order, and was
		// given it ten requests in a row while its errors changed (nemotron adv-pkg-r41). The error list serves in between.
		const edited = streak >= 3 ? writes.filter((w) => w.seq > rounds[rounds.length - streak]!.seq && w.seq < lastRun.seq && samePath(w.path, distinct[0]!.path)).length : 0;
		const wholeFile = streak >= 3 && streak % 3 === 0 && edited > 1 ? distinct[0]!.path.split("/").pop() : undefined;
		const head = wholeFile
			? `Next: ${cmd} has failed ${streak} builds in a row on the same error, with small edits to ${wholeFile} in between. Send the whole file once with write_file, with every fix below applied, then build again:`
			: `Next: ${cmd} failed with ${distinct.length} errors. Fix them all in one edit call (edit_file takes several edits; replace_lines takes a line range; each the smallest change), then build again:`;
		return `${head}\n${shown.join("\n")}${more}${together}${stuck}${excerpt}`;
	}
	if (fixes.length) {
		const [h, ...rest] = fixes;
		const more = rest.length ? ` Then: ${rest.map((x) => `line ${x.line} — ${x.fix}`).join(" ")}` : "";
		const line = h!.source && !h!.fix.includes(h!.source) ? ` Line ${h!.line} is \`${h!.source}\`.` : "";
		// javac's parse message names the token it wanted, which points away from a bracket the line has too many or
		// too few of (r14: "';' expected" for an extra `)`); there the certain fix is the whole message.
		if (misleads(h!)) return `Next: ${cmd} failed: ${h!.path.split("/").pop()} ${h!.fix}${more} Make that edit now (replace_lines or edit_file), then build again.${together}${stuck}${excerpt}`;
		const sym1 = errors.find((e) => e.line === h!.line)?.detail.symbol;
		const own = withOptionVariable(state, sym1, withOwnDeclaration(state, inputs, sym1, h!.fix));
		return `Next: ${cmd} failed at ${h!.path.split("/").pop()} line ${h!.line} (${h!.error}).${line} ${own}${more} Make that edit now (replace_lines or edit_file), then build again.${together}${stuck}${excerpt}`;
	}
	const first = (failureDigest(lastRun.output, 1).lines[0] ?? renderFailureDigest(lastRun.output).split("\n")[0])?.replace(/\s+/g, " ").trim().slice(0, 200);
	const at = first ? /([\w./-]+\.\w+):\[(\d+),\d+\]/.exec(first) : null;
	const means = explainFailure(lastRun.output);
	const imports = missingImports(lastRun.output);
	return imports.length
		? `Next: ${cmd} failed: missing import${imports.length === 1 ? "" : "s"} — add ${imports.map((i) => `\`${i}\``).join(", ")} with the other imports (one edit), then build again.${excerpt}`
		: isAssertionFailure(lastRun.output)
			// A test assertion, not a compile error (nemotron adv-v10-plan-r33 T22–T32: "No hint … javac's message as-is" for
			// `expected: <true> but was: <false>`, which is the test's expectation against the program's output).
			? `Next: ${cmd} failed${first ? ` — ${first}` : ""}. This is a failed assertion, not a compile error: the test expects one value and the code gave another. ${means ? `${means} ` : ""}Read the test and the lines it calls, decide which one is wrong, and change that one, then run the test again.${stuck}${excerpt}`
			: `Next: ${cmd} failed${at ? ` at ${at[1]!.split("/").pop()} line ${at[2]}` : ""}${first ? ` — ${first}` : ""}. ${means ?? (at ? "No hint for this error: that is the compiler's message as-is." : "The message is the build tool's own.")} Fix it with the smallest edit that covers it, then build again.${stuck}${excerpt}`;
}

/** The build fails on classes that the request itself asks for and nothing declares yet: they are the work, and the file that
 *  uses them waits for them (eval:walk, gradle-planner: with the tests written first, "line 20 needs a type that exists", then
 *  "write lines 13-45 a simpler way", about a test that was right). */
export function requestedClassMove(state: HarnessState, cmd: string, errors: ReturnType<typeof buildErrors>, fixes: ReadonlyArray<{ path: string; line: number; fix: string }>): string | undefined {
	const items = state.requirements?.items ?? [];
	const spans = items.flatMap((r) => [...r.text.matchAll(/`([^`\n]+)`/g)].map((m) => ({ id: r.id, text: r.text, code: m[1]! })));
	const owed = new Map<string, string>();
	for (const e of errors) {
		const name = /^(?:class|variable)\s+([A-Z]\w*)\s*$/.exec(e.detail.symbol ?? "")?.[1];
		if (!name || owed.has(name) || !fixes.some((x) => x.fix.includes(`no file of this project declares a class \`${name}\``))) continue;
		const at = spans.find((s) => new RegExp(`\\b${name}\\b`).test(s.code));
		if (at) owed.set(name, `${at.id} ("${clip(at.text.replace(/\s+/g, " ").trim(), 400)}")`);
	}
	if (!owed.size) return undefined;
	const names = [...owed.keys()].map((n) => `\`${n}\``);
	const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]!;
	const files = [...new Set(errors.map((e) => e.path.split("/").pop()!))].slice(0, 3).join(", ");
	const one = names.length === 1;
	return `Next: ${cmd} fails because ${list}, which the request asks for, ${one ? "is" : "are"} not written yet. Write ${one ? "it" : "them"} now with write_file; ${files} can stay as it is until then. What the request says: ${[...new Set(owed.values())].join("; ")}.`;
}

/** Every error is a class no file and no dependency declares yet, and an open step of the plan creates it: the build
 *  failed because the plan is half done, not because the calling file is wrong (nemotron adv-v10-plan-r24 T3–T6: the
 *  new main class called `ReportGenerator`, t2's step was "Create ReportGenerator class", and Next said "line 6 needs a
 *  type that exists"; the model reshaped the main class for four turns and created the file at T7). */
export function plannedClassMove(
	state: HarnessState,
	inputs: Map<string, unknown>,
	cmd: string,
	errors: ReturnType<typeof buildErrors>,
	fixes: ReadonlyArray<{ path: string; line: number; fix: string }>,
): string | undefined {
	if (!errors.length) return undefined;
	const names = new Set<string>();
	for (const e of errors) {
		// `ReportGenerator.generate(…)` is javac's `symbol: variable ReportGenerator`: a class used as a receiver (r34).
		const sym = /^(class|variable)\s+([A-Z]\w*)\s*$/.exec(e.detail.symbol ?? "");
		if (!sym) return undefined;
		const name = sym[2]!;
		// Two wordings for "no declaration of this name": the complete-index one, and the local fallback
		// ("Nothing in this file declares X") that javac's receiver errors get when no dependency index is at hand.
		const undeclared = fixes.some((x) => x.line === e.line && (x.fix.includes(`no file of this project declares a class \`${name}\``) || x.fix.includes(`Nothing in this file declares \`${name}\``)));
		if (!undeclared) return undefined;
		names.add(name);
	}
	if (names.size !== 1) return undefined;
	const name = [...names][0]!;
	const mentions = new RegExp(`\\b${name}(?:\\.\\w+)?\\b`);
	// The step that creates the class: its write signal names the file, else its text creates the class, else it names
	// it at all. A step about the calling file only mentions it (r24 t1 s1: "delegate to new ReportGenerator class").
	const calling = errors[0]!.path.split("/").pop();
	let step: { task: string; id: string; text: string; path?: string; rank: number } | undefined;
	for (const t of Object.values(state.ledger.tasks)) {
		if (t.status === "stale" || t.status === "done" || t.origin === "divergence") continue;
		for (const st of t.steps) {
			if (st.status === "done") continue;
			const p = (st.signal as { path?: string } | undefined)?.path;
			const own = !!p && sourceName(p) === name;
			const creates = new RegExp(`\\b(?:create|add|write|new|implement)\\w*\\b[^.;]*?\\b${name}\\b`, "i").test(st.text) && p?.split("/").pop() !== calling;
			const rank = own ? 3 : creates ? 2 : mentions.test(st.text) ? 1 : 0;
			if (rank > (step?.rank ?? 0)) step = { task: t.id, id: st.id, text: st.text, path: own ? p : undefined, rank };
		}
	}
	if (!step) return undefined;
	const from = errors[0]!.path;
	const rel = from.includes("src/") ? from.slice(from.indexOf("src/")) : from;
	// A test calls code that lives beside the other code, not in the test folder.
	const path = step.path ?? `${rel.slice(0, rel.lastIndexOf("/") + 1).replace(/(^|\/)src\/test\//, "$1src/main/")}${name}${rel.slice(rel.lastIndexOf("."))}`;
	const held = collectWorkingFiles(state, inputs, HELD_FILES).find((f) => f.path.split("/").pop() === rel.split("/").pop());
	const pkg = held?.lines.map((l) => /^\s*package\s+([\w.]+)\s*;/.exec(l)?.[1]).find(Boolean);
	// What the calling file needs from the class: its lines that name it, or a variable declared with it.
	const vars = new Set<string>();
	for (const l of held?.lines ?? []) { const v = new RegExp(`\\b${name}\\s+(\\w+)\\s*=`).exec(l)?.[1]; if (v) vars.add(v); }
	const uses = (held?.lines ?? [])
		.map((l, i) => ({ l: l.trim(), n: i + 1 }))
		.filter(({ l }) => mentions.test(l) || [...vars].some((v) => new RegExp(`\\b${v}\\.\\w+\\s*\\(`).test(l)))
		.filter(({ l }) => !/^import\b/.test(l))
		.slice(0, 6);
	const file = rel.split("/").pop();
	return `Next: ${cmd} failed only because \`${name}\` does not exist yet, and your plan creates it (${step.task} ${step.id}: ${step.text}). ${file} is fine as it is: do not edit it. Create ${path} now with write_file${pkg ? ` (package ${pkg})` : ""}, declaring what ${file} uses${uses.length ? `:\n${uses.map((u) => `${u.n}| ${u.l}`).join("\n")}` : "."}\nThe harness builds again after that write.`;
}

/** Errors the last build reports that the builds before it reported too, with a source edit between each: the edits
 *  did not reach them (nemotron adv-v10-plan-r16: the same three errors through T5–T9, with nine edits whose old and new
 *  text were identical). Two such edits change the approach: that line alone, replaced by number. */
function stuckErrorMove(
	state: HarnessState,
	runs: ReadonlyArray<{ seq: number; ok: boolean; masked?: boolean; harness?: boolean; output: string }>,
	writes: ReadonlyArray<{ seq: number; path: string }>,
	last: { seq: number },
	since: number,
	errors: ReturnType<typeof buildErrors>,
): string {
	const key = (e: { path: string; message: string; detail: Record<string, string> }) => `${e.path.split("/").pop()}|${e.message}|${e.detail.symbol ?? ""}`;
	const earlier = lastPerReply(runs.filter((r) => r.seq <= last.seq && r.seq >= since && !r.masked), state).filter((r) => r.seq < last.seq).sort((a, b) => b.seq - a.seq);
	const out: string[] = [];
	const told = new Set<string>();
	for (const e of errors.slice(0, 6)) {
		const hint = hintOf(e, errors, state.compileHints?.[last.seq] ?? [])?.fix ?? "";
		if (/^This follows from/.test(hint) || told.has(key(e))) continue;
		let edits = 0;
		let next = last.seq;
		for (const r of earlier) {
			if (r.ok || !buildErrors(r.output).some((x) => key(x) === key(e))) break;
			if (!writes.some((w) => w.seq > r.seq && w.seq < next && isSourceEditPath(w.path)) || !triedAt(writes, r.seq, next, e.path)) break;
			edits++;
			next = r.seq;
		}
		if (edits < 2) continue;
		told.add(key(e));
		const src = sourceLineAt(state, last.seq, e.path, e.line);
		const name = e.path.split("/").pop();
		// A name the file declares nowhere is not fixed on the line that uses it (nemotron adv-v10-plan-r22: "send a line
		// different from the one there now: `…`" quoted the current line, and the model sent it back four times).
		// Something missing (a method, variable, class, import or package) is not fixed on the line that uses it
		// (nemotron adv-v10-plan-r22: "send a line different from the one there now" quoted line 55, and the model sent it
		// back four times). Only an error inside the line is fixed by replacing it.
		const missing = /^(method|variable|class|package)\s+([\w.]+)/.exec(e.detail.symbol ?? "") ?? (/package ([\w.]+) does not exist/.exec(e.message) ? ["", "package", /package ([\w.]+)/.exec(e.message)![1]!] : null);
		if (missing || /cannot find symbol|does not exist/.test(e.message)) {
			// The hint gives this line as it should read (`ThreadEstimator.Row`, `ThreadEstimator.parseFilesize(…)`): then
			// the line IS what changes (nemotron adv-v10-plan-r29 T31–T32: "the line is not what is wrong… add the import
			// or the class" beside a hint saying line 26 becomes `List<ThreadEstimator.Row> rows = …`).
			const bareSym = missing?.[2]?.split(".").pop();
			const hinted = (state.compileHints?.[last.seq] ?? []).find((h) => h.line === e.line && h.path.split("/").pop() === name && (!bareSym || h.fix.includes(bareSym)));
			const becomes = hinted ? /[Ll]ine \d+ becomes `([^`]+)`/.exec(hinted.fix)?.[1] : undefined;
			if (becomes) {
				out.push(`${name} line ${e.line} (${e.message}${missing ? `: ${missing[2]}` : ""}) has stayed through ${edits} edits. The fix above gives the line as it must read: replace line ${e.line} with \`${becomes}\`.`);
				continue;
			}
			// Its hint says what to change: a second opinion here only contradicted it (r28 line 309).
			if (hintOf(e, errors, state.compileHints?.[last.seq] ?? [])) {
				out.push(`${name} line ${e.line} (${e.message}${missing ? `: ${missing[2]}` : ""}) has stayed through ${edits} edits${/^There is no class|needs a type that exists|does not exist: see line/.test(hint) ? ", and no edit to the lines around it can mend a type that does not exist. Write that part with a type the libraries have." : ": make the change given for it above."}`);
				continue;
			}
			const what = missing ? `${missing[1]} \`${missing[2]}\`` : "the name it uses";
			out.push(`${name} line ${e.line} (${e.message}${missing ? `: ${missing[2]}` : ""}) has stayed through ${edits} edits. Sending the line again as it is cannot help: ${what} does not exist where line ${e.line} can see it. Either add ${missing?.[1] === "package" || missing?.[1] === "class" ? "the import or the class" : "the declaration"}, or change the line to use one that exists.`);
			continue;
		}
		out.push(`${name} line ${e.line} (${e.message}) has stayed through ${edits} edits, so those edits did not reach it.${src ? ` Line ${e.line} reads \`${src}\` now; what is wrong may be in the block around it.` : ""}`);
	}
	return out.length ? `\n${out.join("\n")}` : "";
}

/** A line's text as the failing build's numbered excerpt shows it. */
function sourceLineAt(state: HarnessState, seq: number, path: string, line: number): string | undefined {
	const base = path.split("/").pop();
	const x = (state.compileExcerpts?.[seq] ?? []).find((ex) => ex.path.split("/").pop() === base && line >= ex.from && line < ex.from + ex.lines.length);
	const t = x?.lines[line - x.from]?.trim();
	return t ? (t.length > 160 ? `${t.slice(0, 159)}…` : t) : undefined;
}

export function nextStepLine(state: HarnessState, inputs: Map<string, unknown>, runId?: string): string | undefined {
	const active = activeScopeTask(state, runId);
	if (!active) return undefined;
	const task = state.ledger.tasks[active.id]!;
	const timeline = verificationTimeline(state, inputs);
	const lastRun = timeline.runs.at(-1);
	const lastWrite = timeline.writes.at(-1);
	// The check that matters now: the current step's own command, else the last check run in this
	// task (what the model is iterating on), else the task's acceptance command.
	const openStep = task.steps.find((st) => st.status !== "done" && st.status !== "failed");
	const stepCommand = openStep?.signal?.tool === "run_command" ? openStep.signal.path : undefined;
	const taskRun = timeline.runs.filter((r) => r.seq >= active.since).at(-1)?.command.replace(/^cd \S+ && /, "").replace(/\s*2>&1.*$/, "");
	const command = stepCommand ?? taskRun ?? (task.acceptance.kind === "command" ? task.acceptance.command : lastRun?.command.replace(/^cd \S+ && /, ""));
	const cmd = command ? `\`${command}\`` : "the project's build/test command";
	if (lastWrite && (!lastRun || lastWrite.seq > lastRun.seq)) return `Next step: run ${cmd} — your change to ${normPath(lastWrite.path)} has not been built yet. Decide the next edit from its result.`;
	if (lastRun && !lastRun.ok) {
		// The first failing test or compile error itself — not the totals line.
		const first = (failureDigest(lastRun.output, 1).lines[0] ?? renderFailureDigest(lastRun.output).split("\n")[0])?.trim().slice(0, 220);
		const fix = state.compileHints?.[lastRun.seq]?.[0];
		const many = buildErrors(lastRun.output).length;
		if (many > 1) return `Next step: fix the ${many} errors from ${cmd} in one edit call (edit_file takes several edits; replace_lines takes a line range), starting with: ${first ?? ""}.${fix ? ` ${fix.fix}` : ""} Then run ${cmd} again.`;
		return `Next step: fix the first error from ${cmd}${first ? `: ${first}` : ""}.${fix ? ` ${fix.fix}` : ""} Change only what it names, then run ${cmd} again.`;
	}
	if (openStep) return `Next step: ${openStep.text}`;
	return `Next step: this task's steps are done — ${lastRun?.ok ? "its build/test passed after your last change; mark it done" : `run ${cmd} to confirm it`}.`;
}
