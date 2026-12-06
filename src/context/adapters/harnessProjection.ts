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

import { canonicalJson, hashText , shellWriteTargets } from "../../harness/core/canonical";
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
	return `Task board:\n${lines.join("\n")}${footer}`;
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

function pathsOfInput(input: unknown): string[] {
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

/** The freshest full copy of every file the run has produced — from a full
 *  read, a write_file's content, or an edit result carrying the updated text.
 *  Any later successful write to the path whose result carries no new full
 *  copy (contentless edits, appends, shell writes) invalidates the entry. */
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
	for (const m of state.messages) {
		if (m.kind !== "tool" || !m.ok) continue;
		const input = inputs.get(m.callId);
		const o = asRecord(input);
		const paths = pathsOfInput(input).map(normPath);
		if ((m.name === "run_command" || m.name === "start_process") && typeof o?.command === "string") {
			for (const t of shellWriteTargets(o.command as string)) {
				invalidate(normPath(t), m.seq);
				written.set(normPath(t), m.seq);
			}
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
			if (block) known.set(p, { lines: block, touched: m.seq });
			else known.delete(p);
		}
	}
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
		.filter(([, e]) => e.lines.length > 0)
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
	return out;
}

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
		return (writesByPath.get(p) ?? []).some((w) => w.seq > m.seq && (w.line === undefined || mine.end >= w.line));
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
		const rows = [...latestVerdicts.entries()].slice(-4).map(([command, v]) => `${v.ok ? "passed" : "FAILED"} — \`${command}\` (seq ${v.seq})`);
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
	if (answer) return `[tool result compressed: ${answer} — full output ${m.output.length} chars at seq ${seq}${what ? ` (${what})` : ""}. ${recovery}`;
	return `[tool result elided: ${m.name} returned ${m.output.length} chars at seq ${seq}${what ? ` (${what})` : ""}. ${recovery}`;
};

const supersededPointerFor = (m: Extract<Message, { kind: "tool" }>, seq: number): string =>
	`[superseded tool result: ${m.name} at seq ${seq} — a newer read/write of the same target exists; the current workspace is authoritative.]`;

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
	return messages.map((m, i) => {
		if (i >= boundary || m.kind !== "assistant") return m;
		return { ...m, text: compactText(m.text, m.seq), toolCalls: compactCalls(m.toolCalls, m.seq) };
	});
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

export function buildHarnessContextProjection(state: HarnessState, tools: readonly ToolSpec[], system: string, runId?: string, budget: ProjectionBudget = DEFAULT_PROJECTION_BUDGET, workingFilesBudget?: WorkingFilesBudget): ProjectedContext {
	const fixedTokens = countTokens(system) + countJsonTokens(tools);
	const messageBudget = Math.max(0, budget.inputTokens - fixedTokens);
	const purpose = inferHarnessPurpose(state);
	const emphasized = new Set(PURPOSE_EMPHASIS[purpose] ?? []);
	const superseded = supersededResultSeqs(state);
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
		const digested = state.messages.map((m) => {
			if (m.kind !== "tool") return m;
			// Pinned paths: the Working-files section carries the current content,
			// so every result that produced or re-read it (full or range, any age,
			// most recent included) is redundant — a pointer, not a replay.
			if (pinnedPaths.size && m.ok) {
				const pin = pathsOfInput(inputs.get(m.callId)).map(normPath).find((p) => pinnedPaths.has(p));
				if (pin && (READ_TOOLS.test(m.name) || (m.name === "file_editor" && !isWriteToolCall(m.name, inputs.get(m.callId))) || m.output.includes("Current content of ")))
					return { ...m, output: `[content of ${pin} is current in Working files below]` };
			}
			// A resolved or diagnostically stale failure collapses the moment the
			// verdict lands — even inside the recent window, its error log is dead.
			const resolution = resolutions.get(m.seq);
			if (resolution) return { ...m, output: resolution };
			if (superseded.has(m.seq)) return { ...m, output: supersededPointerFor(m, m.seq) };
			const pos = currentTurn.has(m.seq) ? 0 : undefined;
			if (pos === undefined && READ_TOOLS.test(m.name) && m.ok && !superseded.has(m.seq)) {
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
			if (pos !== undefined) return capResult(m, Math.floor(level.recentCapChars * CURRENT_TURN_CAP_SCALE));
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
			const keepErrorDigest = m.envelope?.retentionClass === "critical" && !m.ok && !RECOVERY_TOOLS.test(m.name);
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
		});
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
		// Structured execution state, then the board — trailing system components in canonical order.
		const note = executionStateNote(state);
		if (note) messages.push({ kind: "system", text: note });
		if (workingNote) messages.push({ kind: "system", text: workingNote });
		const board = taskBoard(state, runId);
		if (board) messages.push({ kind: "system", text: board });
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
