/**
 * Projections (vscode-free): pure reducers over the session log. Replaying the
 * same events always yields the same state; nothing else is authoritative.
 */

import type { ApiChange } from "../../languages/engine/callers";
import type { StoppedRun, ImageInput, ProviderItems, RunStatus, SessionEvent, ToolCall } from "./contracts";
import type { ExampleSite, LibraryStep, RowProbe } from "./contracts/events";
import { hashText, callFingerprint } from "./canonical";
import { COMPARE_FIRST } from "../tools/requestNames";
import { withoutPressure } from "./pressure";
import { isReadOnlyCommand } from "../tools/shellReadOnly";
import type { CallRecord } from "../defaults/loopControl";
import { activeTask, applyLedgerEvent, describeTasks, emptyLedger, openTasks, type Ledger } from "./taskLedger";
import type { CodeFinding, FixPart, Together } from "../../languages";
import type { Said } from "../../context/ingest/repeatedNext";

export type Message =
	/** `factsFiles`: the core-file blocks inside a run.facts message, swapped for pointers once a file changes. */
	| { kind: "user"; text: string; seq: number; auto?: boolean; images?: ImageInput[]; factsFiles?: Array<{ path: string; block: string }> }
	| { kind: "assistant"; text: string; toolCalls: ToolCall[]; seq: number; providerItems?: ProviderItems }
	| { kind: "tool"; callId: string; name: string; ok: boolean; output: string; seq: number; envelope?: import("../../context").ToolResultEnvelope }
	/** `seq` is set for messages that come from log events; projected context lines (board, recap) have none.
	 *  `rule` names the harness rule that emitted a steer note, so the projection can decay or aggregate it. */
	| { kind: "system"; text: string; seq?: number; rule?: string; /** A check the harness ran: this text is its output. */ check?: { command: string; ok: boolean }; /** For the Next line (steer.note). */ move?: string };

