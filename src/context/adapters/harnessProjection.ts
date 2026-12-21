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

import { canonicalJson, hashText , shellWriteTargets, shellWriteUnknown } from "../../harness/core/canonical";
import { COMPILE_ONLY_GOALS, compilesTestSources, isTestSourcePath, isVerificationCommand, verificationExitCanBeMasked, verificationFamily, verificationSegment } from "../../harness/tools/verification";
import { failureDigest, renderFailureDigest } from "../ingest/failureDigest";
import { apiFactLines, factIdentifiers } from "../ingest/apiLookupFacts";
import { signatureFacts } from "../ingest/signatureFacts";
import { adaptIndentation, findMatches } from "../../tools/matching";
import { tasksOfRun } from "../../harness/core/taskLedger";
import type { ToolCall, ToolSpec } from "../../harness/core/contracts";
import type { HarnessState, Message } from "../../harness/core/projections";
import type { ProjectedContext } from "../../harness/core/policies/context";
import type { CallPurpose } from "../contracts/context";
import { countJsonTokens, countTokens } from "../budget/tokenCounter";
import { DEFAULT_PROJECTION_BUDGET, PRESSURE_SHARE, inputBudgetForWindow, type ProjectionBudget } from "../budget/allocate";
import { inferCallPurpose } from "../manager/purpose";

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
			if (/^(write_file|edit_file|file_editor|append_file|insert_lines|apply_patch)/.test(tool)) return true;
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

