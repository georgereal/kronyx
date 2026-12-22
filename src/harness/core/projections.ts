/**
 * Projections (vscode-free): pure reducers over the session log. Replaying the
 * same events always yields the same state; nothing else is authoritative.
 */

import type { ImageInput, ProviderItems, RunStatus, SessionEvent, ToolCall } from "./contracts";
import { hashText, callFingerprint } from "./canonical";
import { isReadOnlyCommand } from "../tools/shellReadOnly";
import type { CallRecord } from "../defaults/loopControl";
import { applyLedgerEvent, describeTasks, emptyLedger, openTasks, type Ledger } from "./taskLedger";

export type Message =
	/** `prompt`: the user's own words, set while `text` also carries that run's injected context. `history`: a harness-pushed run index. */
	| { kind: "user"; text: string; seq: number; images?: ImageInput[]; prompt?: string; history?: true }
	| { kind: "assistant"; text: string; toolCalls: ToolCall[]; seq: number; providerItems?: ProviderItems }
	| { kind: "tool"; callId: string; name: string; ok: boolean; output: string; seq: number; envelope?: import("../../context").ToolResultEnvelope }
	/** `seq` is set for messages that come from log events; projected context lines (board, recap) have none.
	 *  `rule` names the harness rule that emitted a steer note, so the projection can decay or aggregate it. */
	| { kind: "system"; text: string; seq?: number; rule?: string };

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
	/** Mutating-evidence shape of each requested call, by callId — "write" or
	 *  "command". Counted into counters at successful finish; entries for answered
	 *  calls are inert. Powers the write-evidence finish check. */
	callShapes: Record<string, "write" | "command">;
	/** Model-written recap of the first `covers` messages; the messages themselves stay in the log. */
	recap?: { covers: number; text: string; scope?: "interaction_history" | "task_closeout" };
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
	lastSeq: number;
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
	if (name === "write_file" || name === "edit_file" || name === "append_file" || name === "insert_lines") return "write";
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
	let recap = state.recap;
	let compactionFailures = state.compactionFailures;
	let conversation = state.conversation;
	let fileChanges = state.fileChanges;
	const push = (message: Message) => {
		messages = [...messages, message];
	};
	switch (event.type) {
		case "harness.control": {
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
		case "user.input": {
			// Injected context (AGENTS.md, memory, IDE state) is current only for the newest run. Once a later run
			// brings its own, earlier inputs shrink to what the user typed, so a long session never replays N copies.
			const injected = event.prompt !== undefined && event.prompt !== event.text;
			if (injected) messages = messages.map((m) => {
				if (m.kind !== "user" || m.prompt === undefined) return m;
				const { prompt, ...rest } = m;
				return { ...rest, text: prompt };
			});
			push({ kind: "user", text: event.text, seq: event.seq, ...(event.images ? { images: event.images } : {}), ...(injected ? { prompt: event.prompt } : {}) });
			break;
		}
		case "run.history":
			// Replaced in place, never removed: a recap's `covers` is an index into this array.
			messages = messages.map((m) => (m.kind === "user" && m.history ? { ...m, text: "[earlier run index — a newer one follows]" } : m));
			push({ kind: "user", text: event.text, seq: event.seq, history: true });
			break;
		case "model.response":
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
					? { ...r, resultHash: hashText(event.output), ...(event.ok ? {} : { failSig: failureSignature(event.output) }), ...(!event.ok && (event.refused || /^(Refused by|Blocked:|Refused:)/.test(event.output)) ? { refused: true } : {}), ...(!event.ok && /The current content of .+ is below, exactly as it is now/.test(event.output) ? { refreshed: true } : {}) }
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
			// Reason-bearing transitions are harness verdicts the board can't explain — tell the model.
			if (event.reason) push({ kind: "system", text: `Task ${event.id} ${event.to}: ${event.reason}`, seq: event.seq });
			break;
		case "verifier.result":
			ledger = applyLedgerEvent(ledger, event, outcomes);
			push({ kind: "system", text: `Acceptance check for ${event.taskId} ${event.ok ? "passed" : "failed"}${event.detail ? `: ${event.detail}` : ""}`, seq: event.seq });
			if (event.command !== undefined) verdicts = [...verdicts, { command: event.command, seq: event.seq, ok: event.ok }];
			break;
		case "stop.refused":
			counters.refusals++;
			// Name the open work in words (title + step text), never by id. A refusal with no
			// open tasks behind it (finish-gate notes) says nothing here: its steer note carries the reason.
			if (event.openTaskIds.length) push({ kind: "system", text: `Open work remains:\n${describeTasks(ledger, event.openTaskIds).join("\n")}\nFinish it or state what blocks it.`, seq: event.seq });
			break;
		case "budget.warning":
			push({ kind: "system", text: `Input token budget at ${event.used} of ${event.limit}.`, seq: event.seq });
			break;
		case "steer.note":
			push({ kind: "system", text: event.text, seq: event.seq, rule: event.rule });
			break;
		case "test.rechecked":
			push({ kind: "system", rule: "acceptance.test-recheck", seq: event.seq, text: `Compilation passed after your edit. The harness reran the previously failing test command \`${event.command}\`: ${event.ok ? "PASSED" : "FAILED"}.${event.detail ? `\n${event.detail}` : ""}` });
			break;
		case "loop.verdict":
			// Observational verdicts measure what would have fired under a higher-
			// scaffolding tier without participating in the enforcement ladder.
			if (event.enforce === false) break;
			stripNext = event.level === "strip";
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
			// Logs written before runs stopped compacting on completion hold a task-closeout recap per run. It
			// replaced the whole conversation with a 2,200-char summary; the messages are still in the log, so
			// ignoring it gives those sessions their history back.
			if (event.scope !== "task_closeout") {
				compactionFailures = 0;
				recap = { covers: event.covers, text: event.text, ...(event.scope ? { scope: event.scope } : {}) };
			}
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
			// Pre-change logs only: the server conversation was rebound after a closeout compaction.
			if (event.record.scope === "task_closeout") conversation = undefined;
			break;
		case "context.closeout":
			closeouts = [...closeouts, event.record].slice(-100);
			// The next run starts with clean loop control: repeating a command an earlier run ran is not a loop.
			history = [];
			strikes = 0;
			prevVerdictClean = false;
			stripNext = false;
			break;
		case "execution.state_snapshotted":
		case "model.request":
		case "symbol.probe":
			// Observability-only capture — never projected into model-facing state.
			break;
		case "workspace.changed":
			fileChanges = [...(fileChanges ?? []), { seq: event.seq, ...(event.callId ? { callId: event.callId } : {}), changes: event.changes }];
			// A change no call of the run explains is news the model cannot have: say so in one line.
			// Changes its own calls made are silent state corrections (Working files re-pins them).
			if (!event.callId && event.changes.length) {
				const list = event.changes.slice(0, 8).map((c) => `${c.path} (${c.kind}${c.unsaved ? ", unsaved in the editor" : ""})`).join(", ");
				const more = event.changes.length > 8 ? ` and ${event.changes.length - 8} more` : "";
				push({ kind: "system", rule: "workspace.external-change", seq: event.seq, text: `Changed on disk by something other than your calls (the editor or another process): ${list}${more}. Your earlier view of these files is stale.` });
			}
			break;
		case "context.cleared":
			// Clear context drops what the model sees; the ledger, counters and the log stay. The server copy goes with it.
			fileChanges = undefined;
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
	return { messages, ledger, counters, run, outcomes, history, strikes, prevVerdictClean, stripNext, callShapes, recap, compactionFailures, verdicts, contextManifests, compactions, closeouts, conversation, ...(fileChanges ? { fileChanges } : {}), lastSeq: event.seq };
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
	if (opts.serverSideHistory) return out;
	if (opts.preserveActiveChain) {
		const start = Math.max(0, out.map((m) => m.kind).lastIndexOf("user"));
		return [...collapseOldWrites(out.slice(0, start)), ...out.slice(start)];
	}
	return collapseOldWrites(out);
}

/** Tools whose call arguments carry whole-file/hunk text the file itself now holds. */
const BULKY_INPUT_TOOLS = new Set(["write_file", "edit_file", "append_file", "insert_lines", "file_editor", "apply_patch", "multi_edit"]);
/** Assistant turns (from the end) whose call arguments stay verbatim. */
export const KEEP_RECENT_CALL_TURNS = 2;
/** Marks a replayed write argument the harness elided. Models imitate their own history: measured
 *  2026-12-16 (qwen, twice) — the placeholder was written into the source file as its content. The
 *  loop refuses any write carrying this marker (see writeCarriesElisionMarker). */
export const ELIDED_ARG_MARKER = "elided-by-harness";
export const writeCarriesElisionMarker = (input: unknown): boolean => JSON.stringify(input ?? {}).includes(ELIDED_ARG_MARKER);
/** Old edit fragments (old_text/new_text) are 200-1200 chars each and add up; the file holds the result. */
const ELIDE_OVER_CHARS = 200;

function elideStrings(v: unknown): unknown {
	// No truncated prefix: cut-off text reads as a failed/partial write (measured
	// r4: the model told itself "my write_file only partially wrote the content" and
	// rewrote a complete file). The stub states completeness and where the copy is.
	if (typeof v === "string") return v.length > ELIDE_OVER_CHARS ? `[${ELIDED_ARG_MARKER}: ${v.split("\n").length} lines, ${v.length} chars were written in full; this is a history placeholder, NOT file content. The file holds the real text: read_file or Working files for the current copy]` : v;
	if (Array.isArray(v)) return v.map(elideStrings);
	if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, elideStrings(x)]));
	return v;
}

