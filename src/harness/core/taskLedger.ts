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

import { expandBraces, ownsMatch } from "../../agent/decompose";
import { READ_FILES } from "../tools/batchReads";
import { isLikelyReconnaissanceCommand } from "../tools/shellReadOnly";
import { isVerificationCommand, verificationExitCanBeMasked } from "../tools/verification";
import { VERIFICATION_RULES } from "../tools/verificationRules";
import {
	expectObject,
	expectOneOf,
	expectOptionalString,
	expectString,
	expectStringArray,
	parseAcceptance,
	parseStep,
	SchemaError,
	STEP_STATUSES,
	TASK_STATUSES,
	type Acceptance,
	type EventBody,
	type Step,
	type StepStatus,
	type Task,
	type TaskStatus,
	type ToolSpec,
} from "./contracts";

export interface Ledger {
	order: string[];
	tasks: Record<string, Task>;
	/** Task ids whose acceptance check has passed. */
	verified: string[];
}

export const emptyLedger = (): Ledger => ({ order: [], tasks: {}, verified: [] });

/** True when a finished call satisfies a step's predicted signal — the tool
 * name plus an optional repo-relative path glob. List/explore signals match on
 * name — their inputs (a directory or area) can't prove what the result
 * contained, so a fabricated signal path would just stall the step.
 */
/** Write-ish tools are interchangeable as step evidence — an edit is an edit. */
export const WRITE_ISH = new Set(["write_file", "edit_file", "file_editor", "append_file", "insert_lines", "apply_patch"]);

/** Read-shaped investigation tools are interchangeable as step evidence: the
 * planner picks a tool name, but the evidence is the investigating itself —
 * reading a file IS "locating" it whether the model used search_files or
 * read_file. The path constraint still governs when present: the file must be
 * the one the signal names, only the tool choice is free. */
export const READ_ISH = new Set(["read_file", "read_files", "search_files", "list_files", "explore_codebase", "recall_context", "log_slice"]);