/** An answer that says no to what was asked, or names something else to use. */
const REFUSES = /^\s*(?:no\b|nope\b|don'?t\b|do not\b|without\b|skip\b)|\b(?:without (?:it|them|a|any)|instead|rather)\b/i;

/** The server-side conversation this session is bound to. `syncedSeq` is the last event it holds; `inFlight` means a request left the log without a result. */
export interface ConversationState {
	id: string;
	provider: string;
	model: string;
	syncedSeq?: number;
	boardHash?: string;
	inFlight?: boolean;
}

export interface Counters {
	turns: number;
	toolCalls: number;
	toolFailures: number;
	inputTokens: number;
	outputTokens: number;
	cachedTokens: number;
	refusals: number;
	/** Successful mutating evidence — the write-evidence finish check reads these.
	 *  writes: write tools and mutating file_editor commands; commands: run_command
	 *  executions that are not provably read-only shell work. Compression-proof by
	 *  construction — counters survive where message payloads digest away. */
	writes: number;
	commands: number;
}

/** Normalized error identity: strips digits/whitespace so "exit 1, 3 failures"
 *  and "exit 1, 2 failures" collapse — loop control needs the error class, not
 *  the exact text. */
/** Build-tool headers, harness banners and exit lines: identical for every failure, so they say nothing
 *  about WHICH error this is (measured 2026-12-16: "[ERROR] COMPILATION ERROR :" keyed three different
 *  compile errors as one, and the research ladder fired on a false "same failure 3 times"). */
const NOISE_LINE = /^(\[harness[:\s]|(tool error: )?exit \d+$|\[?(ERROR|INFO|WARNING)\]?\s*(COMPILATION ERROR|BUILD FAILURE|Failed to execute goal|-{5,}|To see the full stack trace|Re-run Maven|For more information|->|\[Help|Scanning for projects|Building\b|BUILD SUCCESS|Total time|Finished at)|-{5,}$)/i;
const ERROR_SHAPE = /\.\w+:\[\d+,\d+\]|\.\w+:\d+(:\d+)?:\s*(error|fatal)|\berror(\[\w+\])?:|\w+(Exception|Error)\b|Tests run:.*(Failures|Errors): [1-9]|cannot find symbol|does not exist|FAIL\b/;

/** The first line that names the actual error (compiler file:line message, test failure, exception);
 *  falls back to the first non-noise line. */
export function primaryErrorLine(output: string): string | undefined {
	const lines = output.split("\n").map((l) => l.trim()).filter((l) => l && !NOISE_LINE.test(l));
	const i = lines.findIndex((l) => ERROR_SHAPE.test(l));
	if (i < 0) return lines[0];
	// javac puts WHICH symbol on the next line ("symbol:   class SheetHandler"): without it, every
	// "cannot find symbol" in a file is one failure (measured 2026-12-17: three different missing symbols
	// counted as "the same failure 3 times", and research fired on noise).
	const next = lines[i + 1];
	return /cannot find symbol|cannot be applied|no suitable (method|constructor)/.test(lines[i]!) && next && /^(\[ERROR\]\s*)?symbol:/.test(next) ? `${lines[i]} ${next}` : lines[i];
}

export function failureSignature(output: string): string {
	const line = primaryErrorLine(output) ?? "";
	return hashText(line.toLowerCase().replace(/\/\S*\//g, "/").replace(/[0-9a-f]{6,}|\d+/g, "#").replace(/\s+/g, " ").slice(0, 160));
}

/** Calls kept for loop detection and step grounding. Older records are dropped; outcomes are kept. */
const HISTORY_CAP = 50;

export interface HarnessState {
	messages: Message[];
	ledger: Ledger;
	counters: Counters;
	run: { status: RunStatus | "idle"; reason?: string };
	/** Whether each finished tool call succeeded, by callId. Used to ground step completion. */
	outcomes: Record<string, boolean>;
	/** How many files one reply is asked for (harness.control); absent = one. */
	replyFiles?: number;
	/** Libraries the plan needs that the project did not have (library.step), by name. */
	libraries?: Record<string, LibraryStep & { seq: number }>;
	/** What only the user can give and has not given yet (user.owes). */
	userOwes?: string[];
	history: CallRecord[];
	/** Consecutive flagged tool calls since the last unflagged one. Drives the loop ladder. */
	strikes: number;
	/** Whether the previous loop verdict was clean — decay requires two consecutive
	 *  clean verdicts so alternating loop/jitter can't launder escalation. */
	prevVerdictClean: boolean;
	/** The last enforcing loop verdict was "strip": the next model turn loses its write and
	 *  command tools. Read-only repeats cap at block, so a read loop never sets this — strikes
	 *  alone used to strip, which removed write tools from a model that was re-reading (R6). */
	stripNext: boolean;
	/** The tool whose repeat earned the strip verdict (from its fingerprint): a repeated text-matching edit keeps
	 *  line-number editing, the different approach the next move asks for. Read only while stripNext holds. */
	stripTool?: string;
	/** Mutating-evidence shape of each requested call, by callId — "write" or
	 *  "command". Counted into counters at successful finish; entries for answered
	 *  calls are inert. Powers the write-evidence finish check. */
	callShapes: Record<string, "write" | "command">;
	/** Model-written recap of the first `covers` messages; the messages themselves stay in the log. */
	recap?: { covers: number; text: string; scope?: "interaction_history" | "task_closeout" };
	/** Highest message index any task-closeout recap has covered. User inputs at or after this boundary belong to the active task and are never compacted away. */
	closeoutCovers: number;
	/** Consecutive interaction-history compaction failures — resets on any successful recap. */
	compactionFailures: number;
	/** The harness's own acceptance-check results, in log order. */
	verdicts: Array<{ command: string; seq: number; ok: boolean }>;
	contextManifests: import("../../context").ContextManifest[];
	compactions: import("../../context").CompactionRecord[];
	closeouts: import("../../context").TaskCloseoutRecord[];
	conversation?: ConversationState;
	/** Observed on-disk file changes (`workspace.changed`), in log order. Facts about the tree, consumed
	 *  by the Working-files projection and staleness checks instead of guessing from command text. */
	fileChanges?: FileChangeRecord[];
	/** Builds the harness ran itself after edits (`harness.check` with a verdict). They are the current state of the
	 *  code as much as the model's own builds: r7 showed "Not compiled or tested yet" after a failed harness build. */
	harnessBuilds?: Array<{ seq: number; ok: boolean; command: string; output: string }>;
	/** compile.hints excerpts (numbered source lines the errors touch) by the failing build's seq (the last 20). */
	compileExcerpts?: Record<number, Array<{ path: string; from: number; lines: string[] }>>;
	/** compile.hints by the failing build's seq (the last 20). */
	/** The latest java.findings: what the compiler API said about the run's Java files, and when. */
	javaFindings?: { seq: number; findings: CodeFinding[] };
	/** What the harness looked up after a failed command (look.result), latest last. */
	looks?: Array<{ seq: number; after: string; text: string }>;
	compileHints?: Record<number, Array<{ path: string; line: number; error: string; fix: string; source?: string; also?: number[]; parts?: FixPart[]; basis?: "compiled" | "read"; behind?: true }>>;
	/** The `Next:` the model was given last (context/ingest/repeatedNext.ts). */
	said?: Said;
	/** What the hints of the latest failing build come to when their edits are made together in a copy. */
	compileTogether?: { seq: number; together: Together };
	/** Progress from checks (`progress.checked`), for the run that recorded them. */
	progress?: ProgressState;
	/** The request's locked requirements (`requirements.set`) and their latest evidence-judged status. */
	requirements?: RequirementsState;
	lastSeq: number;
}

export interface RequirementsState {
	observations?: Record<string, import("../verification/independent").Observation & { seq: number }>;
	runId?: string;
	items: import("./contracts").RequirementRecord[];
	status: Record<string, { status: "open" | "met" | "unmet" | "unconfirmed"; reason: string; seq: number }>;
	/** What each requirement comes down to, in the model's own plan (requirements.points). */
	points?: Record<string, string[]>;
	/** The tests each test file held before the run first wrote it (tests.before). */
	testsBefore?: Record<string, string[]>;
	/** When each requirement was first held for the model to compare with its code and tests (COMPARE_FIRST). */
	comparedFrom?: Record<string, number>;
	/** The seq of each requirement's latest "met" status: a requirement met there and unmet now went back. */
	metAt?: Record<string, number>;
	/** Judged by covering tasks' checks (PLAN-026): every requirement is shown with its id and status. */
	keyed?: boolean;
	/** Start of the current focus interval, including a return to a parked task. */
	focusSince?: number;
	/** Latest harness result of each task's `run` check, keyed `taskId#index` (PLAN-026). */
	checks?: Record<string, { seq: number; ok: boolean; exitCode?: number; detail: string; command: string; stderr?: string; stopped?: StoppedRun; traced?: string }>;
	/** Results where only the plan's own expected text is missing, keyed the same. Kept apart from `checks`, so that nothing
	 *  which speaks about a failure speaks about these. A later result of the same check replaces it. */
	guesses?: Record<string, { seq: number; detail: string; command: string; exitCode?: number }>;
	/** Each run check's last results in order (capped): the same failing output over several edits is the loop Next names. */
	checkHistory?: Array<{ key?: string; seq: number; exitCode?: number; ok: boolean; detail: string; command: string }>;
	/** Latest row-drop probe of each failing run check, keyed `taskId#index` (probe.result). */
	probes?: Record<string, { seq: number } & RowProbe>;
	/** The harness's calls of value-trace methods on the right value, keyed `command|path|method` (value.probe). */
	valueProbes?: Record<string, { seq: number; command: string; path: string; method: string; input: string; returned: string; expected: string; right: boolean; why?: string }>;
	/** A failing check's options that change nothing in what the program prints (options.probe). */
	optionProbe?: { seq: number; command: string; options: string[]; first?: { differs: boolean; passes: boolean }; path?: string; from?: number; end?: number; stop?: number };
	/** What the program prints for the commands failing tests start, latest last (test.probe). */
	testProbes?: Array<Omit<Extract<SessionEvent, { type: "test.probe" }>, "type" | "at" | "runId">>;
	/** Failing tests followed through the project's code, latest last (test.followed). */
	compared?: { seq: number; text: string; lost?: string };
	/** Lines that still use what the run took away or changed (engine/callers.ts). */
	callers?: ApiChange[];
	followedTests?: Array<{ path: string; cls: string; test: string; text: string; seq: number; passed?: true; alone?: true }>;
	/** What the program was given and printed in failing tests the harness ran again, latest last (test.record). */
	testRecords?: Array<Omit<Extract<SessionEvent, { type: "test.record" }>, "type" | "at" | "runId">>;
	/** The method the plan's later tasks build on (design.shared), and how many edits it has been owed for. */
	design?: { seq: number; taskId: string; signature: string; status: "missing" | "private" | "unused" | "ok" | "waived"; name?: string; path?: string; line?: number; owedFor: number };
	/** The latest run of the request's own example (example.result). */
	example?: { seq: number; command: string; exitCode?: number; ok: boolean; output: string; stderr?: string; site?: ExampleSite };
}

/** Where a run's checks stand: the best rank per check, and the point the stall meter counts from — the last
 *  improvement, or the user's last reply (a "Continue" is a fresh go-ahead). */
export interface ProgressState {
	runId?: string;
	bests: Record<string, [number, number]>;
	/** The latest check that improved on everything before it. */
	lastImproved?: { key: string; rank: [number, number]; seq: number };
	/** Session input tokens and seq the stall meter starts from. */
	sinceTokens: number;
	sinceSeq: number;
	/** Checks run since then, none better. */
	checksSince: number;
}

export interface FileChangeRecord {
	seq: number;
	/** The run's call that explains the change; absent = something outside the run changed the file. */
	callId?: string;
	changes: import("./contracts").WorkspaceChange[];
}

export class ProjectionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProjectionError";
	}
}

export const initialState = (): HarnessState => ({
	messages: [],
	ledger: emptyLedger(),
	counters: { turns: 0, toolCalls: 0, toolFailures: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, refusals: 0, writes: 0, commands: 0 },
	callShapes: {},
	run: { status: "idle" },
	outcomes: {},
	history: [],
	strikes: 0,
	prevVerdictClean: false,
	stripNext: false,
	verdicts: [],
	contextManifests: [],
	compactions: [],
	closeouts: [],
	closeoutCovers: 0,
	compactionFailures: 0,
	lastSeq: 0,
});

/** Records the seq at which a task went in_progress — its steps' proof window opens there. */
const markTaskStart = (ledger: Ledger, taskId: string, seq: number): Ledger => {
	const task = ledger.tasks[taskId];
	if (!task) return ledger;
	return { ...ledger, tasks: { ...ledger.tasks, [taskId]: { ...task, startedSeq: seq } } };
};

/** Mutating-evidence classification at request time. Write tools are always
 *  writes; file_editor discriminates by command (view/symbols are reads);
 *  shell commands count unless provably read-only — greping your way to a green
 *  board is not implementation evidence. Conservative by design: undercounting
 *  costs one extra finish challenge, overcounting would hide hollow completions. */
export function classifyCallShape(name: string, input: unknown): "write" | "command" | undefined {
	if (name === "write_file" || name === "edit_file" || name === "append_file" || name === "insert_lines" || name === "replace_lines" || name === "undo_edit") return "write";
	if (name === "file_editor") {
		const command = (input as { command?: unknown } | undefined)?.command;
		return typeof command === "string" && !["view", "symbols"].includes(command) ? "write" : undefined;
	}
	if (name === "run_command" || name === "start_process") {
		const command = (input as { command?: unknown } | undefined)?.command;
		return typeof command === "string" && isReadOnlyCommand(command) ? undefined : "command";
	}
	return undefined;
}

/** Results kept per check. Kept over all checks together (60), a plan with eight checks remembered seven rounds, and a
 *  failure on its eighth was counted as its seventh from then on (nemotron adv-pkg-r39). */
const RESULTS_PER_CHECK = 40;

function withResult<T extends { key?: string; command: string }>(history: readonly T[] | undefined, result: T): T[] {
	const out = [...(history ?? []), result];
	if (out.filter((h) => h.key === result.key && h.command === result.command).length <= RESULTS_PER_CHECK) return out;
	out.splice(out.findIndex((h) => h.key === result.key && h.command === result.command), 1);
	return out;
}

/** Applies one event. Throws ProjectionError on a sequence gap, LedgerError on a rule violation. */
export function reduce(state: HarnessState, event: SessionEvent): HarnessState {
	if (event.seq !== state.lastSeq + 1) throw new ProjectionError(`event seq ${event.seq} does not follow ${state.lastSeq}`);
	const counters = { ...state.counters };
	let messages = state.messages;
	let ledger = state.ledger;
	let run = state.run;
	let outcomes = state.outcomes;
	let history = state.history;
	let callShapes = state.callShapes;
	let verdicts = state.verdicts;
	let contextManifests = state.contextManifests;
	let compactions = state.compactions;
	let closeouts = state.closeouts;
	let strikes = state.strikes;
	let prevVerdictClean = state.prevVerdictClean;
	let stripNext = state.stripNext;
	let stripTool = state.stripTool;
	let recap = state.recap;
	let closeoutCovers = state.closeoutCovers;
	let compactionFailures = state.compactionFailures;
	let conversation = state.conversation;
	let fileChanges = state.fileChanges;
	let harnessBuilds = state.harnessBuilds;
	let compileHints = state.compileHints;
	let compileTogether = state.compileTogether;
	let looks = state.looks;
	let said = state.said;
	let javaFindings = state.javaFindings;
	let compileExcerpts = state.compileExcerpts;
	let progress = state.progress;
	let requirements = state.requirements;
	let replyFiles = state.replyFiles;
	let libraries = state.libraries;
	let userOwes = state.userOwes;
	const push = (message: Message) => {
		messages = [...messages, message.kind === "system" ? { ...message, text: withoutPressure(message.text) } : message];
	};
	switch (event.type) {
		case "harness.control": {
			replyFiles = (event as { control?: { reply?: { files?: number } } }).control?.reply?.files;
			// The board authority is durable: a model-owned board (l3) relaxes ledger checks for the events
			// that follow. Derived here, not only in the live loop — re-projecting an l3 log on resume used
			// to apply strict transitions to moves that were legal when made and throw
			// ("step s1 cannot move from pending to done"; found by step-replay of a gpt-6.2-sol-pro l3 run).
			const relaxed = (event as { control?: { board?: { authority?: string } } }).control?.board?.authority === "model-owned";
			if (relaxed !== (ledger.relaxed === true)) {
				const { relaxed: _drop, ...rest } = ledger;
				ledger = relaxed ? { ...rest, relaxed: true } : rest;
			}
			break;
		}
		case "user.input":
			push({ kind: "user", text: event.text, seq: event.seq, ...(event.images ? { images: event.images } : {}), ...(event.auto ? { auto: true } : {}) });
			// A reply from the user restarts the stall meter; what the checks reached so far still stands.
			progress = { ...(progress ?? { bests: {}, checksSince: 0 }), sinceTokens: counters.inputTokens, sinceSeq: event.seq, checksSince: 0 };
			// Another run's request has its own requirements (or none): the last one's list no longer applies.
			if (requirements && requirements.runId !== event.runId) requirements = undefined;
			// The answer to "add these libraries?": a no, or another way named, leaves them out; the model reads the words itself.
			if (libraries && Object.values(libraries).some((l) => l.status === "asked")) {
				const no = !event.auto && REFUSES.test(event.prompt ?? event.text);
				libraries = Object.fromEntries(Object.entries(libraries).map(([k, l]) => [k, l.status === "asked" ? { ...l, status: no ? "declined" : "needed", seq: event.seq } : l]));
			}
			if (!event.auto) userOwes = undefined;
			break;
		case "run.history":
			push({ kind: "user", text: event.text, seq: event.seq });
			break;
		case "run.facts":
			push({ kind: "user", text: event.text, seq: event.seq, ...(event.files?.length ? { factsFiles: event.files } : {}) });
			break;
		case "model.response":
			// The stripped turn has been taken. Only a clean verdict used to end it, and a read the harness answers itself gets
			// no verdict: the edit tools never came back (adv-focus-r1 T26-T38, csv-nemotron-r40 T33-T39, r36-c T26-T35).
			stripNext = false;
			counters.turns++;
			counters.inputTokens += event.usage?.inputTokens ?? 0;
			counters.outputTokens += event.usage?.outputTokens ?? 0;
			counters.cachedTokens += event.usage?.cachedTokens ?? 0;
			push({ kind: "assistant", text: event.text, toolCalls: event.toolCalls, seq: event.seq, ...(event.providerItems ? { providerItems: event.providerItems } : {}) });
			break;
		case "tool.requested": {
			history = [...history, { callId: event.callId, fingerprint: callFingerprint(event.name, event.input) }].slice(-HISTORY_CAP);
			const shape = classifyCallShape(event.name, event.input);
			if (shape) {
				// Bounded — a run's in-flight calls are few, and answered entries are
				// dropped at finish, so this never grows unboundedly.
				callShapes = { ...callShapes, [event.callId]: shape };
			}
			break;
		}
		case "tool.finished":
			counters.toolCalls++;
			if (event.ok && callShapes[event.callId] === "write") counters.writes++;
			if (event.ok && callShapes[event.callId] === "command") counters.commands++;
			if (!event.ok) counters.toolFailures++;
			counters.inputTokens += event.usage?.inputTokens ?? 0;
			counters.outputTokens += event.usage?.outputTokens ?? 0;
			counters.cachedTokens += event.usage?.cachedTokens ?? 0;
			outcomes = { ...outcomes, [event.callId]: event.ok };
			history = history.map((r) =>
				r.callId === event.callId
					? { ...r, resultHash: hashText(event.output), ...(event.ok ? {} : { failSig: failureSignature(event.output) }), ...(!event.ok && (event.refused || /^(Refused by|Blocked:|Refused:)/.test(event.output)) ? { refused: true } : {}), ...(!event.ok && /The current content of .+ is below, exactly as it is now|The most similar text \(\d+% similar\) is lines \d+-\d+ of the current file/.test(event.output) ? { refreshed: true } : {}) }
					: r,
			);
			push({ kind: "tool", callId: event.callId, name: event.name, ok: event.ok, output: event.output, seq: event.seq, ...(event.envelope ? { envelope: event.envelope } : {}) });
			break;
		case "task.created":
			counters.inputTokens += event.usage?.inputTokens ?? 0;
			counters.outputTokens += event.usage?.outputTokens ?? 0;
			counters.cachedTokens += event.usage?.cachedTokens ?? 0;
		case "task.adopted":
		case "task.removed":
		case "step.added":
			ledger = applyLedgerEvent(ledger, event, outcomes);
			// Stamp the creation seq: a dep-blocked task's steps can't open until
			// its deps finish, but the model works ahead — proof from before
			// startedSeq is real work and the evidence window must reach it.
			const createdId = event.type === "task.created" ? event.task.id : event.type === "task.adopted" ? event.id : undefined;
			if (createdId && ledger.tasks[createdId]?.createdSeq === undefined) {
				const t = ledger.tasks[createdId]!;
				ledger = { ...ledger, tasks: { ...ledger.tasks, [createdId]: { ...t, createdSeq: event.seq } } };
			}
			break;
		case "step.updated": {
			ledger = applyLedgerEvent(ledger, event, outcomes);
			// A task whose steps move without an explicit task.updated is de
			// facto started — open its proof window here so evidence attaches.
			if (event.to !== "pending" && ledger.tasks[event.taskId]?.startedSeq === undefined)
				ledger = markTaskStart(ledger, event.taskId, event.seq);
			// Annotate the close seq so the evidence window of the NEXT step opens
			// here: proof belongs to the step whose work it was, not the whole task.
			if (event.to === "done" || event.to === "failed") {
				const task = ledger.tasks[event.taskId];
				if (task) {
					const steps = task.steps.map((s) => (s.id === event.stepId ? { ...s, closedSeq: event.seq } : s));
					ledger = { ...ledger, tasks: { ...ledger.tasks, [event.taskId]: { ...task, steps } } };
				}
			}
			break;
		}
		case "task.updated":
			ledger = applyLedgerEvent(ledger, event, outcomes);
			if (event.to === "in_progress") ledger = markTaskStart(ledger, event.id, event.seq);
			if (event.to === "done" && ledger.tasks[event.id]?.status === "done") ledger = { ...ledger, tasks: { ...ledger.tasks, [event.id]: { ...ledger.tasks[event.id]!, doneSeq: event.seq } } };
			// Reason-bearing transitions are harness verdicts the board can't explain — tell the model.
			if (event.reason) push({ kind: "system", text: /^(?:set aside|proven):/.test(event.reason) ? `Task ${event.id} ${event.reason.replace(/^proven:/, "done:")}` : `Task ${event.id} ${event.to}: ${event.reason}`, seq: event.seq });
			break;
		case "verifier.result":
			ledger = applyLedgerEvent(ledger, event, outcomes);
			push({ kind: "system", text: `Acceptance check for ${event.taskId} ${event.ok ? "passed" : "failed"}${event.detail ? `: ${event.detail}` : ""}`, seq: event.seq, ...(event.command === undefined ? {} : { check: { command: event.command, ok: event.ok } }) });
			if (event.command !== undefined) verdicts = [...verdicts, { command: event.command, seq: event.seq, ok: event.ok }];
			break;
		case "stop.refused":
			counters.refusals++;
			// Name the open work in words (title + step text), never by id. A refusal with no
			// open tasks behind it (finish-gate notes) says nothing here: its steer note carries the reason.
			if (event.openTaskIds.length) push({ kind: "system", text: `Open work remains:\n${describeTasks(ledger, event.openTaskIds).join("\n")}\nFinish it or state what blocks it.`, seq: event.seq });
			break;
		case "budget.warning":
			// Between the harness and the user: a model told that its budget runs out hurries and takes shortcuts.
			break;
		case "steer.note":
			if (event.rule !== "budget.ceiling") {
				// Before a stop the harness runs the project's tests: a check like any other, with its output in the note.
				const ran = event.rule === "acceptance.harness-final" ? /tests `([^`]+)`: (PASSED|FAILED)/.exec(event.text) : undefined;
				push({ kind: "system", text: event.text, seq: event.seq, rule: event.rule, ...(event.move ? { move: event.move } : {}), ...(ran ? { check: { command: ran[1]!, ok: ran[2] === "PASSED" } } : {}) });
				// It is evidence too: "PASSED" stood in one line and "has not passed since the latest edit" in the next.
				if (ran) verdicts = [...verdicts, { command: ran[1]!, seq: event.seq, ok: ran[2] === "PASSED" }];
			}
			break;
		case "test.rechecked":
			push({ kind: "system", rule: "acceptance.test-recheck", seq: event.seq, text: `Compilation passed after your edit. The harness reran the previously failing test command \`${event.command}\`: ${event.ok ? "PASSED" : "FAILED"}.${event.detail ? `\n${event.detail}` : ""}`, check: { command: event.command, ok: event.ok } });
			break;
		case "loop.verdict":
			// Observational verdicts measure what would have fired under a higher-
			// scaffolding tier without participating in the enforcement ladder.
			if (event.enforce === false) break;
			stripNext = event.level === "strip";
			if (stripNext) stripTool = String((event as { fingerprint?: unknown }).fingerprint ?? "").split(":")[0] || undefined;
			// Decay requires consecutive clean calls: a strike erodes only when the
			// previous verdict was ALSO clean. The production escape hatch was
			// alternation laundering — loop once, do one unrelated clean call, loop
			// again: flagged(+1)/clean(-1) oscillation pinned the ladder at warn
			// forever while the loop ran for hundreds of turns. Genuine recovery
			// produces runs of clean calls, which still decay; jitter doesn't.
			if (event.level === "none") {
				if (prevVerdictClean) strikes = Math.max(0, strikes - 1);
				prevVerdictClean = true;
			} else {
				strikes += 1;
				prevVerdictClean = false;
			}
			break;
		case "context.compaction_failed":
			compactionFailures++;
			break;
		case "context.recap":
			compactionFailures = 0;
			recap = { covers: event.covers, text: event.text, ...(event.scope ? { scope: event.scope } : {}) };
			if (event.scope === "task_closeout") closeoutCovers = Math.max(closeoutCovers, event.covers);
			// A recap call is a real model call: its tokens count against the session budget.
			counters.inputTokens += event.usage?.inputTokens ?? 0;
			counters.outputTokens += event.usage?.outputTokens ?? 0;
			counters.cachedTokens += event.usage?.cachedTokens ?? 0;
			// Compaction drops tool outputs from what the model sees, so re-reading
			// a file after the recap is reconstruction, not looping. Pre-recap
			// calls must not count toward repeat detection — and strikes reset,
			// since the model acts on the recap rather than on its earlier calls.
			history = [];
			strikes = 0;
			prevVerdictClean = false;
			stripNext = false;
			break;
		case "context.manifest":
			contextManifests = [...contextManifests, event.manifest].slice(-200);
			break;
		case "context.compaction":
			compactions = [...compactions, event.record].slice(-100);
			history = [];
			strikes = 0;
			prevVerdictClean = false;
			stripNext = false;
			// A task-closeout compaction is a rebind boundary for server-side
			// conversations too: the next request bootstraps from the compact
			// projection instead of carrying the completed task's raw tail forward.
			if (event.record.scope === "task_closeout") conversation = undefined;
			break;
		case "context.closeout":
			closeouts = [...closeouts, event.record].slice(-100);
			break;
		case "execution.state_snapshotted":
		case "model.request":
		case "symbol.probe":
			// Observability-only capture — never projected into model-facing state.
			break;
		case "harness.check":
			// A build verdict is state (Current state reads it); skipped checks prove nothing.
			if (event.check === "build" && typeof event.ok === "boolean") harnessBuilds = [...(harnessBuilds ?? []), { seq: event.seq, ok: event.ok, command: event.command ?? "the build", output: event.output ?? "" }].slice(-40);
			break;
		case "progress.checked": {
			// A new run's checks start from nothing: the last task's green suite says nothing about this one.
			const base: ProgressState = progress && progress.runId === event.runId ? progress : { runId: event.runId, bests: {}, sinceTokens: progress?.sinceTokens ?? 0, sinceSeq: progress?.sinceSeq ?? 0, checksSince: 0 };
			progress = event.improved
				? { ...base, bests: { ...base.bests, [event.key]: event.rank }, lastImproved: { key: event.key, rank: event.rank, seq: event.seq }, sinceTokens: event.inputTokens, sinceSeq: event.seq, checksSince: 0 }
				: { ...base, checksSince: base.checksSince + 1 };
			break;
		}
		case "requirements.set":
			requirements = { runId: event.runId, items: event.requirements, status: {}, ...(event.keyed ? { keyed: true } : {}) };
			break;
		case "verification.observed":
			if (requirements && event.runId === requirements.runId) requirements = { ...requirements, observations: { ...requirements.observations, [event.id]: event } };
			break;
		case "requirements.points":
			if (requirements) requirements = { ...requirements, points: event.points };
			break;
		case "library.step": {
			const { type: _type, runId: _run, seq, ...step } = event as typeof event & { runId?: string };
			libraries = { ...libraries, [step.name]: { ...step, seq } };
			break;
		}
		case "user.owes":
			userOwes = event.items;
			break;
		case "tests.before":
			if (requirements && !requirements.testsBefore?.[event.path]) requirements = { ...requirements, testsBefore: { ...requirements.testsBefore, [event.path]: event.names } };
			break;
		case "requirement.status":
			if (requirements && event.reason.startsWith(COMPARE_FIRST) && requirements.comparedFrom?.[event.id] === undefined) requirements = { ...requirements, comparedFrom: { ...requirements.comparedFrom, [event.id]: event.seq } };
			if (requirements) requirements = { ...requirements, status: { ...requirements.status, [event.id]: { status: event.status, reason: event.reason, seq: event.seq } }, ...(event.status === "met" ? { metAt: { ...(requirements.metAt ?? {}), [event.id]: event.seq } } : {}) };
			break;
		case "java.findings":
			javaFindings = { seq: event.seq, findings: event.findings };
			break;
		case "compile.hints": {
			const kept = Object.entries(compileHints ?? {}).slice(-19);
			compileHints = { ...Object.fromEntries(kept), [event.forSeq]: event.hints };
			compileTogether = event.together && { seq: event.forSeq, together: event.together };
			if (event.excerpts?.length) compileExcerpts = { ...Object.fromEntries(Object.entries(compileExcerpts ?? {}).slice(-19)), [event.forSeq]: event.excerpts };
			break;
		}
		case "options.probe":
			if (requirements) requirements = { ...requirements, optionProbe: { seq: event.seq, command: event.command, options: event.options, ...(event.first ? { first: event.first } : {}), ...(event.path ? { path: event.path, from: event.from, end: event.end, ...(event.stop ? { stop: event.stop } : {}) } : {}) } };
			break;
		case "test.probe": {
			const { path, test, command, args, output, wants, exitCode, nameless, seq } = event;
			if (requirements) requirements = { ...requirements, testProbes: [...(requirements.testProbes ?? []), { path, test, command, args, output, wants, ...(exitCode === undefined ? {} : { exitCode }), ...(nameless ? { nameless } : {}), seq }].slice(-6) };
			break;
		}
		case "next.said":
			said = { key: event.key, times: event.times, idle: event.idle, seq: event.seq };
			break;
		case "look.result":
			looks = [...(looks ?? []), { seq: event.seq, after: event.after, text: event.text }].slice(-6);
			break;
		case "callers.left":
			if (requirements) requirements = { ...requirements, callers: event.changes };
			break;
		case "behavior.compared":
			if (requirements) requirements = { ...requirements, compared: { seq: event.seq, text: event.text, ...(event.lost ? { lost: event.lost } : {}) } };
			break;
		case "test.followed":
			if (requirements) requirements = { ...requirements, followedTests: [...(requirements.followedTests ?? []), { path: event.path, cls: event.cls, test: event.test, text: event.text, seq: event.seq, ...(event.passed ? { passed: true as const } : {}), ...(event.alone ? { alone: true as const } : {}) }].slice(-4) };
			break;
		case "test.record":
			if (requirements) requirements = { ...requirements, testRecords: [...(requirements.testRecords ?? []), { path: event.path, cls: event.cls, test: event.test, command: event.command, runs: event.runs, seq: event.seq }].slice(-6) };
			break;
		case "design.shared":
			if (requirements) requirements = { ...requirements, design: { seq: event.seq, taskId: event.taskId, signature: event.signature, status: event.status, ...(event.name ? { name: event.name } : {}), ...(event.path ? { path: event.path } : {}), ...(event.line ? { line: event.line } : {}), owedFor: (requirements.design?.owedFor ?? 0) + (event.status === "ok" || event.status === "waived" ? 0 : 1) } };
			break;
		case "example.result":
			if (requirements) requirements = { ...requirements, example: { seq: event.seq, command: event.command, ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}), ok: event.ok, output: event.output, ...(event.stderr === undefined ? {} : { stderr: event.stderr }), ...(event.site ? { site: event.site } : {}) } };
			break;
		case "check.result":
			if (requirements) {
				const key = `${event.taskId}#${event.check}`;
				const { [key]: _guess, ...guesses } = requirements.guesses ?? {};
				if (event.guess && !event.ok) {
					const { [key]: _failed, ...checks } = requirements.checks ?? {};
					requirements = { ...requirements, checks, guesses: { ...guesses, [key]: { seq: event.seq, detail: event.detail, command: event.command, ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }) } } };
					break;
				}
				if (_guess) requirements = { ...requirements, guesses };
			}
			if (requirements) requirements = { ...requirements, checks: { ...(requirements.checks ?? {}), [`${event.taskId}#${event.check}`]: { seq: event.seq, ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }), ok: event.ok, detail: event.detail, command: event.command, ...(event.stderr === undefined ? {} : { stderr: event.stderr }), ...(event.stopped ? { stopped: event.stopped } : {}), ...(event.traced ? { traced: event.traced } : {}) } }, checkHistory: withResult(requirements.checkHistory, { key: `${event.taskId}#${event.check}`, seq: event.seq, ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }), ok: event.ok, detail: event.detail, command: event.command }) };
			break;
		case "value.probe":
			if (requirements) {
				const { type: _t, seq: _s, at: _a, runId: _r, ...rest } = event as typeof event & { at?: number; runId?: string };
				requirements = { ...requirements, valueProbes: { ...(requirements.valueProbes ?? {}), [`${event.command}|${event.path}|${event.method}`]: { ...rest, seq: event.seq } } };
			}
			break;
		case "probe.result":
			if (requirements) requirements = { ...requirements, probes: { ...(requirements.probes ?? {}), [`${event.taskId}#${event.check}`]: { seq: event.seq, ...event.probe } } };
			break;
		case "workspace.changed":
			fileChanges = [...(fileChanges ?? []), { seq: event.seq, ...(event.callId ? { callId: event.callId } : {}), changes: event.changes }];
			// A change no call of the run explains is news the model cannot have: say so in one line.
			// Changes its own calls made are silent state corrections (Working files re-pins them).
			// The harness's own restore (build.rollback) is told by its note, not as news from outside.
			if (!event.callId && event.by !== "harness" && event.changes.length) {
				const list = event.changes.slice(0, 8).map((c) => `${c.path} (${c.kind}${c.unsaved ? ", unsaved in the editor" : ""})`).join(", ");
				const more = event.changes.length > 8 ? ` and ${event.changes.length - 8} more` : "";
				push({ kind: "system", rule: "workspace.external-change", seq: event.seq, text: `Changed on disk by something other than your calls (the editor or another process): ${list}${more}. Your earlier view of these files is stale.` });
			}
			break;
		case "context.cleared":
			// Clear context drops what the model sees; the ledger, counters and the log stay. The server copy goes with it.
			fileChanges = undefined;
			harnessBuilds = undefined;
			compileHints = undefined;
			compileTogether = undefined;
			javaFindings = undefined;
			compileExcerpts = undefined;
			messages = [];
			recap = undefined;
			contextManifests = [];
			compactions = [];
			conversation = undefined;
			break;
		case "run.status":
			run = { status: event.status, ...(event.reason === undefined ? {} : { reason: event.reason }) };
			break;
		case "conversation.bound":
			conversation = { id: event.conversationId, provider: event.provider, model: event.model };
			break;
		case "conversation.sent":
			if (conversation) conversation = { ...conversation, inFlight: true };
			break;
		case "conversation.synced":
			if (conversation) conversation = { ...conversation, syncedSeq: event.throughSeq, boardHash: event.boardHash, inFlight: false };
			break;
		case "conversation.reset":
			conversation = undefined;
			break;
	}
	// Checks can run ahead of their owning task. Keep the evidence, but count
	// repeated repair attempts only while the same task is in focus.
	if (ledger !== state.ledger && requirements?.keyed && activeTask(ledger, requirements.runId)?.id !== activeTask(state.ledger, requirements.runId)?.id) {
		requirements = { ...requirements, focusSince: event.seq };
	}
	return { messages, ledger, counters, run, outcomes, history, strikes, prevVerdictClean, stripNext, ...(stripTool ? { stripTool } : {}), callShapes, recap, closeoutCovers, compactionFailures, verdicts, contextManifests, compactions, closeouts, conversation, ...(fileChanges ? { fileChanges } : {}), ...(harnessBuilds ? { harnessBuilds } : {}), ...(compileHints ? { compileHints } : {}), ...(compileTogether ? { compileTogether } : {}), ...(looks ? { looks } : {}), ...(said ? { said } : {}), ...(javaFindings ? { javaFindings } : {}), ...(compileExcerpts ? { compileExcerpts } : {}), ...(progress ? { progress } : {}), ...(requirements ? { requirements } : {}), ...(replyFiles !== undefined ? { replyFiles } : {}), ...(libraries ? { libraries } : {}), ...(userOwes?.length ? { userOwes } : {}), lastSeq: event.seq };
}

