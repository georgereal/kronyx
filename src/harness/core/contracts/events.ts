/**
 * Session event schema (vscode-free). Durable facts about a session — everything
 * else the harness knows is a projection of these. One schema for the UI,
 * persistence, replay and resume across every provider.
 */

import type { ApiChange } from "../../../languages/engine/callers";
import type { EditBase } from "../../../tools/editCapture";
import { expectArray, expectBoolean, expectInteger, expectObject, expectOneOf, expectString, expectStringArray, SchemaError } from "./parse";
import { parseStep, parseTask, STEP_STATUSES, TASK_STATUSES } from "./tasks";
import type { Step, StepStatus, Task, TaskStatus } from "./tasks";
import type { LoopDetectorConfig } from "./ports";
import type { CompactionRecord, ContextManifest, TaskCloseoutRecord, ToolResultEnvelope } from "../../../context";
import { parseRunControl, type RunControl } from "../../control/types";
import type { CodeFinding, EmptyOrigin, FixPart, StartedProgram, Together } from "../../../languages";
import type { FollowedCall } from "../../../languages/engine/follow";

const togetherOf = (o: Record<string, unknown>): Together => ({
	builds: o.builds === true,
	...(Array.isArray(o.left) ? { left: (o.left as Array<Record<string, unknown>>).map((e) => ({ path: String(e?.path ?? ""), line: Number(e?.line) || 0, message: String(e?.message ?? "") })) } : {}),
	...(typeof o.elsewhere === "number" ? { elsewhere: o.elsewhere } : {}),
});

/** Where a failed example printed its first message, and where the value it rejected came from (`printSiteOf`). */
/** A failing check's row-drop site and the harness's call of its gating method on the real rows (tools/rowDrop.ts). */
export interface RowProbe {
	path: string;
	method: string;
	declLine: number;
	loopLine: number;
	loopText: string;
	callLine: number;
	callText: string;
	gateLine: number;
	gate: string;
	gateKind: "keep" | "drop";
	silent: boolean;
	/** How many rows the check expected (the rows the reader prints). */
	expected: number;
	inputs: Array<{ value: string; returned?: string; kept?: boolean }>;
}

export interface ExampleSite {
	path: string;
	line: number;
	from: number;
	lines: string[];
	note?: string;
	cause?: { method: string; callLine: number; condition: string; from: number; lines: string[]; expected?: string };
}

export interface ToolCall {
	callId: string;
	/** Present only when an ambiguous provider id needed a local execution id. */
	idObservation?: { kind: "missing" | "duplicate" | "reused"; providerId: string | null };
	name: string;
	input: unknown;
}

/** Provider output items of one response, replayed verbatim (reasoning, compaction) only to the model that produced them. */
export interface ProviderItems {
	providerId: string;
	modelId: string;
	items: unknown[];
}

/** Exact provider-boundary capture for one successful model invocation. The
 *  request is the JSON body actually accepted by the endpoint; for Responses
 *  the response is the terminal response.completed object (not SSE deltas).
 *  Chat completions have no terminal aggregate in streaming mode, so that
 *  shape carries a reconstructed final completion object instead. */
export interface WireCapture {
	shape: "responses" | "conversations" | "chat";
	endpoint: string;
	request: Record<string, unknown>;
	response?: Record<string, unknown>;
	responseMode: "terminal" | "reconstructed";
}

export interface Usage {
	inputTokens: number;
	outputTokens: number;
	cachedTokens: number;
}

export const RUN_STATUSES = ["running", "completed", "paused", "failed"] as const;
export const LIBRARY_STATUS = ["asked", "needed", "declined", "unknown", "added", "left"] as const;
export interface LibraryStep { name: string; registry: string; status: (typeof LIBRARY_STATUS)[number]; version?: string; about?: string; needs?: string; add?: string; why?: string; near?: string[] }

export type RunStatus = (typeof RUN_STATUSES)[number];

export const LOOP_LEVELS = ["none", "warn", "block", "strip", "pause"] as const;
export type LoopLevel = (typeof LOOP_LEVELS)[number];

/** A run of the program stopped where it gave up: the file and lines around it, and the variables in scope there. */
export interface StoppedRun { path: string; line: number; method: string; from: number; lines: string[]; values: Array<{ name: string; value: string }>; /** The empty value it gave up on, and where that came from. */ origin?: EmptyOrigin; /** The exception that ended it, thrown on that line. */ thrown?: string }

const stoppedRun = (v: unknown): { stopped: StoppedRun } | undefined => {
	const s = v as Partial<StoppedRun> | undefined;
	if (!s || typeof s !== "object" || typeof s.path !== "string" || typeof s.line !== "number" || typeof s.from !== "number" || !Array.isArray(s.lines) || !Array.isArray(s.values)) return undefined;
	const values = s.values.filter((x) => x && typeof x.name === "string" && typeof x.value === "string").map((x) => ({ name: x.name, value: x.value }));
	const o = s.origin;
	const origin: EmptyOrigin | undefined = o && typeof o === "object" && typeof o.name === "string" && typeof o.line === "number"
		? { name: o.name, line: o.line, ...(typeof o.call === "string" ? { call: o.call } : {}), ...(typeof o.path === "string" ? { path: o.path } : {}), ...(typeof o.declared === "number" ? { declared: o.declared } : {}), ...(Array.isArray(o.fills) ? { fills: o.fills.filter((n) => typeof n === "number") } : {}) }
		: undefined;
	return { stopped: { path: s.path, line: s.line, method: String(s.method ?? ""), from: s.from, lines: s.lines.map(String), values, ...(origin ? { origin } : {}), ...(typeof s.thrown === "string" ? { thrown: s.thrown } : {}) } };
};

