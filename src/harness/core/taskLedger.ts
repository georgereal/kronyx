/**
 * Task ledger (vscode-free): what must be done, and the rules for changing it.
 * The model proposes changes through built-in tools; the harness decides.
 *
 * Rules enforced here:
 * - Tasks move pending → in_progress → done (blocked/pending as side paths).
 * - A task starts only once its dependencies are done.
 * - A task is done only when every step is done and its acceptance check passed.
 * - A step is done only when the tool calls it cites all finished ok.
 * - Completed tasks can't be removed; a done task can reopen only for acceptance regression.
 * - A task another task depends on can't be removed.
 */

import { ANALYSIS_SCHEMA } from "../planning/planRequest";
import { expandBraces, ownsMatch } from "../../agent/decompose";
import { READ_FILES } from "../tools/batchReads";
import { isSpecTestPath } from "../tools/specFiles";
import { isLikelyReconnaissanceCommand } from "../tools/shellReadOnly";
import { isVerificationCommand, verificationExitCanBeMasked } from "../tools/verification";
import { VERIFICATION_RULES } from "../tools/verificationRules";
import {
	expectArray,
	expectObject,
	expectOneOf,
	expectOptionalString,
	expectString,
	expectStringArray,
	parseAcceptance,
	parseCompletionCheck,
	parseStep,
	SchemaError,
	STEP_STATUSES,
	TASK_STATUSES,
	type Acceptance,
	type CompletionCheck,
	type EventBody,
	type Step,
	type StepStatus,
	type Task,
	type TaskStatus,
	type ToolSpec,
} from "./contracts";

/** How a harness move of a task is marked in its durable reason, so a replayed log admits the same transitions
 *  (planning/taskFocus.ts): set aside to go on with another task, and closed because its requirements are shown met. */
export const SET_ASIDE = "set aside:";
export const PROVEN = "proven:";
/** How the reason of a set-aside task starts when a broken build was the trouble. */
export const BUILD_FAILED_WAS = "The build failed:";
/** A task the harness adds only to run a command (the request's example, the bare call): it owns no requirement that a
 *  task writing code covers as well, and it waits for the tasks set aside. */
export const RUNS_ONLY = /^(?:example|noargs)(?:_\d+)?$/;

export interface Ledger {
	order: string[];
	tasks: Record<string, Task>;
	/** Task ids whose acceptance check has passed. */
	verified: string[];
	/** When true, the ledger reducer skips all transition/invariant checks —
	 *  the model owns the board entirely (full-continuous mode). Set by the
	 *  loop when HarnessBehavior.boardControl === "none". */
	relaxed?: boolean;
}

export const emptyLedger = (relaxed = false): Ledger => ({ order: [], tasks: {}, verified: [], ...(relaxed ? { relaxed: true } : {}) });

/** True when a finished call satisfies a step's predicted signal — the tool
 * name plus an optional repo-relative path glob. List/explore signals match on
 * name — their inputs (a directory or area) can't prove what the result
 * contained, so a fabricated signal path would just stall the step.
 */
/** Write-ish tools are interchangeable as step evidence — an edit is an edit. */
export const WRITE_ISH = new Set(["write_file", "edit_file", "undo_edit", "file_editor", "append_file", "insert_lines", "replace_lines", "apply_patch"]);

/** Read-shaped investigation tools are interchangeable as step evidence: the
 * planner picks a tool name, but the evidence is the investigating itself —
 * reading a file IS "locating" it whether the model used search_files or
 * read_file. The path constraint still governs when present: the file must be
 * the one the signal names, only the tool choice is free. */
export const READ_ISH = new Set(["read_file", "read_files", "search_files", "list_files", "explore_codebase", "recall_context", "log_slice"]);

/** External/semantic research is investigation too. A pathless read-shaped step ("Check the POI
 *  documentation on FormulaEvaluator") is satisfied by researching it — measured (qwen 2m-r2): three
 *  web_search calls never closed that step, the investigation sketch never greened, informed.replan
 *  never fired, and the whole run worked off a dead board. Path-qualified signals still demand the
 *  named file, so research can never stand in for reading a specific source. */
export const RESEARCH_ISH = new Set(["web_search", "fetch_url", "search_symbols", "get_symbol_context", "get_repair_context", "find_references", "go_to_definition", "hover"]);

/** A deferred call (`use_tool {name, input}`) is evidence under the tool it dispatches to. */
const dispatchedName = (call: { name: string; input?: unknown }): string => {
	if (call.name !== "use_tool") return call.name;
	const inner = (call.input as { name?: unknown } | undefined)?.name;
	return typeof inner === "string" ? inner : call.name;
};