/**
 * Older write/edit calls leave history as calls. Each one (and its result) becomes a short line in its
 * turn's text — "[earlier: write_file src/R.java — 179 lines, ok]" — and the current file content lives in
 * Working files. Measured 2026-12-16 (qwen, 4 times in one run): with placeholder-filled write calls in
 * history the model imitated their shape and sent the placeholder itself as the new file content. With no
 * such calls left to copy, there is nothing to imitate. The newest KEEP_RECENT_CALL_TURNS turns stay
 * verbatim; removing a call together with its result keeps tool pairing intact. The turn's provider
 * items are dropped so the responses slice rebuilds it from the shortened text instead of replaying it.
 */
export function collapseOldWrites(messages: Message[]): Message[] {
	const assistantIdx = messages.flatMap((m, i) => (m.kind === "assistant" ? [i] : []));
	const cutoff = assistantIdx.length > KEEP_RECENT_CALL_TURNS ? assistantIdx[assistantIdx.length - KEEP_RECENT_CALL_TURNS]! : -1;
	if (cutoff < 0) return messages;
	const results = new Map<string, Extract<Message, { kind: "tool" }>>();
	for (const m of messages) if (m.kind === "tool") results.set(m.callId, m);
	const removed = new Set<string>();
	const out: Message[] = [];
	messages.forEach((m, i) => {
		if (m.kind === "tool") {
			if (!removed.has(m.callId)) out.push(m);
			return;
		}
		if (m.kind !== "assistant" || i >= cutoff || !m.toolCalls.some((c) => BULKY_INPUT_TOOLS.has(c.name))) {
			out.push(m);
			return;
		}
		const lines: string[] = [];
		const kept: ToolCall[] = [];
		for (const c of m.toolCalls) {
			if (!BULKY_INPUT_TOOLS.has(c.name)) {
				kept.push(c);
				continue;
			}
			removed.add(c.callId);
			const input = (c.input ?? {}) as { path?: unknown; content?: unknown; edits?: unknown };
			const what = typeof input.content === "string" ? `${input.content.split("\n").length} lines` : Array.isArray(input.edits) ? `${input.edits.length} edit(s)` : "change";
			const r = results.get(c.callId);
			const outcome = !r ? "no result" : r.ok ? "ok" : `failed: ${r.output.split("\n")[0]!.slice(0, 120)}`;
			lines.push(`[earlier: ${c.name} ${typeof input.path === "string" ? input.path : ""} — ${what}, ${outcome}]`.replace(/  +/g, " "));
		}
		const { providerItems: _dropped, ...rest } = m;
		out.push({ ...rest, text: [m.text, ...lines].filter(Boolean).join("\n"), toolCalls: kept });
	});
	return out;
}

