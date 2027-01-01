/**
 * Task ledger schema (vscode-free): the shared Task/Step/Acceptance shapes and
 * their parsers. One schema serves the UI, persistence, replay and resume across
 * every provider — profiles change behavior, never this format.
 */

import { expectArray, expectInteger, expectObject, expectOneOf, expectString, expectStringArray, SchemaError } from "./parse";
import { isVerificationCommand } from "../../tools/verification";

export const TASK_STATUSES = ["pending", "in_progress", "blocked", "done", "stale"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const STEP_STATUSES = ["pending", "in_progress", "blocked", "done", "failed"] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

/** Machine-checkable acceptance. `none` means the harness accepts the task once its steps are covered; `reviewer` is reserved and not enabled. */
export type Acceptance = { kind: "command"; command: string } | { kind: "reviewer"; rubric: string } | { kind: "none" };

/** Auto-completion hint: the step is done when a matching tool call finishes ok. `path` is a repo-relative glob. */
export interface StepSignal {
	tool: string;
	path?: string;
}

export type LiteralSource = "derived" | "request" | "proposal";

/** How the harness tells a requirement is met (PLAN-026). `run`: the harness runs the command itself and
 *  checks its output contains every `expect` string and its exit is zero (or non-zero when `exit` says so).
 *  `test`: a test with that name exists in that file and the latest test run after the latest source edit
 *  passed with it. `build`: a build/test command passes — enough for a build requirement, never alone for a
 *  behavior one. */
export type CompletionCheck =
	| {
			kind: "run";
			command: string;
			expect: string[];
			/** Parallel to expect. Only harness-produced task events may persist these. */
			sources?: LiteralSource[];
			/** Harness-set only: the plan expects a failure exit that the request says nothing about. */
			exitGuess?: true;
			/** It gives the program arguments that only the plan knows of. */
			argsGuess?: true;
			exit?: "zero" | "nonzero";
			exitCode?: number;
			/** Harness-set only: any one of `expect` is enough. For "a clear error" the request leaves the wording open: the
			 *  message may name the file, its extension, or the ones that are supported (csv-input run, 2026-12-27: "Unsupported
			 *  file format. Only .csv and .xlsx are supported." failed a check for "txt" for 14 turns). */
			any?: boolean;
			/** Harness-computed only: the lines the run prints, whole and in order (each as many times as listed). */
			lines?: string[];
			/** Harness-computed only: how each input row's printed line starts (up to its size). A printed line starting
			 *  with one that `lines` does not hold is a row the run should not print (a skipped row shown as `0 B`). */
			rows?: string[];
			/** Harness-set only: one output line that names every one of `has` and the number `number` as a whole number,
			 *  in any wording (`repos_dupes.csv line 3: not-a-size`, `repos_dupes.csv:3:not-a-size`). The request asks
			 *  for "a message naming the file, the line number and the bad value", not for the words "line 3" (nemotron
			 *  adv-v10-plan-r31 T11–T25 reworded a right message to match that literal). */
			message?: { has: string[]; number: number; count?: boolean; stderr?: boolean };
			/** Harness-computed only: the lines that belong on stdout, set when the request sends its messages to stderr and
			 *  so tells the two apart (nemotron adv-focus-r32: the summary went to stderr and its requirement read met). */
			stdout?: string[];
			/** Harness-set only: the requirement this check was made for. It judges that requirement (and `done`) only,
			 *  so a task covering r1–r6 does not report r3's "line 3" as the reason r1 is not met (r25). */
			for?: string;
	  }
	| { kind: "test"; file: string; name: string }
	| { kind: "build"; command: string };

export function parseCompletionCheck(value: unknown, path: string, durable = false): CompletionCheck {
	const o = expectObject(value, path);
	const kind = expectOneOf(o.kind, ["run", "test", "build"] as const, `${path}.kind`);
	if (kind === "build") return { kind, command: expectString(o.command, `${path}.command`) };
	if (kind === "test") {
		// Named by kind: strict-mode senders fill every field, and a bare "got missing" left the model guessing which
		// check shape it had sent (nemotron v10-plan-r3: four attempts changed everything but the check that failed).
		const missing = ["file", "name"].filter((k) => typeof o[k] !== "string" || !(o[k] as string).trim());
		if (missing.length) throw new SchemaError(`${path}: a test check needs file and name (the test file's path and the test's name); this one lacks ${missing.join(" and ")}. For a check that runs a program, use kind "run" with command and expect instead.`);
		return { kind, file: expectString(o.file, `${path}.file`), name: expectString(o.name, `${path}.name`) };
	}
	const expect = o.expect === undefined || o.expect === null ? [] : typeof o.expect === "string" ? [o.expect] : expectArray(o.expect, `${path}.expect`).map((e, i) => expectString(e, `${path}.expect[${i}]`)).filter((e) => e.trim());
	// A run check with nothing to look for in the output is a build check: the command must pass. Rejecting it threw away
	// a whole eight-task plan over one such check (nemotron adv-v9-r1 T6), and the next plan dropped every check.
	if (!expect.length) return { kind: "build", command: expectString(o.command, `${path}.command`) };
	const exitCode = o.exitCode == null ? undefined : expectInteger(o.exitCode, path + ".exitCode");
	if (exitCode !== undefined && exitCode > 255) throw new SchemaError(path + ".exitCode must be 0 through 255");
	const exit = exitCode !== undefined ? (exitCode === 0 ? "zero" : "nonzero") : o.exit === undefined ? undefined : expectOneOf(o.exit, ["zero", "nonzero"] as const, `${path}.exit`);
	const lines = o.lines === undefined || o.lines === null ? undefined : expectStringArray(o.lines, `${path}.lines`);
	const rows = o.rows === undefined || o.rows === null ? undefined : expectStringArray(o.rows, `${path}.rows`);
	const stdout = durable && Array.isArray(o.stdout) ? expectStringArray(o.stdout, `${path}.stdout`) : undefined;
	const forReq = typeof o.for === "string" && o.for.trim() ? o.for.trim() : undefined;
	const message = durable && o.message != null ? expectObject(o.message, `${path}.message`) : undefined;
	const sources = durable && Array.isArray(o.sources) && o.sources.length === expect.length
		? o.sources.map((v) => expectOneOf(v, ["derived", "request", "proposal"] as const, `${path}.sources`)) : undefined;
	return { kind, command: expectString(o.command, `${path}.command`), expect,
		...(exitCode === undefined ? {} : { exitCode }),
		...(message ? { message: { has: expectStringArray(message.has, `${path}.message.has`), number: expectInteger(message.number, `${path}.message.number`), ...(message.count === true ? { count: true } : {}), ...(message.stderr === true ? { stderr: true } : {}) } } : {}),
		...(stdout?.length ? { stdout } : {}),
		...(sources ? { sources } : {}), ...(durable && o.exitGuess === true ? { exitGuess: true as const } : {}), ...(durable && o.argsGuess === true ? { argsGuess: true as const } : {}), ...(exit ? { exit } : {}), ...(o.any === true ? { any: true } : {}), ...(lines?.length ? { lines } : {}), ...(rows?.length ? { rows } : {}), ...(forReq ? { for: forReq } : {}) };
}

export interface Step {
	id: string;
	text: string;
	status: StepStatus;
	/** Tool-call ids that prove the step is done. Must all have finished ok before the step can be done. */
	callIds: string[];
	signal?: StepSignal;
	/** Why the step was failed — set when the model reopens a step it got wrong. */
	reason?: string;
}

export interface Task {
	id: string;
	title: string;
	acceptance: Acceptance;
	dependsOn: string[];
	status: TaskStatus;
	steps: Step[];
	evidence: string[];
	/** The run that owns this task — plans are per-run; tasks cross runs only via task.adopted. */
	runId?: string;
	/** Which plan version this task belongs to (p1, p2…). task_replace mints a new plan id and marks the old plan's open tasks stale — the superseded plan stays on the ledger as history; at most one plan is active per run. */
	planId?: string;
	/** The run this task was adopted from, when it crossed runs. */
	adoptedFrom?: string;
	/** Log seq at which the task last went in_progress — the calls that prove its steps finished after this. */
	startedSeq?: number;
	/** Log seq at which the task last closed as done. Kept when it is reopened: the history before it stays shortened. */
	doneSeq?: number;
	/** Seq the task entered the board — proof done while dep-blocked still counts. */
	createdSeq?: number;
	/** plan = seeded or model-planned work; divergence = harness-synthesized record of off-plan work the model actually did. Absent means plan (older logs). */
	origin?: "plan" | "divergence";
	/** The request's requirement ids (r1, r2…) this task delivers (PLAN-026). */
	covers?: string[];
	/** The checks that show the covered requirements are met. */
	checks?: CompletionCheck[];
	/** What the task uses from the tasks it depends on, in the model's words. */
	needs?: string;
	/** Why the harness set the task aside to go on with another (planning/taskFocus.ts); absent once it is taken up again. */
	parked?: string;
	/** How often it was set aside. */
	parkedTimes?: number;
}

export function parseAcceptance(value: unknown, path = "acceptance"): Acceptance {
	// A bare command string is the same check as {kind: "command", command}, when it really is a
	// verification command. Prose is not a command: running it would be wrong, so it stays a schema error.
	if (typeof value === "string" && isVerificationCommand(value.trim())) return { kind: "command", command: value.trim() };
	const o = expectObject(value, path);
	if (o.kind === "command") return { kind: "command", command: expectString(o.command, `${path}.command`) };
	if (o.kind === "reviewer") return { kind: "reviewer", rubric: expectString(o.rubric, `${path}.rubric`) };
	if (o.kind === "none") return { kind: "none" };
	throw new SchemaError(`${path}.kind: expected command, reviewer or none`);
}

export function parseSignal(value: unknown, path: string): StepSignal | undefined {
	if (value === undefined) return undefined;
	const o = expectObject(value, path);
	const pathGlob = o.path === undefined ? undefined : expectString(o.path, `${path}.path`);
	return { tool: expectString(o.tool, `${path}.tool`), ...(pathGlob === undefined ? {} : { path: pathGlob }) };
}

export function parseStep(value: unknown, path = "step"): Step {
	const o = expectObject(value, path);
	const signal = parseSignal(o.signal, `${path}.signal`);
	return {
		id: expectString(o.id, `${path}.id`),
		text: expectString(o.text, `${path}.text`),
		status: expectOneOf(o.status, STEP_STATUSES, `${path}.status`),
		callIds: expectStringArray(o.callIds, `${path}.callIds`),
		...(signal ? { signal } : {}),
		...(o.reason === undefined ? {} : { reason: expectString(o.reason, `${path}.reason`) }),
	};
}

export function parseTask(value: unknown, path = "task"): Task {
	const o = expectObject(value, path);
	return {
		id: expectString(o.id, `${path}.id`),
		title: expectString(o.title, `${path}.title`),
		acceptance: parseAcceptance(o.acceptance, `${path}.acceptance`),
		dependsOn: expectStringArray(o.dependsOn, `${path}.dependsOn`),
		status: expectOneOf(o.status, TASK_STATUSES, `${path}.status`),
		steps: Array.isArray(o.steps) ? o.steps.map((s, i) => parseStep(s, `${path}.steps[${i}]`)) : (() => { throw new SchemaError(`${path}.steps: expected an array`); })(),
		evidence: expectStringArray(o.evidence, `${path}.evidence`),
		...(o.runId === undefined ? {} : { runId: expectString(o.runId, `${path}.runId`) }),
		...(o.planId === undefined ? {} : { planId: expectString(o.planId, `${path}.planId`) }),
		...(o.adoptedFrom === undefined ? {} : { adoptedFrom: expectString(o.adoptedFrom, `${path}.adoptedFrom`) }),
		...(o.origin === undefined ? {} : { origin: expectOneOf(o.origin, ["plan", "divergence"] as const, `${path}.origin`) }),
		...(o.covers === undefined ? {} : { covers: expectStringArray(o.covers, `${path}.covers`) }),
		...(typeof o.parked === "string" && o.parked ? { parked: o.parked } : {}),
		...(typeof o.parkedTimes === "number" ? { parkedTimes: o.parkedTimes } : {}),
		...(typeof o.needs === "string" && o.needs ? { needs: o.needs } : {}),
		...(o.checks === undefined ? {} : { checks: expectArray(o.checks, `${path}.checks`).map((c, i) => parseCompletionCheck(c, `${path}.checks[${i}]`, true)) }),
	};
}