/** Paths a call was observed to create or modify on disk (`workspace.changed` attributed to it).
 *  Whatever tool made the change, these are real writes — evidence like a write_file on the path. */
export function observedWritesOf(state: HarnessState, callId: string): string[] {
	return (state.fileChanges ?? []).filter((r) => r.callId === callId).flatMap((r) => r.changes.filter((c) => c.kind !== "deleted").map((c) => c.path));
}

/** Calls with at least one observed write. */
export function observedWriteCallIds(state: HarnessState): Set<string> {
	return new Set((state.fileChanges ?? []).filter((r) => r.callId && r.changes.some((c) => c.kind !== "deleted")).map((r) => r.callId!));
}

/** Replays a whole log from scratch. */
export function project(events: readonly SessionEvent[]): HarnessState {
	return events.reduce(reduce, initialState());
}

export { openTasks };

/** The tool-call pairing contract (chat-completions, and OpenRouter's internal
 * responses→chat translation) requires an assistant's tool results to follow it
 * immediately and contiguously — but the projection emits in event order, and
 * harness notes (acceptance results, board updates) can land BETWEEN the results
 * of a multi-call turn. Reordering is lossless here: calls are all answered
 * (pairing is enforced upstream), so pulling each result up directly under its
 * assistant message changes nothing semantically — it only satisfies the wire. */