/** Durable facts about a session. Everything else the harness knows is a projection of these. */
export type EventBody =
	| { type: "user.input"; text: string; prompt?: string; images?: ImageInput[]; /** Nobody decided anything with it: an unattended host's standing answer, or the Continue button. */ auto?: boolean }
	| { type: "run.system"; text: string }
	/** Earlier runs in this workspace, pushed at run start as a compact index —
	 *  the prompt stays primary; history is awareness with drill-down tools.
	 *  Text is the whole payload: one line per run plus how to pull details. */
	| { type: "run.history"; text: string }
	/** Project facts the harness read before the model's first turn (PLAN-026 phase 4). `text` is the whole block;
	 *  `files` names each core file's block inside it, which the projection swaps for a pointer once the file changes. */
	| { type: "run.facts"; text: string; files?: Array<{ path: string; block: string }>; checkExample?: string }
	| { type: "model.response"; turn: number; text: string; toolCalls: ToolCall[]; usage?: Usage; reasoning?: string; responseId?: string; upstream?: string; providerItems?: ProviderItems }
	/** Observability-only exact provider-boundary exchange — never projected, never model-facing. */
	| { type: "model.wire"; turn: number; purpose?: string; wire: WireCapture; text: string; toolCalls: ToolCall[]; usage?: Usage; reasoning?: string; responseId?: string }
	/** Observability-only capture of the exact messages sent on one model invocation — never projected, never model-facing. `system` is set only when the call uses a non-run system prompt (planning/recap). */
	| { type: "model.request"; turn: number; payloadMode: string; purpose?: string; system?: string; messages: unknown[]; tools?: string[]; hiddenTools?: string[]; stripped?: boolean; implementationStartLocked?: boolean; controls?: { toolChoice?: string; reasoningEffort?: string; why?: string } }
	| { type: "tool.requested"; callId: string; name: string; input: unknown }
	| { type: "tool.finished"; editBase?: EditBase; callId: string; name: string; ok: boolean; output: string; usage?: Usage; envelope?: ToolResultEnvelope; evidenceRef?: string; refused?: boolean }
	| { type: "task.created"; task: Task; usage?: Usage }
	| { type: "task.updated"; id: string; to: TaskStatus; reason?: string }
	| { type: "task.removed"; id: string }
	| { type: "task.adopted"; id: string }
	| { type: "step.added"; taskId: string; step: Step }
	| { type: "step.updated"; taskId: string; stepId: string; to: StepStatus; callIds: string[]; reason?: string }
	| { type: "verifier.result"; taskId: string; ok: boolean; detail: string; command?: string }
	| { type: "test.rechecked"; command: string; failedSeq: number; writeSeq: number; ok: boolean; detail: string }
	| { type: "stop.refused"; openTaskIds: string[] }
	| { type: "budget.warning"; kind: "input_tokens"; used: number; limit: number }
	| { type: "steer.note"; rule: string; text: string; latencyMs?: number; /** What to do about it, for the Next line: until something is built, or a file changes. */ move?: string }
	/** `about: "continue"` marks a harness decision point (budget, turn limit, no progress) — not a question about the work. */
	| { type: "user.question"; questions: Array<{ question: string; options?: string[] }>; about?: "continue" }
	| { type: "context.recap"; covers: number; text: string; usage?: Usage; scope?: "interaction_history" | "task_closeout" }
	| { type: "context.manifest"; manifest: ContextManifest }
	| { type: "context.compaction"; record: CompactionRecord }
	| { type: "context.closeout"; record: TaskCloseoutRecord }
	| { type: "execution.state_snapshotted"; stateVersion: number; eventCursor: number; stateHash: string; storeRef?: string }
	| { type: "context.cleared" }
	| { type: "context.compaction_failed"; error: string; consecutive: number }
	| { type: "loop.verdict"; level: LoopLevel; fingerprint: string; reason?: string; /** False means observational only — the level was detected but intentionally not enforced under the frozen run control. Absent in older logs means enforced. */ enforce?: boolean }
	| { type: "harness.control"; control: RunControl }
	/** A failure the harness caught and kept going past. Recorded so it is visible, never silent. */
	| { type: "harness.error"; site: string; message: string }
	/** Observability-only record of one SymbolProbe attempt — never projected, never model-facing.
	 *  Without it a silent probe (cold language server, timeout, empty completions) is
	 *  indistinguishable from the probe never running (run 7a84ceaf: zero symbol-facts
	 *  notes with zero evidence of why). */
	| { type: "symbol.probe"; path: string; line: number; symbol?: string; outcome: "facts" | "empty" | "error"; latencyMs: number; members?: number; receiverMembers?: number; matches?: number }
	| { type: "research.requested"; subject: string; trigger: string; signature: string }
	| { type: "research.facts"; subject: string; source: "web" | "none"; facts: string; citations: string[]; latencyMs: number; signature: string }
	/** Files observed changed on disk at a call boundary (WorkspaceObserver). `callId` names the
	 *  mutating call that ran since the last observation; absent = no call of the run explains the
	 *  change (editor, another process). `content` carries a changed tracked file's new text when it
	 *  is small enough to re-pin without a read. */
	| { type: "workspace.changed"; callId?: string; by?: "harness"; changes: WorkspaceChange[] }
	/** A check's outcome as progress: its key (family + test filter), its rank ([stage, score], higher is
	 *  better), whether it beat every earlier run of that key in this run, and the session's input tokens
	 *  at that point — so the tokens spent since the last improvement are derivable from the log alone. */
	| { type: "progress.checked"; callId: string; key: string; rank: [number, number]; improved: boolean; inputTokens: number }
	/** The request's requirements, locked once per run: each item, the check commands it names, and the files
	 *  it says stay unchanged with their hash at run start. The board is the model's plan; this is the spec. */
	/** `keyed`: requirements are judged by the checks of the tasks that cover them (PLAN-026), so the model is
	 *  shown every requirement's id and status from the start. */
	| { type: "requirements.set"; requirements: RequirementRecord[]; keyed?: boolean }
	/** A requirement's status changed, judged from evidence (check results after the latest source edit,
	 *  protected-file hashes). `reason` says what decided it, in user language. */
	| ({ type: "verification.observed" } & import("../../verification/independent").Observation)
	/** The tests a test file held before the run first wrote it; none when the run made the file. What fails later is then
	 *  known to be the run's own test or one that was there. */
	/** What the model said in its plan that a requirement comes down to, for a request in plain sentences. */
	| { type: "requirements.points"; points: Record<string, string[]> }
	| { type: "tests.before"; path: string; names: string[] }
	/** A library the plan needs and the project does not have. asked: the user decides; needed: to be added now; declined: the
	 *  user said no; unknown: its registry has no such name; added: the project names it; left: not added, and not asked for
	 *  any longer. `add` is the instruction for it. */
	| ({ type: "library.step" } & LibraryStep)
	/** What the plan says only the user can give. */
	| { type: "user.owes"; items: string[] }
	| { type: "requirement.status"; id: string; status: "open" | "met" | "unmet" | "unconfirmed"; reason: string }
	/** The harness ran a task's `run` completion check (PLAN-026): `ok` is whether its output and exit met the
	 *  check's expectation, `detail` the output it judged. `check` is the check's index in the task's checks. */
	| { type: "check.result"; exitCode?: number; taskId: string; check: number; command: string; ok: boolean; /** Only what the plan itself made up is missing: no verdict, the model compares. */ guess?: true; detail: string; /** The part of the output that came on stderr, when the host tells. */ stderr?: string; /** Where the run gave up, and what its variables held (a failed check of the program). */ stopped?: StoppedRun; /** The lines that led to the wrong output, with their values, from a recorded run. */ traced?: string }
	/** Where a failing run check's rows were dropped (tools/rowDrop.ts): the loop over the printed rows, the method
	 *  called on each, the condition deciding `.add(`, and what the harness got calling that method on the real rows
	 *  (nemotron adv-v10-plan-r29: every row dropped by `parseFormattedSizeBack(line) >= 0`, and nothing said so). */
	| { type: "probe.result"; taskId: string; check: number; probe: RowProbe }
	/** The harness called the method a failing check's value trace names on the right value (tools/valueMismatch.ts):
	 *  `right` is whether it returned the expected value. A method is blamed in Next only when it did not
	 *  (nemotron adv-v10-plan-r30: `formatSize` was named for 14 turns and was right). */
	| { type: "value.probe"; command: string; path: string; method: string; input: string; returned: string; expected: string; right: boolean; /** Why it is wrong, when the code shows it. */ why?: string }
	/** A failing check's options have no effect: the run printed what it prints without them. `first`: the same run with the
	 *  options in front of the inputs, and whether it then passes the check. `from`-`end`: the loop that reads them, `stop` the
	 *  line that ends it early (tools/optionOrder.ts). */
	| { type: "options.probe"; command: string; options: string[]; first?: { differs: boolean; passes: boolean }; path?: string; from?: number; end?: number; stop?: number }
	/** What the program prints for a command a failing test starts (`launch` is how the test starts it). Run by the harness
	 *  after a red test run, once per change: the test keeps the output to itself (languages/java/testLaunch.ts). */
	| { type: "test.probe"; path: string; test: string; command: string; args: string[]; exitCode?: number; output: string; nameless?: { method: string; line: number; add: string; own: boolean }; wants: string[] }
	/** A failing test run once more by the harness, with what the program it starts was given and printed each time. */
	| { type: "test.record"; path: string; cls: string; test: string; command: string; runs: StartedProgram[] }
	/** A failing test run once more by the harness, which followed it through the project's code: the lines that ran and what
	 *  their variables held (languages/engine/follow.ts). */
	/** What the project's own tests saw before the run's edits and see on the code now, where the two differ; empty: they do not. */
	/** Lines that still use what the run took away or changed, as the code is now; empty when none is left. */
	| { type: "callers.left"; changes: ApiChange[] }
	| { type: "behavior.compared"; text: string; /** Lines of the old code with no counterpart in the new (engine/dropped.ts). */ lost?: string }
	| { type: "test.followed"; path: string; cls: string; test: string; command: string; text: string; /** The whole record the text was chosen from. */ calls?: FollowedCall[]; /** The same command on the same code passed this time. */ passed?: true; /** It passed alone, and the whole command failed for it again. */ alone?: true }
	/** What the harness looked up after a failed command, with a command that only reads or from the files (languages/looks.ts).
	 *  `after`: the command that failed; `command`: the one that answered, empty when files were read. */
	/** The `Next:` the model was given (its key: the text without numbers), how often in a row, and how often without an edit. */
	| { type: "next.said"; key: string; times: number; idle: number }
	| { type: "look.result"; after: string; command: string; text: string }
	/** Where the method the plan's later tasks build on stands, judged when the first task's checks pass and after each edit
	 *  while it is owed. `waived`: the harness stopped waiting for it. */
	| { type: "design.shared"; taskId: string; signature: string; status: "missing" | "private" | "unused" | "ok" | "waived"; name?: string; path?: string; line?: number }
	/** The request's own example run by the harness after a passing build that followed a source edit: the program's
	 *  output as a fact, never a verdict (nemotron adv-v10-plan-r5: sizes printed 0 and --top=3 picked the wrong rows,
	 *  and nothing showed the model the program's output). */
	| { type: "example.result"; command: string; exitCode?: number; ok: boolean; output: string; stderr?: string; site?: ExampleSite }
	/** What a failed build's compile errors mean, read from the source (languages/java/compileHints.ts). `forSeq` is the failing
	 *  build: the model's tool.finished or the harness's harness.check. */
	| { type: "compile.hints"; forSeq: number; hints: Array<{ path: string; line: number; error: string; fix: string; source?: string; also?: number[]; parts?: FixPart[]; basis?: "compiled" | "read"; behind?: true }>; together?: Together; excerpts?: Array<{ path: string; from: number; lines: string[] }> }
	/** What the JDK's compiler API says about the run's Java files after an edit (languages/java/javaCheck.ts): methods a type does
	 *  not have, and variables filled or updated and never read. Each event replaces the one before it; `files` is what was read. */
	| { type: "java.findings"; files: string[]; findings: CodeFinding[]; durationMs?: number }
	/** What a shell command's segments are for: one role per segment (verify, write, scratch, run, read, search, echo, other),
	 *  with the workspace files and outside paths each writes. Recorded for every shell call so runs can be analysed by purpose. */
	| { type: "shell.plan"; callId: string; command: string; roles: Array<{ text: string; role: string; writes: string[]; scratch: string[] }> }
	/** A check the harness ran on its own after edits (observability only, never projected to the model): the post-edit
	 *  build per tool batch. `skipped` says why it did not run; `purged` counts IDE stub class files removed first. */
	| { type: "harness.check"; check: string; files: string[]; command?: string; ok?: boolean; skipped?: string; purged?: number; durationMs?: number; output?: string }
	| { type: "run.status"; status: RunStatus; reason?: string }
	/** A server-side conversation was created for this session. Bound to one provider and model. */
	| { type: "conversation.bound"; conversationId: string; provider: string; model: string }
	/** A request is about to go to the conversation. Logged before the call, so a crash mid-request is detectable. */
	| { type: "conversation.sent"; throughSeq: number }
	/** The conversation holds every event up to `throughSeq`, including the response just logged. */
	| { type: "conversation.synced"; throughSeq: number; responseId?: string; boardHash?: string }
	/** The conversation is dropped; the next request binds a new one and replays the log. */
	| { type: "conversation.reset"; reason: string };