/** Task board as text, or undefined when there are no tasks. With runId, only that run's tasks. */
export function taskBoard(state: HarnessState, runId?: string): string | undefined {
	const { ledger } = state;
	// Divergence episodes (x<n>) are harness-internal bookkeeping: invisible on the
	// model-facing board — the model never created them and can't act on them, so
	// rendering them only invites phantom-task confusion. The report still reads
	// them from the ledger for friction analytics.
	const ids = (runId === undefined ? ledger.order : tasksOfRun(ledger, runId)).filter((id) => ledger.tasks[id]?.origin !== "divergence");
	if (ids.length === 0) return undefined;
	// Stale tasks belong to superseded plan versions — task_replace mints new
	// ids rather than updating them, so they can never be worked or closed.
	// Rendering them as live work fed a measured replan loop (solar read the
	// stale board as "full of stale claims" and replanned again and again).
	const live = ids.filter((id) => ledger.tasks[id]?.status !== "stale");
	const superseded = ids.filter((id) => ledger.tasks[id]?.status === "stale");
	const lines = live.map((id) => {
		const task = ledger.tasks[id]!;
		const steps = task.steps.map((s) => `    - ${s.id} [${s.status}] ${s.text}`).join("\n");
		return `- ${task.id} [${task.status}] ${task.title}${steps ? `\n${steps}` : ""}`;
	});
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
	return `Task board:\n${lines.join("\n")}${owed}${footer}`;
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
export const WRITE_TOOLS = /^(write_file|edit_file|append_file|insert_lines|file_editor|apply_patch)/;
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
const FILE_BLOCK_HEADER = /(\S+\.\w+) \(lines (\d+)-(\d+) of (\d+)\)[.:]?/;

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

/** A pinned copy patched with an edit call's replacements, using the edit tool's own matcher
 *  (findMatches + adaptIndentation, the same strategy cascade edit_file applies) so the copy changes
 *  exactly as the file did — skipped edits skipped, matched ones applied. Measured 2026-12-16: an
 *  exact-only patcher unpinned on the tool's whitespace-tolerant matches, and the pin never came back.
 *  Unpins (undefined) when no edit applies or the line count disagrees with the tool's own "of N". */
export function applyEditsExactly(lines: readonly string[], input: unknown, output: string): string[] | undefined {
	const o = asRecord(input);
	const raw = Array.isArray(o?.edits) ? o!.edits : o && (typeof o.old_text === "string" || typeof o.old_str === "string") ? [o] : undefined;
	if (!raw?.length) return undefined;
	let text = lines.join("\n");
	for (const e of raw as Record<string, unknown>[]) {
		const oldText = [e?.old_text, e?.old_str, e?.original_text].find((v): v is string => typeof v === "string")?.replace(/\r\n/g, "\n");
		const newText = ([e?.new_text, e?.new_str].find((v): v is string => typeof v === "string") ?? "").replace(/\r\n/g, "\n");
		// Mirror edit_file's best-effort batch exactly: an empty, unmatched or ambiguous edit is skipped
		// (the tool reports it "NOT applied" and writes the rest) — measured 2026-12-16: a 5-edit batch
		// with 1 applied unpinned the file for the rest of the run.
		if (!oldText?.trim()) continue;
		const matches = findMatches(text, oldText);
		if (matches.length === 0 || (matches.length > 1 && !e?.replace_all)) continue;
		for (const match of [...matches].reverse()) {
			const replacement = match.strategy === "exact" ? newText : adaptIndentation(text.slice(match.start, match.end), oldText, newText);
			text = text.slice(0, match.start) + replacement + text.slice(match.end);
		}
	}
	if (text === lines.join("\n")) return undefined;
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

export function collectWorkingFiles(state: HarnessState, inputs: Map<string, unknown>, budget: WorkingFilesBudget): WorkingFile[] {
	const known = new Map<string, { lines: string[]; touched: number }>();
	/** Selection priority (Run A measured the need: two 30-line config reads
	 *  evicted the 304-line test file the model kept needing): files written
	 *  this run first (most recent write), then files the live plan names —
	 *  step signal paths and acceptance-command file mentions — then other
	 *  reads by recency. */
	const written = new Map<string, number>();
	const touch = (p: string, seq: number) => {
		const e = known.get(p);
		if (e) e.touched = Math.max(e.touched, seq);
		else known.set(p, { lines: [], touched: seq });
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
					known.set(p, { lines, touched: rec.seq });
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
				known.set(p, { lines: body, touched: m.seq });
			}
			continue;
		}
		if (!isWriteToolCall(m.name, input)) continue;
		for (const p of paths) {
			touch(p, m.seq);
			written.set(p, m.seq);
			if (m.name === "write_file" && typeof o?.content === "string") {
				const lines = o.content.split("\n");
				if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
				known.set(p, { lines, touched: m.seq });
				continue;
			}
			if (m.name === "file_editor" && o?.command === "create" && typeof o?.file_text === "string") {
				const lines = o.file_text.split("\n");
				if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
				known.set(p, { lines, touched: m.seq });
				continue;
			}
			const block = fullFileBlocks(m.output).get(p);
			if (block) {
				known.set(p, { lines: block, touched: m.seq });
				continue;
			}
			// Large files echo only the edited region, which used to drop the pin — measured 2026-12-16
			// (qwen): past 400 lines every edit unpinned ExcelReader.java, reads were refused as
			// reconstruction, and the model repaired code it could no longer see. Apply the edit to the
			// pinned copy instead, when that is provably exact.
			const prior = known.get(p);
			const patched = prior && prior.lines.length ? applyEditsExactly(prior.lines, input, m.output) : undefined;
			if (patched) known.set(p, { lines: patched, touched: m.seq });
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
	return out;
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
	const open = tools.filter((m) => !m.ok && !resolved.has(keyOf(m.name, inputs.get(m.callId)))).slice(-4);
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
	// Label honestly: this is the ledger's write-tool record, not workspace truth.
	// "Modified" collides with git vocabulary (created files show untracked, writes
	// from earlier sessions or shell redirections never appear here) — models burned
	// real reasoning tokens reconciling the contradiction in production.
	if (written.size) sections.push(`Files written this session (write tools + shell): ${[...written.keys()].slice(-14).join(", ")} (ledger truth — prior sessions untracked; not git status)`);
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

function compactCalls(calls: ToolCall[], seq: number): ToolCall[] {
	return calls.map((c) => {
		const size = canonicalJson(c.input).length;
		if (size <= COMPACT_OVER_CHARS) return c;
		return { ...c, input: { elided: `${size} chars of arguments at seq ${seq}; log_slice from ${seq} to ${seq} recovers them.` } };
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
export function compactHistory(messages: readonly Message[]): Message[] {
	const boundary = Math.max(0, Math.floor((messages.length - KEEP_RECENT_MESSAGES) / COMPACT_CHUNK) * COMPACT_CHUNK);
	const newest = messages.map((m) => m.kind).lastIndexOf("assistant");
	return messages.map((m, i) => {
		if (m.kind !== "assistant") return m;
		// Narration beside tool calls is the model thinking out loud, not context: its decisions
		// live in the calls, the code, the board and Current state. Measured (qwen 2m-r2, no
		// reasoning channel): 29k- and 25k-char monologues replayed on every request — 73k chars
		// of narration vs 31k of tool output in the final request. Older calling turns keep a
		// one-line intent; the newest keeps a short head. The full text stays in the log.
		if (m.toolCalls.length) {
			const text = i === newest ? newestNarration(m.text, m.seq) : intentLine(m.text);
			return { ...m, text, toolCalls: i >= boundary ? m.toolCalls : compactCalls(m.toolCalls, m.seq) };
		}
		// Text-only turns are answers to the user — conversation context, compacted by age only.
		if (i >= boundary) return m;
		const text = m.text.length > COMPACT_OVER_CHARS ? compactText(m.text, m.seq) : trimNarration(m.text);
		return { ...m, text, toolCalls: compactCalls(m.toolCalls, m.seq) };
	});
}

export const INTENT_LINE_CHARS = 120;
export const NEWEST_NARRATION_CHARS = 300;

/** The first sentence of a calling turn's narration, ≤120 chars: what the model meant to do. */
export function intentLine(text: string): string {
	const flat = text.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/\s+/g, " ").trim();
	if (!flat) return "";
	const sentence = /^.*?[.!?:](?=\s|$)/.exec(flat)?.[0] ?? flat;
	return sentence.length <= INTENT_LINE_CHARS ? sentence : `${sentence.slice(0, INTENT_LINE_CHARS - 1)}…`;
}

function newestNarration(text: string, seq: number): string {
	if (text.length <= NEWEST_NARRATION_CHARS) return text;
	const cut = text.slice(0, NEWEST_NARRATION_CHARS);
	const sentence = cut.lastIndexOf(". ");
	return `${sentence > 80 ? cut.slice(0, sentence + 1) : `${cut}…`} [narration trimmed — log_slice from ${seq} to ${seq}]`;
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
export const FACT_RULES: ReadonlySet<string> = new Set(["classpath.facts", "implementation.symbol-facts", "research.facts", "behavior.contracts", "workspace.path-fact"]);
/** Model turns a harness note stays in full before it becomes a one-line marker. */
export const NOTE_KEEP_TURNS = 2;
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
const FAILURE_SCOPED_FACT_RULES: ReadonlySet<string> = new Set(["implementation.symbol-facts"]);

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
	for (const m of state.messages) {
		if (m.kind === "system" && !!m.rule && FACT_RULES.has(m.rule) && !(FAILURE_SCOPED_FACT_RULES.has(m.rule) && isStale(m.seq ?? -1))) entries.push({ seq: m.seq ?? -1, text: m.text });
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
export function buildMemoryNote(state: HarnessState, inputs: Map<string, unknown>): string | undefined {
	const runs: { seq: number; ok: boolean; family: string; command: string; errors: string[] }[] = [];
	for (const m of state.messages) {
		if (m.kind !== "tool" || !RUN_COMMAND_TOOLS.test(m.name) || /^(Refused by|Blocked:|Refused:)/.test(m.output)) continue;
		const cmd = asRecord(inputs.get(m.callId))?.command;
		if (typeof cmd !== "string" || !isVerificationCommand(cmd)) continue;
		const segment = verificationSegment(cmd).replace(/^\s*cd\s+\S+\s*&&\s*/, "").trim();
		runs.push({ seq: m.seq, ok: m.ok, family: verificationFamily(segment), command: segment.slice(0, 80), errors: m.ok ? [] : errorLines(m.output, 4) });
	}
	if (!runs.length) return undefined;
	// A failure is no longer a mistake to avoid once a later run of the same check passes (or, for a
	// compile-only failure, any later pass — the rule Current state applies). Measured r24: a compile
	// error fixed at seq 118 was still listed "do not repeat" at seq 149.
	const resolved = (r: (typeof runs)[number]): boolean =>
		runs.some((x) => x.seq > r.seq && x.ok && (x.family === r.family || isCompileOnly(r.family)));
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
			if (typeof cmd === "string" && isVerificationCommand(cmd)) {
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
	return { runs, writes };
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

export function currentStateNote(state: HarnessState, inputs: Map<string, unknown>): string | undefined {
	const { runs, writes } = verificationTimeline(state, inputs);
	if (!runs.length && !writes.length) return undefined;
	const lastRunSeq = runs.at(-1)?.seq ?? -1;
	const changed = new Map<string, number>();
	for (const w of writes) if (w.seq > lastRunSeq) changed.set(w.path, w.seq);
	// Latest run per check; a compile-only failure is resolved by any later passing run.
	const latest = new Map<string, VerificationRun>();
	for (const r of runs) latest.set(r.family, r);
	const entries = [...latest.values()]
		.filter((r) => !(isCompileOnly(r.family) && !r.ok && runs.some((x) => x.seq > r.seq && x.ok)))
		.sort((a, b) => a.seq - b.seq);
	const lines = ["Current state (after your latest change):"];
	if (changed.size) {
		const list = [...changed.entries()].map(([p, seq]) => `${p} (seq ${seq})`).join(", ");
		lines.push(`- Changed since the last build/test: ${list}`);
		lines.push(runs.length ? "- Not verified since these changes — run the build/test; results below predate them." : "- Not compiled or tested yet.");
	}
	for (const r of entries) {
		const stale = writes.some((w) => w.seq > r.seq);
		const status = r.masked ? "EXIT MASKED by the shell line — read its output below for the real result" : r.ok ? "PASSED" : "FAILED";
		lines.push(`- \`${r.command.slice(0, 80)}\` (seq ${r.seq}): ${status}${stale ? " — ran before your later edits" : " — after your latest change"}`);
		// A main-only compile passing says nothing about test sources edited after it.
		const unchecked = r.ok ? [...new Set(writes.filter((w) => w.seq > r.seq && isTestSourcePath(w.path)).map((w) => w.path))] : [];
		if (unchecked.length && compilesTestSources(r.command) === false) lines.push(`    does not compile test sources — ${unchecked.join(", ")} changed after it and is unchecked. Run a command that compiles tests (e.g. \`mvn test\`).`);
		if (!r.ok || r.masked) {
			const digest = renderFailureDigest(r.output, 10);
			if (digest) lines.push(...staleAwareDigest(digest.split("\n"), writes.filter((w) => w.seq > r.seq), r.seq).map((l) => `    ${l}`));
		}
	}
	const text = lines.join("\n");
	return text.length <= CURRENT_STATE_CAP ? text : `${text.slice(0, CURRENT_STATE_CAP - 60)}\n[… full output: log_slice from ${lastRunSeq} to ${lastRunSeq}]`;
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
	/** Digest head for old results; 0 collapses them to bare pointers. */
	digestHead: number;
	/** Whether purpose-emphasized categories keep their digests at this level. */
	protectEmphasized: boolean;
	/** Recent-window size and per-result cap. */
	keepRecentResults: number;
	recentCapChars: number;
}

const REDUCTION_LEVELS: ReductionLevel[] = [
	{ digestHead: DIGEST_HEAD_CHARS, protectEmphasized: true, keepRecentResults: KEEP_RECENT_RESULTS, recentCapChars: RECENT_RESULT_CAP_CHARS },
	{ digestHead: 0, protectEmphasized: true, keepRecentResults: KEEP_RECENT_RESULTS, recentCapChars: RECENT_RESULT_CAP_CHARS },
	{ digestHead: 0, protectEmphasized: false, keepRecentResults: 3, recentCapChars: 2500 },
	{ digestHead: 0, protectEmphasized: false, keepRecentResults: 2, recentCapChars: 1200 },
];

export function buildHarnessContextProjection(state: HarnessState, tools: readonly ToolSpec[], system: string, runId?: string, budget: ProjectionBudget = DEFAULT_PROJECTION_BUDGET, workingFilesBudget?: WorkingFilesBudget, scope?: ContextScope): ProjectedContext {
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
	const assembleAt = (level: ReductionLevel): Message[] => {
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
		const WORKING_TURNS = 3;
		const assistantIdx = state.messages.map((m, i) => (m.kind === "assistant" ? i : -1)).filter((i) => i >= 0);
		const workingFrom = assistantIdx.length >= WORKING_TURNS ? assistantIdx[assistantIdx.length - WORKING_TURNS]! : 0;
		const workingPaths = new Set<string>();
		for (const m of state.messages.slice(workingFrom)) {
			if (m.kind !== "tool" || !READ_TOOLS.test(m.name)) continue;
			for (const p of pathsOfInput(inputs.get(m.callId))) workingPaths.add(p);
		}
		const CURRENT_TURN_CAP_SCALE = 1.5;
		// Recovery results are deliberately fetched working material, not ordinary
		// history. Keep the two newest successful recoveries through a short use
		// window (the answering turn plus two further model turns); after that they
		// collapse back to pointers. Unbounded replay was output bloat, but
		// collapsing them immediately recreated the compression-amnesia loop.
		const assistantsAfter = new Map<number, number>();
		let assistantsSeen = 0;
		for (let i = state.messages.length - 1; i >= 0; i--) {
			const message = state.messages[i]!;
			if (message.kind === "tool") assistantsAfter.set(message.seq, assistantsSeen);
			else if (message.kind === "assistant") assistantsSeen++;
		}
		const RECOVERY_USE_TURNS = 2;
		const protectedRecovery = new Set(
			state.messages
				.filter((m): m is Extract<Message, { kind: "tool" }> => m.kind === "tool" && m.ok && RECOVERY_TOOLS.test(m.name) && (assistantsAfter.get(m.seq) ?? 0) <= RECOVERY_USE_TURNS)
				.slice(-2)
				.map((m) => m.seq),
		);
		// Model turns after each message index — notes decay by how many turns have seen them.
		const turnsAfterIdx: number[] = new Array(state.messages.length).fill(0);
		for (let i = state.messages.length - 1, seen = 0; i >= 0; i--) {
			turnsAfterIdx[i] = seen;
			if (state.messages[i]!.kind === "assistant") seen++;
		}
		const digested = state.messages.flatMap((m, idx): Message[] => {
			if (m.kind === "system" && m.seq !== undefined) {
				// Facts live in the Facts block; notes are shown in full for NOTE_KEEP_TURNS, then a marker.
				if (m.rule && FACT_RULES.has(m.rule)) return [];
				return [turnsAfterIdx[idx]! >= NOTE_KEEP_TURNS ? { ...m, text: noteMarker(m) } : m];
			}
			return [markStale(digestOne(m))];
		});
		function digestOne(m: Message): Message {
			if (m.kind !== "tool") return m;
			// Pinned paths: the Working-files section carries the current content,
			// so every result that produced or re-read it (full or range, any age,
			// most recent included) is redundant — a pointer, not a replay.
			if (pinnedPaths.size && m.ok) {
				if (m.output.startsWith(WORKING_COPY_PREFIX) && currentTurn.has(m.seq)) return m;
				const pin = pathsOfInput(inputs.get(m.callId)).map(normPath).find((p) => pinnedPaths.has(p));
				if (pin && (READ_TOOLS.test(m.name) || (m.name === "file_editor" && !isWriteToolCall(m.name, inputs.get(m.callId))) || m.output.includes("Current content of ")))
					return { ...m, output: `[content of ${pin} is current in Working files below]` };
			}
			// A resolved or diagnostically stale failure collapses the moment the
			// verdict lands — even inside the recent window, its error log is dead.
			const resolution = resolutions.get(m.seq);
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
			if (pos === undefined && READ_TOOLS.test(m.name) && m.ok && (!superseded.has(m.seq) || update !== undefined)) {
				const paths = pathsOfInput(inputs.get(m.callId));
				if (paths.length === 1 && workingPaths.has(paths[0]!) && m.output.length <= RECENT_RESULT_CAP_CHARS) return m;
			}
			// Plan-admin results are management noise, not work: the authoritative
			// board renders fresh every turn as a trailing system component, so the
			// output that produced it is redundant the moment the turn passes — and
			// replaying big board echoes blurs the line between plan management and
			// the work itself, which small models demonstrably conflate. Only the
			// answering turn keeps the confirmation; everything older collapses to a
			// labeled mention that says what it was. read_plan is exempt: the plan
			// document's content is NOT in the board rendering — it's real work content.
			if (BOARD_ADMIN_TOOLS.test(m.name) && pos !== 0) {
				return { ...m, output: `[plan admin: ${m.name} at seq ${m.seq} — the authoritative current board is in the Task board section below. This was plan management, not work output.]` };
			}
			if (pos !== undefined) return firstExposure(m, level);
			if (protectedRecovery.has(m.seq)) return capResult(m, Math.floor(level.recentCapChars * CURRENT_TURN_CAP_SCALE));
			const retention0 = m.envelope?.retentionClass;
			if (consumedEvidence.has((m as { callId?: string }).callId ?? "") && retention0 !== "critical") {
				const answer = answerOf(m);
				return { ...m, output: answer ? `[evidence consumed: ${answer} — this result closed its step; full output ${m.output.length} chars at seq ${m.seq}. Recover it with log_slice from ${m.seq} to ${m.seq} or recall_context.]` : pointerFor(m, m.seq) };
			}
			const len = m.output.length;
			if (len <= DIGEST_OVER_CHARS) return m;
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
		const compacted = compactHistory(digested);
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
		// Structured execution state, then the board — trailing system components in canonical order.
		// Trailing state, rebuilt every turn after the cached prefix: what is true now.
		const note = executionStateNote(state);
		if (note) messages.push({ kind: "system", text: note });
		if (memoryNote) messages.push({ kind: "system", text: memoryNote });
		if (facts) messages.push({ kind: "system", text: facts });
		if (workingNote) messages.push({ kind: "system", text: workingNote });
		const board = taskBoard(state, runId);
		if (board) messages.push({ kind: "system", text: board });
		// Last: the most recent thing the model reads is what is true now about its latest change.
		if (currentNote) messages.push({ kind: "system", text: currentNote });
		// Task scope closes the request with one explicit instruction for the next call.
		const next = scope ? nextStepLine(state, inputs, runId) : undefined;
		if (next) messages.push({ kind: "system", text: next });
		return messages;
	};

	let reductionLevel = 0;
	let messages = assembleAt(REDUCTION_LEVELS[0]!);
	let messageTokens = countMessagesTokens(messages);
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

/** The active task the scope is cut at, or undefined (no implementation task in progress — the
 *  investigation sketch and between-task moments keep the full projection). */
export function activeScopeTask(state: HarnessState, runId?: string): { id: string; since: number } | undefined {
	const ids = runId ? tasksOfRun(state.ledger, runId) : state.ledger.order;
	let best: { id: string; since: number } | undefined;
	for (const id of ids) {
		const t = state.ledger.tasks[id];
		if (!t || t.status !== "in_progress" || t.origin === "divergence" || /^inv\d/.test(id)) continue;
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
		.filter((t) => t && t.status === "done" && t.origin !== "divergence" && !/^inv\d/.test(t.id))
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
		changed.length ? `Files this run changed (current content is in Working files below, or read_file it): ${changed.join(", ")}` : "Files this run changed: none yet.",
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
	const summary: string[] = [];
	if (priorStep.length) {
		const edits = new Map<string, number>();
		let passed = 0;
		let failed = 0;
		for (const t of priorStep) {
			for (const c of (t[0] as Extract<Message, { kind: "assistant" }>).toolCalls) {
				const input = inputs.get(c.callId) ?? c.input;
				if (isWriteToolCall(c.name, input)) for (const p of pathsOfInput(input)) edits.set(normPath(p), (edits.get(normPath(p)) ?? 0) + 1);
				const cmd = asRecord(input)?.command;
				if (typeof cmd === "string" && isVerificationCommand(cmd)) {
					if (original.get(c.callId)?.ok) passed++;
					else failed++;
				}
			}
		}
		const doneSteps = task.steps.filter((st) => st.status === "done").map((st) => st.text.slice(0, 90));
		summary.push(`Steps already finished in this task: ${doneSteps.length ? doneSteps.map((t) => `"${t}"`).join("; ") : "none"}.`);
		summary.push(`Before the current step: ${priorStep.length} turns — edits: ${[...edits].map(([p, n]) => `${p} ×${n}`).join(", ") || "none"}; builds/tests: ${passed} passed, ${failed} failed (distinct errors are in Build memory).`);
	}
	const LEDGER_CAP = 12;
	const lines = inStep.map((turn) => {
		const a = turn[0] as Extract<Message, { kind: "assistant" }>;
		const calls = a.toolCalls.map((c) => `${c.name} ${targetOf(c.name, inputs.get(c.callId) ?? c.input)} → ${outcomeOf(c.callId)}`);
		const intent = intentLine(a.text);
		return `- seq ${a.seq}: ${intent ? `${intent} ` : ""}${calls.length ? calls.join("; ") : "(text only)"}`;
	});
	if (lines.length > LEDGER_CAP) summary.push(`(${lines.length - LEDGER_CAP} earlier turns in this step omitted — log_slice recovers them)`);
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
		return `Next step: fix the first error from ${cmd}${first ? `: ${first}` : ""}. Change only what it names, then run ${cmd} again.`;
	}
	if (openStep) return `Next step: ${openStep.text}`;
	return `Next step: this task's steps are done — ${lastRun?.ok ? "its build/test passed after your last change; mark it done" : `run ${cmd} to confirm it`}.`;
}