export function groupToolResults(messages: readonly Message[], opts: { serverSideHistory?: boolean; preserveActiveChain?: boolean } = {}): Message[] {
	const toolById = new Map<string, Message>();
	for (const m of messages) if (m.kind === "tool") toolById.set((m as { callId: string }).callId, m);
	// Orphan results — their assistant call message was compacted or reduced away
	// — can never satisfy the wire contract, whatever position they take. The
	// compaction digest is the sanctioned representation of that history, so the
	// orphan is dropped: a small information loss against a 400 killing the run.
	// (Measured: solar's pressure compaction split pairs at the boundary and the
	// provider rejected the request, ending the run.)
	const callableIds = new Set<string>();
	for (const m of messages) if (m.kind === "assistant") for (const c of m.toolCalls) callableIds.add(c.callId);
	const consumed = new Set<string>();
	const out: Message[] = [];
	for (const m of messages) {
		if (m.kind === "tool") {
			if (consumed.has((m as { callId: string }).callId)) continue;
			// Orphans are fatal on self-contained requests (chat, stateless
			// responses) but legal — required, even — in conversation deltas,
			// where the assistant message lives in the server-side history.
			if (!opts.serverSideHistory && !callableIds.has((m as { callId: string }).callId)) continue;
			out.push(m);
			continue;
		}
		out.push(m);
		if (m.kind !== "assistant") continue;
		for (const c of m.toolCalls) {
			const t = toolById.get(c.callId);
			if (t && !consumed.has(c.callId)) {
				consumed.add(c.callId);
				out.push(t);
			}
		}
	}
	return out;
}