/** An attached image, base64 in the log so recovery keeps it. */
export interface ImageInput {
	mediaType: string;
	base64: string;
}

export type EventType = EventBody["type"];

export interface EventMeta {
	seq: number;
	at: number;
	runId: string;
}

/** One requirement of the request, as `requirements.set` records it. */
export interface RequirementRecord {
	id: string;
	text: string;
	checks: string[];
	protects: Array<{ name: string; path: string; hash: string; textHash?: string }>;
	/** The names and examples it states that no file had when the run began: only these can be missing later. One the
	 *  project had is there to be used, renamed or taken out. */
	brings?: string[];
}

export interface WorkspaceChange {
	path: string;
	kind: "modified" | "created" | "deleted";
	hash?: string;
	content?: string;
	/** Observed in an editor buffer that is not saved yet: disk still holds the older text. */
	unsaved?: boolean;
	/** Lines added and removed against the text last observed for the file (a created file: all its lines);
	 *  absent when the earlier text was not captured (binary, over the content cap, first sight). */
	added?: number;
	removed?: number;
	/** The calling file tool's own path: the tool reported this change itself, so it is not counted twice. */
	ownTool?: boolean;
}

export type SessionEvent = EventBody & EventMeta;
/** What callers hand to the log; the log stamps `seq` and `at`. */
export type NewEvent = EventBody & { runId: string };

export function parseToolCall(value: unknown, path = "toolCall", rawWire = false): ToolCall {
	const o = expectObject(value, path);
	const observation = o.idObservation === undefined ? undefined : expectObject(o.idObservation, `${path}.idObservation`);
	return {
		callId: expectString(o.callId, `${path}.callId`, { allowEmpty: rawWire }), name: expectString(o.name, `${path}.name`), input: o.input,
		...(observation ? { idObservation: {
			kind: expectOneOf(observation.kind, ["missing", "duplicate", "reused"] as const, `${path}.idObservation.kind`),
			providerId: observation.providerId === null ? null : expectString(observation.providerId, `${path}.idObservation.providerId`),
		} } : {}),
	};
}

function parseUsage(value: unknown, path: string): Usage {
	const o = expectObject(value, path);
	return {
		inputTokens: expectInteger(o.inputTokens, `${path}.inputTokens`),
		outputTokens: expectInteger(o.outputTokens, `${path}.outputTokens`),
		cachedTokens: expectInteger(o.cachedTokens, `${path}.cachedTokens`),
	};
}

const EVENT_TYPES: readonly EventType[] = [
	"run.system",
	"run.history",
	"run.facts",
	"user.input",
	"model.request",
	"model.response",
	"model.wire",
	"tool.requested",
	"tool.finished",
	"task.created",
	"task.updated",
	"task.removed",
	"task.adopted",
	"step.added",
	"step.updated",
	"verifier.result",
	"test.rechecked",
	"stop.refused",
	"budget.warning",
	"steer.note",
	"user.question",
	"context.recap",
	"context.manifest",
	"context.compaction",
	"context.closeout",
	"execution.state_snapshotted",
	"context.cleared",
	"context.compaction_failed",
	"loop.verdict",
	"harness.control",
	"harness.error",
	"symbol.probe",
	"research.requested",
	"research.facts",
	"workspace.changed",
	"progress.checked",
	"requirements.set",
	"verification.observed",
	"requirements.points",
	"tests.before",
	"library.step",
	"user.owes",
	"requirement.status",
	"check.result",
	"probe.result",
	"value.probe",
	"options.probe",
	"test.probe",
	"test.record",
	"test.followed",
	"callers.left",
	"behavior.compared",
	"next.said",
	"look.result",
	"example.result",
	"design.shared",
	"compile.hints",
	"java.findings",
	"shell.plan",
	"harness.check",
	"run.status",
	"conversation.bound",
	"conversation.sent",
	"conversation.synced",
	"conversation.reset",
];

function parseProviderItems(value: unknown, path: string): ProviderItems {
	const o = expectObject(value, path);
	if (!Array.isArray(o.items)) throw new SchemaError(`${path}.items: expected an array`);
	return { providerId: expectString(o.providerId, `${path}.providerId`), modelId: expectString(o.modelId, `${path}.modelId`), items: o.items };
}

function parseWireCapture(value: unknown, path: string): WireCapture {
	const o = expectObject(value, path);
	return {
		shape: expectOneOf(o.shape, ["responses", "conversations", "chat"], `${path}.shape`),
		endpoint: expectString(o.endpoint, `${path}.endpoint`),
		request: expectObject(o.request, `${path}.request`),
		...(o.response === undefined ? {} : { response: expectObject(o.response, `${path}.response`) }),
		responseMode: expectOneOf(o.responseMode, ["terminal", "reconstructed"], `${path}.responseMode`),
	};
}

function parseImages(value: unknown): ImageInput[] {
	if (!Array.isArray(value)) throw new SchemaError("event.images: expected an array");
	return value.map((v, i) => {
		const o = expectObject(v, `event.images[${i}]`);
		return { mediaType: expectString(o.mediaType, `event.images[${i}].mediaType`), base64: expectString(o.base64, `event.images[${i}].base64`) };
	});
}


const VERIFICATION_STATUSES = ["verified", "observed", "inferred", "unverified", "stale"] as const;
const TOOL_ENVELOPE_STATUSES = ["completed", "failed", "interrupted"] as const;
const RETENTION_CLASSES = ["critical", "active", "compactable", "ephemeral"] as const;
const CALL_PURPOSES = ["planning", "exploration", "implementation", "debugging", "test-analysis", "review", "verification", "final-response", "general"] as const;
const PAYLOAD_MODES = ["full", "conversation-bind", "conversation-delta", "legacy-projection"] as const;
const COMPACTION_AUTHORITIES = ["local", "provider", "none"] as const;
const ESTIMATION_METHODS = ["tokenizer", "provider", "chars-estimate"] as const;
const COMPACTION_SCOPES = ["tool_output", "interaction_history", "task_milestone", "task_closeout", "repository_context"] as const;

function parseComponentVersions(value: unknown, path: string): import("../../../context").ComponentVersions {
	const o = expectObject(value, path);
	return {
		taskSummaryVersion: expectInteger(o.taskSummaryVersion, `${path}.taskSummaryVersion`),
		planVersion: expectInteger(o.planVersion, `${path}.planVersion`),
		decisionSetVersion: expectInteger(o.decisionSetVersion, `${path}.decisionSetVersion`),
		repositoryContextVersion: expectInteger(o.repositoryContextVersion, `${path}.repositoryContextVersion`),
		fileChangeVersion: expectInteger(o.fileChangeVersion, `${path}.fileChangeVersion`),
		toolResultVersion: expectInteger(o.toolResultVersion, `${path}.toolResultVersion`),
		validationVersion: expectInteger(o.validationVersion, `${path}.validationVersion`),
		compactionVersion: expectInteger(o.compactionVersion, `${path}.compactionVersion`),
		capabilityVersion: expectInteger(o.capabilityVersion, `${path}.capabilityVersion`),
	};
}