/**
 * Replayed history re-pays every byte each turn. Results are already digested,
 * but the model's own write calls carry whole files as arguments — measured
 * 2026-12-16 (qwen, lean r3): function_call items were 74% of the wire at turn
 * 51 (118k of 160k chars) from 9 whole-file rewrites, while the harness's own
 * estimate saw 14.8k tokens against 35.7k billed. The file on disk (and the
 * write result's echo) is the durable copy; only the newest turns keep full text.
 */
export function elideOldCallInputs(messages: Message[]): Message[] {
	const assistantIdx = messages.flatMap((m, i) => (m.kind === "assistant" ? [i] : []));
	const cutoff = assistantIdx.length > KEEP_RECENT_CALL_TURNS ? assistantIdx[assistantIdx.length - KEEP_RECENT_CALL_TURNS]! : -1;
	if (cutoff < 0) return messages;
	return messages.map((m, i) => {
		if (m.kind !== "assistant" || i >= cutoff) return m;
		const bulky = (name: string) => BULKY_INPUT_TOOLS.has(name);
		if (!m.toolCalls.some((c) => bulky(c.name))) return m;
		const toolCalls = m.toolCalls.map((c) => (bulky(c.name) ? { ...c, input: elideStrings(c.input) } : c));
		let providerItems = m.providerItems;
		if (providerItems) {
			providerItems = {
				...providerItems,
				items: providerItems.items.map((it) => {
					const item = it as { type?: unknown; name?: unknown; arguments?: unknown };
					if (item?.type !== "function_call" || typeof item.name !== "string" || !bulky(item.name) || typeof item.arguments !== "string") return it;
					try {
						return { ...item, arguments: JSON.stringify(elideStrings(JSON.parse(item.arguments))) };
					} catch {
						return it;
					}
				}),
			};
		}
		return { ...m, toolCalls, ...(providerItems ? { providerItems } : {}) };
	});
}
