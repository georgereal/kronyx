/**
 * Projections (vscode-free): pure reducers over the session log. Replaying the
 * same events always yields the same state; nothing else is authoritative.
 */

import type { ImageInput, ProviderItems, RunStatus, SessionEvent, ToolCall } from "./contracts";
import { hashText, callFingerprint } from "./canonical";
import { isReadOnlyCommand } from "../tools/shellReadOnly";
import type { CallRecord } from "../defaults/loopControl";
import { applyLedgerEvent, emptyLedger, openTasks, type Ledger } from "./taskLedger";

export type Message =
	| { kind: "user"; text: string; seq: number; images?: ImageInput[] }
	| { kind: "assistant"; text: string; toolCalls: ToolCall[]; seq: number; providerItems?: ProviderItems }
	| { kind: "tool"; callId: string; name: string; ok: boolean; output: string; seq: number; envelope?: import("../../context").ToolResultEnvelope }
	/** `seq` is set for messages that come from log events; projected context lines (board, recap) have none. */
	| { kind: "system"; text: string; seq?: number };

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
export function failureSignature(output: string): string {
	const firstLines = output.split("\n").slice(0, 3).join(" ");
	return hashText(firstLines.toLowerCase().replace(/[0-9a-f]{6,}|\d+/g, "#").replace(/\s+/g, " ").slice(0, 160));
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
	lastSeq: number;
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
	let recap = state.recap;
	let closeoutCovers = state.closeoutCovers;
	let compactionFailures = state.compactionFailures;
	let conversation = state.conversation;
	const push = (message: Message) => {
		messages = [...messages, message];
	};
	switch (event.type) {
		case "user.input":
			push({ kind: "user", text: event.text, seq: event.seq, ...(event.images ? { images: event.images } : {}) });
			break;
		case "run.history":
			push({ kind: "user", text: event.text, seq: event.seq });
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
				r.callId === event.callId ? { ...r, resultHash: hashText(event.output), ...(event.ok ? {} : { failSig: failureSignature(event.output) }) } : r,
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
			push({ kind: "system", text: `Open work remains: ${event.openTaskIds.join(", ")}. Finish it or state what blocks it.`, seq: event.seq });
			break;
		case "budget.warning":
			push({ kind: "system", text: `Input token budget at ${event.used} of ${event.limit}.`, seq: event.seq });
			break;
		case "steer.note":
			push({ kind: "system", text: event.text, seq: event.seq });
			break;
		case "loop.verdict":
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
			break;
		case "context.manifest":
			contextManifests = [...contextManifests, event.manifest].slice(-200);
			break;
		case "context.compaction":
			compactions = [...compactions, event.record].slice(-100);
			history = [];
			strikes = 0;
			prevVerdictClean = false;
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
		case "context.cleared":
			// Clear context drops what the model sees; the ledger, counters and the log stay. The server copy goes with it.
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
	return { messages, ledger, counters, run, outcomes, history, strikes, prevVerdictClean, callShapes, recap, closeoutCovers, compactionFailures, verdicts, contextManifests, compactions, closeouts, conversation, lastSeq: event.seq };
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
export function groupToolResults(messages: readonly Message[], opts: { serverSideHistory?: boolean } = {}): Message[] {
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