export const signalHits = (signal: { tool: string; path?: string }, call: { name: string; input?: unknown }): boolean => {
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
const writeTargetPaths = (input: unknown): string[] => {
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
export const plausibleSignalHits = (signal: { tool: string; path?: string }, stepText: string, call: { name: string; input?: unknown }): boolean => {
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

/** Ids of tasks owned by a run (task.runId === runId). */
export const tasksOfRun = (ledger: Ledger, runId: string): string[] => ledger.order.filter((id) => ledger.tasks[id]?.runId === runId);

/** Tasks still owed work: blocked is terminal — it records work that cannot run, it doesn't keep a run open. With runId, only that run's tasks count. */
export const openTasks = (ledger: Ledger, runId?: string): string[] =>
	ledger.order.filter((id) => {
		const t = ledger.tasks[id];
		return (runId === undefined || t?.runId === runId) && t?.status !== "done" && t?.status !== "blocked" && t?.status !== "stale";
	});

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

export function checkTransition(ledger: Ledger, id: string, to: TaskStatus): Check {
	const task = ledger.tasks[id];
	if (!task) return unknownTask(ledger, id);
	if (task.status === to) return invalid(`task ${id} is already ${to}`);
	if (task.status === "stale") return invalid(`task ${id} is stale; superseded tasks are final`);
	if (!TASK_NEXT[task.status].includes(to)) return invalid(`task ${id} cannot move from ${task.status} to ${to}`);
	if (to === "in_progress" || to === "done") {
		const pending = task.dependsOn.filter((dep) => ledger.tasks[dep]?.status !== "done");
		if (pending.length) return invalid(`task ${id} waits for ${pending.join(", ")} to be done`);
	}
	if (to === "done") {
		const open = task.steps.filter((s) => !stepSettled(s)).map((s) => s.id);
		if (open.length) return invalid(`task ${id} has open steps: ${open.join(", ")} — close each step first with task_step_update (status done, citing the tool calls that prove it in callIds), then retry closing the task`);
		if (!ledger.verified.includes(id)) {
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
		if (callIds.length === 0 && !ledger.verified.includes(taskId)) return invalid(`step ${stepId} needs the tool-call ids that prove it`);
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
	switch (body.type) {
		case "task.created": {
			const check = checkCreate(ledger, body.task);
			if (!check.ok) throw new LedgerError(check.message);
			const task = body.runId && body.task.runId !== body.runId ? { ...body.task, runId: body.runId } : body.task;
			return { ...ledger, order: [...ledger.order, task.id], tasks: { ...ledger.tasks, [task.id]: task } };
		}
		case "task.adopted": {
			const check = checkAdopt(ledger, body.id);
			if (!check.ok) throw new LedgerError(check.message);
			const task = ledger.tasks[body.id]!;
			return { ...ledger, tasks: { ...ledger.tasks, [body.id]: { ...task, adoptedFrom: task.runId ?? task.adoptedFrom, runId: body.runId ?? task.runId } } };
		}
		case "task.updated": {
			const check = checkTransition(ledger, body.id, body.to);
			if (!check.ok) throw new LedgerError(check.message);
			const prev = ledger.tasks[body.id]!;
			const task = { ...prev, status: body.to, ...(body.reason ? { evidence: [...prev.evidence, body.reason] } : {}) };
			return { ...ledger, tasks: { ...ledger.tasks, [body.id]: task } };
		}
		case "task.removed": {
			const check = checkRemove(ledger, body.id);
			if (!check.ok) throw new LedgerError(check.message);
			const { [body.id]: _removed, ...tasks } = ledger.tasks;
			return { ...ledger, order: ledger.order.filter((id) => id !== body.id), tasks };
		}
		case "step.added": {
			const check = checkStepAdd(ledger, body.taskId, body.step);
			if (!check.ok) throw new LedgerError(check.message);
			const task = ledger.tasks[body.taskId]!;
			return { ...ledger, tasks: { ...ledger.tasks, [body.taskId]: { ...task, steps: [...task.steps, body.step] } } };
		}
		case "step.updated": {
			const check = checkStepUpdate(ledger, body.taskId, body.stepId, body.to, body.callIds, outcomes, body.reason);
			if (!check.ok) throw new LedgerError(check.message);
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
	const skipFlag = VERIFICATION_RULES.testSkippingFlags.find((flag) => new RegExp(`(^|\\s)${flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(=|\\s|$)`).test(stripped));
	if (skipFlag) {
		return `acceptance command carries ${skipFlag}, which excludes the tests — it can pass while proving nothing about behavior. Run the test-executing command instead (e.g. mvn test); the acceptance check must exercise the changed behavior.`;
	}
	if (/\|\s*(grep|egrep|fgrep)\b/.test(stripped) && /\-q\b|quiet/.test(stripped)) {
		return `acceptance pipes a quiet-mode build through grep — quiet suppresses the output being grepped, so this can fail even when the work is correct. Run the build/test command directly; its exit code is enough.`;
	}
	return undefined;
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

const TASK_ITEM_SCHEMA = {
	type: "object",
	properties: {
		id: { type: "string" },
		title: { type: "string" },
		acceptance: ACCEPTANCE_SCHEMA,
		dependsOn: { type: "array", items: { type: "string" } },
		steps: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" }, signal: SIGNAL_SCHEMA }, required: ["id", "text"] } },
	},
	required: ["id", "title", "acceptance", "steps"],
} as const;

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
			properties: { tasks: { type: "array", items: TASK_ITEM_SCHEMA } },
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
	steps: Step[];
}

export function parseTaskCreateInput(value: unknown): TaskCreateInput {
	const o = expectObject(value, "input");
	const steps = expectArray(o.steps, "input.steps");
	return {
		id: expectIdToken(o.id, "input.id"),
		title: expectString(o.title, "input.title"),
		acceptance: parseAcceptance(o.acceptance, "input.acceptance"),
		dependsOn: o.dependsOn === undefined ? [] : expectArray(o.dependsOn, "input.dependsOn").map((d, i) => expectString(d, `input.dependsOn[${i}]`)),
		steps: steps.map((s, i) => {
			const step = expectObject(s, `input.steps[${i}]`);
			return parseStep(
				{ id: expectIdToken(step.id, `input.steps[${i}].id`), text: step.text, status: "pending", callIds: [], ...(step.signal === undefined ? {} : { signal: step.signal }) },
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
		step: parseStep({ id: expectIdToken(o.id, "input.id"), text: o.text, status: "pending", callIds: [], ...(o.signal === undefined ? {} : { signal: o.signal }) }, "input"),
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

/** Models sometimes serialize an array field as a JSON string — unwrap it. */
const expectArray = (value: unknown, path: string): unknown[] => {
	let v = value;
	if (typeof v === "string") {
		try {
			v = JSON.parse(v);
		} catch {
			throw new SchemaError(`${path}: expected an array, got a string that is not JSON`);
		}
	}
	if (!Array.isArray(v)) throw new SchemaError(`${path}: expected an array`);
	return v;
};

export function parseTaskReplaceInput(value: unknown): { tasks: TaskCreateInput[] } {
	const o = expectObject(value, "input");
	const tasks = expectArray(o.tasks, "input.tasks");
	if (tasks.length === 0)
		throw new SchemaError(
			"input.tasks: expected a non-empty array of tasks — each task needs id (a fresh one like t5, not an existing board id), title, acceptance {kind: \"command\", command}, and steps [{id, text}].",
		);
	return { tasks: tasks.map((t, i) => { try { return parseTaskCreateInput(t); } catch (e) { throw new SchemaError(`input.tasks[${i}]: ${e instanceof Error ? e.message : String(e)}`); } }) };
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