export const signalHits = (signal: { tool: string; path?: string }, call: { name: string; input?: unknown }): boolean => {
	// Taking an edit back is no step's work.
	if (call.name === "undo_edit") return false;
	if (!signal.path && READ_ISH.has(signal.tool) && RESEARCH_ISH.has(dispatchedName(call))) return true;
	// A read_files batch satisfies read_file signals for any file it covered.
	// Write-ish signals hit any write-ish tool — whether the model uses write_file,
	// edit_file or file_editor on the step's file, the work is the same evidence.
	const names = call.name === READ_FILES ? [READ_FILES, "read_file"] : [call.name];
	const shellCommand = (call.input ?? {}) as { command?: unknown };
	const shellReconnaissance =
		(call.name === "run_command" || call.name === "start_process") &&
		typeof shellCommand.command === "string" &&
		isLikelyReconnaissanceCommand(shellCommand.command);
	const toolOk =
		names.includes(signal.tool) ||
		(WRITE_ISH.has(signal.tool) && WRITE_ISH.has(call.name)) ||
		(READ_ISH.has(signal.tool) && (READ_ISH.has(call.name) || shellReconnaissance));
	if (!toolOk) return false;
	if (signal.tool === "explore_codebase" || signal.tool === "list_files") return true;
	if (!signal.path) return true;
	// Shell steps signal on the command itself: the step "Run \`mvn clean compile\`"
	// carries signal.path "mvn clean compile" and hits when the command contains it.
	if (signal.tool === "run_command" && signal.path) {
		const cmd = (call.input ?? {}) as { command?: unknown };
		if (typeof cmd.command !== "string") return false;
		// A verification step is evidence only when the shell invocation is
		// failure-closed. `mvn compile; javap …` can end exit 0 through the later
		// inspection command while the compile failed — accepting it would green the
		// board on a broken workspace.
		if (isVerificationCommand(signal.path) && verificationExitCanBeMasked(cmd.command)) return false;
		if (cmd.command.includes(signal.path)) return true;
		// Ordered token subsequence: the step's "\`mvn test\`" must match the real
		// invocation "mvn clean test" / "cd x && mvn test 2>&1 | tail" — flag and
		// pipe variations are the same work. Tokens must appear in order.
		const tokens = signal.path.split(/\s+/).filter(Boolean);
		let at = 0;
		for (const tok of cmd.command.split(/\s+/)) {
			if (at < tokens.length && (tok === tokens[at] || tok.endsWith(`/${tokens[at]}`) || tok.startsWith(`${tokens[at]}:`))) at++;
		}
		return at === tokens.length;
	}
	const input = (call.input ?? {}) as { path?: unknown; files?: unknown; pattern?: unknown; file_glob?: unknown };
	const paths: string[] = [];
	if (typeof input.path === "string") paths.push(input.path);
	if (call.name === READ_FILES && Array.isArray(input.files)) {
		for (const f of input.files as { path?: unknown }[]) if (typeof f?.path === "string") paths.push(f.path);
	}
	if (typeof input.file_glob === "string") paths.push(input.file_glob);
	// Basename signals ("Config.java" — how plan steps usually name files) match
	// the file anywhere in the tree; partial paths match as a suffix. ownsMatch
	// alone would treat the bare name as a directory prefix and never hit.
	const sigPath = signal.path!;
	const pathHit = (p: string): boolean => {
		if (ownsMatch([sigPath], p)) return true;
		const norm = p.replace(/^\.\//, "").replace(/^\//, "");
		if (!sigPath.includes("/")) return norm.split("/").pop() === sigPath;
		return norm === sigPath || norm.endsWith(`/${sigPath}`);
	};
	if (paths.some(pathHit)) return true;
	// Filename-style signal globs (**/{a,b}) also hit when the file's literal
	// basename appears in the call's search pattern or file glob.
	const literals = expandBraces(signal.path).map((g) => g.split("/").pop() ?? "").filter((b) => b && !/[*?{}]/.test(b));
	// `pattern` is regex — the model often escapes dots (Cargo\.toml), so compare unescaped.
	const pattern = typeof input.pattern === "string" ? input.pattern.replace(/\\/g, "") : "";
	return literals.some((b) =>
		pattern.includes(b) ||
		(typeof input.file_glob === "string" && input.file_glob.includes(b)) ||
		// Reading or searching the named file through a read-only shell command is
		// the same investigation evidence as using read_file/search_files directly.
		(shellReconnaissance && typeof shellCommand.command === "string" && shellCommand.command.includes(b)),
	);
};

const baseName = (p: string): string => p.replace(/^\.\//, "").split("/").filter(Boolean).pop() ?? p;
const fileStem = (base: string): string => base.replace(/\.[^.]+$/, "").toLowerCase();
const GENERIC_STEMS = new Set(["index", "main", "app", "mod", "lib", "utils", "util", "types", "type", "config", "test", "tests"]);

/** File paths a mutating call acts on, across the small schema variations of the write tools. */
export const writeTargetPaths = (input: unknown): string[] => {
	const o = (input ?? {}) as { path?: unknown; file_path?: unknown; filePath?: unknown };
	return [o.path, o.file_path, o.filePath].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
};

/** True when the step text itself names the artifact this write touched. Exact
 * filename mentions are strong even for generic names; bare stems must be
 * distinctive enough that "index" or "utils" cannot launder an unrelated edit. */
const stepMentionsArtifact = (stepText: string, path: string): boolean => {
	const base = baseName(path).toLowerCase();
	const stem = fileStem(base);
	const text = stepText.toLowerCase();
	if (base.length >= 5 && text.includes(base)) return true;
	if (stem.length < 6 || GENERIC_STEMS.has(stem)) return false;
	return new RegExp(`(?<![a-z0-9])${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`).test(text);
};

const COMMAND_PROSE = new Set(["and", "then", "with", "without", "succeeds", "succeed", "passes", "pass", "fails", "exits", "confirm", "confirming", "report", "reporting", "ensure", "ensuring", "verify", "verification", "before", "after", "while", "should", "must", "so", "that", "to", "in", "for", "full"]);

/** Semantic command tokens: wrappers, flags, shell punctuation and English
 * tail-prose are not the work being verified. This is deliberately narrower
 * than shell equality — `npm run test` and `npm test` are the same evidence,
 * while different goals or executables remain different. */
const commandTokens = (raw: string): string[] => {
	const tokens = raw.replace(/[`'"]/g, "").split(/\s+/).filter(Boolean);
	const out: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		let token = tokens[i]!.replace(/^[({]+|[),.;:]+$/g, "");
		if (!token || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || /^2>&1$/.test(token)) continue;
		if (/^[&|;<>]+$/.test(token)) continue;
		if (out.length >= 2 && COMMAND_PROSE.has(token.toLowerCase())) break;
		if (token.startsWith("-")) continue;
		token = token.split("/").pop() ?? token;
		if (token === "mvnw") token = "mvn";
		if (token === "gradlew") token = "gradle";
		if ((token === "npx" || token === "bunx") && i + 1 < tokens.length) continue;
		if (token === "run" && out.at(-1) === "npm") continue;
		out.push(token);
	}
	return out;
};

const tokenSubsequence = (needles: readonly string[], haystack: readonly string[]): boolean => {
	let at = 0;
	for (const token of haystack) if (at < needles.length && token === needles[at]) at++;
	return at === needles.length;
};

/** Conservative hybrid evidence matching. Exact `signalHits` remains the
 * strict fast path; this adds only artifact-identity inferences a planner can
 * plausibly have meant: the same distinctive filename in the wrong directory,
 * a file explicitly named by the step text, or the same verification command
 * with wrapper/flag/prose variation. It deliberately does not close a step on
 * merely "some write happened" — unrelated filenames still miss. */
/** A step whose work is writing tests. The model chooses the file; the step only needs a test file written. */
export const isTestWritingStep = (stepText: string): boolean => /\b(?:add|update|write|create|extend)(?:\/update)?\s+(?:\w+\s+){0,2}tests?\b/i.test(stepText);

export const plausibleSignalHits = (signal: { tool: string; path?: string }, stepText: string, call: { name: string; input?: unknown }): boolean => {
	const input = (call.input ?? {}) as { path?: string; command?: string; files?: { path?: string }[]; file_glob?: string; pattern?: string };
	if (call.name === "undo_edit") return false;
	if (WRITE_ISH.has(signal.tool) && call.name === "file_editor" && (input.command === "view" || input.command === "symbols")) return false;
	if (WRITE_ISH.has(signal.tool) && isTestWritingStep(stepText)) {
		// Any test-file write serves a test-writing step, whichever file the model chose.
		// A source-file write never does — that is production work, not the test step.
		if (!writeTargetPaths(input).some(isSpecTestPath)) return false;
		if (WRITE_ISH.has(call.name)) return true;
	}
	if (!signal.path && READ_ISH.has(signal.tool) && RESEARCH_ISH.has(dispatchedName(call))) {
		// Research answers research/documentation/API steps — but a step about the project's own
		// tests or files is local reading that no web or symbol lookup can stand in for.
		return !/\b(?:tests?|test suite|spec)\b/i.test(stepText) || /\b(?:documentation|docs?|api|research|library)\b/i.test(stepText);
	}
	if (!signal.path && READ_ISH.has(signal.tool)) {
		// A broad investigation signal still has a subject. Reading a source file is
		// not evidence of reviewing its tests, nor is listing a directory a review.
		if (/\b(?:read|review|examine|inspect)\b/i.test(stepText) && call.name === "list_files") return false;
		const targets = [input.path, input.file_glob, ...(Array.isArray(input.files) ? input.files.map((f) => f?.path) : [])].filter((p): p is string => typeof p === "string");
		if (/\b(?:tests?|test suite)\b/i.test(stepText) && !targets.some(isSpecTestPath) && !/test/i.test(String(input.file_glob ?? "")) &&
			!/(?:\btests?\b|test_|Test\.)/i.test(String(input.pattern ?? input.command ?? ""))) return false;
		if (/\bdocumentation\b/i.test(stepText) && call.name === "fetch_url") return true;
		if (/\bdocumentation\b/i.test(stepText) && !targets.some((p) => /(?:\bdocs?\b|readme|\.md$)/i.test(p)) &&
			!/\b(?:javap|javadoc|documentation)\b/i.test(String(input.command ?? input.pattern ?? ""))) return false;
	}
	if (signalHits(signal, call)) return true;
	if (WRITE_ISH.has(signal.tool) && WRITE_ISH.has(call.name)) {
		const targets = writeTargetPaths(call.input);
		const signalBase = signal.path ? baseName(expandBraces(signal.path)[0] ?? signal.path) : "";
		const signalStem = signalBase ? fileStem(signalBase) : "";
		return targets.some((target) => {
			const targetBase = baseName(target);
			// A fully-qualified signal in a wrong/invented directory still names the
			// artifact when its filename is distinctive. Generic basenames need the
			// step text itself to corroborate the target.
			if (signalBase && targetBase === signalBase && signalStem.length >= 6 && !GENERIC_STEMS.has(signalStem)) return true;
			return stepMentionsArtifact(stepText, target);
		});
	}
	if ((signal.tool === "run_command" || signal.tool === "start_process") && (call.name === "run_command" || call.name === "start_process") && signal.path) {
		const command = (call.input ?? {}) as { command?: unknown };
		if (typeof command.command !== "string") return false;
		if (isVerificationCommand(signal.path) && verificationExitCanBeMasked(command.command)) return false;
		const expected = commandTokens(signal.path);
		if (expected.length < 2) return false;
		return tokenSubsequence(expected, commandTokens(command.command));
	}
	return false;
};

/** The verification segments of a (possibly compound) acceptance command —
 *  `mvn compile && mvn test` owes both; non-verification segments (grep guards)
 *  are excluded because the harness runs the literal command itself. */
export const acceptanceSegments = (acceptance: string): string[] =>
	acceptance.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter((s) => s && isVerificationCommand(s));

/** True when a model-run command exercises every verification segment of a task's
 *  acceptance command (same token-subsequence semantics as run_command step signals):
 *  `cd x && mvn compile 2>&1` serves `! grep -q … && mvn compile`; `mvn compile`
 *  never serves `mvn test`. Non-verification segments (the grep) are not required —
 *  the harness runs the full acceptance itself. */
export const commandServesAcceptance = (acceptance: string, command: string): boolean => {
	const segments = acceptanceSegments(acceptance);
	if (!segments.length) return false;
	const have = commandTokens(command);
	return segments.every((segment) => {
		const expected = commandTokens(segment);
		return expected.length >= 2 && tokenSubsequence(expected, have);
	});
};

/** Segment-level coverage across SEPARATE runs: `mvn compile` then `mvn test`
 *  proves `mvn compile && mvn test` even though no single command served it
 *  (measured csv-solar-r3: the compound acceptance was never served, t2 stayed
 *  open on fully-green evidence, and a repeat-pass pause stranded the run).
 *  Each segment must be exercised by some command in `commands`. */
export const acceptanceCovered = (acceptance: string, commands: readonly string[]): boolean => {
	const segments = acceptanceSegments(acceptance);
	return segments.length > 0 && segments.every((segment) => {
		const expected = commandTokens(segment);
		return expected.length >= 2 && commands.some((command) => tokenSubsequence(expected, commandTokens(command)));
	});
};

/** Ids of tasks owned by a run (task.runId === runId). */
export const tasksOfRun = (ledger: Ledger, runId: string): string[] => ledger.order.filter((id) => ledger.tasks[id]?.runId === runId);

/** Tasks still owed work: blocked is terminal — it records work that cannot run, it doesn't keep a run open. With runId, only that run's tasks count. */
/** The task the run is working on: the first in-progress task in board order, else the first pending one whose
 *  dependencies are settled. Divergence and stale tasks never are. The harness runs this task's checks after each
 *  edit and its next move names this task's requirement (adv-solar-v10-plan-r1: 15 checks of 9 tasks after every
 *  build, about 55s each round, and the next move quoted r1 while the work was on t9). */
export const activeTask = (ledger: Ledger, runId?: string): Task | undefined => {
	const ids = (runId === undefined ? ledger.order : tasksOfRun(ledger, runId)).filter((id) => ledger.tasks[id] && ledger.tasks[id]!.origin !== "divergence" && ledger.tasks[id]!.status !== "stale");
	const settled = (id: string) => ["done", "stale"].includes(ledger.tasks[id]?.status ?? "done") || !!ledger.tasks[id]?.parked;
	const ready = ids.filter((id) => !ledger.tasks[id]!.parked);
	// Tasks set aside come back when nothing else is left, the one set aside least often first.
	const parked = ids.filter((id) => ledger.tasks[id]!.parked && ledger.tasks[id]!.status === "pending").sort((a, b) => (ledger.tasks[a]!.parkedTimes ?? 0) - (ledger.tasks[b]!.parkedTimes ?? 0));
	const first = (of: string[]) => of.find((id) => ledger.tasks[id]!.status === "in_progress") ?? of.find((id) => ledger.tasks[id]!.status === "pending" && (ledger.tasks[id]!.dependsOn ?? []).every(settled));
	const t = parked.length ? first(ready.filter((id) => !RUNS_ONLY.test(id))) ?? parked[0] : first(ready);
	return t ? ledger.tasks[t] : undefined;
};

export const openTasks = (ledger: Ledger, runId?: string): string[] =>
	ledger.order.filter((id) => {
		const t = ledger.tasks[id];
		return (runId === undefined || t?.runId === runId) && t?.status !== "done" && t?.status !== "blocked" && t?.status !== "stale";
	});

/** Open work as the model reads it: each unfinished task by its title, with each unsettled step's full text.
 *  Refusals name work this way, never by ledger id, so the model can match the refusal to what it was asked to do. */
export const describeTasks = (ledger: Ledger, ids: readonly string[]): string[] =>
	ids.flatMap((id) => {
		const t = ledger.tasks[id];
		if (!t) return [];
		const steps = t.steps
			.filter((s) => s.status !== "done" && s.status !== "failed" && s.status !== "blocked")
			.map((s) => `    - ${s.text}`);
		return [[`- "${t.title}"`, ...steps].join("\n")];
	});

export const describeOpenWork = (ledger: Ledger, runId?: string): string[] =>
	describeTasks(ledger, openTasks(ledger, runId));

/** Task ids marked blocked — surfaced at finish so the report shows what was skipped and why. */
export const blockedTasks = (ledger: Ledger): string[] => ledger.order.filter((id) => ledger.tasks[id]?.status === "blocked");

/** Step ids still open across all tasks, as `taskId/stepId`. Blocked steps are terminal like blocked tasks. With runId, only that run's steps count. */
export const openSteps = (ledger: Ledger, runId?: string): string[] =>
	ledger.order
		.filter((id) => (runId === undefined || ledger.tasks[id]?.runId === runId) && ledger.tasks[id]?.status !== "stale" && ledger.tasks[id]?.status !== "done")
		.flatMap((id) => (ledger.tasks[id]?.steps ?? []).filter((s) => !stepSettled(s) && s.status !== "blocked").map((s) => `${id}/${s.id}`));

/** Plan ids per run are minted monotonically — p1, p2, … — so the newest plan
 * is always the max. Old events without planId belong to "no plan". */
export const nextPlanId = (ledger: Ledger): string => {
	let max = 0;
	for (const id of ledger.order) {
		const m = /^p(\d+)$/.exec(ledger.tasks[id]?.planId ?? "");
		if (m) max = Math.max(max, Number(m[1]));
	}
	return `p${max + 1}`;
};

/** The run's active plan: the newest planId among its tasks. Superseded plans
 * sit below it, marked stale; the invariant is one active plan per run. */
export const activePlanId = (ledger: Ledger, runId: string): string | undefined => {
	let best: string | undefined;
	let max = 0;
	for (const id of tasksOfRun(ledger, runId)) {
		const m = /^p(\d+)$/.exec(ledger.tasks[id]?.planId ?? "");
		if (m && Number(m[1]) > max) {
			max = Number(m[1]);
			best = `p${max}`;
		}
	}
	return best;
};

export type Check =
	| { ok: true }
	| { ok: false; code: "invalid"; message: string }
	| { ok: false; code: "needs_verification"; message: string };

/** Which tool-call ids have finished, and whether they succeeded. Supplied by the projection. */
export type ToolOutcomes = Readonly<Record<string, boolean>>;

const invalid = (message: string): Check => ({ ok: false, code: "invalid", message });

/** Board snapshot for "unknown" errors — a model that guessed an id can self-correct from the list. */
const boardDigest = (ledger: Ledger): string =>
	ledger.order.map((id) => {
		const t = ledger.tasks[id]!;
		const title = t.title.length > 48 ? `${t.title.slice(0, 48)}…` : t.title;
		const steps = t.steps.map((s) => `${s.id}:${s.status}`).join(",");
		return `${id} "${title}" [${t.status}] steps(${steps})`;
	}).join("; ") || "empty board";
const unknownTask = (ledger: Ledger, id: string): Check => invalid(`unknown task "${id}" — the board holds: ${boardDigest(ledger)}`);

const TASK_NEXT: Record<TaskStatus, readonly TaskStatus[]> = {
	pending: ["in_progress", "blocked", "stale"],
	in_progress: ["blocked", "pending", "done", "stale"],
	// A blocked task can be retired by a replacement board — its record stays as history.
	blocked: ["in_progress", "pending", "stale"],
	// Regression is real: writes after a passing acceptance check can silently
	// break it. The kernel reopens done tasks whose re-verification fails at finish
	// time — done means verified AND not since regressed, not merely verified once.
	done: ["in_progress"],
	// A stale task's plan was replaced — the record stays as history; terminal like done.
	stale: [],
};

const STEP_NEXT: Record<StepStatus, readonly StepStatus[]> = {
	pending: ["in_progress", "blocked", "failed"],
	in_progress: ["done", "blocked", "pending", "failed"],
	blocked: ["in_progress", "pending", "failed"],
	// A done step can be reopened only as failed (record stays; a replacement
	// step carries the work) or back to in_progress when a verification that
	// ran after it closed failed — the failure contradicts "done".
	done: ["failed", "in_progress"],
	failed: [],
};

/** A step that no longer needs work: done, or failed and replaced. */
export const stepSettled = (s: { status: StepStatus }): boolean => s.status === "done" || s.status === "failed";

export function checkCreate(ledger: Ledger, task: Pick<Task, "id" | "dependsOn" | "status" | "steps">): Check {
	if (ledger.tasks[task.id]) return invalid(`task ${task.id} already exists`);
	if (task.status !== "pending") return invalid(`new task ${task.id} must start as pending`);
	const missing = task.dependsOn.filter((dep) => !ledger.tasks[dep]);
	if (missing.length) return invalid(`task ${task.id} depends on unknown task(s): ${missing.join(", ")}`);
	const ids = new Set(task.steps.map((s) => s.id));
	if (ids.size !== task.steps.length) return invalid(`task ${task.id} has duplicate step ids`);
	if (task.steps.some((s) => s.status !== "pending" || s.callIds.length)) return invalid(`new steps of ${task.id} must start pending with no evidence`);
	return { ok: true };
}

export function checkTransition(ledger: Ledger, id: string, to: TaskStatus, reason?: string): Check {
	const task = ledger.tasks[id];
	if (!task) return unknownTask(ledger, id);
	if (task.status === to) return invalid(`task ${id} is already ${to}`);
	if (task.status === "stale") return invalid(`task ${id} is stale; superseded tasks are final`);
	// The harness closes a task whose requirements its own checks show met on the current code. That is the evidence the
	// steps and the acceptance command stand for; the durable reason admits it on replay, like `reconciled:` for a step.
	if (to === "done" && reason?.startsWith(PROVEN) && (task.status === "pending" || task.status === "in_progress")) return { ok: true };
	if (!TASK_NEXT[task.status].includes(to)) {
		// Weak models shortcut pending→done to close work they have not done. The
		// invariant is non-negotiable (done means verified), but a bare rejection
		// taught measured small models nothing — they retried the same call or
		// re-read the error with log_slice. The recovery path belongs in the message.
		if (to === "done") {
			return invalid(
				`task ${id} cannot move from ${task.status} to done — closing is evidence-driven, not declarative: the work first (writes/commands), each step closed citing the proving call ids, then a passing acceptance check closes the task. On a harness-managed board you rarely need task_update at all: the harness closes tasks automatically when verification passes — do the work instead of closing board entries.`,
			);
		}
		return invalid(`task ${id} cannot move from ${task.status} to ${to}`);
	}
	if (to === "in_progress" || to === "done") {
		// A stale dependency is superseded history — it will never produce more work, so it
		// cannot gate. Blocking on it is a deadlock (measured: inv2 retired mid-run while t1
		// still depended on it — t1 could never start).
		const pending = task.dependsOn.filter((dep) => {
			const status = ledger.tasks[dep]?.status;
			// Work set aside does not hold up what comes after it.
			return status !== "done" && status !== "stale" && !ledger.tasks[dep]?.parked;
		});
		if (pending.length) return invalid(`task ${id} waits for ${pending.join(", ")} to be done`);
	}
	if (to === "done") {
		const open = task.steps.filter((s) => !stepSettled(s)).map((s) => s.id);
		if (open.length) return invalid(`task ${id} has open steps: ${open.join(", ")} — close each step first with task_step_update (status done, citing the tool calls that prove it in callIds), then retry closing the task`);
		// Verification evidence is required only when the task carries a
		// machine-checkable acceptance criterion. acceptance:none defines none —
		// nothing exists to verify against, and the harness previously FABRICATED
		// a passing verifier.result ("no acceptance check") to satisfy this check,
		// laundering assertion through the durable evidence stream: phantom passes
		// counted as real verifications in traces, projections and the model-facing
		// board. Criterion-less work closes on the evidence of its steps (above) or
		// as a plainly-visible assertion — never as a laundered verification.
		if (task.acceptance.kind !== "none" && !ledger.verified.includes(id)) {
			return { ok: false, code: "needs_verification", message: `task ${id} needs a passing acceptance check before it can be done` };
		}
	}
	return { ok: true };
}

export function checkStepAdd(ledger: Ledger, taskId: string, step: Step): Check {
	const task = ledger.tasks[taskId];
	if (!task) return unknownTask(ledger, taskId);
	if (task.status === "done" || task.status === "stale") return invalid(`task ${taskId} is ${task.status}; its steps are final`);
	if (task.steps.some((s) => s.id === step.id)) return invalid(`step ${step.id} already exists in ${taskId}`);
	if (step.status !== "pending" || step.callIds.length) return invalid(`new step ${step.id} must start pending with no evidence`);
	return { ok: true };
}

export function checkStepUpdate(ledger: Ledger, taskId: string, stepId: string, to: StepStatus, callIds: readonly string[], outcomes: ToolOutcomes, reason?: string): Check {
	const task = ledger.tasks[taskId];
	if (!task) return unknownTask(ledger, taskId);
	if (task.status === "done" || task.status === "stale") return invalid(`task ${taskId} is ${task.status}; its steps are final`);
	const step = task.steps.find((s) => s.id === stepId);
	if (!step) return invalid(`unknown step "${stepId}" in ${taskId} — its steps are: ${task.steps.map((s) => `${s.id}:${s.status}`).join(", ") || "none"}`);
	if (step.status === to) return invalid(`step ${stepId} is already ${to}`);
	if (!STEP_NEXT[step.status].includes(to)) return invalid(`step ${stepId} cannot move from ${step.status} to ${to}`);
	// done → in_progress is legal only as a reopen the loop proved against the
	// event log and marked with the reopened reason — replay accepts exactly
	// that marker, so the durable event is what makes the transition valid.
	if (step.status === "done" && to === "in_progress" && !reason?.startsWith("reopened:"))
		return invalid(`step ${stepId} is done and no verification has failed since it closed — reopen is only for steps a later failing build/test contradicts`);
	if (to === "failed" && !reason?.trim()) return invalid(`step ${stepId} needs a reason before it can be failed`);
	if (to === "done") {
		// Once the task's acceptance has passed, remaining open steps are covered by it
		// and may close without their own callIds (the harness close-out path).
		// Signal-free steps carry no verification criterion of their own (their
		// closure is bookkeeping, and the cascade-close of signal-free predecessors
		// already rests on it) — the harness closeout may settle them bare, marked
		// with the closeout reason so the durable event admits the transition.
		// SIGNALED steps never close bare: the signal is the evidence criterion —
		// closing it without proof is the vacuous-green lie.
		if (callIds.length === 0 && !ledger.verified.includes(taskId)) {
			// A reconciled close is the model's own claim, accepted after the harness laid out its evidence in one
			// round (see applyStatusReply). The reason is durable, so the record says it was a claim, not a proof.
			const reconciled = reason?.startsWith("reconciled:") === true;
			const closeoutBare = reconciled || (reason?.startsWith("closeout:") === true && !step.signal);
			if (!closeoutBare) return invalid(`step ${stepId} needs the tool-call ids that prove it`);
		}
		const unknown = callIds.filter((c) => outcomes[c] === undefined);
		if (unknown.length) return invalid(`step ${stepId} cites unknown tool call(s): ${unknown.join(", ")}`);
		const failed = callIds.filter((c) => outcomes[c] !== true);
		if (failed.length) return invalid(`step ${stepId} cites tool call(s) that did not succeed: ${failed.join(", ")}`);
	}
	return { ok: true };
}

/** Models address tasks by title as often as by id — resolve a reference that
 * is a real id, an exact title, or a truncated title ("… and" endings the UI
 * shows) to the task id. Ambiguous or unknown refs pass through so the checks
 * report them with the board digest. */
export const resolveTaskId = (ledger: Ledger, ref: string): string => {
	if (ledger.tasks[ref]) return ref;
	const norm = ref.replace(/[…\s.]+$/u, "").trim();
	const hits = ledger.order.filter((id) => {
		const title = ledger.tasks[id]!.title;
		return title === ref || (norm.length > 3 && title.startsWith(norm));
	});
	return hits.length === 1 ? hits[0]! : ref;
};

/** A run may adopt a task it doesn't own only if the task still has work left. */
export function checkAdopt(ledger: Ledger, id: string): Check {
	const task = ledger.tasks[id];
	if (!task) return unknownTask(ledger, id);
	if (task.status === "done" || task.status === "blocked" || task.status === "stale") return invalid(`task ${id} is ${task.status} — nothing to adopt`);
	return { ok: true };
}

export function checkRemove(ledger: Ledger, id: string): Check {
	const task = ledger.tasks[id];
	if (!task) return unknownTask(ledger, id);
	if (task.status === "done" || task.status === "stale") return invalid(`task ${id} is ${task.status}; completed and superseded tasks are protected`);
	const dependents = ledger.order.filter((other) => ledger.tasks[other]?.dependsOn.includes(id));
	if (dependents.length) return invalid(`task ${id} is required by ${dependents.join(", ")}`);
	return { ok: true };
}

/** Pure reducer over ledger-affecting events. Throws if the event breaks a rule (the loop checks first). */
export function applyLedgerEvent(ledger: Ledger, body: EventBody & { runId?: string }, outcomes: ToolOutcomes = {}): Ledger {
	// Full-continuous (boardControl: "none"): the model owns the board entirely —
	// skip all transition/invariant checks. The loop sets ledger.relaxed when
	// HarnessBehavior.boardControl === "none".
	const relaxed = ledger.relaxed === true;
	switch (body.type) {
		case "task.created": {
			if (!relaxed) {
				const check = checkCreate(ledger, body.task);
				if (!check.ok) throw new LedgerError(check.message);
			}
			const task = body.runId && body.task.runId !== body.runId ? { ...body.task, runId: body.runId } : body.task;
			return { ...ledger, order: [...ledger.order, task.id], tasks: { ...ledger.tasks, [task.id]: task } };
		}
		case "task.adopted": {
			if (!relaxed) {
				const check = checkAdopt(ledger, body.id);
				if (!check.ok) throw new LedgerError(check.message);
			}
			const task = ledger.tasks[body.id]!;
			return { ...ledger, tasks: { ...ledger.tasks, [body.id]: { ...task, adoptedFrom: task.runId ?? task.adoptedFrom, runId: body.runId ?? task.runId } } };
		}
		case "task.updated": {
			if (!relaxed) {
				const check = checkTransition(ledger, body.id, body.to, body.reason);
				if (!check.ok) throw new LedgerError(check.message);
			}
			const { parked: _parked, ...prev } = ledger.tasks[body.id]!;
			const aside = body.to === "pending" && body.reason?.startsWith(SET_ASIDE) ? { parked: body.reason.slice(SET_ASIDE.length).trim(), parkedTimes: (prev.parkedTimes ?? 0) + 1 } : {};
			const proven = body.to === "done" && body.reason?.startsWith(PROVEN) ? { steps: prev.steps.map((s) => (stepSettled(s) ? s : { ...s, status: "done" as const, reason: body.reason })) } : {};
			const task = { ...prev, ...aside, ...proven, status: body.to, ...(body.reason ? { evidence: [...prev.evidence, body.reason] } : {}) };
			return { ...ledger, tasks: { ...ledger.tasks, [body.id]: task } };
		}
		case "task.removed": {
			if (!relaxed) {
				const check = checkRemove(ledger, body.id);
				if (!check.ok) throw new LedgerError(check.message);
			}
			const { [body.id]: _removed, ...tasks } = ledger.tasks;
			return { ...ledger, order: ledger.order.filter((id) => id !== body.id), tasks };
		}
		case "step.added": {
			if (!relaxed) {
				const check = checkStepAdd(ledger, body.taskId, body.step);
				if (!check.ok) throw new LedgerError(check.message);
			}
			const task = ledger.tasks[body.taskId]!;
			return { ...ledger, tasks: { ...ledger.tasks, [body.taskId]: { ...task, steps: [...task.steps, body.step] } } };
		}
		case "step.updated": {
			if (!relaxed) {
				const check = checkStepUpdate(ledger, body.taskId, body.stepId, body.to, body.callIds, outcomes, body.reason);
				if (!check.ok) throw new LedgerError(check.message);
			}
			const task = ledger.tasks[body.taskId]!;
			const steps = task.steps.map((s) => (s.id === body.stepId ? { ...s, status: body.to, callIds: body.to === "done" ? [...body.callIds] : s.callIds, ...(body.reason ? { reason: body.reason } : {}) } : s));
			return { ...ledger, tasks: { ...ledger.tasks, [body.taskId]: { ...task, steps } } };
		}
		case "verifier.result": {
			const task = ledger.tasks[body.taskId];
			if (!task) throw new LedgerError(`verifier result for unknown task ${body.taskId}`);
			const tasks = { ...ledger.tasks, [body.taskId]: { ...task, evidence: [...task.evidence, body.detail] } };
			const verified = body.ok
				? ledger.verified.includes(body.taskId)
					? ledger.verified
					: [...ledger.verified, body.taskId]
				: ledger.verified.filter((id) => id !== body.taskId);
			return { ...ledger, tasks, verified };
		}
		default:
			return ledger;
	}
}

export class LedgerError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LedgerError";
	}
}

export const TASK_TOOL_NAMES = {
	create: "task_create",
	replace: "task_replace",
	update: "task_update",
	remove: "task_remove",
	stepAdd: "task_step_add",
	stepUpdate: "task_step_update",
} as const;
export const TASK_TOOL_SET: ReadonlySet<string> = new Set(Object.values(TASK_TOOL_NAMES));

/** Acceptance commands must verify something real. Constant-output commands
 *  (echo ok, true) pass without testing anything — they are how a frustrated
 *  model games the verifier. Piping the build through grep is the inverse trap:
 *  quiet modes suppress the grepped output and grep's exit reflects matches, not
 *  the build — such checks can become impossible to pass even when the work is correct. */
const MAVEN_PHASES: ReadonlySet<string> = new Set([
	"clean", "validate", "initialize", "generate-sources", "process-sources", "generate-resources", "process-resources",
	"compile", "process-classes", "test-compile", "process-test-classes", "test", "package", "pre-integration-test",
	"integration-test", "post-integration-test", "verify", "install", "deploy", "site", "help", "dependency",
]);
const MAVEN_EXECUTABLE = /(^|\s)(\.\/)?mvnw?(?=\s|$)/;

/** Plain words in a Maven acceptance command that are neither flags, values, phases nor plugin goals
 *  (`mvn -q compile succeeds` → "succeeds"). Measured nemotron r27: the model's acceptance was prose
 *  with a command in front; Maven took "succeeds" as a lifecycle phase and the acceptance failed for a
 *  reason that had nothing to do with the code. */
export function mavenProseWords(command: string): string[] {
	const m = MAVEN_EXECUTABLE.exec(command);
	if (!m) return [];
	const tail = command.slice(m.index + m[0].length).split(/&&|\|\||;|\|/)[0] ?? "";
	const out: string[] = [];
	let afterBareFlag = false;
	for (const t of tail.trim().split(/\s+/).filter(Boolean)) {
		const isFlag = t.startsWith("-");
		const plainWord = /^[a-z][a-z-]*$/i.test(t);
		// A word right after a bare flag (`-pl module`) is that flag's value, not prose.
		if (!isFlag && plainWord && !afterBareFlag && !MAVEN_PHASES.has(t.toLowerCase())) out.push(t);
		afterBareFlag = isFlag && !t.includes("=");
	}
	return out;
}

/** Where a command stops being one and goes on as a sentence: `mvn test passes, XSSFWorkbook, …` was run as given and
 *  could never pass (excel-focus-r1). Quoted text is an argument, whatever it says. */
export function sentenceFrom(command: string): number {
	const bare = command.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (q) => "_".repeat(q.length));
	if (/^\s*[A-Z][a-z]+\s+[a-z]/.test(bare)) return 0;
	const at = /\s(?:pass|passes|passed|passing|succeeds?|succeeded|green|works|should|must|without)(?=[\s,.;:]|$)|(?<=[A-Za-z]),\s/.exec(bare);
	return at ? at.index : -1;
}

export function acceptanceProblem(command: string): string | undefined {
	let stripped = command.replace(/^\s*cd\s+\S+\s*&&\s*/, "").trim();
	// `bash -lc 'echo ok'` is the same constant-output lie with a shell wrapper;
	// inspect the payload rather than the wrapper executable.
	for (;;) {
		const wrapped = /^(?:\S+\/)?(?:bash|sh|zsh|fish)\s+-[a-zA-Z]*c\s+(?:'([^']*)'|"([^"]*)"|(.+))$/.exec(stripped);
		if (!wrapped) break;
		stripped = (wrapped[1] ?? wrapped[2] ?? wrapped[3] ?? "").trim();
	}
	const first = stripped.split("|")[0]?.trim().split(/\s/)[0] ?? "";
	if (new Set(["echo", "printf", "true", "exit"]).has(first)) {
		return `acceptance command never verifies anything — "${first}" produces constant output. Use the real build/test command (e.g. mvn test, npm test): its exit code IS the check, no grep or echo needed.`;
	}
	const sentence = sentenceFrom(stripped);
	if (sentence >= 0) return `acceptance command goes on as a sentence ("${stripped.slice(sentence).replace(/^[\s,]+/, "").slice(0, 80)}") — the shell would run its words as arguments. The command alone is the check: its exit code decides.`;
	const prose = mavenProseWords(stripped);
	if (prose.length) {
		return `acceptance command has words that are not Maven goals ("${prose.join('", "')}") — Maven would fail on them. The command alone is the check: its exit code decides.`;
	}
	const skipFlag = VERIFICATION_RULES.testSkippingFlags.find((flag) => new RegExp(`(^|\\s)${flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(=|\\s|$)`).test(stripped));
	if (skipFlag) {
		return `acceptance command carries ${skipFlag}, which excludes the tests — it can pass while proving nothing about behavior. Run the test-executing command instead (e.g. mvn test); the acceptance check must exercise the changed behavior.`;
	}
	// A separator after the build (`mvn test; echo $?; tail`) makes the last command's exit status the check:
	// the build can fail and the acceptance still pass (v6 solar: a red compile recorded as a passing verdict).
	// The harness takes the exit status of the whole command, so anything after `;` or `||` replaces the build's status.
	const trailing = stripped.split(/;|\|\|/).slice(1).some((part) => part.trim().length > 0);
	if (trailing || verificationExitCanBeMasked(stripped)) {
		return "acceptance command can mask failure — a `;`, `||`, `&` or trailing command after the build replaces its exit status, so a red build can pass. Make the acceptance command the build/test command alone: its exit code is the check.";
	}
	if (/\|\s*(grep|egrep|fgrep)\b/.test(stripped) && /\-q\b|quiet/.test(stripped)) {
		return `acceptance pipes a quiet-mode build through grep — quiet suppresses the output being grepped, so this can fail even when the work is correct. Run the build/test command directly; its exit code is enough.`;
	}
	return undefined;
}

/**
 * Repairs an acceptance command whose problem is mechanical, so the plan is not thrown away over it
 * (measured 2026-12-17: qwen's plan was refused twice over `… && mvn compile 2>&1 | grep -q 'BUILD
 * SUCCESS'` — the fourth lost plan in four runs). A build piped through grep becomes the build itself
 * (the last real build/test command in the chain, without pipes, quiet flags or redirects); test-skipping
 * flags are stripped. Constant-output commands are not repairable — that is gaming, and stays refused.
 */
export function repairAcceptanceCommand(command: string): string | undefined {
	if (!acceptanceProblem(command)) return command;
	const sentence = sentenceFrom(command);
	if (sentence >= 0) return sentence ? repairAcceptanceCommand(command.slice(0, sentence).replace(/\s(-q|--quiet)\b/g, "").trim()) : undefined;
	const segments = command.replace(/^\s*cd\s+\S+\s*&&\s*/, "").split(/&&|;/).map((s) => s.split("|")[0]!.trim()).filter(Boolean);
	const build = [...segments].reverse().find((s) => isVerificationCommand(s) && !/^!/.test(s));
	if (!build) return undefined;
	let fixed = build.replace(/\s+\d?>&\d|\s+2>\/dev\/null/g, "").replace(/\s(-q|--quiet)\b/g, "");
	for (const word of mavenProseWords(fixed)) fixed = fixed.replace(new RegExp(`\\s${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s|$)`), "");
	for (const flag of VERIFICATION_RULES.testSkippingFlags) fixed = fixed.replace(new RegExp(`\\s${flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(=\\S*)?(?=\\s|$)`, "g"), "");
	fixed = fixed.replace(/\s+/g, " ").trim();
	return fixed && !acceptanceProblem(fixed) ? fixed : undefined;
}

const ACCEPTANCE_SCHEMA = {
	type: "object",
	description:
		"How to tell the task is complete. Use kind command with the real build/test command (e.g. mvn test, npm test) — its exit code is the check. Never pipe through grep (quiet output plus grep semantics make impossible checks) and never use constant-output commands like echo ok — the harness rejects both.",
	properties: {
		kind: { type: "string", enum: ["command"] },
		command: { type: "string" },
	},
	required: ["kind", "command"],
};

const SIGNAL_SCHEMA = {
	type: "object",
	description: "The tool call predicted to prove this step: tool name, optional repo-relative path glob. The harness closes the step when a matching call finishes ok.",
	properties: { tool: { type: "string" }, path: { type: "string" } },
	required: ["tool"],
};

const CHECK_SCHEMA = {
	type: "object",
	description:
		"One way the harness can see the work is done. run: the harness runs command and checks its output contains every expect string (and exit is zero, or nonzero when exit says so) — use it for behavior (\"java -cp target/classes Main bad.csv\" expect [\"bad.csv\", \"line 3\"]). test: a test named name exists in file and passes. build: a build/test command passes — it proves the build, not a behavior.",
	properties: {
		kind: { type: "string", enum: ["run", "test", "build"] },
		command: { type: "string" },
		args: { type: "string", description: "For a run, instead of command: only the program's own arguments. The harness adds the command that starts the program." },
		expect: { type: "array", items: { type: "string" } },
		exit: { type: "string", enum: ["zero", "nonzero"] },
		exitCode: { type: "integer", minimum: 0, maximum: 255, description: "Only when an exact exit status is specified." },
		file: { type: "string" },
		name: { type: "string" },
	},
	required: ["kind"],
};

const TASK_ITEM_SCHEMA = {
	type: "object",
	properties: {
		id: { type: "string" },
		title: { type: "string" },
		acceptance: ACCEPTANCE_SCHEMA,
		covers: { type: "array", items: { type: "string" }, description: "The request's requirement ids this task delivers (r1, r2…, as listed under Requirements in Current state)." },
		checks: { type: "array", items: CHECK_SCHEMA, description: "How the covered requirements are shown met. Every behavior requirement needs a run or test check; a build check alone does not show a behavior." },
		dependsOn: { type: "array", items: { type: "string" }, description: "Only the tasks whose code this one calls or whose data it reads." },
		needs: { type: "string", description: "What it uses from the tasks in dependsOn: the method or the data." },
		steps: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" }, signal: SIGNAL_SCHEMA }, required: ["id", "text"] } },
	},
	required: ["id", "title", "acceptance", "steps"],
} as const;

/** In a plan the checks say when a task is complete, so an acceptance command is optional. */
const PLAN_ITEM_SCHEMA = { ...TASK_ITEM_SCHEMA, required: ["id", "title", "steps"] } as const;

/** task_replace as the first call: the analysis is required and comes first, so it is written before the tasks; a task
 *  has no acceptance command (its checks say when it is complete); and with `args`, a run check has no command to write,
 *  which is what most of the recorded plans' output was. */
export function firstPlanTool(spec: ToolSpec, args: boolean): ToolSpec {
	const { acceptance: _acceptance, ...item } = PLAN_ITEM_SCHEMA.properties;
	const { command, args: programArgs, ...check } = CHECK_SCHEMA.properties;
	const how = args ? "args: the program's own arguments; the harness adds the command that starts it" : "command: starts the program on an input";
	return {
		...spec,
		description: "Send the whole plan: the analysis, then the tasks.",
		inputSchema: {
			type: "object",
			properties: {
				analysis: ANALYSIS_SCHEMA,
				tasks: { type: "array", items: { ...PLAN_ITEM_SCHEMA, properties: { ...item, checks: { ...item.checks, items: {
					...CHECK_SCHEMA,
					description: `One way to see the work is done. run: the program's output must hold every expect string (${how}; exit says zero or nonzero). test: the test called name in file passes. build: command passes, which shows the build and not a behavior.`,
					properties: { ...(args ? { kind: check.kind, args: programArgs, command: { type: "string", description: "For a build check." } } : { kind: check.kind, command }), expect: check.expect, exit: check.exit, file: check.file, name: check.name },
				} } } } },
			},
			required: ["analysis", "tasks"],
		},
	};
}

export const TASK_TOOLS: readonly ToolSpec[] = [
	{
		name: TASK_TOOL_NAMES.create,
		description: "Add a task with ordered steps. Each step is something you will do and then prove with a tool-call id.",
		inputSchema: { type: "object", properties: TASK_ITEM_SCHEMA.properties, required: [...TASK_ITEM_SCHEMA.required] },
	},
	{
		name: TASK_TOOL_NAMES.replace,
		description: "Replace the whole plan in one call: this run's unfinished tasks are marked stale (kept on the board as history) and the given tasks become the new active plan. Use when the board no longer matches the real work — preferred over removing and recreating tasks one by one. Completed tasks are untouched.",
		inputSchema: {
			type: "object",
			properties: { analysis: ANALYSIS_SCHEMA, tasks: { type: "array", items: PLAN_ITEM_SCHEMA } },
			required: ["tasks"],
		},
	},
	{
		name: TASK_TOOL_NAMES.stepAdd,
		description: "Add a step to an open task. When the plan changes mid-run, keep the board honest — add the new steps and retire stale ones instead of working around them.",
		inputSchema: {
			type: "object",
			properties: { taskId: { type: "string", description: "The board id of the parent task (t1, t2…) — from task.created events, not the title" }, id: { type: "string" }, text: { type: "string" }, signal: SIGNAL_SCHEMA },
			required: ["taskId", "id", "text"],
		},
	},
	{
		name: TASK_TOOL_NAMES.stepUpdate,
		description: "Move a step to a new status. Mark a step done once successful tool calls prove its work — the harness attaches those calls itself; never supply or hunt for call ids. If a step you marked done turns out wrong — or the plan changed and the step is obsolete — set it failed with a reason and a replacement step; the record stays and the replacement carries the work.",
		inputSchema: {
			type: "object",
			properties: {
				taskId: { type: "string", description: "The board id (t1, t2…) from task.created events — not the title" },
				stepId: { type: "string", description: "The step id inside that task (s1, s2…)" },
				status: { type: "string", enum: [...STEP_STATUSES] },
				reason: { type: "string", description: "Required when status is failed: what was wrong with the step." },
				replacement: {
					type: "object",
					description: "With status failed: a new step that carries the work instead.",
					properties: { id: { type: "string" }, text: { type: "string" } },
					required: ["id", "text"],
				},
			},
			required: ["taskId", "stepId", "status"],
		},
	},
	{
		name: TASK_TOOL_NAMES.update,
		description: "Move a task to a new status. Use done only after every step is done; the harness then runs the acceptance check.",
		inputSchema: {
			type: "object",
			properties: { id: { type: "string", description: "The board id (t1, t2…) — not the title" }, status: { type: "string", enum: [...TASK_STATUSES] }, reason: { type: "string" } },
			required: ["id", "status"],
		},
	},
	{
		name: TASK_TOOL_NAMES.remove,
		description: "Remove a task that is no longer needed — including one that is stale because the plan changed mid-run. Rewrite the board to match the new plan (remove stale tasks, task_create the new phases); open steps that no longer match real work count as drift. Completed tasks cannot be removed.",
		inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
	},
];


/** Ids must be single tokens: the ref-index resolves ids by matching them in
 * text and in {braces} — a whitespace-bearing id can never resolve, so it
 * breaks the map's core use. Any other shape (hierarchical, lettered) is
 * legal by design — the index owns resolution, not the shape. */
const expectIdToken = (value: unknown, path: string): string => {
	const id = expectString(value, path);
	if (/\s/.test(id)) throw new SchemaError(`${path}: ids must be single tokens without whitespace (got "${id}") — use a compact id like t5 or s3; any shape otherwise is fine, the board resolves it`);
	return id;
};

export interface TaskCreateInput {
	id: string;
	title: string;
	acceptance: Acceptance;
	dependsOn: string[];
	/** What it uses from the tasks it depends on. */
	needs?: string;
	steps: Step[];
	covers?: string[];
	checks?: CompletionCheck[];
}

const SHELL_ALIASES = new Set(["command", "shell", "bash", "cmd", "sh", "terminal"]);
/** A model-supplied step signal is an optional hint the harness can re-infer from the step text, so a
 *  malformed one is dropped rather than failing the whole plan (measured 2026-12-17: qwen's 3-task plan
 *  was rejected twice over one `{"tool":"command","path":""}`, the third lost plan in three runs). Common
 *  shell aliases map to run_command; an empty tool or path drops the signal. Durable events stay strict. */
function withLenientSignal(raw: unknown): { signal?: { tool: string; path?: string } } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const o = { ...(raw as { tool?: unknown; path?: unknown; command?: unknown }) };
	// {"tool":"run_command","command":"mvn compile"} — the command key is the signal's path.
	if (o.path === undefined && typeof o.command === "string") o.path = o.command;
	if (typeof o.tool !== "string" || !o.tool.trim()) return {};
	if (o.path !== undefined && (typeof o.path !== "string" || !o.path.trim())) return {};
	const tool = SHELL_ALIASES.has(o.tool.trim().toLowerCase()) ? "run_command" : o.tool.trim();
	return { signal: { tool, ...(typeof o.path === "string" ? { path: o.path.trim() } : {}) } };
}

export function parseTaskCreateInput(value: unknown): TaskCreateInput {
	const o = expectObject(value, "input");
	const steps = expectArray(o.steps, "input.steps");
	return {
		id: expectIdToken(o.id, "input.id"),
		title: expectString(o.title, "input.title"),
		acceptance: parseAcceptance(o.acceptance, "input.acceptance"),
		dependsOn: o.dependsOn === undefined ? [] : expectArray(o.dependsOn, "input.dependsOn").map((d, i) => expectString(d, `input.dependsOn[${i}]`)),
		...(typeof o.needs === "string" && o.needs.trim() ? { needs: o.needs.replace(/\s+/g, " ").trim() } : {}),
		...(o.covers === undefined ? {} : { covers: (typeof o.covers === "string" ? [o.covers] : expectArray(o.covers, "input.covers")).map((c, i) => expectString(c, `input.covers[${i}]`).trim()) }),
		...(o.checks === undefined ? {} : { checks: expectArray(o.checks, "input.checks").map((c, i) => parseCompletionCheck(c, `input.checks[${i}]`)) }),
		steps: steps.map((s, i) => {
			const step = expectObject(s, `input.steps[${i}]`);
			return parseStep(
				{ id: expectIdToken(step.id, `input.steps[${i}].id`), text: step.text, status: "pending", callIds: [], ...withLenientSignal(step.signal) },
				`input.steps[${i}]`,
			);
		}),
	};
}

export function parseTaskStepAddInput(value: unknown): { taskId: string; step: Step } {
	const o = expectObject(value, "input");
	// Models reliably produce the step's sN but guess the task field's name —
	// accept the common aliases so a field-name slip isn't a failed call. Here
	// `id` is the step's own id, so it can't alias the task.
	const taskId = o.taskId ?? o.task ?? o.task_id;
	if (taskId === undefined) throw new SchemaError(`input.taskId: missing — pass the task's board id as taskId (e.g. { taskId: "t1", ... }); task_update's "id" is the same id`);
	return {
		taskId: expectString(taskId, "input.taskId"),
		step: parseStep({ id: expectIdToken(o.id, "input.id"), text: o.text, status: "pending", callIds: [], ...withLenientSignal(o.signal) }, "input"),
	};
}

export function parseTaskStepUpdateInput(value: unknown): { taskId: string; stepId: string; status: StepStatus; callIds: string[]; reason?: string; replacement?: { id: string; text: string } } {
	const o = expectObject(value, "input");
	const r = o.replacement === undefined ? undefined : expectObject(o.replacement, "input.replacement");
	// `id` is ambiguous: models copy it from task_update, where it names the task.
	// It means the task when a step field is explicit, the step when a task field
	// is explicit — a bare `id` with neither is a schema slip worth teaching.
	const explicitTask = o.taskId ?? o.task ?? o.task_id;
	const explicitStep = o.stepId ?? o.step ?? o.step_id;
	const rawTask = explicitTask ?? (explicitStep !== undefined ? o.id : undefined);
	const rawStep = explicitStep ?? (explicitTask !== undefined ? o.id : undefined);
	if (rawTask === undefined) throw new SchemaError(`input.taskId: missing — pass the task's board id as taskId (e.g. { taskId: "t1", stepId: "s1", status: "done" }); task_update's "id" is the same id`);
	if (rawStep === undefined) throw new SchemaError(`input.stepId: missing — pass the step id as stepId (e.g. { taskId: "t1", stepId: "s1", status: "done" })`);
	return {
		taskId: expectString(rawTask, "input.taskId"),
		stepId: expectString(rawStep, "input.stepId"),
		status: expectOneOf(o.status, STEP_STATUSES, "input.status"),
		callIds: o.callIds === undefined ? [] : expectStringArray(o.callIds, "input.callIds"),
		...(o.reason === undefined ? {} : { reason: expectString(o.reason, "input.reason") }),
		...(r ? { replacement: { id: expectString(r.id, "input.replacement.id"), text: expectString(r.text, "input.replacement.text") } } : {}),
	};
}


/** A plan's task that says what it covers needs no acceptance command (its checks are the criterion) and no written
 *  steps (its title is the step). One that covers nothing still has to say how it is shown complete. */
function plannedTask(t: unknown): unknown {
	const o = t as { acceptance?: unknown; covers?: unknown; steps?: unknown; title?: unknown } | undefined;
	if (!o || typeof o !== "object" || !(Array.isArray(o.covers) ? o.covers.length : o.covers)) return t;
	return { ...o, ...(o.acceptance === undefined ? { acceptance: { kind: "none" } } : {}), ...(o.steps === undefined && typeof o.title === "string" ? { steps: [{ id: "s1", text: o.title }] } : {}) };
}

export function parseTaskReplaceInput(value: unknown): { tasks: TaskCreateInput[] } {
	const o = expectObject(value, "input");
	// A task list sent as JSON text is read by the shared coercion (contracts/parse.ts).
	const tasks = expectArray(o.tasks, "input.tasks");
	if (tasks.length === 0)
		throw new SchemaError(
			"input.tasks: expected a non-empty array of tasks — each task needs id (a fresh one like t5, not an existing board id), title, acceptance {kind: \"command\", command}, and steps [{id, text}].",
		);
	return { tasks: tasks.map((t, i) => { try { return parseTaskCreateInput(plannedTask(t)); } catch (e) { throw new SchemaError(`input.tasks[${i}]: ${e instanceof Error ? e.message : String(e)}`); } }) };
}

export interface TaskUpdateInput {
	id: string;
	status: TaskStatus;
	reason?: string;
}

export function parseTaskUpdateInput(value: unknown): TaskUpdateInput {
	const o = expectObject(value, "input");
	const reason = expectOptionalString(o.reason, "input.reason");
	return {
		id: expectString(o.id ?? o.taskId ?? o.task, "input.id"),
		status: expectOneOf(o.status, TASK_STATUSES, "input.status"),
		...(reason === undefined ? {} : { reason }),
	};
}

export function parseTaskRemoveInput(value: unknown): { id: string } {
	const o = expectObject(value, "input");
	return { id: expectString(o.id ?? o.taskId ?? o.task, "input.id") };
}