/** The marker of a placeholder the harness once put in replayed write arguments (it no longer does: a past call is whole or
 *  gone, `wholeCallsOnly`). Models imitate their own history: measured
 *  2026-12-16 (qwen, twice) — the placeholder was written into the source file as its content. The
 *  loop refuses any write carrying this marker (see writeCarriesElisionMarker). */
export const ELIDED_ARG_MARKER = "elided-by-harness";
export const writeCarriesElisionMarker = (input: unknown): boolean => JSON.stringify(input ?? {}).includes(ELIDED_ARG_MARKER);
/**
 * The model's replies are never rewritten with harness text. An earlier version replaced old write calls with an
 * "[earlier: edit_file X — 1 edit(s), ok]" line inside the model's own message; the model learned that writing the
 * line IS editing (solar v21-r1: 12 replies carried it, one real edit was made between seq 240 and 404, and each
 * rebuild failed on the unchanged file). A past call is whole or gone (`wholeCallsOnly` in harnessProjection.ts). Such a line in a reply is therefore always the model's own text, and it claims a call
 * that never happened: these helpers find it (for the loop's note) and strip it from replayed history.
 */
const FABRICATED_CALL = /\[earlier: ([a-z_]+)\s*([^\s\]—]*)[^\]]*\]/g;

export function fabricatedCallLines(text: string): Array<{ line: string; tool: string; path?: string }> {
	return [...text.matchAll(FABRICATED_CALL)].map((m) => ({ line: m[0], tool: m[1]!, ...(m[2] && !m[2].startsWith("`") ? { path: m[2] } : {}) }));
}

export function stripFabricatedCallLines(text: string): string {
	return text.includes("[earlier: ") ? text.replace(FABRICATED_CALL, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim() : text;
}