function parseToolResultEnvelope(value: unknown, path: string): ToolResultEnvelope {
	const o = expectObject(value, path);
	if (o.schemaVersion !== 1) throw new SchemaError(`${path}.schemaVersion: expected 1`);
	const provenance = expectObject(o.provenance, `${path}.provenance`);
	if (provenance.source !== "tool_execution") throw new SchemaError(`${path}.provenance.source: expected tool_execution`);
	return {
		schemaVersion: 1,
		toolExecutionId: expectString(o.toolExecutionId, `${path}.toolExecutionId`),
		toolName: expectString(o.toolName, `${path}.toolName`),
		status: expectOneOf(o.status, TOOL_ENVELOPE_STATUSES, `${path}.status`),
		summary: expectString(o.summary, `${path}.summary`, { allowEmpty: true }),
		...(o.structuredResult === undefined ? {} : { structuredResult: expectObject(o.structuredResult, `${path}.structuredResult`) }),
		evidenceRef: expectString(o.evidenceRef, `${path}.evidenceRef`),
		truncated: expectBoolean(o.truncated, `${path}.truncated`),
		rawChars: expectInteger(o.rawChars, `${path}.rawChars`),
		...(o.rawSha256 === undefined ? {} : { rawSha256: expectString(o.rawSha256, `${path}.rawSha256`) }),
		retentionClass: expectOneOf(o.retentionClass, RETENTION_CLASSES, `${path}.retentionClass`),
		provenance: { source: "tool_execution", verification: expectOneOf(provenance.verification, VERIFICATION_STATUSES, `${path}.provenance.verification`) },
	};
}

function parseTokenBreakdown(value: unknown, path: string): import("../../../context").TokenBreakdown {
	const o = expectObject(value, path);
	const byComponentValue = expectObject(o.byComponent, `${path}.byComponent`);
	const byComponent: import("../../../context").TokenBreakdown["byComponent"] = {};
	for (const [key, tokens] of Object.entries(byComponentValue)) byComponent[key as keyof typeof byComponent] = expectInteger(tokens, `${path}.byComponent.${key}`);
	return {
		totalInput: expectInteger(o.totalInput, `${path}.totalInput`),
		effectiveInput: expectInteger(o.effectiveInput, `${path}.effectiveInput`),
		wireInput: expectInteger(o.wireInput, `${path}.wireInput`),
		outputReserve: expectInteger(o.outputReserve, `${path}.outputReserve`),
		byComponent,
		estimationMethod: expectOneOf(o.estimationMethod, ESTIMATION_METHODS, `${path}.estimationMethod`),
	};
}

function parseContextManifest(value: unknown, path: string): ContextManifest {
	const o = expectObject(value, path);
	if (o.schemaVersion !== 1) throw new SchemaError(`${path}.schemaVersion: expected 1`);
	if (!Array.isArray(o.omittedContent)) throw new SchemaError(`${path}.omittedContent: expected an array`);
	const omittedContent = o.omittedContent.map((entry, i) => {
		const item = expectObject(entry, `${path}.omittedContent[${i}]`);
		return { reference: expectString(item.reference, `${path}.omittedContent[${i}].reference`), reason: expectString(item.reason, `${path}.omittedContent[${i}].reason`) };
	});
	return {
		schemaVersion: 1,
		invocationId: expectString(o.invocationId, `${path}.invocationId`),
		sessionId: expectString(o.sessionId, `${path}.sessionId`),
		...(o.runId === undefined ? {} : { runId: expectString(o.runId, `${path}.runId`) }),
		...(o.turn === undefined ? {} : { turn: expectInteger(o.turn, `${path}.turn`, 1) }),
		purpose: expectOneOf(o.purpose, CALL_PURPOSES, `${path}.purpose`),
		providerId: expectString(o.providerId, `${path}.providerId`),
		modelId: expectString(o.modelId, `${path}.modelId`),
		payloadMode: expectOneOf(o.payloadMode, PAYLOAD_MODES, `${path}.payloadMode`),
		contextVersion: expectInteger(o.contextVersion, `${path}.contextVersion`, 1),
		componentVersions: parseComponentVersions(o.componentVersions, `${path}.componentVersions`),
		includedEvents: expectStringArray(o.includedEvents, `${path}.includedEvents`),
		includedToolResults: expectStringArray(o.includedToolResults, `${path}.includedToolResults`),
		retrievedRepositoryItems: expectStringArray(o.retrievedRepositoryItems, `${path}.retrievedRepositoryItems`),
		compactionApplied: expectBoolean(o.compactionApplied, `${path}.compactionApplied`),
		compactionAuthority: expectOneOf(o.compactionAuthority, COMPACTION_AUTHORITIES, `${path}.compactionAuthority`),
		compactionRecords: expectStringArray(o.compactionRecords, `${path}.compactionRecords`),
		inputTokenCount: expectInteger(o.inputTokenCount, `${path}.inputTokenCount`),
		effectiveInputTokenCount: expectInteger(o.effectiveInputTokenCount, `${path}.effectiveInputTokenCount`),
		wireInputTokenCount: expectInteger(o.wireInputTokenCount, `${path}.wireInputTokenCount`),
		tokenBreakdown: parseTokenBreakdown(o.tokenBreakdown, `${path}.tokenBreakdown`),
		outputTokenReservation: expectInteger(o.outputTokenReservation, `${path}.outputTokenReservation`),
		estimationMethod: expectOneOf(o.estimationMethod, ESTIMATION_METHODS, `${path}.estimationMethod`),
		omittedContent,
		...(o.contextWindow === undefined ? {} : {
			contextWindow: {
				tokens: expectInteger(expectObject(o.contextWindow, `${path}.contextWindow`).tokens, `${path}.contextWindow.tokens`),
				source: expectOneOf(expectObject(o.contextWindow, `${path}.contextWindow`).source, ["settings", "catalog", "fallback"] as const, `${path}.contextWindow.source`),
			},
		}),
		...(o.recapEnabled === undefined ? {} : { recapEnabled: expectBoolean(o.recapEnabled, `${path}.recapEnabled`) }),
		truncationApplied: expectBoolean(o.truncationApplied, `${path}.truncationApplied`),
		createdAt: expectString(o.createdAt, `${path}.createdAt`),
	};
}

function parseCompactionRecord(value: unknown, path: string): CompactionRecord {
	const o = expectObject(value, path);
	if (o.schemaVersion !== 1) throw new SchemaError(`${path}.schemaVersion: expected 1`);
	const range = expectObject(o.sourceEventRange, `${path}.sourceEventRange`);
	return {
		schemaVersion: 1,
		compactionId: expectString(o.compactionId, `${path}.compactionId`),
		scope: expectOneOf(o.scope, COMPACTION_SCOPES, `${path}.scope`),
		sourceEventRange: { from: expectInteger(range.from, `${path}.sourceEventRange.from`, 1), to: expectInteger(range.to, `${path}.sourceEventRange.to`, 1) },
		...(o.summaryRef === undefined ? {} : { summaryRef: expectString(o.summaryRef, `${path}.summaryRef`) }),
		preservedReferences: expectStringArray(o.preservedReferences, `${path}.preservedReferences`),
		createdAt: expectString(o.createdAt, `${path}.createdAt`),
		version: expectInteger(o.version, `${path}.version`, 1),
		componentVersions: parseComponentVersions(o.componentVersions, `${path}.componentVersions`),
		modelGenerated: expectBoolean(o.modelGenerated, `${path}.modelGenerated`),
	};
}

function parseTaskCloseoutRecord(value: unknown, path: string): TaskCloseoutRecord {
	const o = expectObject(value, path);
	if (o.schemaVersion !== 1) throw new SchemaError(`${path}.schemaVersion: expected 1`);
	const range = expectObject(o.sourceEventRange, `${path}.sourceEventRange`);
	const validation = expectObject(o.validation, `${path}.validation`);
	const decisions = Array.isArray(o.decisions) ? o.decisions.map((entry, i) => {
		const item = expectObject(entry, `${path}.decisions[${i}]`);
		return {
			decision: expectString(item.decision, `${path}.decisions[${i}].decision`),
			...(item.reason === undefined ? {} : { reason: expectString(item.reason, `${path}.decisions[${i}].reason`) }),
			evidenceRefs: expectStringArray(item.evidenceRefs, `${path}.decisions[${i}].evidenceRefs`),
		};
	}) : (() => { throw new SchemaError(`${path}.decisions: expected an array`); })();
	const filesModified = Array.isArray(o.filesModified) ? o.filesModified.map((entry, i) => {
		const item = expectObject(entry, `${path}.filesModified[${i}]`);
		return {
			path: expectString(item.path, `${path}.filesModified[${i}].path`),
			...(item.changeSummary === undefined ? {} : { changeSummary: expectString(item.changeSummary, `${path}.filesModified[${i}].changeSummary`) }),
			...(item.evidenceRef === undefined ? {} : { evidenceRef: expectString(item.evidenceRef, `${path}.filesModified[${i}].evidenceRef`) }),
		};
	}) : (() => { throw new SchemaError(`${path}.filesModified: expected an array`); })();
	const unresolvedIssues = Array.isArray(o.unresolvedIssues) ? o.unresolvedIssues.map((entry, i) => {
		const item = expectObject(entry, `${path}.unresolvedIssues[${i}]`);
		return {
			description: expectString(item.description, `${path}.unresolvedIssues[${i}].description`),
			...(item.severity === undefined ? {} : { severity: expectString(item.severity, `${path}.unresolvedIssues[${i}].severity`) }),
			evidenceRefs: expectStringArray(item.evidenceRefs, `${path}.unresolvedIssues[${i}].evidenceRefs`),
		};
	}) : (() => { throw new SchemaError(`${path}.unresolvedIssues: expected an array`); })();
	return {
		schemaVersion: 1,
		closeoutId: expectString(o.closeoutId, `${path}.closeoutId`),
		sessionId: expectString(o.sessionId, `${path}.sessionId`),
		...(o.runId === undefined ? {} : { runId: expectString(o.runId, `${path}.runId`) }),
		...(o.taskId === undefined ? {} : { taskId: expectString(o.taskId, `${path}.taskId`) }),
		sourceEventRange: { fromSeq: expectInteger(range.fromSeq, `${path}.sourceEventRange.fromSeq`, 1), toSeq: expectInteger(range.toSeq, `${path}.sourceEventRange.toSeq`, 1) },
		objective: expectString(o.objective, `${path}.objective`, { allowEmpty: true }),
		outcome: expectOneOf(o.outcome, ["completed", "failed", "stopped", "paused"] as const, `${path}.outcome`),
		summary: expectString(o.summary, `${path}.summary`, { allowEmpty: true }),
		decisions,
		filesModified,
		validation: {
			status: expectOneOf(validation.status, ["passed", "failed", "not-run", "partial"] as const, `${path}.validation.status`),
			...(validation.commands === undefined ? {} : { commands: expectStringArray(validation.commands, `${path}.validation.commands`) }),
			...(validation.failureSummary === undefined ? {} : { failureSummary: expectString(validation.failureSummary, `${path}.validation.failureSummary`) }),
			evidenceRefs: expectStringArray(validation.evidenceRefs, `${path}.validation.evidenceRefs`),
		},
		unresolvedIssues,
		reusableKnowledgeRefs: expectStringArray(o.reusableKnowledgeRefs, `${path}.reusableKnowledgeRefs`),
		preservedEvidenceRefs: expectStringArray(o.preservedEvidenceRefs, `${path}.preservedEvidenceRefs`),
		componentVersions: parseComponentVersions(o.componentVersions, `${path}.componentVersions`),
		version: expectInteger(o.version, `${path}.version`, 1),
		createdAt: expectString(o.createdAt, `${path}.createdAt`),
	};
}

function parseEditBase(value: unknown): EditBase {
	const o = expectObject(value, "event.editBase");
	const path = expectString(o.path, "event.editBase.path");
	if (o.omitted !== undefined) return { path, omitted: expectOneOf(o.omitted, ["sensitive", "oversize", "unavailable"] as const, "event.editBase.omitted") };
	const retry = o.retry == null ? undefined : expectObject(o.retry, "event.editBase.retry");
	return { path, hash: expectString(o.hash, "event.editBase.hash"),
		...(retry ? { retry: { start: expectInteger(retry.start, "retry.start", 1), end: expectInteger(retry.end, "retry.end", 1) } } : {}),
		...(o.content === undefined ? {} : { content: expectString(o.content, "event.editBase.content", { allowEmpty: true }) }) };
}

function parseBody(o: Record<string, unknown>, type: EventType): EventBody {
	switch (type) {
		case "run.system":
			return { type, text: expectString(o.text, "event.text", { allowEmpty: true }) };
		case "run.history":
			return { type, text: expectString(o.text, "event.text") };
		case "run.facts": {
			const files = o.files === undefined ? undefined : expectArray(o.files, "event.files").map((f, i) => {
				const r = expectObject(f, `event.files[${i}]`);
				return { path: expectString(r.path, `event.files[${i}].path`), block: expectString(r.block, `event.files[${i}].block`) };
			});
			const checkExample = o.checkExample === undefined ? undefined : expectString(o.checkExample, "event.checkExample");
			return { type, text: expectString(o.text, "event.text"), ...(files ? { files } : {}), ...(checkExample ? { checkExample } : {}) };
		}
		case "user.input": {
			const images = o.images === undefined ? undefined : parseImages(o.images);
			const prompt = o.prompt === undefined ? undefined : expectString(o.prompt, "event.prompt", { allowEmpty: true });
			return { type, text: expectString(o.text, "event.text", { allowEmpty: true }), ...(prompt !== undefined ? { prompt } : {}), ...(images ? { images } : {}), ...(o.auto === true ? { auto: true } : {}) };
		}
		case "model.response": {
			const usage = o.usage === undefined ? undefined : parseUsage(o.usage, "event.usage");
			if (!Array.isArray(o.toolCalls)) throw new SchemaError("event.toolCalls: expected an array");
			const reasoning = o.reasoning === undefined ? undefined : expectString(o.reasoning, "event.reasoning", { allowEmpty: true });
			const providerItems = o.providerItems === undefined ? undefined : parseProviderItems(o.providerItems, "event.providerItems");
			return {
				type,
				turn: expectInteger(o.turn, "event.turn", 1),
				text: expectString(o.text, "event.text", { allowEmpty: true }),
				toolCalls: o.toolCalls.map((c, i) => parseToolCall(c, `event.toolCalls[${i}]`)),
				...(usage ? { usage } : {}),
				...(reasoning ? { reasoning } : {}),
				...(o.responseId === undefined ? {} : { responseId: expectString(o.responseId, "event.responseId") }),
				...(o.upstream === undefined ? {} : { upstream: expectString(o.upstream, "event.upstream") }),
				...(providerItems ? { providerItems } : {}),
			};
		}
		case "model.wire": {
			const usage = o.usage === undefined ? undefined : parseUsage(o.usage, "event.usage");
			if (!Array.isArray(o.toolCalls)) throw new SchemaError("event.toolCalls: expected an array");
			const reasoning = o.reasoning === undefined ? undefined : expectString(o.reasoning, "event.reasoning", { allowEmpty: true });
			return {
				type,
				turn: expectInteger(o.turn, "event.turn", 1),
				...(o.purpose === undefined ? {} : { purpose: expectString(o.purpose, "event.purpose") }),
				wire: parseWireCapture(o.wire, "event.wire"),
				text: expectString(o.text, "event.text", { allowEmpty: true }),
				toolCalls: o.toolCalls.map((c, i) => parseToolCall(c, `event.toolCalls[${i}]`, true)),
				...(usage ? { usage } : {}),
				...(reasoning ? { reasoning } : {}),
				...(o.responseId === undefined ? {} : { responseId: expectString(o.responseId, "event.responseId") }),
			};
		}
		case "model.request": {
			if (!Array.isArray(o.messages)) throw new SchemaError("event.messages: expected an array");
			return {
				type,
				turn: expectInteger(o.turn, "event.turn", 1),
				payloadMode: expectString(o.payloadMode, "event.payloadMode"),
				...(o.purpose === undefined ? {} : { purpose: expectString(o.purpose, "event.purpose") }),
				...(o.system === undefined ? {} : { system: expectString(o.system, "event.system", { allowEmpty: true }) }),
				messages: o.messages,
				...(o.tools === undefined ? {} : { tools: o.tools as string[] }),
				...(o.hiddenTools === undefined ? {} : { hiddenTools: o.hiddenTools as string[] }),
				...(o.stripped === undefined ? {} : { stripped: o.stripped as boolean }),
				...(o.implementationStartLocked === undefined ? {} : { implementationStartLocked: o.implementationStartLocked as boolean }),
				...(o.controls && typeof o.controls === "object" ? { controls: o.controls as { toolChoice?: string; reasoningEffort?: string; why?: string } } : {}),
			};
		}
		case "tool.requested":
			return { type, callId: expectString(o.callId, "event.callId"), name: expectString(o.name, "event.name"), input: o.input };
		case "tool.finished": {
			const usage = o.usage === undefined ? undefined : parseUsage(o.usage, "event.usage");
			const envelope = o.envelope === undefined ? undefined : parseToolResultEnvelope(o.envelope, "event.envelope");
			return {
				type,
				...(o.editBase === undefined ? {} : { editBase: parseEditBase(o.editBase) }),
				callId: expectString(o.callId, "event.callId"),
				name: expectString(o.name, "event.name"),
				ok: expectBoolean(o.ok, "event.ok"),
				output: expectString(o.output, "event.output", { allowEmpty: true }),
				...(usage ? { usage } : {}),
				...(envelope ? { envelope } : {}),
				...(o.evidenceRef === undefined ? {} : { evidenceRef: expectString(o.evidenceRef, "event.evidenceRef") }),
				...(o.refused === undefined ? {} : { refused: expectBoolean(o.refused, "event.refused") }),
			};
		}
		case "task.created": {
			const usage = o.usage === undefined ? undefined : parseUsage(o.usage, "event.usage");
			return { type, task: parseTask(o.task, "event.task"), ...(usage ? { usage } : {}) };
		}
		case "task.updated":
			return {
				type,
				id: expectString(o.id, "event.id"),
				to: expectOneOf(o.to, TASK_STATUSES, "event.to"),
				...(o.reason === undefined ? {} : { reason: expectString(o.reason, "event.reason") }),
			};
		case "task.removed":
			return { type, id: expectString(o.id, "event.id") };
		case "task.adopted":
			return { type, id: expectString(o.id, "event.id") };
		case "step.added":
			return { type, taskId: expectString(o.taskId, "event.taskId"), step: parseStep(o.step, "event.step") };
		case "step.updated":
			return {
				type,
				taskId: expectString(o.taskId, "event.taskId"),
				stepId: expectString(o.stepId, "event.stepId"),
				to: expectOneOf(o.to, STEP_STATUSES, "event.to"),
				callIds: expectStringArray(o.callIds, "event.callIds"),
				...(o.reason === undefined ? {} : { reason: expectString(o.reason, "event.reason") }),
			};
		case "verifier.result":
			return {
				type,
				taskId: expectString(o.taskId, "event.taskId"),
				ok: expectBoolean(o.ok, "event.ok"),
				detail: expectString(o.detail, "event.detail", { allowEmpty: true }),
				...(o.command === undefined ? {} : { command: expectString(o.command, "event.command") }),
			};
		case "stop.refused":
			return { type, openTaskIds: expectStringArray(o.openTaskIds, "event.openTaskIds") };
		case "test.rechecked":
			return { type, command: expectString(o.command, "event.command"), failedSeq: expectInteger(o.failedSeq, "event.failedSeq", 1), writeSeq: expectInteger(o.writeSeq, "event.writeSeq", 1), ok: expectBoolean(o.ok, "event.ok"), detail: expectString(o.detail, "event.detail", { allowEmpty: true }) };
		case "budget.warning":
			if (o.kind !== "input_tokens") throw new SchemaError("event.kind: expected input_tokens");
			return { type, kind: "input_tokens", used: expectInteger(o.used, "event.used"), limit: expectInteger(o.limit, "event.limit", 1) };
		case "steer.note":
			return { type, rule: expectString(o.rule, "event.rule"), text: expectString(o.text, "event.text"), ...(o.latencyMs === undefined ? {} : { latencyMs: expectInteger(o.latencyMs, "event.latencyMs", 0) }), ...(o.move === undefined ? {} : { move: expectString(o.move, "event.move") }) };
		case "user.question": {
			if (!Array.isArray(o.questions)) throw new SchemaError("event.questions: expected an array");
			const questions = o.questions.map((q: unknown, i: number) => {
				const item = expectObject(q, `event.questions[${i}]`);
				return {
					question: expectString(item.question, `event.questions[${i}].question`),
					...(item.options === undefined ? {} : { options: expectStringArray(item.options, `event.questions[${i}].options`) }),
				};
			});
			if (!questions.length) throw new SchemaError("event.questions: expected at least one question");
			if (o.about !== undefined && o.about !== "continue") throw new SchemaError("event.about: expected continue");
			return { type, questions, ...(o.about === "continue" ? { about: "continue" as const } : {}) };
		}
		case "context.recap": {
			const usage = o.usage === undefined ? undefined : parseUsage(o.usage, "event.usage");
			return { type, covers: expectInteger(o.covers, "event.covers", 1), text: expectString(o.text, "event.text"), ...(usage ? { usage } : {}) };
		}
		case "context.manifest":
			return { type, manifest: parseContextManifest(o.manifest, "event.manifest") };
		case "context.compaction":
			return { type, record: parseCompactionRecord(o.record, "event.record") };
		case "context.closeout":
			return { type, record: parseTaskCloseoutRecord(o.record, "event.record") };
		case "execution.state_snapshotted":
			return {
				type,
				stateVersion: expectInteger(o.stateVersion, "event.stateVersion", 1),
				eventCursor: expectInteger(o.eventCursor, "event.eventCursor", 1),
				stateHash: expectString(o.stateHash, "event.stateHash"),
				...(o.storeRef === undefined ? {} : { storeRef: expectString(o.storeRef, "event.storeRef") }),
			};
		case "context.cleared":
			return { type };
		case "harness.error":
			return { type, site: expectString(o.site, "event.site"), message: expectString(o.message, "event.message") };
		case "symbol.probe":
			return {
				type,
				path: expectString(o.path, "event.path", { allowEmpty: true }),
				line: expectInteger(o.line, "event.line", 0),
				...(o.symbol === undefined ? {} : { symbol: expectString(o.symbol, "event.symbol") }),
				outcome: expectOneOf(o.outcome, ["facts", "empty", "error"] as const, "event.outcome"),
				latencyMs: expectInteger(o.latencyMs, "event.latencyMs", 0),
				...(o.members === undefined ? {} : { members: expectInteger(o.members, "event.members", 0) }),
				...(o.matches === undefined ? {} : { matches: expectInteger(o.matches, "event.matches", 0) }),
			};
		case "research.requested":
			return {
				type,
				subject: expectString(o.subject, "event.subject", { allowEmpty: true }),
				trigger: expectString(o.trigger, "event.trigger"),
				signature: expectString(o.signature, "event.signature", { allowEmpty: true }),
			};
		case "research.facts":
			return {
				type,
				subject: expectString(o.subject, "event.subject", { allowEmpty: true }),
				source: expectOneOf(o.source, ["web", "none"] as const, "event.source"),
				facts: expectString(o.facts, "event.facts", { allowEmpty: true }),
				citations: Array.isArray(o.citations) ? (o.citations as unknown[]).map((c) => expectString(c, "event.citations[]")) : [],
				latencyMs: expectInteger(o.latencyMs, "event.latencyMs", 0),
				signature: expectString(o.signature, "event.signature", { allowEmpty: true }),
			};
		case "harness.check":
			return {
				type,
				check: expectString(o.check, "event.check"),
				files: (Array.isArray(o.files) ? (o.files as unknown[]) : []).map((f, i) => expectString(f, `event.files[${i}]`)),
				...(o.command !== undefined ? { command: expectString(o.command, "event.command", { allowEmpty: true }) } : {}),
				...(o.ok !== undefined ? { ok: expectBoolean(o.ok, "event.ok") } : {}),
				...(o.skipped !== undefined ? { skipped: expectString(o.skipped, "event.skipped") } : {}),
				...(o.purged !== undefined ? { purged: expectInteger(o.purged, "event.purged", 0) } : {}),
				...(o.durationMs !== undefined ? { durationMs: expectInteger(o.durationMs, "event.durationMs", 0) } : {}),
				...(o.output !== undefined ? { output: expectString(o.output, "event.output", { allowEmpty: true }) } : {}),
			};
		case "shell.plan":
			return {
				type,
				callId: expectString(o.callId, "event.callId"),
				command: expectString(o.command, "event.command", { allowEmpty: true }),
				roles: (Array.isArray(o.roles) ? (o.roles as unknown[]) : []).map((raw, i) => {
					const r = expectObject(raw, `event.roles[${i}]`);
					const list = (v: unknown, name: string): string[] => (Array.isArray(v) ? v : []).map((x, k) => expectString(x, `event.roles[${i}].${name}[${k}]`, { allowEmpty: true }));
					return {
						text: expectString(r.text, `event.roles[${i}].text`, { allowEmpty: true }),
						role: expectString(r.role, `event.roles[${i}].role`),
						writes: list(r.writes, "writes"),
						scratch: list(r.scratch, "scratch"),
					};
				}),
			};
		case "progress.checked": {
			const rank = expectArray(o.rank, "event.rank").map((n: unknown, i: number) => {
				if (typeof n !== "number" || !Number.isFinite(n)) throw new SchemaError(`event.rank[${i}]: expected a number`);
				return n;
			});
			if (rank.length !== 2) throw new SchemaError("event.rank: expected two numbers");
			return {
				type,
				callId: expectString(o.callId, "event.callId"),
				key: expectString(o.key, "event.key"),
				rank: [rank[0]!, rank[1]!],
				improved: expectBoolean(o.improved, "event.improved"),
				inputTokens: expectInteger(o.inputTokens, "event.inputTokens"),
			};
		}
		case "requirements.set":
			return {
				type,
				requirements: expectArray(o.requirements, "event.requirements").map((v: unknown, i: number) => {
					const r = expectObject(v, `event.requirements[${i}]`);
					const strings = (x: unknown, k: string): string[] => expectArray(x, `event.requirements[${i}].${k}`).map((s: unknown, j: number) => expectString(s, `event.requirements[${i}].${k}[${j}]`));
					return {
						id: expectString(r.id, `event.requirements[${i}].id`),
						...(r.brings === undefined ? {} : { brings: strings(r.brings, "brings") }),
						text: expectString(r.text, `event.requirements[${i}].text`, { allowEmpty: true }),
						checks: strings(r.checks, "checks"),
						protects: expectArray(r.protects, `event.requirements[${i}].protects`).map((f: unknown, j: number) => {
							const pf = expectObject(f, `event.requirements[${i}].protects[${j}]`);
							return { name: expectString(pf.name, "name"), path: expectString(pf.path, "path"), hash: expectString(pf.hash, "hash"), ...(typeof pf.textHash === "string" ? { textHash: pf.textHash } : {}) };
						}),
					};
				}),
				...(o.keyed === true ? { keyed: true } : {}),
			};
		case "verification.observed":
			return {
				type, id: expectString(o.id, "event.id"), requirement: expectString(o.requirement, "event.requirement"),
				scope: expectString(o.scope, "event.scope"), revision: expectString(o.revision, "event.revision", { allowEmpty: true }),
				domain: expectOneOf(o.domain, ["values", "api", "browser", "database"] as const, "event.domain"),
				status: expectOneOf(o.status, ["open", "met", "unmet"] as const, "event.status"), reason: expectString(o.reason, "event.reason"),
			};
		case "requirements.points":
			return { type, points: Object.fromEntries(Object.entries(expectObject(o.points, "event.points")).map(([id, list]) => [id, expectStringArray(list, `event.points.${id}`)])) };
		case "library.step": {
			const opt = (k: "version" | "about" | "needs" | "add" | "why") => (o[k] === undefined ? {} : { [k]: expectString(o[k], `event.${k}`) });
			return { type, name: expectString(o.name, "event.name"), registry: expectString(o.registry, "event.registry"), status: expectOneOf(o.status, LIBRARY_STATUS, "event.status"), ...opt("version"), ...opt("about"), ...opt("needs"), ...opt("add"), ...opt("why"), ...(o.near === undefined ? {} : { near: expectStringArray(o.near, "event.near") }) };
		}
		case "user.owes":
			return { type, items: expectStringArray(o.items, "event.items") };
		case "tests.before":
			return { type, path: expectString(o.path, "event.path"), names: expectStringArray(o.names, "event.names") };
		case "requirement.status": {
			const status = expectString(o.status, "event.status");
			if (status !== "open" && status !== "met" && status !== "unmet" && status !== "unconfirmed") throw new SchemaError("event.status: expected open, met, unmet or unconfirmed");
			return { type, id: expectString(o.id, "event.id"), status, reason: expectString(o.reason, "event.reason", { allowEmpty: true }) };
		}
		case "compile.hints":
			return {
				type,
				forSeq: expectInteger(o.forSeq, "event.forSeq", 0),
				hints: (Array.isArray(o.hints) ? (o.hints as unknown[]) : []).map((h, i) => {
					const x = (h ?? {}) as Record<string, unknown>;
					return { path: expectString(x.path, `event.hints[${i}].path`), line: expectInteger(x.line, `event.hints[${i}].line`, 0), error: expectString(x.error, `event.hints[${i}].error`, { allowEmpty: true }), fix: expectString(x.fix, `event.hints[${i}].fix`), ...(typeof x.source === "string" ? { source: x.source } : {}), ...(Array.isArray(x.also) && x.also.every((n) => Number.isInteger(n)) ? { also: x.also as number[] } : {}), ...(Array.isArray(x.parts) ? { parts: (x.parts as unknown[]).map((q) => { const y = (q ?? {}) as Record<string, unknown>; return { path: expectString(y.path, `event.hints[${i}].parts.path`), line: expectInteger(y.line, `event.hints[${i}].parts.line`, 1), was: String(y.was ?? ""), now: String(y.now ?? ""), ...(y.before === true ? { before: true as const } : {}) }; }) } : {}), ...(x.basis === "compiled" || x.basis === "read" ? { basis: x.basis as "compiled" | "read" } : {}), ...(x.behind === true ? { behind: true as const } : {}) };
				}),
				...(o.together && typeof o.together === "object" ? { together: togetherOf(o.together as Record<string, unknown>) } : {}),
				...(Array.isArray(o.excerpts)
					? {
							excerpts: (o.excerpts as unknown[]).map((x, i) => {
								const r = (x ?? {}) as Record<string, unknown>;
								return { path: expectString(r.path, `event.excerpts[${i}].path`), from: expectInteger(r.from, `event.excerpts[${i}].from`, 1), lines: (Array.isArray(r.lines) ? r.lines : []).map((l) => String(l)) };
							}),
						}
					: {}),
			};
		case "java.findings":
			return {
				type,
				files: (Array.isArray(o.files) ? o.files : []).filter((f): f is string => typeof f === "string"),
				findings: (Array.isArray(o.findings) ? (o.findings as unknown[]) : []).map((f, i) => {
					const x = (f ?? {}) as Record<string, unknown>;
					const kind = expectString(x.kind, `event.findings[${i}].kind`);
					if (kind !== "filled-unread" && kind !== "updated-unread" && kind !== "result-unread" && kind !== "assigned-unread" && kind !== "param-lost" && kind !== "one-match" && kind !== "no-else" && kind !== "no-method" && kind !== "no-impl" && kind !== "no-override" && kind !== "result-dropped" && kind !== "hides-field") throw new SchemaError(`event.findings[${i}].kind: unknown kind`);
					return {
						path: expectString(x.path, `event.findings[${i}].path`),
						line: expectInteger(x.line, `event.findings[${i}].line`, 1),
						kind,
						name: expectString(x.name, `event.findings[${i}].name`),
						...(typeof x.type === "string" ? { type: x.type } : {}),
						...(Array.isArray(x.members) ? { members: x.members.filter((m): m is string => typeof m === "string") } : {}),
						...(Array.isArray(x.lines) ? { lines: x.lines.filter((n): n is number => typeof n === "number" && Number.isInteger(n)) } : {}),
					};
				}),
				...(typeof o.durationMs === "number" ? { durationMs: o.durationMs } : {}),
			};
		case "design.shared": {
			const status = expectString(o.status, "event.status");
			if (status !== "missing" && status !== "private" && status !== "unused" && status !== "ok" && status !== "waived") throw new SchemaError("event.status: unknown status");
			return {
				type,
				taskId: expectString(o.taskId, "event.taskId"),
				signature: expectString(o.signature, "event.signature"),
				status,
				...(typeof o.name === "string" ? { name: o.name } : {}),
				...(typeof o.path === "string" ? { path: o.path } : {}),
				...(typeof o.line === "number" ? { line: expectInteger(o.line, "event.line", 1) } : {}),
			};
		}
		case "example.result":
			return {
				type,
				command: expectString(o.command, "event.command"),
				...(typeof o.exitCode === "number" ? { exitCode: o.exitCode } : {}),
				ok: o.ok === true,
				output: expectString(o.output, "event.output", { allowEmpty: true }),
				...(typeof o.stderr === "string" ? { stderr: o.stderr } : {}),
				...(() => {
					const site = o.site && typeof o.site === "object" ? (o.site as Record<string, unknown>) : undefined;
					if (!site || typeof site.path !== "string" || typeof site.line !== "number" || typeof site.from !== "number" || !Array.isArray(site.lines)) return {};
					const c = site.cause && typeof site.cause === "object" ? (site.cause as Record<string, unknown>) : undefined;
					const cause = c && typeof c.method === "string" && typeof c.callLine === "number" && typeof c.condition === "string" && typeof c.from === "number" && Array.isArray(c.lines)
						? { method: c.method, callLine: c.callLine, condition: c.condition, from: c.from, lines: c.lines.filter((l): l is string => typeof l === "string"), ...(typeof c.expected === "string" ? { expected: c.expected } : {}) }
						: undefined;
					return { site: { path: site.path, line: site.line, from: site.from, lines: site.lines.filter((l): l is string => typeof l === "string"), ...(typeof site.note === "string" ? { note: site.note } : {}), ...(cause ? { cause } : {}) } };
				})(),
			};
		case "check.result":
			return {
				type,
				taskId: expectString(o.taskId, "event.taskId"),
				check: expectInteger(o.check, "event.check"),
				...(o.exitCode === undefined ? {} : { exitCode: expectInteger(o.exitCode, "event.exitCode") }),
				command: expectString(o.command, "event.command"),
				ok: o.ok === true,
				...(o.guess === true ? { guess: true as const } : {}),
				detail: expectString(o.detail, "event.detail", { allowEmpty: true }),
				...(typeof o.stderr === "string" ? { stderr: o.stderr } : {}),
				...(stoppedRun(o.stopped) ?? {}),
				...(typeof o.traced === "string" ? { traced: o.traced } : {}),
			};
		case "test.probe": {
			const n = o.nameless as { method?: unknown; line?: unknown; add?: unknown; own?: unknown } | undefined;
			return {
				type,
				path: expectString(o.path, "event.path"),
				test: expectString(o.test, "event.test"),
				command: expectString(o.command, "event.command"),
				args: Array.isArray(o.args) ? o.args.map(String) : [],
				...(o.exitCode === undefined ? {} : { exitCode: expectInteger(o.exitCode, "event.exitCode") }),
				output: expectString(o.output, "event.output", { allowEmpty: true }),
				...(n && typeof n === "object" ? { nameless: { method: String(n.method), line: expectInteger(n.line, "event.nameless.line"), add: String(n.add), own: n.own === true } } : {}),
				wants: Array.isArray(o.wants) ? o.wants.map(String) : [],
			};
		}
		case "callers.left":
			return { type, changes: (Array.isArray(o.changes) ? o.changes : []).map((x) => {
				const c = x as Record<string, unknown>;
				return {
					path: expectString(c.path, "event.path"), name: expectString(c.name, "event.name"), what: c.what === "parameters" || c.what === "returns" ? c.what : "gone" as const, was: expectString(c.was, "event.was"),
					...(typeof c.owner === "string" ? { owner: c.owner } : {}), ...(typeof c.now === "string" ? { now: c.now } : {}),
					calls: (Array.isArray(c.calls) ? c.calls : []).map((y) => { const p = y as Record<string, unknown>; return { path: expectString(p.path, "event.path"), line: expectInteger(p.line, "event.line"), text: String(p.text ?? "") }; }),
				};
			}) };
		case "behavior.compared":
			return { type, text: expectString(o.text, "event.text", { allowEmpty: true }), ...(typeof o.lost === "string" && o.lost ? { lost: o.lost } : {}) };
		case "test.followed":
			return { type, path: expectString(o.path, "event.path"), cls: expectString(o.cls, "event.cls"), test: expectString(o.test, "event.test"), command: expectString(o.command, "event.command"), text: expectString(o.text, "event.text", { allowEmpty: true }), ...(Array.isArray(o.calls) ? { calls: o.calls as FollowedCall[] } : {}), ...(o.passed === true ? { passed: true as const } : {}), ...(o.alone === true ? { alone: true as const } : {}) };
		case "next.said":
			return { type, key: expectString(o.key, "event.key"), times: expectInteger(o.times, "event.times", 1), idle: expectInteger(o.idle, "event.idle", 0) };
		case "look.result":
			return { type, after: expectString(o.after, "event.after", { allowEmpty: true }), command: expectString(o.command, "event.command", { allowEmpty: true }), text: expectString(o.text, "event.text") };
		case "test.record":
			return {
				type,
				path: expectString(o.path, "event.path"),
				cls: expectString(o.cls, "event.cls"),
				test: expectString(o.test, "event.test"),
				command: expectString(o.command, "event.command"),
				runs: (Array.isArray(o.runs) ? (o.runs as Array<Record<string, unknown>>) : []).map((r) => ({
					args: Array.isArray(r.args) ? r.args.map(String) : [],
					files: (Array.isArray(r.files) ? (r.files as Array<Record<string, unknown>>) : []).map((f) => ({ name: String(f.name), text: String(f.text) })),
					stdout: String(r.stdout ?? ""),
					stderr: String(r.stderr ?? ""),
				})),
			};
		case "options.probe": {
			const f = o.first as { differs?: unknown; passes?: unknown } | undefined;
			const at = (k: "from" | "end" | "stop") => (o[k] === undefined ? {} : { [k]: expectInteger(o[k], `event.${k}`) });
			return {
				type,
				command: expectString(o.command, "event.command"),
				options: Array.isArray(o.options) ? o.options.map(String) : [],
				...(f && typeof f === "object" ? { first: { differs: f.differs === true, passes: f.passes === true } } : {}),
				...(o.path === undefined ? {} : { path: expectString(o.path, "event.path") }),
				...at("from"), ...at("end"), ...at("stop"),
			};
		}
		case "value.probe":
			return {
				type,
				command: expectString(o.command, "event.command"),
				path: expectString(o.path, "event.path"),
				method: expectString(o.method, "event.method"),
				input: expectString(o.input, "event.input", { allowEmpty: true }),
				returned: expectString(o.returned, "event.returned", { allowEmpty: true }),
				expected: expectString(o.expected, "event.expected", { allowEmpty: true }),
				right: o.right === true,
				...(o.why === undefined ? {} : { why: expectString(o.why, "event.why") }),
			};
		case "probe.result": {
			const p = (o.probe && typeof o.probe === "object" ? o.probe : {}) as Record<string, unknown>;
			const num = (k: string) => expectInteger(p[k], `event.probe.${k}`);
			const str = (k: string) => expectString(p[k], `event.probe.${k}`, { allowEmpty: true });
			return {
				type,
				taskId: expectString(o.taskId, "event.taskId"),
				check: expectInteger(o.check, "event.check"),
				probe: {
					path: str("path"),
					method: str("method"),
					declLine: num("declLine"),
					loopLine: num("loopLine"),
					loopText: str("loopText"),
					callLine: num("callLine"),
					callText: str("callText"),
					gateLine: num("gateLine"),
					gate: str("gate"),
					gateKind: p.gateKind === "drop" ? "drop" : "keep",
					silent: p.silent === true,
					expected: num("expected"),
					inputs: (Array.isArray(p.inputs) ? p.inputs : []).map((x) => {
						const r = (x ?? {}) as Record<string, unknown>;
						return { value: String(r.value ?? ""), ...(typeof r.returned === "string" ? { returned: r.returned } : {}), ...(typeof r.kept === "boolean" ? { kept: r.kept } : {}) };
					}),
				},
			};
		}
		case "workspace.changed":
			return {
				type,
				...(o.callId === undefined ? {} : { callId: expectString(o.callId, "event.callId") }),
				...(o.by === undefined ? {} : { by: expectOneOf(o.by, ["harness"] as const, "event.by") }),
				changes: (Array.isArray(o.changes) ? (o.changes as unknown[]) : []).map((raw, i) => {
					const c = expectObject(raw, `event.changes[${i}]`);
					return {
						path: expectString(c.path, `event.changes[${i}].path`),
						kind: expectOneOf(c.kind, ["modified", "created", "deleted"] as const, `event.changes[${i}].kind`),
						...(c.hash === undefined ? {} : { hash: expectString(c.hash, `event.changes[${i}].hash`) }),
						...(c.content === undefined ? {} : { content: expectString(c.content, `event.changes[${i}].content`, { allowEmpty: true }) }),
						...(c.unsaved === undefined ? {} : { unsaved: expectBoolean(c.unsaved, `event.changes[${i}].unsaved`) }),
						...(c.added === undefined ? {} : { added: expectInteger(c.added, `event.changes[${i}].added`) }),
						...(c.removed === undefined ? {} : { removed: expectInteger(c.removed, `event.changes[${i}].removed`) }),
						...(c.ownTool === undefined ? {} : { ownTool: expectBoolean(c.ownTool, `event.changes[${i}].ownTool`) }),
					};
				}),
			};
		case "loop.verdict":
			return {
				type,
				level: expectOneOf(o.level, LOOP_LEVELS, "event.level"),
				fingerprint: expectString(o.fingerprint, "event.fingerprint"),
				...(o.reason === undefined ? {} : { reason: expectString(o.reason, "event.reason") }),
				...(o.enforce === undefined ? {} : { enforce: expectBoolean(o.enforce, "event.enforce") }),
			};
		case "harness.control":
			return { type, control: parseRunControl(o.control, "event.control") };
		case "run.status":
			return {
				type,
				status: expectOneOf(o.status, RUN_STATUSES, "event.status"),
				...(o.reason === undefined ? {} : { reason: expectString(o.reason, "event.reason") }),
			};
		case "conversation.bound":
			return {
				type,
				conversationId: expectString(o.conversationId, "event.conversationId"),
				provider: expectString(o.provider, "event.provider"),
				model: expectString(o.model, "event.model"),
			};
		case "conversation.sent":
			return { type, throughSeq: expectInteger(o.throughSeq, "event.throughSeq") };
		case "conversation.synced":
			return {
				type,
				throughSeq: expectInteger(o.throughSeq, "event.throughSeq", 1),
				...(o.responseId === undefined ? {} : { responseId: expectString(o.responseId, "event.responseId") }),
				...(o.boardHash === undefined ? {} : { boardHash: expectString(o.boardHash, "event.boardHash") }),
			};
		case "conversation.reset":
			return { type, reason: expectString(o.reason, "event.reason") };
		case "context.compaction_failed":
			return { type, error: expectString(o.error, "event.error"), consecutive: expectInteger(o.consecutive, "event.consecutive", 1) };
		default: {
			const unreachable: never = type;
			throw new SchemaError(`event.type: unknown type ${String(unreachable)}`);
		}
	}
}

/** Validates one persisted event. Throws SchemaError with the offending path. */
export function parseSessionEvent(value: unknown): SessionEvent {
	const o = expectObject(value, "event");
	const type = expectOneOf(o.type, EVENT_TYPES, "event.type");
	return {
		...parseBody(o, type),
		seq: expectInteger(o.seq, "event.seq", 1),
		at: expectInteger(o.at, "event.at"),
		runId: expectString(o.runId, "event.runId"),
	};
}

export function parseLoopDetectorConfig(value: unknown): LoopDetectorConfig {
	const o = expectObject(value, "loopDetector");
	const config = {
		window: expectInteger(o.window, "loopDetector.window", 2),
		repeatThreshold: expectInteger(o.repeatThreshold, "loopDetector.repeatThreshold", 2),
		resultThreshold: expectInteger(o.resultThreshold, "loopDetector.resultThreshold", 2),
		alternationThreshold: expectInteger(o.alternationThreshold, "loopDetector.alternationThreshold", 2),
	};
	if (config.alternationThreshold * 2 > config.window) {
		throw new SchemaError("loopDetector.alternationThreshold: needs 2x this many calls within window");
	}
	return config;
}
