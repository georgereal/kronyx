/**
 * Harness state machine (vscode-free). Only this class transitions the phase:
 *
 *   ModelCall → ToolBatch → ModelCall …
 *   ModelCall → StopCheck → (refused → ModelCall) | Verify → Done
 *   any → Paused (turn / input budget / refusals / loop) | Failed (port error, invariant)
 *
 * The model proposes tool calls and says when it has finished. Steering rules
 * and the loop controller decide what runs; the model cannot skip StopCheck or Verify.
 */

export { isBehaviorFailure } from "../tools/failureKind";
import { isBehaviorFailure } from "../tools/failureKind";
import {
	SchemaError,
	type ImageInput,
	type EventBody,
	type LoopDetectorConfig,
	type ModelPort,
	type SessionEvent,
	type Task,
	type ToolCall,
	type ToolPort,
	type ToolResult,
	type ToolSpec,
	type Usage,
	type VerifierPort,
} from "./contracts";
import { callFingerprint, hashText, normalizeCallInputPaths, normWorkspacePath, shellWriteTargets, shellWriteUnknown } from "./canonical";
import { classifyRunError } from "../../agent/errorKind";
import { LOG_SLICE, LOG_SLICE_SPEC, SYSTEM_INSTRUCTIONS } from "../defaults/context";
import { prescriptionFor, readTargetOf } from "../defaults/loopControl";
import { isLikelyReconnaissanceCommand, isReadOnlyCommand } from "../tools/shellReadOnly";
import { settledCalls } from "../defaults/evidence";
import { statelessStrategy } from "../defaults/strategy";
import { READ_FILES } from "../tools/batchReads";
import type { EventLog } from "./eventLog";
import type { CallRecord, LoopReason } from "./policies/loopControl";
import type { RequestStrategy, StrategyCtx } from "./policies/requestStrategy";
import { defaultBehavior, type HarnessBehavior } from "./behavior";
import { normalizeOutput } from "../../context/ingest/normalizeOutput";
import { normalizeToolResult } from "../../context/ingest/normalizeToolResult";
import { failureDigest, renderFailureDigest } from "../../context/ingest/failureDigest";
import { dueTestRecheck, greenCompileCandidate, testRecheckCommand } from "../tools/testRecheck";
import { snapshotHarnessExecutionState } from "../../context/adapters/harnessStateSnapshot";
import { buildRunCloseout } from "../../context/compaction/taskCloseout";
import { buildHarnessContextManifest, captureWireMessages } from "../../context/adapters/harnessManifest";
import { collectWorkingFiles, pathsOfInput, toolInputsByCallId, WORKING_COPY_PREFIX } from "../../context/adapters/harnessProjection";
import type { ExecutionStateStore } from "../../context/contracts/ports";
import type { CheckpointProvider } from "./policies/checkpoint";
import type { ReferenceProbe } from "./policies/references";
import type { SymbolProbe } from "./policies/symbols";
import type { WorkspaceObserver } from "./policies/workspace";
import { broadenTestCommand, isProductionPath, pathStem, sourceExtFamily, wordAppearsIn } from "../tools/finishGates";
import { callServesPlan, softMatchStep } from "./divergence";
import { ELIDED_ARG_MARKER, initialState, primaryErrorLine, project, reduce, writeCarriesElisionMarker, type HarnessState, observedWriteCallIds, observedWritesOf } from "./projections";
import { modelWireEvent } from "./wireCapture";
import { identifyCalls } from "./toolCallIds";
import { callIsReadOnly, READ_ONLY_TOOL_NAMES, SteeringRegistry } from "../defaults/steering";
import { CircuitBreakerRegistry, isEscapeCall, type CircuitBreakerMode } from "../defaults/circuitBreaker";
import { applyRuleMode } from "../rules/applyMode";
import { inferStepSignal, IMPLEMENTATION_ACTION, normalizeStepSignals, OPERATION_ACTION } from "../planning/stepSignals";
import { isVerificationCommand, verificationExitCanBeMasked, verificationFamily, verificationOutcomeHidden } from "../tools/verification";
import { resolveStepPaths, workspaceFiles as listWorkspaceFiles } from "../tools/pathResolve";
import { classesInCompileErrors } from "../tools/classpathFacts";
import { libraryContractFacts } from "../tools/contractFacts";
import { missingPathFacts } from "../tools/pathFacts";
import { extractForbiddenIds } from "../defaults/doneCriteria";
import { asksForTests, forbiddenHits, isTestPath, isTestWritingStep, reintroducedForbidden, requirementFailure, runsTests, taskAcceptanceCommand, unmetRequirements } from "../tools/requirementCheck";
import { extractUnresolvedSymbols } from "../tools/symbolFacts";
import { LANGUAGE_INTEL_TOOLS, SHELL_TOOL_NAMES } from "../tools/readOnly";
import { neverThrownFacts } from "../tools/neverThrown";
import { existingTestContracts, unitPrecisionConflicts, unitQuantityConflicts, writtenFacts } from "../tools/formatContracts";
import { readWorkspaceText, structureIssues } from "../tools/structure";
import { isTestSourcePath } from "../tools/verification";
import { inferRunIntent, type RunIntent } from "../planning/taskIntent";
import { acceptanceProblem, repairAcceptanceCommand,
	applyLedgerEvent,
	checkCreate,
	checkRemove,
	checkStepAdd,
	checkStepUpdate,
	checkTransition,
	blockedTasks,
	activePlanId,
	nextPlanId,
	openSteps,
	openTasks,
	plausibleSignalHits,
	READ_ISH,
	WRITE_ISH,
	writeTargetPaths,
	LedgerError,
	stepSettled,
	tasksOfRun,
	parseTaskCreateInput,
	parseTaskRemoveInput,
	parseTaskReplaceInput,
	parseTaskStepAddInput,
	parseTaskStepUpdateInput,
	parseTaskUpdateInput,
	commandServesAcceptance,
	acceptanceCovered,
	acceptanceSegments,
	resolveTaskId,
	TASK_TOOL_NAMES,
	TASK_TOOL_SET,
	TASK_TOOLS,
	type Ledger,
} from "./taskLedger";

/** Read-family tools: neutral for the negative-evidence streak (they neither count as misses nor break one). */
const READ_NEUTRAL_FOR_STREAK = /^(read_file|read_files|open_file|log_slice|recall_context)$/;

/** Turns in a row the model may write a tool call as text before the run stops asking. */
const TEXT_TOOL_RETRIES = 2;

/** The name of a tool the model wrote as text instead of calling it: JSON ({"name":"read_file","args":{...}}) or markup (<function=read_file> / <invoke name="read_file">). Only names this run offers count, so quoted examples of anything else never trip it. */
const TEXT_TOOL_FORMS = [
	/\{\s*"name"\s*:\s*"([^"]+)"\s*,\s*"(?:args|arguments|input|parameters)"\s*:/g,
	/<function=([A-Za-z_][\w.-]*)\s*>/g,
	/<invoke\s+name="([^"]+)"/g,
	// solar/upstage native format leaking through the provider as text.
	/<\|tool_call:start\|>\s*name="([^"]+)"/g,
	// gemini native shape: the model writes executable python-ish lines —
	// tool_code\nprint(default_api.task_step_update(status='done', …)).
	/print\(\s*default_api\.([A-Za-z_]\w*)\s*\(/g,
	/\bdefault_api\.([A-Za-z_]\w*)\s*\(/g,
];
/** Board-mirroring detection for plan documents: machine formats only —
 *  echo lines (`- t1 [in_progress]`), id-headed sections (`## t1 – …`),
 *  id-colon mapping rows (`- t1: …` — two or more, since one stray could be
 *  coincidence but a series is a serialized ledger) and board-mapping
 *  vocabulary. Conservative by design: bare ids in prose (AWS s3) never
 *  trigger, and id matching stays lowercase — ledger ids are lowercase,
 *  tier designations like T1 in legitimate prose are not. */
const ID_COLON_ROW = /^\s*[-*]?\s*[ts]\d+\s*:/gm;
export const planMirrorsBoard = (content: string): boolean =>
	/^\s*-?\s*[ts]\d+\s+\[/m.test(content)
	|| /^#+\s*[ts]\d+\b/m.test(content)
	|| (content.match(ID_COLON_ROW)?.length ?? 0) >= 2
	|| /board mapping|task board|backlog mapping/i.test(content) && /\b[ts]\d+\b/.test(content);

/** Flat JSON objects in prose — the args-only leak shape. Models that can't hold
 *  the tool-call channel (nano class) emit the ARGUMENTS as a bare object with no
 *  tool name at all: {"path":"…","start_line":1}. Detection keys off schema shape:
 *  2+ shared keys with a tool's input schema, or the exact required-key set. */
const bareArgsToolCall = (text: string, specs: readonly { name: string; inputSchema: unknown }[]): string | undefined => {
	for (const m of text.matchAll(/\{(?:[^{}]|"[^"]*")*\}/g)) {
		let keys: string[];
		try {
			const obj = JSON.parse(m[0]) as Record<string, unknown>;
			if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
			keys = Object.keys(obj);
		} catch {
			continue;
		}
		if (!keys.length) continue;
		for (const spec of specs) {
			const schema = spec.inputSchema as { properties?: Record<string, unknown>; required?: string[] } | undefined;
			const props = Object.keys(schema?.properties ?? {});
			if (!props.length) continue;
			const overlap = keys.filter((k) => props.includes(k));
			const required = schema?.required ?? [];
			const exactRequired = required.length > 0 && overlap.length === required.length && required.every((r) => overlap.includes(r));
			if (overlap.length >= 2 || exactRequired) return spec.name;
		}
	}
	return undefined;
};

/** A turn that only announces the next step ("I'll start by…") answers nothing: the work it names has not happened. */
const INTENT_OPENER = /^\s*(i['’]?ll|i will|i['’]?m going to|i am going to|let me|let['’]s|now i['’]?ll|next,? i['’]?ll|first,? i['’]?ll)\s+(start|begin|reproduce|check|look|read|find|search|explore|map|inspect|review|examine|open|run|fix|implement|add|update|change|edit|write|trace|locate|identify|continue|proceed|gather|investigate|verify|test|build|compile|make|do)\b/i;
const REPORTS_RESULT = /\b(nothing|already|no change|because|so that|result|found|confirmed)\b/i;
export const isIntentOnly = (text: string): boolean => INTENT_OPENER.test(text) && text.trim().length < 400 && !REPORTS_RESULT.test(text);

const textToolCall = (text: string, specs: readonly { name: string; inputSchema: unknown }[]): string | undefined => {
	const names = new Set(specs.map((t) => t.name));
	for (const form of TEXT_TOOL_FORMS) {
		for (const m of text.matchAll(form)) if (names.has(m[1]!)) return m[1];
	}
	return bareArgsToolCall(text, specs);
};


/** Earlier plans rendered per run, for the planner: each run's tasks with step statuses. */
const priorPlans = (ledger: Ledger): string => {
	const byRun = new Map<string, string[]>();
	for (const id of ledger.order) {
		const key = ledger.tasks[id]?.runId?.slice(0, 8) ?? "unscoped";
		const list = byRun.get(key) ?? [];
		list.push(id);
		byRun.set(key, list);
	}
	const runs: string[] = [];
	for (const [run, ids] of byRun) {
		const lines = ids.map((id) => {
			const t = ledger.tasks[id]!;
			const steps = t.steps.map((s) => `    - ${s.id} [${s.status}] ${s.text}`).join("\n");
			return `  - ${t.id} [${t.status}] ${t.title}${steps ? `\n${steps}` : ""}`;
		});
		runs.push(`Run ${run}:\n${lines.join("\n")}`);
	}
	return runs.join("\n");
};

export type LoopPhase = "Idle" | "ModelCall" | "ToolBatch" | "StopCheck" | "Verify" | "Done" | "Paused" | "Failed";

export interface HarnessLimits {
	/** Model calls allowed per window (a window is one run or one resume). */
	maxTurns: number;
	/** Input tokens allowed for the whole session. */
	maxInputTokens: number;
	/** Finish attempts refused per window before the run pauses. */
	maxRefusals: number;
}

/** Re-reads of a file whose earlier result was collapsed to a pointer are recovery, not repeats — until this many pile up, which marks a real loop. */
const COLLAPSED_REREAD_LIMIT = 5;
/** Write-mode turns without a successful edit or command before the model is told; the next turns pause the run. */
/** Most recently touched paths the workspace observer watches. */
const WATCH_CAP = 200;
/** Newly dirty files (VCS discovery) added to one observation. */
const DISCOVER_CAP = 50;
/** Build output and tool state: never discovered as changes (a test run writes hundreds of these). */
const NOT_WATCHED = /(^|\/)(target|build|dist|out|bin|obj|node_modules|\.gradle|\.kronyx|\.git|__pycache__|\.pytest_cache|coverage)\//;
/** Calls with no file effect: board tools, questions, recall and web lookups. Never observed. */
const OBSERVE_SKIP = /^(task_|ask_user$|update_progress$|log_slice$|recall_context$|web_search$|fetch_url$|load_skill$)/;

export const NO_PROGRESS_NOTE_TURNS = 4;
export const NO_PROGRESS_PAUSE_TURNS = 30;
/** Investigation decision-turn budget after an implementation board exists. The first turns can be legitimate API lookup; after that, continued reconstruction is avoidance of the accepted plan. */
const IMPLEMENTATION_START_NOTE_TURNS = 3;
const IMPLEMENTATION_START_REFUSE_TURNS = 6;
const IMPLEMENTATION_START_MAX_REFUSAL_TURNS = 4;
/** Consecutive board-only decision turns while implementation write work is open.
 *  Board administration is the one always-sanctioned channel, so cornered weak
 *  models escape into it: measured eval shape — the final 12 turns pure
 *  task_replace/task_step_update churn, no external work, artifact stalled. */
const BOARD_ONLY_NOTE_TURNS = 3;
const BOARD_ONLY_STOP_TURNS = 6;
/** Marker reason on a legal done → in_progress step reopen — replay admits
 *  the transition only on this prefix (taskLedger.ts). */
const REOPEN_REASON = "reopened: verification failed after this step closed";
/** log_slice is the expansion contract — "full detail is always recoverable" — so it returns
 *  whole results; this only bounds a pathological range (head + tail, failures live at the tail). */
const LOG_SLICE_CAP = 60_000;

/** Structured user questions: the model asks through the tool instead of ending
 *  a turn with prose questions. The kernel intercepts the call, logs the
 *  questions as data, and pauses — the UI renders them as an interactive
 *  survey rather than parsing natural text. */
export const ASK_USER = "ask_user";
const ASK_USER_SPEC: ToolSpec = {
	name: ASK_USER,
	description:
		"Ask the user questions and wait for their answers. Use whenever you need information only the user has — decisions, missing requirements, credentials, or a choice between approaches. Each question may carry options the user can pick from; the user can always answer in free text instead. The run pauses until they reply, so ask everything blocking you in one call. Do not end a turn with questions in plain text — always use this tool.",
	inputSchema: {
		type: "object",
		properties: {
			questions: {
				type: "array",
				items: {
					type: "object",
					properties: {
						question: { type: "string", description: "One concrete question." },
						options: { type: "array", items: { type: "string" }, description: "Selectable choices, when the answer space is known." },
					},
					required: ["question"],
				},
			},
		},
		required: ["questions"],
	},
};

/** Reads ask_user input into the logged shape — tolerates the loose objects models emit. */
function sanitizeQuestions(input: unknown): Array<{ question: string; options?: string[] }> {
	const list = (input as { questions?: unknown } | null)?.questions;
	if (!Array.isArray(list)) return [];
	const out: Array<{ question: string; options?: string[] }> = [];
	for (const item of list.slice(0, 8)) {
		const q = (item as { question?: unknown })?.question;
		const question = typeof q === "string" ? q.trim() : "";
		if (!question) continue;
		const raw = (item as { options?: unknown }).options;
		const options = Array.isArray(raw) ? raw.filter((o): o is string => typeof o === "string" && o.trim().length > 0).slice(0, 6) : undefined;
		out.push(options?.length ? { question, options } : { question });
	}
	return out;
}

export const DEFAULT_LIMITS: HarnessLimits = { maxTurns: 50, maxInputTokens: 2_000_000, maxRefusals: 3 };

/** ModelCall retry cadence for a dropped connection (postStream's own short
 *  retries already failed — this backstop waits out longer outages). */
const NETWORK_RETRY_DELAYS_MS = [5_000, 15_000, 30_000];
/** Forcing: identical verifications (same command, same result, no write between) before the run pauses.
 *  2 = the first unchanged re-run. A re-run with nothing changed carries no new information, and a failed one
 *  is already refused after the first failure at l0/l1; each wasted repeat is a full turn of replayed context. */
export const FORCE_REPEAT_PAUSE = 2;
/** Prefix of the loop's answer to a read of a pinned-current path (it never executes). */
export const PINNED_READ_PREFIX = "The current content of ";
/** Forcing: reads allowed after a failed verification before tools narrow to edits. */
export const FORCE_READ_BUDGET = 3;

export interface HarnessDeps {
	runId: string;
	/** Owning harness session; used in context manifests/state snapshots. */
	sessionId?: string;
	/** Optional derived-state snapshot store. The event log remains authoritative. */
	executionStateStore?: ExecutionStateStore;
	log: EventLog;
	model: ModelPort;
	tools: ToolPort;
	verifier?: VerifierPort;
	limits?: Partial<HarnessLimits>;
	/** Called when a window hits maxTurns. Returning true extends the ceiling by the configured amount; false/undefined pauses. */
	onTurnLimit?: (used: number, limit: number) => Promise<boolean>;
	/** Rules out a steering "ask" verdict (e.g. a failed plan). True continues the
	 *  run; false or absent pauses with the question as the reason. */
	onSteerAsk?: (question: string) => Promise<boolean>;
	loop?: Partial<LoopDetectorConfig>;
	/** Resolved provider/model behavior; defaults to the shared implementations. */
	behavior?: HarnessBehavior;
	/** The run's workspace root — when known, model call paths are normalized
	 *  to workspace-relative at intake so every per-file state map (steering,
	 *  ledger signals, working files) keys the same file identically whether
	 *  the model named it relative or absolute. */
	workspaceRoot?: string;
	/** Opt-in workspace snapshot/restore seam (PLAN-024 6.1). Hosts that can
	 *  checkpoint the workspace (eval copies, throwaway checkouts) supply one;
	 *  the behavior's steering policy may then add checkpoint-recovery rules.
	 *  Absent = recovery rules stay off. */
	checkpoint?: CheckpointProvider;
	/** Opt-in workspace symbol-reference seam. Hosts that can answer "which files
	 *  reference this stem" supply one; the finish-time integration gate then
	 *  refuses a stop that created production code nothing existing references
	 *  while touching no existing production file. Absent = the gate stays off. */
	referenceProbe?: ReferenceProbe;
	/** Opt-in language-server fact seam (IDE): after a failed unmasked
	 *  verification, unresolved-symbol errors are probed against the project's
	 *  real classpath and surfaced as implementation.symbol-facts notes.
	 *  Absent = the notes stay off (cloud/CLI evals). */
	symbolProbe?: SymbolProbe;
	/** Workspace-relative paths of spec-shaped test files present before the
	 *  run started — the write.spec-protection rule refuses edits to them with
	 *  the teaching reason (errors in the spec describe what the implementation
	 *  must be). Hosts compute the list once at run start (findSpecTestFiles).
	 *  Absent = the protection stays off. */
	specFiles?: readonly string[];
	/** Behaviour-failure rung of the positive-guidance ladder: the documented contracts of the library calls
	 *  in `files` (workspace-relative, the run's own writes). Absent = the local sources-jar reader over
	 *  `workspaceRoot` (src/harness/tools/contractFacts.ts); tests and remote hosts may inject. */
	contractFacts?: (files: readonly string[]) => Promise<string | undefined>;
	/** Opt-in workspace observation: tracked files are hashed after every call that can change files and
	 *  before every model request, and any difference is logged as `workspace.changed` — the fact the
	 *  Working-files pins and staleness checks follow, instead of guessing writes from command text.
	 *  Absent = command-text inference only. */
	workspaceObserver?: WorkspaceObserver;
	/** Optional pause before each model turn, so a person watching the run can read what just happened
	 *  (tool results painted, the board updated) before the next action. Hosts set it for interactive
	 *  runs only; unattended evals leave it unset. */
	pace?: () => Promise<void>;
	/** Positive-guidance ladder rung 3: harness-side research when repeated
	 *  same-signature failures prove parametric memory wrong. Awaited inline in
	 *  the verification-failure path — the model's next turn is gated on it, so
	 *  there is no race where the loop advances past the injection. */
	research?: import("./policies/research").ResearchProvider;
	/** Opt-in unattended question answering: when a run would pause on a user
	 *  question (ask_user or a question-ending turn), this dep answers it in-loop
	 *  — the answer is injected as a user.input event and the run continues.
	 *  Returning undefined or exhausting the cap falls back to pause("question").
	 *  Absent = pauses as today. */
	answerQuestion?: (question: string) => Promise<string | undefined>;
	/** Defaults to the behavior's steering rules. Pass a registry to add or replace rules. */
	steering?: SteeringRegistry;
	/** Aborting this (the user's Stop) stops the run at the next step, cancelling any in-flight model request. */
	signal?: AbortSignal;
	/** Write modes: a run that ends without any tool call gets one nudge to proceed. */
	nudgeWrites?: boolean;
	/** Measured capability traits for this provider/model (the profile store's
	 * derived flags). The kernel adapts steering per trait — the graduated-
	 * scaffolding consumption path: adaptations cost only the models whose
	 * measured behavior justifies them. */
	modelTraits?: readonly string[];
	/** False in read-only modes (ask/plan): the planner must not emit write steps and command acceptances are coerced to none. Defaults to true.
	 * May be an accessor — mode decisions (write gating, stop logic, plan
	 * termination) evaluate the mode at the moment they're made, so a composer
	 * mode flip mid-run takes effect instead of the run keeping its birth mode. */
	writable?: boolean | (() => boolean);
	/** Called after each event is applied to the projection. Used by the UI for the task board. */
	onState?: (state: HarnessState, event: SessionEvent) => void;
	/** System prompt for every request. Defaults to the harness instructions. Must stay identical across runs for cache hits. */
	system?: string;
	/** Streams reasoning/thinking chunks to the UI as they arrive, when the provider emits them. */
	onReasoningDelta?: (text: string) => void;
	/** Streams assistant text chunks to the UI as they arrive, when the provider emits them. */
	onTextDelta?: (text: string) => void;
	/** Earlier runs in this workspace, newest first — pushed at run start as a
	 *  compact index (awareness, not anchoring): the prompt stays primary, the
	 *  model gets one line per run plus the drill-down tools. Hosts supply this
	 *  from their run ledger; absent means no history section. */
	history?: () => Promise<{ task: string; status: string; at: number }[]>;
}

export interface RunOutcome {
	status: "completed" | "paused" | "failed";
	reason?: string;
	phases: LoopPhase[];
}

interface Verdict {
	level: "none" | "warn" | "block" | "strip" | "pause";
	fingerprint: string;
	reason?: LoopReason;
	/** For reason repeat: whether the exact fingerprint itself repeated, versus the same file being re-read through different calls. */
	exact?: boolean;
}

/** Pre-first-write execution watch for an implementation board. Investigation is counted in decision turns rather than calls so one batched lookup remains one choice. */
interface ImplementationStartWatch {
	baselineWrites: number;
	investigationTurns: number;
	lastInvestigationTurn: number;
	noted: boolean;
	refusalTurns: number;
	lastRefusalTurn: number;
	/** False until this plan's first implementation write lands — the pre-write refusal carries extra guidance about verification unlocking. */
	started: boolean;
}

/** Investigation-shaped calls: read/search/list tools and read-only shell
 *  commands (grep/cat/ls hunting). Writes, builds, tests, board administration
 *  and ask_user are NOT investigation — they're the escape valve. */
const INVESTIGATION_TOOLS = /^(read_file|read_files|open_file|search_files|search_symbols|list_files|glob|find_files|recall_context|log_slice)$/;
/** The line that names what a verification output says: the first failure or error line, else the first non-exit line. */
function firstSignalOf(output: string): string {
	const lines = output.split("\n").map((l) => l.trim());
	return lines.find((l) => /REQUIREMENT NOT MET|ERROR|FAIL|error:|Tests run:/.test(l)) ?? lines.find((l) => l && !/^exit \d+$/.test(l)) ?? "";
}

function isInvestigationCall(call: ToolCall): boolean {
	if (INVESTIGATION_TOOLS.test(call.name)) return true;
	if (call.name === "file_editor") {
		const command = String((call.input as { command?: unknown } | undefined)?.command ?? "");
		if (command === "view" || command === "symbols") return true;
	}
	if ((call.name === "run_command" || call.name === "start_process") && call.input && typeof call.input === "object" && typeof (call.input as { command?: unknown }).command === "string") {
		return isLikelyReconnaissanceCommand((call.input as { command: string }).command);
	}
	return false;
}

/** File-mutating implementation tools. Commands are deliberately excluded: before
 *  the first write, shell builds/API lookups can become another avoidance channel;
 *  verification unlocks again as soon as one real write lands. */
function isImplementationMutationCall(call: ToolCall): boolean {
	if (!WRITE_ISH.has(call.name)) return false;
	if (call.name === "file_editor") {
		const command = String((call.input as { command?: unknown } | undefined)?.command ?? "");
		return command !== "view" && command !== "symbols";
	}
	return true;
}

/** Natural-language action shapes. Signals are the machine-close optimization;
 *  these verbs are the semantic evidence that a replacement board is actionable
 *  rather than a restatement of requirements. */
const stepHasImplementationAction = (step: { text: string; signal?: { tool: string } }): boolean => !!step.signal && WRITE_ISH.has(step.signal.tool) || IMPLEMENTATION_ACTION.test(step.text);
const stepHasOperationAction = (step: { text: string; signal?: { tool: string } }): boolean => !!step.signal && (step.signal.tool === "run_command" || step.signal.tool === "start_process") || OPERATION_ACTION.test(step.text);

const registryFor = (rules: ReturnType<HarnessBehavior["steering"]["rules"]>, circuitBreaker: CircuitBreakerMode, ruleModes?: ReadonlyMap<string, import("../rules/ruleSet").RuleMode>): SteeringRegistry => {
	const registry = new CircuitBreakerRegistry(circuitBreaker);
	for (const { point, rule } of rules) registry.add(point, applyRuleMode(rule, ruleModes?.get(rule.id)));
	return registry;
};

/** Extracts `<context path="…">` attachments from user input text — the
 *  injection format the host builds for @-mentioned files. */
function scanAttachments(text: string | undefined, into: Set<string>): void {
	if (!text) return;
	for (const m of text.matchAll(/<context path="([^"]+)"/g)) into.add(m[1]!);
}


/** Bytes of an executed result kept for repeated-call notes. */
const RESULT_KEEP_CHARS = 20_000;

export class HarnessLoop {
	private phase: LoopPhase = "Idle";
	private state: HarnessState = initialState();
	private phases: LoopPhase[] = [];
	private reason: string | undefined;
	private window = { turns: 0, refusals: 0, calls: 0, externalCalls: 0, nudged: false };
	private forceRecap = false;
	/** Set when a task closes: the next model call writes a recap so the finished
	 *  task's span compresses to a brief instead of staying raw in context. */
	private taskRecapPending = false;
	private pendingCalls: ToolCall[] = [];
	private textToolStrikes = 0;
	private budgetWarned = false;
	/** Turn at which the run last made progress (a successful edit or command), and the count it reached then. */
	private progressMark = { done: 0, turn: 0 };
	private progressNoted = false;
	/** Session input counter when this run began — the run's own spend is measured from here. */
	private runSpendStart = 0;
	/** ModelCall network retries used this loop instance (delays 5s/15s/30s). */
	private networkRetries = 0;
	/** Log seq when this run began — a passing acceptance check counts as proof anywhere in the run, not only after a task started. */
	private runStartSeq = 0;
	/** Last request's input usage — the real context size, unlike the cumulative counter. */
	private lastInputTokens = 0;
	private lastCachedTokens = 0;
	/** Open divergence episode id. Off-plan write/run work is recorded as board
	 *  tasks (origin: divergence) with the normal lifecycle — the report reads
	 *  them as what the model actually did outside the plan, not noise. */
	private divergenceId: string | undefined;
	private divergenceScanned = false;
	/** Episode+step pairs already given a divergence-reconcile note — the hint
	 *  fires once per pairing, not on every off-plan call. */
	private readonly divergenceNoted = new Set<string>();
	private running = false;
	private readonly limits: HarnessLimits;
	/** Per-extension quantum when the user continues past a turn limit. */
	private readonly turnWindow: number;
	/** Per-extension quantum when the user continues past the input budget. */
	private readonly tokenWindow: number;
	private readonly loopCfg: LoopDetectorConfig;
	/** Every spec the loop can handle, including harness-reserved task tools (kept for back-compat calls). */
	private readonly tools: readonly ToolSpec[];
	/** Specs actually offered to the model. The task board is harness-owned: task creation/removal stays planner-owned and is never advertised; step status moves are the model's job. */
	private offered: readonly ToolSpec[];
	private offeredNamesCache?: { from: readonly ToolSpec[]; names: ReadonlySet<string> };
	private offeredNames(): ReadonlySet<string> {
		if (this.offeredNamesCache?.from !== this.offered) this.offeredNamesCache = { from: this.offered, names: new Set(this.offered.map((t) => t.name)) };
		return this.offeredNamesCache.names;
	}
	private readonly steering: SteeringRegistry;
	private readonly system: string;
	private readonly abort = new AbortController();
	/** Files/directories the user attached verbatim (via @-mentions) — the steering
	 *  layer's plan-discipline rule keys off these to keep the model on the
	 *  referenced documents instead of wandering plan-space. */
	private readonly attachedPaths = new Set<string>();
	/** The write-evidence finish challenge fires once per run — after the model
	 *  has answered it, a further stop is legitimate (the ask may genuinely have
	 *  needed no changes). */
	private writeEvidenceChallenged = false;
	/** The last model turn's text as a real answer: empty when that turn wrote a tool call as text (nothing ran). */
	private lastAnswer = "";
	/** Consecutive responses that consumed the whole output reserve without visible text or calls. */
	private outputTruncations = 0;
	/** Resolved provider/model policies. The kernel holds all invariants; these hold the per-model judgment. */
	private readonly behavior: HarnessBehavior;
	/** Request lifecycle for this model — the port's own strategy, or the stateless projection default. */
	private readonly strategy: RequestStrategy;

	constructor(private readonly deps: HarnessDeps) {
		deps.signal?.addEventListener("abort", () => this.abort.abort(), { once: true });
		if (deps.signal?.aborted) this.abort.abort();
		this.limits = { ...DEFAULT_LIMITS, ...deps.limits };
		this.turnWindow = this.limits.maxTurns;
		this.tokenWindow = this.limits.maxInputTokens;
		this.behavior = deps.behavior ?? defaultBehavior();
		this.loopCfg = this.behavior.loopControl.config(deps.loop);
		this.strategy = deps.model.strategy ?? statelessStrategy;
		this.steering = deps.steering ?? registryFor(this.behavior.steering.rules({ writable: typeof deps.writable === "function" ? deps.writable() : deps.writable !== false, runId: deps.runId, ...(deps.checkpoint ? { checkpoint: deps.checkpoint } : {}), ...(deps.referenceProbe ? { referenceProbe: deps.referenceProbe } : {}), ...(this.behavior.workingFiles ? { workingFiles: true } : {}), ...(this.behavior.repairLookupTurns !== undefined ? { repairLookupTurns: this.behavior.repairLookupTurns } : {}), ...(this.behavior.maskedVerifyExit ? { maskedVerifyExit: this.behavior.maskedVerifyExit } : {}), ...(deps.specFiles?.length ? { specFiles: deps.specFiles } : {}), ...(deps.workspaceRoot ? { workspaceRoot: deps.workspaceRoot } : {}) }), this.behavior.steeringCircuitBreaker ?? "notes", this.behavior.ruleSet?.modes);
		this.system = deps.system ?? SYSTEM_INSTRUCTIONS;
		const external = deps.tools.specs();
		const clash = external.find((t) => TASK_TOOL_SET.has(t.name) || t.name === LOG_SLICE || t.name === ASK_USER);
		if (clash) throw new Error(`tool name ${clash.name} is reserved by the harness`);
		this.tools = [...TASK_TOOLS, LOG_SLICE_SPEC, ASK_USER_SPEC, ...external];
		// Task creation/removal stays planner-owned. Revisions and status moves are
		// the model's job — steering already names task_step_add/task_update, so they
		// must be callable. The kernel validates every proposal before it lands.
		const harnessOwned: ReadonlySet<string> = new Set([TASK_TOOL_NAMES.create, TASK_TOOL_NAMES.remove]);
		this.offered = this.tools
			.filter((t) => !harnessOwned.has(t.name))
			.map((t) => (t.name === TASK_TOOL_NAMES.stepUpdate ? this.behavior.evidence.stepTool() : t));
	}

	get isRunning(): boolean {
		return this.running;
	}

	/** Compact now: the next model call writes a recap of everything older than the recent window. A port with its own request lifecycle compacts server-side, so there is nothing to request. */
	requestCompact(): boolean {
		if (!this.running || this.deps.model.strategy) return false;
		this.forceRecap = true;
		return true;
	}

	/** The current projection. Equal to project(await log.read()) at every point. */
	get projection(): HarnessState {
		return this.state;
	}

	get currentPhase(): LoopPhase {
		return this.phase;
	}

	/**
	 * Starts a run. `context` is per-run material (memory, workspace state) placed
	 * at the start of this run's user message, so the system prompt stays identical.
	 */
	async run(text: string, context?: string, images?: ImageInput[], opts?: { plan?: boolean; notes?: string[] }): Promise<RunOutcome> {
		this.begin();
		this.planDelivered = false;
		await this.emit({ type: "run.status", status: "running" });
		if (this.behavior.control) {
			const rs = this.behavior.ruleSet;
			await this.emit({ type: "harness.control", control: { ...this.behavior.control, ...(rs ? { ruleSet: { id: rs.id, version: rs.version, hash: rs.hash, overrides: rs.modes.size } } : {}) } });
		}
		await this.emit({ type: "run.system", text: this.system });
		// Internal steps the harness performed before the loop (reading AGENTS.md,
		// parsing the plan document) are surfaced as durable notes — visible in the
		// chat like every other harness decision, and replayed with the session.
		await this.emit({ type: "user.input", text: context ? `${context}\n\n${text}` : text, prompt: text, ...(images?.length ? { images } : {}) });
		this.runInputSeq = this.state.lastSeq;
		for (const note of opts?.notes ?? []) await this.emit({ type: "steer.note", rule: "harness.step", text: note });
		// Cross-run memory as a push index, per the host's run ledger — one line
		// per earlier run plus how to drill down. Deliberately compact: it tells
		// the model history EXISTS, never what to do with it beyond retrieval.
		if (this.deps.history) {
			try {
				const runs = (await this.deps.history()).slice(0, 5);
				if (runs.length) {
					const lines = runs.map((r) => {
						const date = new Date(r.at).toISOString().slice(0, 10);
						return `- ${date}: "${r.task.replace(/\s+/g, " ").slice(0, 90)}" — ${r.status}`;
					});
					this.historyText = [
						"Earlier runs in this workspace (newest first):",
						...lines,
						"If this task depends on earlier work, details are retrievable: recall_context scope \"runs\" returns run digests, read_plan reads any saved plan document, list_plans lists them. Otherwise ignore this and work from the prompt above.",
					].join("\n");
					await this.emit({ type: "run.history", text: this.historyText });
				}
			} catch (error) {
				// History is additive, so the run continues; the failure is still recorded.
				await this.emit({ type: "harness.error", site: "run.history", message: error instanceof Error ? error.message : String(error) });
			}
		}
		this.planDocFromTaskText(text);
		if (opts?.plan) await this.planBoard(text);
		if (this.phase !== "Paused") this.enter("ModelCall");
		return this.guarded(() => this.drive());
	}

	/**
	 * Harness-owned board: one planner call decomposes the task into ledger
	 * events before the first model turn. Ids are remapped into the session's
	 * id space and invalid entries are skipped, so a bad plan degrades to fewer
	 * tasks, never a failed run. The planner's token usage rides on the first
	 * task.created event so it counts against the session budget.
	 */
	/** The plan document this run works from (task-text path or a plan tool
	 * call). When the board is replaced the doc goes stale — tracked so the
	 * harness can offer to bring it back in sync. */
	private planDoc?: { label: string; how: string };

	private planDocFromTaskText(text: string): void {
		const paths = text.match(/[\w./~:-]+\.md\b/g) ?? [];
		const planish = paths.find((p) => /plan/i.test(p)) ?? paths[0];
		if (planish) this.planDoc = { label: planish, how: `edit_file/write_file on ${planish}` };
	}

	private planDelivered = false;
	private historyText: string | undefined;
	private planMirrorWarned = false;
	private planSummarySpent = false;

	/** The run's writability right now — live when the host passes an accessor. */
	private isWritable(): boolean {
		const w = this.deps.writable;
		return typeof w === "function" ? w() : w !== false;
	}

	private planDocFromCall(call: ToolCall, ok: boolean, output: string): void {
		if (!ok) return;
		if (call.name === "save_plan") {
			const rel = /Plan saved to (\S+)/.exec(output)?.[1];
			if (rel) this.planDoc = { label: rel, how: `save_plan (same slug/path) or edit_file on ${rel}` };
		} else if (call.name === "read_plan") {
			const slug = typeof call.input === "object" && call.input ? String((call.input as Record<string, unknown>).slug ?? "") : "";
			if (slug) this.planDoc ??= { label: `the saved plan "${slug}"`, how: `save_plan with slug "${slug}"` };
		}
	}

	/** Auxiliary model calls (planner/recap) are context-managed invocations too:
	 *  emit the same manifest accounting even though they do not execute tools. */
	private async emitAuxiliaryManifest(request: { system: string; messages: readonly import("./projections").Message[] }, purpose: import("../../context/contracts/context").CallPurpose): Promise<void> {
		const manifestRequest = {
			state: this.state,
			tools: [],
			system: request.system,
			turn: this.state.counters.turns + 1,
			runId: this.deps.runId,
			...(this.deps.sessionId ? { sessionId: this.deps.sessionId } : {}),
			messages: request.messages,
			payloadMode: "full" as const,
			purpose,
			...(this.deps.model.identity?.providerId ? { providerId: this.deps.model.identity.providerId } : {}),
			...(this.deps.model.identity?.modelId ? { modelId: this.deps.model.identity.modelId } : {}),
			...(this.behavior.contextWindow ? { contextWindow: this.behavior.contextWindow } : {}),
		};
		// Auxiliary calls carry their own system prompt, so the capture includes
		// it — a regular turn's system is the run's own (logged once on run.system).
		await this.emit({
			type: "model.request",
			turn: this.state.counters.turns + 1,
			payloadMode: "full",
			purpose,
			system: request.system,
			messages: captureWireMessages(request.messages),
			tools: [],
		});
		const manifest = this.behavior.context.manifest ? await this.behavior.context.manifest(manifestRequest) : buildHarnessContextManifest(manifestRequest);
		await this.emit({ type: "context.manifest", manifest });
	}

	private isPlanMode(): boolean {
		return !this.isWritable() && this.deps.tools.specs().some((s) => s.name === "save_plan");
	}

	private async planBoard(taskText: string): Promise<void> {
		const writable = this.isWritable();
		// Give the planner the earlier runs' plans, grouped per run, so a
		// continuation ("redo", "same task") adopts the matching layer instead of
		// minting meta-tasks to rediscover prior work.
		const board = this.state.ledger.order.length ? priorPlans(this.state.ledger) : undefined;
		// Prior deliverables are cheap to reuse — let the planner say "the saved
		// plan already answers this" instead of re-deriving the analysis.
		let savedPlans: string[] | undefined;
		if (this.deps.tools.specs().some((s) => s.name === "list_plans")) {
			try {
				const res = await this.deps.tools.execute("list_plans", {});
				if (res.ok && res.output.trim()) savedPlans = res.output.trim().split("\n").map((l) => l.trim()).filter(Boolean);
			} catch (error) {
				savedPlans = undefined;
				await this.emit({ type: "harness.error", site: "plans.list", message: error instanceof Error ? error.message : String(error) });
			}
		}
		// The planner call is a full unstreamed model call — surface it so the
		// gap between run start and the first task reads as work, not a hang.
		await this.emit({ type: "steer.note", rule: "plan.start", text: "Planning this run's task board…" });
		// Graduated scaffolding, measured trait consumption: a model flagged
		// board-mirrorer gets the anti-mirror contract up front, because its
		// mirror saves arrive before any later note could preempt them. The
		// interception stays as the backstop either way — this note exists to
		// make the save never attempt it. Costs nothing for unflagged models.
		if (this.isPlanMode() && this.deps.modelTraits?.includes("board-mirrorer")) {
			await this.emit({
				type: "steer.note",
				rule: "plan.authorship.contract",
				text: "A hard rule for the document you will write in this run: it must be authored entirely in user language — never mention task ids, step ids, board statuses, or whether board items are done. Documents containing them are rejected before they are written, every time. Write about the workspace, the evidence, and the proposal — nothing about the board.",
			});
		}
		const plan = await this.behavior.planner.plan(this.deps.model, taskText, {
			signal: this.abort.signal,
			writable,
			planMode: this.isPlanMode(),
			board,
			plans: savedPlans,
			history: this.historyText,
			onRequest: async (request) => this.emitAuxiliaryManifest(request, "planning"),
			onResponse: async (response) => {
				const event = modelWireEvent(response, this.state.counters.turns + 1, "planning");
				if (event) await this.emit(event);
			},
		});
		this.runIntent = plan.intent ?? inferRunIntent(taskText, { writable });
		// The planner failed or returned garbage — the fallback board ("Complete
		// the task") fits nothing, so every real call scores as drift. Ask the
		// user before burning turns on a dead board: continue means the model
		// writes its own board, reject stops here so a real plan can be given.
		for (const message of plan.dropped ?? []) await this.emit({ type: "harness.error", site: "planning.parse", message });
		if (plan.fallback) {
			const question = "Planning failed — the task board is just a placeholder, so progress can't be scored. Continue anyway (the agent writes its own board), or stop and send the plan?";
			const proceed = this.deps.onSteerAsk ? await this.deps.onSteerAsk(question) : true;
			if (!proceed) {
				await this.pause(question);
				return;
			}
			const fallbackText = this.isPlanMode()
				? "Planning failed, so there is no reconnaissance sketch. Investigate directly — read the workspace code, docs, and any prior plans that bear on the ask — then write the informed plan document and save it with save_plan. The document is the deliverable."
				: "Planning failed, so the board is a placeholder task. Investigate first — read the relevant code and docs — then replace the board with your informed implementation plan in one task_replace call (or reuse a saved plan with read_plan), and work it. Calls can't score until the board matches.";
			await this.emit({ type: "steer.note", rule: "plan.fallback", text: plan.error ? `${fallbackText} (planner error: ${plan.error.slice(0, 200)})` : fallbackText });
		}
		if (plan.reusePlan) {
			const reuseText = this.isPlanMode()
				? `A saved plan "${plan.reusePlan}" already covers ground here — read it with read_plan and use it as the foundation. Then write the document for THIS ask — refreshed, extended, or corrected by what you find in the workspace — and save it with save_plan. The document is still the deliverable.`
				: `A saved plan "${plan.reusePlan}" already covers this — recall it with read_plan and answer from it. No new tasks.`;
			await this.emit({ type: "steer.note", rule: "plan.reuse", text: reuseText });
			return;
		}
		// Scope rule: a new run's board holds only tasks created for it — prior
		// runs are context (the board the planner sees, run digests, recall),
		// never executable scope. continueIds are therefore not adopted here;
		// continuing an unfinished run is what resume() is for: it re-enters
		// under the same runId and inherits the board untouched.
		if (plan.tasks.length === 0 && board) {
			await this.emit({ type: "steer.note", rule: "plan.reuse", text: "No new tasks for this ask — earlier runs' work is context, not this run's scope. Send \"continue\" to resume that run's own board." });
			return;
		}
		// A signal for a tool this run can't call would deadlock its step at
		// close-out — strip it (the step still completes via acceptance).
		const signalable = (tool: string) => this.signalable(tool);
		const base = this.state.ledger.order.length;
		// Initial boards are investigation sketches (PLAN-021) — inv- prefixed ids
		// keep them collision-free when the model replans with natural t1/t2 ids.
		const idMap = new Map(plan.tasks.map((t, i) => [t.id, `inv${base + i + 1}`]));
		const known = new Set([...this.state.ledger.order, ...idMap.values()]);
		let normalizedSignals = 0;
		// Planner paths are guesses made before anything was read — correct them against the workspace.
		const workspaceFiles = this.deps.workspaceRoot ? listWorkspaceFiles(this.deps.workspaceRoot) : undefined;
		const sanitized = plan.tasks.map((t) => {
			const callable = t.steps.map((s) => (s.signal && !signalable(s.signal.tool) ? { ...s, signal: undefined } : s));
			// Reads must never close implementation steps: planner-emitted
			// read-shaped signals on work steps are rewritten here, before the
			// board exists — never in a read-only run, where no write can land.
			const norm = normalizeStepSignals(callable, { writable });
			normalizedSignals += norm.normalized;
			if (workspaceFiles) norm.steps = resolveStepPaths(norm.steps, workspaceFiles).steps;
			return {
				...t,
				id: idMap.get(t.id)!,
				dependsOn: t.dependsOn.map((d) => idMap.get(d) ?? d).filter((d) => known.has(d)),
				// A command acceptance in a read-only run can check a file the run can
				// never create — coerce to none so the board can't wedge at close-out.
				acceptance: !writable && t.acceptance.kind === "command" ? ({ kind: "none" } as const) : t.acceptance,
				steps: norm.steps,
			};
		});
		const boardPlan = nextPlanId(this.state.ledger);
		// Dependencies first; cycles fall back to declaration order and checkCreate skips whatever is invalid.
		const emitted = new Set(this.state.ledger.order);
		const pending = [...sanitized];
		const ordered: typeof sanitized = [];
		while (pending.length) {
			const idx = pending.findIndex((t) => t.dependsOn.every((d) => emitted.has(d)));
			if (idx < 0) {
				ordered.push(...pending);
				break;
			}
			const [t] = pending.splice(idx, 1);
			ordered.push(t);
			emitted.add(t.id);
		}
		let sim = this.state.ledger;
		let first = true;
		for (const task of ordered) {
			const planned = { ...task, planId: boardPlan };
			if (!checkCreate(sim, planned).ok) continue;
			await this.emit({ type: "task.created", task: planned, ...(first && plan.usage ? { usage: plan.usage } : {}) });
			sim = applyLedgerEvent(sim, { type: "task.created", task: planned });
			first = false;
		}
		if (normalizedSignals) {
			await this.emit({
				type: "steer.note",
				rule: "plan.signal-normalized",
				text: `Normalized ${normalizedSignals} step signal(s): implementation steps close on a write, verification steps on the command — reads never close implementation.`,
			});
		}
		await this.advanceBoard();
	}

	/**
	 * Rebuilds state from the log after a restart. Any tool call the model asked
	 * for that has no recorded result gets an explicit interrupted result, so the
	 * transcript stays valid. A run left "running" is paused and can be resumed.
	 * Calls with recorded results are never re-run.
	 */
	async recover(): Promise<{ interrupted: number }> {
		if (this.running) throw new Error("cannot recover while a run is in progress");
		const events = await this.deps.log.read();
		this.state = project(events);
		const request = events.find((e) => e.runId === this.deps.runId && e.type === "user.input");
		if (request?.type === "user.input") {
			this.runInputSeq = request.seq;
			this.testRequest = { seq: request.seq, explicit: asksForTests(request.prompt ?? request.text) };
			this.runPrompt = request.prompt ?? request.text;
		}
		for (const e of events) if (e.type === "user.input") scanAttachments((e as { text?: string }).text, this.attachedPaths);
		this.budgetWarned = events.some((e) => e.type === "budget.warning");
		const interrupted = await this.closeUnpairedCalls(events);
		if (!this.sketchReplanOwed && this.planOwedInLog()) this.sketchReplanOwed = { turn: this.state.counters.turns, refusals: 0, lastRefusalTurn: -1 };
		if (this.state.run.status === "running") {
			this.phases = [];
			await this.pause("recovered");
		} else if (this.state.run.status === "paused") {
			// A cleanly paused run (ask_user, turn limit) resumes through a fresh
			// loop instance — restore the phase or resume() refuses with
			// "cannot resume from Idle". begin() resets it before driving anyway.
			this.phase = "Paused";
		}
		return { interrupted };
	}

	/** Every requested call gets a result: calls with none recorded are closed as interrupted. Returns how many. */
	private async closeUnpairedCalls(events: readonly SessionEvent[]): Promise<number> {
		const pending = new Map<string, string>();
		for (const e of events) {
			if (e.type === "model.response") for (const c of e.toolCalls) pending.set(c.callId, c.name);
			if (e.type === "tool.finished") pending.delete(e.callId);
		}
		for (const [callId, name] of pending) {
			const output = "interrupted: the harness stopped before this tool returned. Its result is unknown; retry it if it is still needed.";
			const envelope = normalizeToolResult({ toolExecutionId: callId, toolName: name, output, ok: false, interrupted: true });
			await this.emit({ type: "tool.finished", callId, name, ok: false, output, envelope, evidenceRef: envelope.evidenceRef });
		}
		return pending.size;
	}

	/** Continues a paused run with a fresh window of turns and refusals. Loop strikes persist. */
	async resume(input?: string): Promise<RunOutcome> {
		if (this.phase !== "Paused") throw new Error(`cannot resume from ${this.phase}`);
		this.begin();
		await this.emit({ type: "run.status", status: "running" });
		if (input?.trim()) await this.emit({ type: "user.input", text: input, prompt: input });
		this.progressMark = { ...this.progressMark, turn: this.state.counters.turns };
		this.progressNoted = false;
		this.enter("ModelCall");
		return this.guarded(() => this.drive());
	}

	private begin(): void {
		if (this.running) throw new Error("a run is already in progress");
		this.running = true;
		this.runSpendStart = this.state.counters.inputTokens;
		this.runStartSeq = this.state.lastSeq;
		// Full-continuous (boardControl: "none"): the model owns the board entirely.
		// Mark the ledger relaxed so applyLedgerEvent skips all transition checks.
		if (this.behavior.boardControl === "none" && !this.state.ledger.relaxed) {
			this.state = { ...this.state, ledger: { ...this.state.ledger, relaxed: true } };
		}
		this.window = { turns: 0, refusals: 0, calls: 0, externalCalls: 0, nudged: false };
		// recover() may have paused the loop for a dead run on the shared session
		// log. A fresh run must not inherit that Paused phase: run() would skip
		// ModelCall and drive() would return with no event — a silent wedge.
		this.phase = "Idle";
		this.phases = [];
		this.reason = undefined;
		this.userAsked = false;
		this.askedQuestion = undefined;
	}

	private async guarded(step: () => Promise<RunOutcome>): Promise<RunOutcome> {
		try {
			return await step();
		} finally {
			this.running = false;
		}
	}

	private enter(phase: LoopPhase): void {
		this.phase = phase;
		this.phases.push(phase);
	}

	private async emit(body: EventBody): Promise<void> {
		if (body.type === "user.input") scanAttachments((body as { text?: string }).text, this.attachedPaths);
		// Validate before the log sees it: an event the ledger rejects must never be persisted. Measured
		// nemotron r29: a step close the ledger refused (its proof call had not finished) was appended
		// at seq 206, the caller turned the refusal into a tool error, and the next event (207) failed
		// with "does not follow 205" — the run died on a rejection that was otherwise handled.
		reduce(this.state, { ...body, runId: this.deps.runId, seq: this.state.lastSeq + 1, at: 0 } as SessionEvent);
		const event = await this.deps.log.append({ ...body, runId: this.deps.runId });
		if (!this.testRequest && event.type === "user.input") {
			this.testRequest = { seq: event.seq, explicit: asksForTests(event.prompt ?? event.text) };
			this.runPrompt = event.prompt ?? event.text;
		}
		this.state = reduce(this.state, event);
		if (body.type === "task.updated" && body.to === "done") this.taskRecapPending = true;
		this.deps.onState?.(this.state, event);
	}

	/** End-of-task closeout: future runs inherit the compact durable handoff, not the completed run's bulky interaction tail. */
	private async closeoutRun(outcome: "completed" | "failed"): Promise<void> {
		const closeout = buildRunCloseout({
			events: await this.deps.log.read(),
			sessionId: this.deps.sessionId ?? this.deps.runId,
			runId: this.deps.runId,
			outcome,
			version: this.state.closeouts.length + 1,
		});
		if (!closeout) return;
		await this.emit({ type: "context.closeout", record: closeout.record });
		const covers = this.state.messages.length;
		const recapSeq = this.state.lastSeq + 1;
		await this.emit({ type: "context.recap", covers, text: closeout.recapText, scope: "task_closeout" });
		await this.emit({ type: "context.compaction", record: { ...closeout.compaction, summaryRef: `execution://seq/${recapSeq}` } });
	}

	/** Durable snapshot metadata at a run boundary. The full canonical state is derivable from the ledger; the hash makes drift/corruption detectable. */
	private async snapshotExecutionState(): Promise<void> {
		try {
			const snapshot = snapshotHarnessExecutionState(await this.deps.log.read(), this.deps.sessionId ?? this.deps.runId, this.deps.runId);
			if (this.deps.executionStateStore) await this.deps.executionStateStore.save(snapshot.state);
			await this.emit({ type: "execution.state_snapshotted", stateVersion: snapshot.stateVersion, eventCursor: snapshot.eventCursor, stateHash: snapshot.stateHash });
		} catch (err) {
			await this.emit({ type: "steer.note", rule: "context.state_snapshot", text: `execution-state snapshot failed — ledger remains authoritative (${err instanceof Error ? err.message : String(err)})` });
		}
	}

	/** Per-rule steering-note budget. In stateless replay every emitted note is
	 *  re-paid on every later turn, and measured runs prove repetition does not
	 *  increase compliance — one qwen spiral carried 45 notes (verify-success-next-
	 *  step ×15) that changed nothing while inflating every subsequent request.
	 *  A note the model ignored twice will not land the fifteenth time; the third
	 *  and later occurrences of any rule are pure cost, so they are never emitted.
	 *  Enforcement lives in refusals and pauses, not in louder notes — silencing a
	 *  rule's notes never removes its teeth. */
	private readonly noteCounts = new Map<string, number>();
	private readonly noteRuleTotals = new Map<string, number>();
	// Identical text twice per rule — measured note floods are exact repeats
	// (verify-success-next-step ×9 verbatim in one spiral). Distinct messages under
	// the same rule (streak-3 warning vs streak-5 enforcement vs re-enable) each
	// carry different information and get their own pair. The per-rule total cap
	// bounds rules whose texts embed varying detail.
	private static readonly NOTE_REPEAT_BUDGET = 2;
	private static readonly NOTE_RULE_TOTAL_BUDGET = 6;

	/** Note budgets must survive pause/resume: a resume constructs a fresh loop
	 *  instance, so in-memory counters alone reset and the budget re-spends —
	 *  measured live (qwen round 5): research.exhausted fired 10x because each
	 *  resume re-armed it. The durable log is the only state that persists, so
	 *  counters seed from it once per instance. */
	private noteSeedDone = false;
	private async seedNoteBudgets(): Promise<void> {
		if (this.noteSeedDone) return;
		this.noteSeedDone = true;
		let events;
		try {
			events = await this.deps.log.read();
		} catch {
			return;
		}
		for (const e of events) {
			if (e.type !== "steer.note") continue;
			const n = e as { rule?: string; text?: string };
			const key = `${n.rule}	${n.text}`;
			this.noteCounts.set(key, (this.noteCounts.get(key) ?? 0) + 1);
			this.noteRuleTotals.set(n.rule ?? "", (this.noteRuleTotals.get(n.rule ?? "") ?? 0) + 1);
		}
	}

	private async noteAll(notes: Array<{ rule: string; text: string }>): Promise<void> {
		await this.seedNoteBudgets();
		for (const note of notes) {
			const key = `${note.rule}				${note.text}`;
			const ruleTotal = this.noteRuleTotals.get(note.rule) ?? 0;
			if (ruleTotal >= HarnessLoop.NOTE_RULE_TOTAL_BUDGET) continue;
			const count = this.noteCounts.get(key) ?? 0;
			if (count >= HarnessLoop.NOTE_REPEAT_BUDGET) continue;
			this.noteCounts.set(key, count + 1);
			this.noteRuleTotals.set(note.rule, ruleTotal + 1);
			await this.emit({ type: "steer.note", rule: note.rule, text: note.text });
		}
	}

	private outcome(status: RunOutcome["status"]): RunOutcome {
		return { status, ...(this.reason === undefined ? {} : { reason: this.reason }), phases: [...this.phases] };
	}

	/** Stops the run. Idempotent. The run pauses with reason `stopped` and can be continued by sending a new message. */
	stop(): void {
		this.abort.abort();
	}

	private async drive(): Promise<RunOutcome> {
		for (;;) {
			if (this.abort.signal.aborted && !["Paused", "Done", "Failed"].includes(this.phase)) {
				await this.pause("stopped");
			}
			try {
				switch (this.phase) {
					case "ModelCall":
						await this.modelCall();
						break;
					case "ToolBatch":
						await this.toolBatch();
						break;
					case "StopCheck":
						await this.stopCheck();
						break;
					case "Verify":
						await this.verify();
						break;
					case "Done":
						// Closeout precedes the terminal run status so UI/event consumers still
						// see run-finished as the final live card; the compact handoff is already
						// durable before completion is announced.
						await this.closeoutRun("completed");
						await this.emit({ type: "run.status", status: "completed" });
						await this.snapshotExecutionState();
						return this.outcome("completed");
					case "Paused":
						return this.outcome("paused");
					case "Failed":
						return this.outcome("failed");
					default:
						throw new Error(`no transition from ${this.phase}`);
				}
			} catch (err) {
				if (this.abort.signal.aborted) {
					await this.pause("stopped").catch(() => undefined);
					return this.outcome("paused");
				}
				const message = err instanceof Error ? err.message : String(err);
				// A dropped connection killed the request before any response
				// could be logged — ModelCall is idempotent, so retry it in place
				// (bounded) instead of failing the run. postStream already
				// burned its own retries; this is the longer backstop.
				const delay = NETWORK_RETRY_DELAYS_MS[this.networkRetries];
				if (this.phase === "ModelCall" && delay !== undefined && classifyRunError(message).errorKind === "network") {
					this.networkRetries++;
					await this.emit({ type: "harness.error", site: "model.network-retry", message }).catch(() => undefined);
					await this.sleep(delay).catch(() => undefined);
					continue;
				}
				await this.noteProviderRefusal(message);
				await this.onError(message);
				await this.fail(message).catch(() => undefined);
				return this.outcome("failed");
			}
		}
	}

	/**
	 * Forcing for models that ignore advisory notes. Runs at the single result
	 * ingestion point so the ledger, envelope and every later rule see the forced
	 * outcome: an unmet task requirement turns a green verification red; an
	 * identical FAILING verification repeated with no write in between arms a
	 * pause (a repeated pass only notes — reruns are waste, not a stall); a
	 * failed verification opens a read budget whose exhaustion narrows tools to edits.
	 */
	private forceVerification(call: ToolCall, ok: boolean, output: string): { ok: boolean; output: string } {
		const input = (call.input ?? {}) as { path?: unknown; command?: unknown };
		const resetStreaks = () => {
			this.forceFailedOpen = false;
			this.forceReadsSinceFail = 0;
			this.forceEditLockNoted = false;
			this.forceVerify = { key: "", count: 0, mutations: -1 };
			this.forcePauseReason = undefined;
		};
		// Changing the plan is the legitimate exit from forcing: the model knows
		// better, the harness re-tracks the new checklist and starts counting afresh.
		if (ok && call.name === TASK_TOOL_NAMES.replace) {
			resetStreaks();
			return { ok, output };
		}
		const mode = this.forcingMode;
		if (mode === "off") return { ok, output };
		if (ok && WRITE_ISH.has(call.name)) {
			this.forceFailedOpen = false;
			this.forceReadsSinceFail = 0;
			this.forceEditLockNoted = false;
			return { ok, output };
		}
		// A refused or blocked call never executed — other gates already answered it.
		if (!ok && /^(Refused by|Blocked:|Refused:)/.test(output)) return { ok, output };
		const command = typeof input.command === "string" ? input.command : "";
		const verification = SHELL_TOOL_NAMES.has(call.name) && !!command && isVerificationCommand(command) && !verificationExitCanBeMasked(command, output);
		if (!verification) {
			// Expansion (log_slice) recovers a result the model was shown reduced — not a re-read.
			// Language-intel lookups and reads answered from the pinned Working files are not reconstruction:
			// one costs no file bytes and answers the exact API question the repair needs, the other never
			// executed (audit F5, 2m-r5 E8: a get_repair_context hover counted toward the edit-only lock).
			if (this.forceFailedOpen && callIsReadOnly(call.name, call.input) && call.name !== LOG_SLICE && !LANGUAGE_INTEL_TOOLS.has(call.name) && !output.startsWith(PINNED_READ_PREFIX)) this.forceReadsSinceFail++;
			return { ok, output };
		}
		const step = this.firstOpenStep();
		const stepNote = step ? ` Open step: "${step}".` : "";
		if (runsTests(command)) this.testRunAtMutations = this.successfulMutations;
		if (ok && this.deps.workspaceRoot && runsTests(command)) {
			if (this.testRequest?.explicit && !acceptanceProblem(command) &&
				!this.state.messages.some((m) => m.kind === "system" && m.rule === "acceptance.requested-tests" && (m.seq ?? 0) > this.testRequest!.seq)) {
				const paths = this.recordedWritePaths();
				if (paths.some(isProductionPath) && !paths.some(isTestPath)) {
					this.forceNotes.push({ rule: "acceptance.requested-tests", text: "The test command passed. The request also asks for test coverage, and the file tools have not recorded a test-file write in this run. Add tests for the requested cases; if the existing tests are protected, create a sibling test file." });
				}
			}
			// Requirements are judged against the run's work, never the starting state: before any production
			// write a green build is the baseline (measured 2026-12-17: qwen's baseline `mvn test` was turned red
			// at turn 4, engaging the repair gates on a failure nobody had caused — 47 refusals, 0 code writes).
			const wroteProduction = this.recordedWritePaths().some((p) => isProductionPath(p) && !isTestPath(p));
			const unmet = wroteProduction ? forbiddenHits(this.deps.workspaceRoot, this.runTask()) : [];
			if (unmet.length && mode === "enforce") {
				ok = false;
				output = requirementFailure(unmet, output) + (step ? `\n[open step on the board: "${step}"]` : "");
			}
		}
		this.forceFailedOpen = !ok && mode === "enforce";
		if (!ok) this.forceFailOutput = output;
		this.forceReadsSinceFail = 0;
		// Same command, same outcome, no write in between = a loop, not iteration.
		const key = this.verifyRepeatKey(command, ok, output);
		if (key === this.forceVerify.key && this.successfulMutations === this.forceVerify.mutations) this.forceVerify.count++;
		else this.forceVerify = { key, count: 1, mutations: this.successfulMutations };
		// A repeated PASS of a weaker check, when the user's own request names the done-check (e.g. "mvn test
		// passes") and it has not run since the last change: say so once and give one more turn before the
		// pause (measured 2026-12-16: qwen re-ran a green `mvn compile` three times and never ran `mvn test`).
		const acceptance = this.forceVerify.count >= FORCE_REPEAT_PAUSE && ok && !runsTests(command) ? taskAcceptanceCommand(this.runTask()) : undefined;
		if (acceptance && this.testRunAtMutations !== this.successfulMutations && this.acceptanceNudgedAt !== this.successfulMutations) {
			this.acceptanceNudgedAt = this.successfulMutations;
			this.forceVerify = { key, count: 1, mutations: this.successfulMutations };
			this.forceNotes.push({ rule: "force.run-acceptance", text: `\`${command.replace(/^\s*cd\s+\S+\s*&&\s*/, "").slice(0, 60)}\` passes, but your request names \`${acceptance}\` as the done check, and it has not run since your last change. Run \`${acceptance}\` now.${stepNote}` });
			return { ok, output };
		}
		if (this.forceVerify.count >= FORCE_REPEAT_PAUSE) {
			if (ok) {
				// A repeated green check is rerun waste, not a stall: the result is
				// already in context and cannot change without a mutation. Coverage-
				// based acceptance checks settle whatever the evidence proves, the
				// token ceiling bounds true rerun spirals, and pausing here strands
				// runs one finish call from done (measured csv-solar-r3: two green
				// `mvn test` runs paused a completed implementation).
				if (this.forceVerify.count === FORCE_REPEAT_PAUSE) {
					this.forceNotes.push({ rule: "force.repeat-pass", text: `The same verification passed ${this.forceVerify.count} times in a row with no change in between.${stepNote} Its result cannot change without a change — finish if the work is complete, or do the remaining open step instead of re-running.` });
				}
			} else {
				const reason = `The same verification failed the same way ${this.forceVerify.count} times with no change in between.${stepNote} Blocking issue: ${firstSignalOf(output).trim().slice(0, 300)}`;
				if (mode === "enforce") this.forcePauseReason = `${reason} — stopped and waiting.`;
				else if (this.forceVerify.count === FORCE_REPEAT_PAUSE) this.forceNotes.push({ rule: "force.repeat", text: `${reason} Change the code, change the plan with task_replace, or say what blocks you — re-running gives the same result.` });
			}
		}
		return { ok, output };
	}

	/** Finish-time requirement check (forcing enforce): a green board is the model's claim; the
	 *  requirements are the facts. Refused (bounded like every refusal) while any remain unmet. */
	private async forceRequirementsAtFinish(): Promise<boolean> {
		if (this.forcingMode !== "enforce" || !this.deps.workspaceRoot || !this.isWritable() || this.window.refusals >= this.limits.maxRefusals) return false;
		// Tests are the plan's requirement, not the task text's: refuse only when the current plan has a
		// test-writing step that was closed without any test file written (the board claiming unproven work).
		const unmet = unmetRequirements(this.deps.workspaceRoot, this.runTask(), this.recordedWritePaths().filter(isTestPath).length, this.planHasClosedTestStep());
		if (!unmet.length) return false;
		this.window.refusals++;
		await this.emit({
			type: "steer.note",
			rule: "finish.requirements",
			text: `The board is green, but the task is not done:\n${unmet.map((u) => `- "${u.requirement}" — ${u.detail}`).join("\n")}\nAdd the missing work to the plan (task_replace) and do it, or say what blocks it.`,
		});
		await this.emit({ type: "stop.refused", openTaskIds: [] });
		return true;
	}

	/** True when the read budget after a failed verification is spent: the next turn may only edit. */
	private forceEditLockActive(): boolean {
		return this.forcingMode === "enforce" && this.forceFailedOpen && this.forceReadsSinceFail >= FORCE_READ_BUDGET;
	}

	/** Abort-aware delay for the network backstop. */
	private sleep(ms: number): Promise<void> {
		return new Promise((resolve, reject) => {
			const t = setTimeout(resolve, ms);
			this.abort.signal.addEventListener("abort", () => (clearTimeout(t), reject(new Error("Stopped by user"))), { once: true });
		});
	}

	/** A provider moderation refusal names its request by fingerprint: the same prompt will be refused again, and the fingerprint lets the operator see which prompt tripped it. */
	private async noteProviderRefusal(message: string): Promise<void> {
		if (classifyRunError(message).errorKind !== "provider_refusal") return;
		const lastRequest = [...(await this.deps.log.read().catch(() => []))].reverse().find((e) => e.type === "model.request");
		const fingerprint = lastRequest ? hashText(JSON.stringify(lastRequest)) : "none";
		await this.emit({ type: "steer.note", rule: "provider.refusal", text: `The provider's moderation refused the request (request fingerprint ${fingerprint}). Retrying the same prompt is refused the same way.` }).catch(() => undefined);
	}

	private async onError(message: string): Promise<void> {
		const result = await this.steering.run("onError", { message, ledger: this.state.ledger }).catch(() => undefined);
		if (result) await this.noteAll(result.notes).catch(() => undefined);
	}

	private async pause(reason: string): Promise<void> {
		this.reason = reason;
		this.enter("Paused");
		await this.emit({ type: "run.status", status: "paused", reason });
		await this.snapshotExecutionState();
	}

	private async fail(reason: string): Promise<void> {
		this.reason = reason;
		this.enter("Failed");
		// A failed run never leaves a tool card open: the transcript pairs stay valid for the next run.
		await this.closeUnpairedCalls(await this.deps.log.read().catch(() => [])).catch(() => undefined);
		// Failed runs are terminal too: preserve the debugging facts as a closeout
		// before the next task, then compact the bulky interaction tail. Closeout
		// precedes the terminal status for the same ordering contract as Done.
		await this.closeoutRun("failed").catch(() => undefined);
		await this.emit({ type: "run.status", status: "failed", reason });
		await this.snapshotExecutionState();
	}

	private async modelCall(): Promise<void> {
		if (this.deps.pace) await this.deps.pace();
		if (this.planDelivered) {
			if (this.planSummarySpent) {
				// The plan document is saved and the closing summary is written — end
				// here rather than handing the model another turn it would spend implementing.
				await this.emit({ type: "steer.note", rule: "plan.delivered", text: "Plan saved — the run ends here. Review the plan and start implementation when ready." });
				return this.enter("Done");
			}
			// One closing turn with tools stripped: without it a plan-mode run ends
			// in silence — no final text in chat at all. The model summarizes the
			// plan for the user; with nothing to call, the turn cannot become
			// implementation, and the next pass ends the run.
			this.planSummarySpent = true;
			this.stripOnce = true;
			await this.noteAll([{ rule: "plan.delivered", text: "Plan saved — the run ends with this reply. Write a short summary of what the plan contains and where it lives. Do not implement anything and do not ask questions." }]);
		}
		if (this.isWritable()) {
			const { writes, commands, turns } = this.state.counters;
			if (writes + commands !== this.progressMark.done) {
				this.progressMark = { done: writes + commands, turn: turns };
				this.progressNoted = false;
			}
			const idle = turns - this.progressMark.turn;
			if (idle >= NO_PROGRESS_PAUSE_TURNS) {
				const reason = `no progress: ${idle} turns without an edit or state-changing command`;
				await this.emit({ type: "steer.note", rule: "progress.stalled", text: `${reason}. The run is paused — resume with the next step, or state what is blocking the edit.` });
				await this.pause(reason);
				return;
			}
			if (idle >= NO_PROGRESS_NOTE_TURNS && !this.progressNoted) {
				this.progressNoted = true;
				const implementationStart = this.refreshImplementationStartWatch();
				await this.noteAll([{ rule: "progress.idle", text: implementationStart
					? `${idle} turns have passed without an edit or state-changing command, and the implementation plan is still waiting for its first write. Do not restart design or broad reconnaissance. Write the smallest compiling increment now — a skeleton/new file or one localized edit — or say exactly what blocks it. The run pauses after ${NO_PROGRESS_PAUSE_TURNS - idle} more turns without progress.`
					: `${idle} turns have passed without an edit or state-changing command, and the task needs a change. Reads and searches are reconnaissance, not progress. Make the edit now, or say what is blocking it. The run pauses after ${NO_PROGRESS_PAUSE_TURNS - idle} more turns without progress.` }]);
			}
		}
		// Anything that changed a tracked file since the last call (the editor, a background process)
		// is logged as a fact before the request is built, so the model never works from a stale copy.
		await this.observeWorkspace(undefined);
		const turn = this.state.counters.turns + 1;
		const recentTurns = this.state.messages
			.flatMap((m) =>
				m.kind === "assistant"
					? [{ calls: m.toolCalls.map((c) => c.name), readOnly: m.toolCalls.map((c) => callIsReadOnly(c.name, c.input)), text: m.text }]
					: [],
			)
			.slice(-24);
		const before = await this.steering.run("beforeModel", { turn, ledger: this.state.ledger, recentTurns });
		await this.noteAll(before.notes);
		// A beforeModel denial instructs the MODEL ("stop exploring — report what
		// you found") — pausing here froze the run so it could never comply, and
		// the user inherited a model-behavior problem. Instead the denial rides
		// as a strong note and this turn's tools are stripped: with nothing to
		// call, the model can only write up or state its blocker, then the run
		// finishes or continues honestly. The deny rules carry their own
		// hysteresis, so compliance is never punished by an instant re-deny.
		if (before.verdict.kind === "deny") {
			await this.noteAll([{ rule: before.verdict.rule, text: `${before.verdict.reason} Tools are stripped for this turn — respond with text.` }]);
			this.stripOnce = true;
		}
		if (before.verdict.kind === "ask") {
			const proceed = this.deps.onSteerAsk ? await this.deps.onSteerAsk(before.verdict.question) : false;
			if (!proceed) return this.pause(before.verdict.question);
		}
		if (this.window.turns >= this.limits.maxTurns) {
			const proceed = this.deps.onTurnLimit ? await this.deps.onTurnLimit(this.window.turns, this.limits.maxTurns) : false;
			if (!proceed) return this.pause("max_turns");
			this.limits.maxTurns += this.turnWindow;
		}
		if (this.forcePauseReason) {
			const reason = this.forcePauseReason;
			this.forcePauseReason = undefined;
			await this.emit({ type: "steer.note", rule: "force.loop-pause", text: reason });
			return this.pause(reason);
		}
		const ceiling = this.behavior.inputTokenCeiling;
		if (ceiling !== undefined && this.runSpend() >= ceiling) {
			// Hard budget for this model — the run is paused, not failed: a user
			// resume starts a fresh loop instance with a fresh allowance (begin()
			// re-baselines runSpendStart).
			const k = Math.round(this.runSpend() / 1000);
			await this.emit({
				type: "steer.note",
				rule: "budget.ceiling",
				text: `This run has used ${k}k input tokens, the budget for this model. It is paused, not complete: resume to grant another ${Math.round(ceiling / 1000)}k.`,
			});
			return this.pause(`budget: ${k}k input tokens`);
		}
		if (this.runSpend() >= this.limits.maxInputTokens) {
			// This run's own spend reached its allowance: extend it and say so.
			// Spend is a meter, not context — nothing is compacted and nothing is asked.
			this.limits.maxInputTokens += this.tokenWindow;
			this.budgetWarned = false;
			await this.emit({ type: "steer.note", rule: "context.budget", text: `This run has spent ${Math.round(this.runSpend() / 1000)}k input tokens — allowance extended to ${Math.round(this.limits.maxInputTokens / 1000)}k. Context is unchanged.` });
		}
		// A strip verdict removes writes and commands for the next model turn; derived from the log so
		// it survives recovery. Only a write/command repeat can earn one — read-only repeats cap at
		// block — so a read loop never takes away the write tools the harness is asking for (R6:
		// blocked re-reads stripped write_file/edit_file/run_command three times in one run).
		const stripped = this.state.stripNext || this.stripOnce;
		const implementationStartLocked = !stripped && this.implementationStartLockActive();
		const nonEditorWriteOffered = this.offered.some((t) => WRITE_ISH.has(t.name) && t.name !== "file_editor");
		const editLocked = !stripped && this.ruleMode("force.edit-only") === "enforce" && this.forceEditLockActive();
		if (editLocked && !this.forceEditLockNoted) {
			this.forceEditLockNoted = true;
			const step = this.stepForFailure(this.forceFailOutput);
			await this.emit({ type: "steer.note", rule: "force.edit-only", text: `You have read ${this.forceReadsSinceFail} times since the last failed verification without changing anything.${step ? ` Open step: "${step}".` : ""} Only edit tools, API lookups and the board are available until you act: fix the first error with the smallest edit, or change the plan with task_replace if this approach is wrong.` });
		}
		const selected = editLocked
			// Language-intel lookups stay: they answer the API question the edit needs and never count
			// toward the read budget (audit R3-4: after the lock, qwen's XmlOptions lookup was refused).
			? this.offered.filter((t) => WRITE_ISH.has(t.name) || TASK_TOOL_SET.has(t.name) || t.name === LOG_SLICE || LANGUAGE_INTEL_TOOLS.has(t.name))
			: stripped
			? this.offered.filter((t) => READ_ONLY_TOOL_NAMES.has(t.name))
			: implementationStartLocked
				? this.offered.filter((t) => TASK_TOOL_SET.has(t.name) || t.name === ASK_USER || (WRITE_ISH.has(t.name) && (t.name !== "file_editor" || !nonEditorWriteOffered)))
				: this.offered;
		// hideRefusedTools: a read tool refused twice that the model kept calling
		// anyway leaves the offer set until a successful escape call restores it —
		// the refusal text changed nothing, so the tool itself goes away. Only
		// read tools can ever be hidden; writes, shell, board and ask_user can't.
		const hidden = this.behavior.hideRefusedTools && this.ruleMode("tools.hide-refused") === "enforce" ? this.hiddenAfterRefusal() : new Set<string>();
		const hiddenKey = [...hidden].sort().join(",");
		// Every tier: a search backend that failed twice in a row is down for this run — offering it again
		// only spends turns (measured 2026-12-16: 12 consecutive failed web_search calls in one run).
		const searchDown = this.searchUnavailable();
		if (searchDown && !this.searchDownNoted) {
			this.searchDownNoted = true;
			await this.emit({ type: "steer.note", rule: "tools.search-unavailable", text: "Web search failed twice in a row, so it is unavailable for the rest of this run. Continue with the facts you have (Facts section, build output, the code) — do not try to search again." });
		}
		if (hiddenKey !== this.hiddenToolsNoteKey) {
			this.hiddenToolsNoteKey = hiddenKey;
			if (hiddenKey) {
				await this.emit({
					type: "steer.note",
					rule: "tools.hidden-after-refusal",
					text: `These tools were refused repeatedly and are removed until you make progress: ${[...hidden].sort().join(", ")}. Your next call must be a write/edit, the verification command, or a board update.`,
				});
			}
		}
		if (searchDown) hidden.add("web_search");
		const tools = hidden.size ? selected.filter((t) => !hidden.has(t.name)) : selected;
		this.stripOnce = false;
		// ask_user is always available, even on stripped turns — a model ordered
		// to write up may instead need the user, and that is a legitimate escape.
		this.turnTools = new Set([...tools.map((t) => t.name), ASK_USER]);
		// Only deliberate narrowing counts — not a search backend being down (web_search hidden for that reason).
		this.turnNarrowed = stripped || editLocked || implementationStartLocked || hiddenKey !== "";
		// Recap triggers are consumed here and handed to the strategy, which decides whether they apply (the stateless lifecycle recaps; server-side lifecycles compact remotely).
		const recap = { lastInputTokens: this.lastInputTokens, taskDone: this.taskRecapPending, forced: this.forceRecap };
		this.taskRecapPending = false;
		this.forceRecap = false;
		const getState = () => this.state;
		const ctx: StrategyCtx = {
			get state() {
				return getState();
			},
			offered: this.offered,
			tools,
			...(hidden.size ? { hiddenTools: [...hidden] } : {}),
			...(stripped ? { stripped: true } : {}),
			...(implementationStartLocked ? { implementationStartLocked: true } : {}),
			system: this.system,
			turn,
			runId: this.deps.runId,
			...(this.deps.sessionId ? { sessionId: this.deps.sessionId } : {}),
			emit: (body) => this.emit(body),
			signal: this.abort.signal,
			onReasoningDelta: this.deps.onReasoningDelta,
			onTextDelta: this.deps.onTextDelta,
			behavior: this.behavior,
			model: this.deps.model,
			recap,
			complete: (request) => this.deps.model.complete(request),
		};
		const request = await this.strategy.call(ctx);
		// A behaviour may recover calls the provider left in the text channel (solar's native
		// syntax). Recovered calls are real calls from here on: logged, paired, executed.
		const recovered = this.behavior.textToolCalls?.recover(request.response.text, tools);
		const assembled = recovered?.calls.length
			? { ...request.response, text: recovered.text, toolCalls: [...request.response.toolCalls, ...recovered.calls.map((c, i) => ({ callId: `txt${turn}_${i}`, name: c.name, input: c.input }))] }
			: request.response;
		const response = identifyCalls(assembled, this.state.outcomes, this.state.lastSeq + 1);
		const usage: Usage | undefined = response.usage;
		if (usage?.inputTokens) this.lastInputTokens = usage.inputTokens;
		if (usage?.cachedTokens) this.lastCachedTokens = usage.cachedTokens;
		await this.emit({
			type: "model.response",
			turn,
			text: response.text,
			toolCalls: response.toolCalls,
			...(usage ? { usage } : {}),
			...(response.reasoning ? { reasoning: response.reasoning } : {}),
			...(response.responseId ? { responseId: response.responseId } : {}),
			...(response.providerItems ? { providerItems: response.providerItems } : {}),
		});
		await this.noteCrossFileCitation(response.text);
		const wireEvent = modelWireEvent(request.response, turn, "main");
		if (wireEvent) await this.emit(wireEvent);
		// The response is logged; the request lifecycle commits whatever it now knows (e.g. a server copy is synced).
		await this.strategy.committed?.(ctx, { ...request, response });
		this.window.turns++;
		await this.checkBudgetWarning();
		// Some reasoning-heavy providers spend the entire max-output budget before
		// emitting anything visible. Without naming that shape, the harness treats
		// it as an empty finish attempt and the model repeats the same expensive turn.
		const outputReserve = this.behavior.context.outputReserveTokens;
		const silentAtCap = usage?.outputTokens !== undefined && usage.outputTokens >= outputReserve && response.text.trim().length === 0 && response.toolCalls.length === 0;
		if (silentAtCap && this.outputTruncations < 2) {
			this.outputTruncations++;
			const implementationStart = this.refreshImplementationStartWatch();
			await this.emit({
				type: "steer.note",
				rule: "provider.output-truncated",
				text: implementationStart
					? `Your last response consumed the full ${outputReserve}-token output allowance but produced no visible text or tool call — it was truncated before anything executable came out. In implementation mode, do not design the whole file in hidden analysis. Emit the smallest implementation action now: a compiling skeleton/new file or one localized edit. If the full change is too large, write the skeleton first and extend it with insert_lines, append_file, or edit_file after compiling.`
					: `Your last response consumed the full ${outputReserve}-token output allowance but produced no visible text or tool call — it was truncated before anything executable came out. Keep the next response small: emit exactly one needed tool call now, or a concise final answer; do not spend the allowance on hidden analysis.`,
			});
			this.enter("ModelCall");
			return;
		}
		if (!silentAtCap) this.outputTruncations = 0;
		const unexecuted = textToolCall(response.text, this.tools);
		this.lastAnswer = unexecuted || isIntentOnly(response.text) ? "" : response.text.trim();
		if (!unexecuted) this.textToolStrikes = 0;
		else if (response.toolCalls.length) {
			// Mixed response: real calls went through, but further intended calls were
			// written as text and silently never ran — the model must know, or it
			// believes work happened that didn't (solar's signature leak shape).
			await this.emit({ type: "steer.note", rule: "tool.text", text: `Part of your last message wrote a "${unexecuted}" call as text — that call never ran; only the real tool calls executed. Re-issue it through the tool interface if you still need it.` });
			this.textToolStrikes = 0;
		} else {
			// The text was never a call, so nothing ran: say so and ask again while retries last.
			await this.emit({ type: "steer.note", rule: "tool.text", text: `Your last message wrote a "${unexecuted}" call as text, so nothing ran. Call tools through the tool interface — text is never executed.` });
			if (this.textToolStrikes < TEXT_TOOL_RETRIES) {
				this.textToolStrikes++;
				this.enter("ModelCall");
				return;
			}
		}
		this.pendingCalls = response.toolCalls;
		this.enter(response.toolCalls.length ? "ToolBatch" : "StopCheck");
	}

	/** This run's input spend so far — the session counter is cumulative across runs. */
	private runSpend(): number {
		return this.state.counters.inputTokens - this.runSpendStart;
	}

	private async checkBudgetWarning(): Promise<void> {
		const used = this.runSpend();
		if (this.budgetWarned || used < this.limits.maxInputTokens * 0.8) return;
		this.budgetWarned = true;
		await this.emit({ type: "budget.warning", kind: "input_tokens", used, limit: this.limits.maxInputTokens });
	}

	/**
	 * Runs one model batch in order. Gates (loop control, steering) run per call.
	 * Adjacent calls to parallel read-only tools run concurrently; any other call
	 * is an ordered boundary, as in the Cline loop.
	 */
	private async toolBatch(): Promise<void> {
		// Board-churn control: task tools are always exempt from the implementation
		// gates because correcting the plan is a legitimate exit — which makes pure
		// board administration the avoidance channel of last resort for a cornered
		// model. Consecutive board-only turns while write work is open are never
		// execution: the work is external by definition. Note early, then stop
		// honestly rather than burning the remaining turn budget on plan rearrangement.
		// Streak accounting happens after the batch runs (below): only calls that
		// actually changed the board count — refused task calls rearrange nothing,
		// and a legal reopen is a real state correction that resets the streak.
		const batchCalls = [...this.pendingCalls];
		this.window.calls += this.pendingCalls.length;
		// Investigation calls only: board administration (task_create/replace/…) is
		// bookkeeping, not evidence the model engaged with the actual work — the
		// question-evasion gate counts just the external calls.
		this.window.externalCalls += this.pendingCalls.filter((c) => !TASK_TOOL_SET.has(c.name) && c.name !== LOG_SLICE).length;
		let stopped: string | undefined;
		let group: ToolCall[] = [];
		const flush = async () => {
			if (group.length === 0) return;
			const results = await Promise.all(group.map((c) => this.runExternal(c)));
			for (let k = 0; k < group.length; k++) await this.finish(group[k]!, results[k]!.ok, results[k]!.output, results[k]!.usage);
			group = [];
		};
		for (const pending of this.pendingCalls) {
			if (pending.name === TASK_TOOL_NAMES.stepUpdate) await flush();
			const attached = this.behavior.evidence.attach(pending, this.state);
			const call = this.deps.workspaceRoot ? { ...attached, input: normalizeCallInputPaths(attached.input, this.deps.workspaceRoot) } : attached;
			if (this.abort.signal.aborted) stopped ??= "stopped";
			if (stopped) {
				await flush();
				await this.refused(call, `Not run: ${stopped}.`);
				continue;
			}
			// Unsalvageable malformed arguments — parseArguments degrades them to a
			// raw string, and no tool schema accepts a bare string. Execute nothing:
			// the call never happened semantically, so the model regenerates it.
			// Actionable feedback names the failure mode precisely; salvaged calls
			// (the common case) never reach here — they execute with real input.
			if (typeof call.input === "string") {
				await flush();
				await this.finish(
					call,
					false,
					`Malformed arguments: the call's arguments were not valid JSON, so nothing ran. Resend "${call.name}" with a valid JSON object — no trailing text or characters after the final closing brace, and no unclosed strings or brackets.`,
				);
				continue;
			}
			// Structured user questions bypass the gates — nothing executes, the
			// questions are logged as data and the run pauses once the batch drains.
			if (call.name === ASK_USER) {
				await flush();
				const questions = sanitizeQuestions(call.input);
				if (!questions.length) {
					await this.finish(call, false, "ask_user needs at least one question — ask what is blocking you, with options when the choices are known.");
					continue;
				}
				await this.emit({ type: "user.question", questions });
				this.userAsked = true;
				this.askedQuestion = questions.map((q) => q.question).join(" ");
				await this.finish(call, true, "Questions delivered. The run is paused until the user answers — do not call more tools this turn.");
				continue;
			}
			const gate = await this.gate(call);
			if (gate === "stop") {
				await flush();
				stopped = this.stopReason ?? "loop";
				continue;
			}
			if (gate === "done") {
				await flush();
				continue;
			}
			// Defense in depth: a call the model was never offered (hallucinated,
			// or stripped this turn) never executes — it is refused with the
			// alternates the model does have, so it can adapt instead of stopping.
			// This runs after the loop gate on purpose: repetition of even a
			// refused call is still a loop, and the detector must see it.
			// Deferred tools are callable by name on un-narrowed turns (they execute through the port, checks included).
			const deferredOk = !this.turnNarrowed && (this.deps.tools.deferredNames?.().has(call.name) ?? false);
			if (!TASK_TOOL_SET.has(call.name) && call.name !== LOG_SLICE && !this.turnTools.has(call.name) && !deferredOk) {
				await flush();
				const alternates = this.offered.filter((t) => this.turnTools.has(t.name)).map((t) => t.name);
				const why = alternates.length
					? `"${call.name}" is not available — it was never offered this turn. Use what you have: ${alternates.slice(0, 12).join(", ")}${alternates.length > 12 ? "…" : ""}.`
					: `"${call.name}" is not available — no tools are offered this turn. Respond with text only.`;
				await this.finish(call, false, `Refused: ${why}`);
				continue;
			}
			if (gate === "parallel") {
				group.push(call);
				continue;
			}
			await flush();
			const result = call.name === LOG_SLICE ? await this.runLogSlice(call) : TASK_TOOL_SET.has(call.name) ? await this.applyTaskTool(call) : await this.runExternal(call);
			await this.finish(call, result.ok, result.output, result.usage);
		}
		await flush();
		// Board-churn accounting, post-execution: consecutive board-only turns
		// while write work is open are never execution, but only a turn whose
		// board calls actually landed counts — refused task calls rearranged
		// nothing. A legal reopen is a real correction and resets the streak.
		const allBoard = batchCalls.length > 0 && batchCalls.every((c) => TASK_TOOL_SET.has(c.name));
		const external = batchCalls.some((c) => !TASK_TOOL_SET.has(c.name) && c.name !== LOG_SLICE);
		if (this.reopenedThisBatch) {
			this.boardOnlyTurns = 0;
			this.boardChurnNoted = false;
			this.reopenedThisBatch = false;
		} else if (allBoard && this.hasOpenImplementationAction()) {
			if (batchCalls.some((c) => this.state.outcomes[c.callId] === true)) this.boardOnlyTurns += 1;
		} else if (external) {
			this.boardOnlyTurns = 0;
			this.boardChurnNoted = false;
		}
		if (!stopped && allBoard && this.boardOnlyTurns >= BOARD_ONLY_NOTE_TURNS && !this.boardChurnNoted) {
			this.boardChurnNoted = true;
			await this.noteAll([{ rule: "board.churn", text: `Board administration is not implementation progress — ${this.boardOnlyTurns} turns in a row have only rearranged the plan while write work stays open. The board already reflects the plan. Execute it now: write or edit the next step's target file, or run the verification command. If the plan itself is wrong, one corrected task_replace is legitimate — then the very next action must be external work.` }]);
		}
		if (!stopped && allBoard && this.boardOnlyTurns >= BOARD_ONLY_STOP_TURNS && this.behavior.negativeEvidenceLevel === "enforce") {
			this.pendingCalls = [];
			this.stopReason = "board.churn: repeated board-only turns without external work while implementation write steps are open";
			return this.pause("board.churn");
		}
		this.pendingCalls = [];
		if (stopped) return this.pause(stopped);
		if (this.userAsked) {
			const question = this.askedQuestion ?? "";
			this.userAsked = false;
			this.askedQuestion = undefined;
			if (!(await this.tryAnswerQuestion(question))) await this.pause("question");
			return;
		}
		if (this.isWritable() && !this.abort.signal.aborted && batchCalls.some((c) => greenCompileCandidate(c) && this.state.outcomes[c.callId])) {
			const due = dueTestRecheck(await this.deps.log.read(), this.deps.runId, isImplementationMutationCall);
			if (due) {
				const input = due.call.input as { command: string };
				const command = testRecheckCommand(input.command)!;
				const result = await this.runExternal({ ...due.call, input: { ...input, command }, callId: `recheck-${due.failedSeq}-${due.writeSeq}` });
				const detail = result.ok ? "" : (renderFailureDigest(result.output, 1) || result.output.trim()).slice(0, 1000);
				await this.emit({ type: "test.rechecked", command, failedSeq: due.failedSeq, writeSeq: due.writeSeq, ok: result.ok, detail });
			}
		}
		this.enter("ModelCall");
	}

	private stopReason: string | undefined;
	/** One-turn tool strip from a beforeModel denial — forces a write-up turn instead of pausing the run. */
	private stripOnce = false;
	/** Tools actually offered on the current turn — calls outside this set are refused, never executed. */
	private turnTools: ReadonlySet<string> = new Set();
	/** The harness narrowed this turn's tools on purpose (strip, edit-only lock, implementation start, hiding). */
	private turnNarrowed = false;
	/** Set when the model asked the user through ask_user — the batch completes, then the run pauses. */
	private userAsked = false;
	/** The verbatim question text ask_user carried — passed to deps.answerQuestion. */
	private askedQuestion: string | undefined;
	/** In-loop answers injected this loop instance (capped). */
	private autoAnswers = 0;

	/** Unattended question answering: an injected dep answers the question and
	 *  the run continues on the same user.input event resume uses; absent or
	 *  exhausted falls back to the normal pause. Returns true when answered. */
	private async tryAnswerQuestion(question: string): Promise<boolean> {
		if (!this.deps.answerQuestion || this.autoAnswers >= 3) return false;
		const answer = await this.deps.answerQuestion(question).catch(() => undefined);
		if (typeof answer !== "string" || !answer.trim()) return false;
		this.autoAnswers++;
		await this.emit({ type: "user.input", text: answer, prompt: answer });
		this.enter("ModelCall");
		return true;
	}

	/** Per-call gates: loop control, then steering. Returns what the batch should do with the call. */

	/** The harness's own last acceptance result for this command: reusable when it passed earlier in this run and nothing that could change files ran after it. Only the harness's checks count; the model's commands are never inspected. */
	private reusableProof(task: Task): { seq: number } | undefined {
		if (task.acceptance.kind !== "command") return undefined;
		const command = task.acceptance.command;
		const mine = this.state.verdicts.filter((v) => v.command === command && v.seq > this.runStartSeq);
		const last = mine[mine.length - 1];
		if (!last?.ok) return undefined;
		return settledCalls(this.state, last.seq).every((s) => callIsReadOnly(s.call.name, s.call.input)) ? { seq: last.seq } : undefined;
	}

	/** The acceptance verdict for a task: a reusable harness result stands in for the verifier, otherwise the verifier runs. */
	private async acceptanceVerdict(task: Task, verifier: VerifierPort): Promise<{ ok: boolean; detail: string }> {
		const proof = this.reusableProof(task);
		if (proof && task.acceptance.kind === "command") return { ok: true, detail: `${task.acceptance.command} passed earlier in this run (check at seq ${proof.seq}) and nothing has changed since — not re-run.` };
		return verifier.check(task);
	}

	/** A compound verification signal ("mvn compile && mvn test") has no single-call
	 *  proof — coverage accumulates across separate commands, same as compound
	 *  acceptance. Returns the callId that completed the coverage so the step cites
	 *  real evidence like any other close. */
	private compoundStepProof(task: Task, step: Task["steps"][number]): string | undefined {
		const signal = step.signal;
		if (!signal || (signal.tool !== "run_command" && signal.tool !== "start_process") || !signal.path || !/[&|;]/.test(signal.path)) return undefined;
		const segments = acceptanceSegments(signal.path);
		if (segments.length < 2) return undefined;
		const since = task.startedSeq;
		if (since === undefined || this.awaitingGreen(step)) return undefined;
		const candidates = settledCalls(this.state, since).flatMap(({ call }) => {
			if (!SHELL_TOOL_NAMES.has(call.name)) return [];
			const cmd = (call.input as { command?: unknown } | undefined)?.command;
			if (typeof cmd !== "string" || !isVerificationCommand(cmd) || verificationExitCanBeMasked(cmd)) return [];
			return [{ callId: call.callId, command: cmd }];
		});
		if (!acceptanceCovered(signal.path, candidates.map((c) => c.command))) return undefined;
		return candidates.filter((c) => segments.some((seg) => commandServesAcceptance(seg, c.command))).at(-1)?.callId;
	}

	/** A signaled step that activates after its proof already ran is closed by that earlier call, so work done ahead of the board isn't lost. */
	private windowProof(taskId: string, step: Task["steps"][number], shared = false): string | undefined {
		const task = this.state.ledger.tasks[taskId];
		const signal = step.signal;
		if (!signal || !this.signalable(signal.tool) || task?.createdSeq === undefined || this.awaitingGreen(step)) return undefined;
		const compound = this.compoundStepProof(task, step);
		if (compound) return compound;
		// Artifact proof is scoped to the plan's existence, not dependency activation:
		// a mutation predating the plan never counts, but a write done after this task
		// existed is real even when an upstream dependency had not opened the step yet.
		// Verification commands are different: they certify the state at execution time,
		// so a recurring compile/test must run after its own step activates.
		// Reads are the exception the other way: reconnaissance done before a replan is
		// what informed it, so a read-shaped step may cite any read of this run — refusing
		// it left a retroactive "explore" step unclosable but by re-reading (measured:
		// kimi code-multiply-r3, step-replay; the recorded harness closed it on edits).
		const since = READ_ISH.has(signal.tool) ? this.runStartSeq
			: WRITE_ISH.has(signal.tool) ? Math.max(task.createdSeq ?? 0, this.runStartSeq) : task.startedSeq;
		if (since === undefined) return undefined;
		// Pathless run_command signals are excluded here too (same vacuity as the
		// reactive scan): they hit every shell call, so no closure evidence.
		const pathlessShell = (signal.tool === "run_command" || signal.tool === "start_process") && !signal.path;
		const candidates = pathlessShell ? [] : settledCalls(this.state, since).map((s) => s.call).filter((c) => this.matchesStepProof(task, step, c));
		{
			// A pathless signal is broad by necessity: any read/search/list matches it.
			// It can prove one unnamed reconnaissance step, not every such step. Explicit
			// paths are different — one batch read of the named file can genuinely cover
			// several questions about that file.
			const usedElsewhere = new Set<string>();
			for (const id of tasksOfRun(this.state.ledger, this.deps.runId)) {
				for (const other of this.state.ledger.tasks[id]?.steps ?? []) {
					if (id === taskId && other.id === step.id) continue;
					for (const callId of other.callIds) usedElsewhere.add(callId);
				}
			}
			const fresh = candidates.find((c) => !usedElsewhere.has(c.callId))?.callId;
			if (!signal.path) return fresh;
			// Explicit-path writes prefer evidence no other step has cited; when none is left they share one:
			// a single edit can serve several steps about the same file (measured nemotron r7: one edit
			// implemented both "accept the CLI argument" and "select the reader by extension", and the
			// second step had no evidence left, so the run stalled on it).
			if (WRITE_ISH.has(signal.tool)) return fresh ?? (shared ? candidates.at(-1)?.callId : undefined);
		}
		// A verification step is certified by its LATEST passing run, and only while no later run of the same
		// command failed. Earliest-pass proof let a step re-close on a compile from before the failures
		// (measured nemotron r8: t4/s1 was re-closed five times citing a turn-8 compile, after failing builds).
		if (SHELL_TOOL_NAMES.has(signal.tool) && signal.path) {
			const passing = settledCalls(this.state, since).filter((s) => candidates.includes(s.call)).at(-1);
			if (!passing) return undefined;
			const inputs = new Map(this.state.messages.flatMap((m) => (m.kind === "assistant" ? m.toolCalls.map((c) => [c.callId, c] as const) : [])));
			const failedAfter = this.state.messages.some((m) => {
				if (m.kind !== "tool" || m.ok || m.seq <= passing.seq || !SHELL_TOOL_NAMES.has(m.name)) return false;
				const cmd = (inputs.get(m.callId)?.input as { command?: unknown } | undefined)?.command;
				return typeof cmd === "string" && isVerificationCommand(cmd);
			});
			return failedAfter ? undefined : passing.call.callId;
		}
		return candidates[0]?.callId;
	}

	private matchesStepProof(task: Task, step: Task["steps"][number], call: ToolCall): boolean {
		if (!step.signal) return false;
		// Preserving existing behavior is an outcome, not an edit. A plan may
		// name the right file but assign it a write signal instead of a test.
		if (WRITE_ISH.has(step.signal.tool) && /^\s*(?:preserve|verify|confirm)\b.*\b(?:behaviou?r|output|compatibility)\b/i.test(step.text)) {
			const cmd = (call.input as { command?: string } | undefined)?.command;
			if (!SHELL_TOOL_NAMES.has(call.name) || typeof cmd !== "string" || !runsTests(cmd) || !isVerificationCommand(cmd) || verificationExitCanBeMasked(cmd) || acceptanceProblem(cmd)) return false;
			const history = settledCalls(this.state, task.createdSeq ?? this.runStartSeq);
			const write = history.filter(({ call: c }) => isImplementationMutationCall(c) && plausibleSignalHits(step.signal!, step.text, c)).at(-1);
			return !!write && history.some((s) => s.call.callId === call.callId && s.seq > write.seq);
		}
		if (plausibleSignalHits(step.signal, step.text, call)) return true;
		// An observed write is a write, whichever tool made it: a shell heredoc or script that changed the
		// step's file proves a write-signaled step exactly like write_file on that path (measured r28: a
		// `cat > ThreadEstimator.java` rewrite left its step open and step.grounding called it "all reads").
		if (WRITE_ISH.has(step.signal.tool) && !WRITE_ISH.has(call.name)) {
			const signal = step.signal;
			return observedWritesOf(this.state, call.callId).some((path) => plausibleSignalHits(signal, step.text, { name: "write_file", input: { path } }));
		}
		return false;
	}

	/** Pinned Working-files content, memoized per state version. */
	private workingPinSeq = -1;
	private workingPinned = new Map<string, string[]>();
	/** When the run carries a Working-files pin, a read of a pinned-and-current
	 *  path is answered from the pin: the lines the model would fetch are already
	 *  resident, so re-executing buys nothing and the reconstruction gates would
	 *  only flag it. Every requested path must be pinned; a mixed read_files
	 *  batch executes normally so the unpinned members still arrive. */
	/** Path → the seq at which this run last served that file's full text. */
	private pinnedServed = new Map<string, number>();

	/** A successful write or edit to `path` after `seq`, read from the log's tool inputs. */
	/** Last observed hash per tracked workspace path; null = observed absent. In-memory and seeded at
	 *  the first observation of each loop instance (resume included), so it never reports a baseline
	 *  as a change. Durable facts are the `workspace.changed` events it emits. */
	private observedHashes = new Map<string, string | null>();
	private observedSeeded = false;
	private dirtyBaseline = new Set<string>();

	/** Paths worth watching: every file the run read, wrote or named in a shell write, plus files already
	 *  observed. Bounded to the most recent WATCH_CAP. */
	private trackedPaths(): string[] {
		const root = this.deps.workspaceRoot;
		const seen = new Map<string, number>();
		const add = (p: string, seq: number) => {
			if (!p || p.startsWith("/") && !(root && p.startsWith(root))) return;
			seen.set(normWorkspacePath(p, root), seq);
		};
		const inputs = toolInputsByCallId(this.state);
		for (const m of this.state.messages) {
			if (m.kind !== "tool") continue;
			const input = inputs.get(m.callId);
			for (const p of pathsOfInput(input)) add(p, m.seq ?? 0);
			const cmd = (input as { command?: unknown } | undefined)?.command;
			if (SHELL_TOOL_NAMES.has(m.name) && typeof cmd === "string") for (const p of shellWriteTargets(cmd)) add(p, m.seq ?? 0);
		}
		for (const r of this.state.fileChanges ?? []) for (const c of r.changes) add(c.path, r.seq);
		for (const p of this.observedHashes.keys()) if (!seen.has(p)) seen.set(p, 0);
		return [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, WATCH_CAP).map(([p]) => p);
	}

	private observeContentCap(): number {
		return this.behavior.workingFiles?.maxFileChars ?? 25_000;
	}

	/** After a call: a file tool's own paths become the new baseline silently (the tool result already
	 *  says what it did); every other change a possibly-mutating call caused is logged, attributed to it. */
	/** Facts the code I just read implies about the workspace: a path it names that does not resolve
	 *  (nemotron r28: Config.DEFAULT_INPUT named a missing xlsx; the model ran against it for 15 turns).
	 *  Stated once per path, as a Facts-block note. */
	private async pathFactsFromRead(call: ToolCall, output: string): Promise<void> {
		const root = this.deps.workspaceRoot;
		if (!root) return;
		const readPath = String(((call.input ?? {}) as { path?: unknown }).path ?? "");
		if (!readPath || !/\.(java|py|ts|js|kt|go|rs|cs|rb|php|scala|groovy)$/i.test(readPath)) return;
		const facts = missingPathFacts(root, output, `${readPath}`).filter((f) => !this.pathFactsSeen.has(f));
		if (!facts.length) return;
		for (const f of facts) this.pathFactsSeen.add(f);
		await this.noteAll([{ rule: "workspace.path-fact", text: facts.join("\n") }]);
	}
	private readonly pathFactsSeen = new Set<string>();

	/**
	 * A file the task names, found by a listing or search, becomes a fact: where it is. r37 listed the
	 * root (repos.csv was in the result), the listing aged out of the request, and the model ran a
	 * whole-disk find for a file the harness had already shown it.
	 */
	private async namedFileFacts(output: string): Promise<void> {
		const names = new Set((this.runTask().match(/[\w.-]+\.[A-Za-z0-9]{1,5}\b/g) ?? []).filter((n) => /\.[A-Za-z]/.test(n)));
		if (!names.size) return;
		const facts: string[] = [];
		for (const name of names) {
			const line = output.split("\n").map((l) => l.trim()).find((l) => (l === name || l.endsWith(`/${name}`)) && !/\s/.test(l));
			if (!line) continue;
			const fact = `${name} is at ${line} in the workspace.`;
			if (this.pathFactsSeen.has(fact)) continue;
			this.pathFactsSeen.add(fact);
			facts.push(fact);
		}
		if (facts.length) await this.noteAll([{ rule: "workspace.path-fact", text: facts.join("\n") }]);
	}

	private async observeAfterCall(call: ToolCall): Promise<void> {
		const observer = this.deps.workspaceObserver;
		if (!observer) return;
		if (OBSERVE_SKIP.test(call.name)) return;
		const own = pathsOfInput(call.input).map((p) => normWorkspacePath(p, this.deps.workspaceRoot));
		const readOnly = callIsReadOnly(call.name, call.input);
		if (readOnly) {
			if (!own.length || !this.observedSeeded) return;
			const obs = await observer.observe(own, this.observeContentCap()).catch(() => []);
			for (const o of obs) this.observedHashes.set(normWorkspacePath(o.path, this.deps.workspaceRoot), o.exists ? o.hash ?? null : null);
			return;
		}
		const cmd = (call.input as { command?: unknown } | undefined)?.command;
		const named = SHELL_TOOL_NAMES.has(call.name) && typeof cmd === "string" ? shellWriteTargets(cmd).map((p) => normWorkspacePath(p, this.deps.workspaceRoot)) : [];
		await this.observeWorkspace(call.callId, new Set(own), new Set(named));
	}

	/** Compare tracked files (and, after a call, newly dirty ones) with the last observation and log the
	 *  differences as one `workspace.changed` event. `silent` paths update the baseline without an entry. */
	private async observeWorkspace(callId: string | undefined, silent: ReadonlySet<string> = new Set(), named: ReadonlySet<string> = new Set()): Promise<void> {
		const observer = this.deps.workspaceObserver;
		if (!observer) return;
		const root = this.deps.workspaceRoot;
		const paths = new Set(this.trackedPaths());
		for (const p of silent) paths.add(p);
		for (const p of named) paths.add(p);
		const discovering = callId !== undefined && !!observer.dirty;
		const dirty = discovering || !this.observedSeeded ? await observer.dirty?.().catch(() => [] as string[]) ?? [] : [];
		const fresh = dirty.map((p) => normWorkspacePath(p, root)).filter((p) => !this.dirtyBaseline.has(p) && !paths.has(p) && !NOT_WATCHED.test(p));
		if (!this.observedSeeded) {
			for (const p of dirty) this.dirtyBaseline.add(normWorkspacePath(p, root));
		} else for (const p of fresh.slice(0, DISCOVER_CAP)) paths.add(p);
		if (!paths.size) {
			this.observedSeeded = true;
			return;
		}
		const obs = await observer.observe([...paths], this.observeContentCap()).catch(() => []);
		const changes: import("./contracts").WorkspaceChange[] = [];
		for (const o of obs) {
			const p = normWorkspacePath(o.path, root);
			const now = o.exists ? o.hash ?? null : null;
			const before = this.observedHashes.get(p);
			this.observedHashes.set(p, now);
			if (!this.observedSeeded || silent.has(p)) continue;
			// First sight of a path: a baseline, unless discovery found it newly dirty after this call.
			const discovered = fresh.includes(p);
			if (before === undefined && !(callId !== undefined && (discovered || named.has(p)) && now !== null)) continue;
			if (before === now) continue;
			const kind = now === null ? "deleted" : before === null || before === undefined ? "created" : "modified";
			// Discovered files carry no content: they are news, not something the model was working from.
			changes.push({ path: p, kind, ...(now ? { hash: now } : {}), ...(o.content !== undefined && kind !== "deleted" && !discovered ? { content: o.content } : {}), ...(o.unsaved ? { unsaved: true } : {}) });
			if (fresh.includes(p)) this.dirtyBaseline.add(p);
		}
		this.observedSeeded = true;
		if (changes.length) this.stateEpoch++;
		if (changes.length) await this.emit({ type: "workspace.changed", ...(callId ? { callId } : {}), changes });
	}

	private writtenSince(path: string, seq: number): boolean {
		// Observed disk changes are the strongest evidence: whoever made them, the file changed.
		if ((this.state.fileChanges ?? []).some((r) => r.seq > seq && r.changes.some((c) => normWorkspacePath(c.path, this.deps.workspaceRoot) === path))) return true;
		const inputs = toolInputsByCallId(this.state);
		return this.state.messages.some((m) => {
			if (m.kind !== "tool" || !m.ok || m.seq <= seq) return false;
			// Shell writes count too: a scripted edit to this file (or one with an unnamed target)
			// makes an earlier read stale. Same rule the Working-files pin uses.
			if (m.name === "run_command" || m.name === "start_process") {
				const cmd = (inputs.get(m.callId) as { command?: unknown } | undefined)?.command;
				if (typeof cmd !== "string") return false;
				if (shellWriteUnknown(cmd)) return true;
				return shellWriteTargets(cmd).some((t) => normWorkspacePath(t, this.deps.workspaceRoot) === path);
			}
			if (!/^(write_file|edit_file|file_editor|append_file|insert_lines|apply_patch)$/.test(m.name)) return false;
			const input = (inputs.get(m.callId) ?? {}) as { path?: unknown };
			return typeof input.path === "string" && normWorkspacePath(input.path, this.deps.workspaceRoot) === path;
		});
	}

	/** The newest failing command's first line that names this file, or a plain statement that none exists. */
	private failureLineFor(path: string): string {
		const base = path.split("/").pop() ?? path;
		for (let i = this.state.messages.length - 1; i >= 0; i--) {
			const m = this.state.messages[i]!;
			if (m.kind !== "tool" || m.ok || !/^(run_command|start_process)$/.test(m.name)) continue;
			const line = m.output.split("\n").find((l) => l.includes(base) && /error|FAIL|exception/i.test(l));
			if (line) return `Its latest failure: ${line.trim().slice(0, 220)}`;
			return "The latest build has no failure line for it.";
		}
		return "No failing command has run.";
	}

	/** The model cites line numbers from a file other than the one whose build is failing. The line
	 *  numbers then point at code the failure is not about (r22: ExcelReaderTest lines 77-87 were argued
	 *  against CsvReaderTest's failure for a dozen turns). Names the failing file; at most two per run. */
	private crossFileNotes = 0;
	private crossFileNoted = new Set<string>();
	private async noteCrossFileCitation(text: string): Promise<void> {
		if (this.crossFileNotes >= 2 || !/\blines?\s+\d+/.test(text)) return;
		let failing: string | undefined;
		for (let i = this.state.messages.length - 1; i >= 0 && !failing; i--) {
			const m = this.state.messages[i]!;
			if (m.kind === "tool" && !m.ok && /^(run_command|start_process)$/.test(m.name)) failing = /([\w/.-]+\.(?:java|kt))/.exec(m.output)?.[1];
		}
		if (!failing) return;
		const failingBase = failing.split("/").pop()!;
		if (text.includes(failingBase)) return;
		const cited = [...new Set([...text.matchAll(/\b([\w.-]+\.(?:java|kt))\b/g)].map((m) => m[1]!))].find((f) => f !== failingBase);
		if (!cited || this.crossFileNoted.has(`${failingBase}|${cited}`)) return;
		this.crossFileNoted.add(`${failingBase}|${cited}`);
		this.crossFileNotes++;
		await this.noteAll([{
			rule: "cross-file.citation",
			text: `Your last message gives line numbers for ${cited}, but the failure you are fixing is in ${failingBase}. Cite lines for ${failingBase}; read ${cited} only as a pattern to compare against.`,
		}]);
	}

	private pinnedReadAnswer(call: ToolCall): string | undefined {
		const budget = this.behavior.workingFiles;
		if (!budget) return undefined;
		const input = (call.input ?? {}) as { path?: unknown; files?: unknown; command?: unknown };
		const isRead = /^(read_file|read_files|open_file)$/.test(call.name) || (call.name === "file_editor" && String(input.command ?? "") === "view");
		if (!isRead) return undefined;
		if (this.workingPinSeq !== this.state.lastSeq) {
			this.workingPinSeq = this.state.lastSeq;
			this.workingPinned = new Map(collectWorkingFiles(this.state, toolInputsByCallId(this.state), budget).map((f) => [f.path, f.lines]));
		}
		const entries = Array.isArray(input.files) ? (input.files as { path?: unknown }[]) : [input];
		const paths = entries
			.map((f) => normWorkspacePath(String(f?.path ?? ""), this.deps.workspaceRoot))
			.filter((p) => p.length > 0);
		if (!paths.length || paths.some((p) => !this.workingPinned.has(p))) return undefined;
		// Unchanged since this run last served it in full: the file is the same text the model already
		// holds. Answer with what still matters (the current failure for that file), not 134 lines again.
		const unchanged = paths.filter((p) => this.pinnedServed.has(p) && !this.writtenSince(p, this.pinnedServed.get(p)!));
		if (unchanged.length === paths.length) {
			return `${WORKING_COPY_PREFIX}${paths.map((p) => `${p} is unchanged since your last read (${this.workingPinned.get(p)?.length ?? 0} lines, current). ${this.failureLineFor(p)}`).join("\n")} Edit it, or say what blocks the edit; ask for the full text only if you need line-level detail.`;
		}
		// An explicit read is a request for the text. Give it, when the file is small enough for the
		// working-copy limit. Eval r17: two reads answered with "Run the build next" left the model
		// re-reading a file it could not see as text, and it never got to a plan.
		const WHOLE_LINES = 400;
		const WHOLE_CHARS = 20000;
		const copies = paths.map((p) => {
			const lines = this.workingPinned.get(p) ?? [];
			if (lines.length > WHOLE_LINES || lines.join("\n").length > WHOLE_CHARS) return undefined;
			return `${p} (lines 1-${lines.length} of ${lines.length}, current):\n${lines.map((l, i) => `${i + 1}| ${l}`).join("\n")}`;
		});
		if (copies.every((c) => c !== undefined)) {
			for (const p of paths) this.pinnedServed.set(p, this.state.lastSeq);
			return `${WORKING_COPY_PREFIX}${copies.join("\n\n")}`;
		}
		return `${PINNED_READ_PREFIX}${paths.join(", ")} is in the Working files section (lines are current). Run the build next.`;
	}

	private async gate(call: ToolCall): Promise<"done" | "stop" | "parallel" | "execute"> {
		// Working-files short-circuit (active only when the behavior pins): a read
		// of a file whose content is pinned and current is answered by the pin —
		// no execution, no refusal accounting, no repeat bookkeeping; steering
		// sees a satisfied read, not a reconstruction attempt.
		const pinnedRead = this.pinnedReadAnswer(call);
		if (pinnedRead) {
			await this.emit({ type: "tool.requested", callId: call.callId, name: call.name, input: call.input });
			await this.finish(call, true, pinnedRead);
			return "done";
		}
		// The reminder is emitted while executing the batch that made the board
		// green. Calls in that same batch were chosen before the model could see
		// the reminder, so enforcement starts on the next model turn.
		const informedReplanEnforced =
			this.replanPendingSinceTurn !== undefined &&
			this.replanNotes >= 2 &&
			this.state.counters.turns > this.lastReplanTurn &&
			this.behavior.negativeEvidenceLevel === "enforce" &&
			this.behavior.replanGate !== "off" &&
			isInvestigationCall(call);
		const implementationStart = this.observeImplementationStart(call);
		if (implementationStart.note) await this.noteAll([{ rule: "implementation.start", text: implementationStart.note }]);
		// Loop check first: detection reads history, and the call must not count itself.
		// When a specific decision gate is active, its refusal is the useful steering
		// signal; generic repeat verdicts would only race and obscure it.
		const verdict = informedReplanEnforced || implementationStart.enforced ? { level: "none" as const, fingerprint: callFingerprint(call.name, call.input) } : await this.checkLoop(call);
		await this.emit({ type: "tool.requested", callId: call.callId, name: call.name, input: call.input });
		if (this.planDelivered) {
			// The closing turn is text-only — even a call the model emits anyway
			// (tools were stripped, so it can only be a hallucinated one) never runs.
			await this.finish(call, false, "The plan is saved and the run is ending — write the summary as text, no more tool calls.");
			return "done";
		}
		if (verdict.level === "pause") {
			this.stopReason = `loop (${verdict.reason})`;
			await this.finish(call, false, `Stopped: repeated tool calls (${verdict.reason}). ${this.heldResultNote(verdict.fingerprint)}Change approach.`);
			return "stop";
		}
		if (verdict.level === "block" || verdict.level === "strip") {
			// The harness already holds this call's result: send it back with the note, instead of
			// a bare refusal the model cannot act on (csv-solar v9-r2 looped on a refusal it could not read).
			// The held result IS the answer: it goes back as this call's output, with the note in front, so the
			// model reads the same result without a re-run and the window cost matches a refusal.
			const held = this.lastResultByCall.get(verdict.fingerprint);
			if (held) await this.finish(call, held.ok, this.heldResultOutput(held));
			else await this.finish(call, false, `Blocked: this call repeats earlier calls (${verdict.reason}). ${prescriptionFor(verdict.reason, call.name, verdict.exact !== false)}`);
			return "done";
		}
		if (verdict.level === "warn") {
			await this.noteAll([{ rule: "loop.warn", text: `You are repeating ${call.name} (${verdict.reason}). ${prescriptionFor(verdict.reason, call.name, verdict.exact !== false)}` }]);
		}
		// Negative-evidence hard gate: while enforced, further investigation is
		// refused — the model keeps every other capability (writes, commands,
		// ask_user, finishing), but the empty-search loop physically cannot
		// continue. The escape valve resets it: one successful non-investigation
		// action demonstrates the behavior change and earns fresh budget.
		// Once the investigation sketch has gone green and the model has ignored
		// the spaced replan reminder, more broad reconnaissance is no longer a
		// neutral read — it is avoidance of the required decision. Weak-model
		// profiles enforce the exit physically; task_replace, ask_user, writes,
		// verification, and finishing remain available. Recovery tools are not
		// exempt here: otherwise a weak model can avoid the decision indefinitely
		// by re-slicing the same evidence. If exact contents are needed, the model
		// can replace the board first — recovery is available again immediately —
		// or replace the sketch with a corrected concrete investigation plan.
		// Note only: investigation is answered. The exits are named once per run, and the model decides.
		if (informedReplanEnforced && !this.replanExitsNoted) {
			this.replanExitsNoted = true;
			await this.noteAll([{
				rule: "informed.replan.exits",
				text: this.runIntent === "operation"
					? "The reconnaissance sketch is complete. Pick one when ready: task_replace with the informed execution plan and run it; ask_user which target or missing prerequisite they meant; or finish with a clear mismatch report naming what is absent. Further reading is still allowed."
					: "The reconnaissance sketch is complete. Pick one when ready: task_replace with the informed implementation plan and execute it; ask_user which workspace/version or missing prerequisite they meant; or finish with a clear mismatch report naming what is absent. Further reading is still allowed.",
			}]);
		}
		// Implementation-write investigation gate: while the implementation board has open
		// write work, a short targeted lookup bridge is legitimate, but indefinite
		// reconstruction without a write is avoidance — before the first write and equally
		// after each landed one. Write/edit calls, ask_user, and board revision remain open.
		// Count distinct model turns rather than calls for the same multi-call fairness as
		// informed.replan.
		if (this.negativeEnforced && isInvestigationCall(call) && this.ruleMode("evidence.negative") === "enforce") {
			await this.finish(call, false, "Refused by evidence.negative: investigation is suspended — your recent searches all came back empty and more of the same will too. Pick one: (a) ask_user what they actually mean — include what you searched for; (b) act on what you already know — write the fix or run the verification; (c) state explicitly what you expect to find and why it must exist, then finish. One real action re-enables investigation.");
			return "done";
		}
		if (this.negativeEnforced && isInvestigationCall(call) && this.ruleMode("evidence.negative") === "note") {
			await this.emit({ type: "steer.note", rule: "evidence.negative", text: "Your recent searches came back empty. More of the same will likely come back empty too: ask the user what they meant, or act on what you already know." });
		}
		const beforeTool = await this.steering.run("beforeTool", { call, ledger: this.state.ledger, outcomes: this.state.outcomes, observedHash: (p: string) => this.observedHashes.get(normWorkspacePath(p, this.deps.workspaceRoot)), attachments: [...this.attachedPaths], callShapes: this.state.callShapes, observedWriteCalls: observedWriteCallIds(this.state), turn: this.state.counters.turns, available: this.offeredNames(), task: this.runTask() });
		await this.noteAll(beforeTool.notes);
		if (beforeTool.verdict.kind !== "allow") {
			const why = beforeTool.verdict.kind === "deny" ? beforeTool.verdict.reason : `needs approval: ${beforeTool.verdict.question}`;
			await this.finish(call, false, `Refused by ${beforeTool.verdict.rule}: ${why}`);
			return "done";
		}
		if (this.isVerificationCall(call)) {
			// Re-running a check with no edit or observed change since its last run tells the model nothing new:
			// the held result goes back as this call's output (same window cost as a refusal, but it is the answer).
			const held = this.lastResultByCall.get(callFingerprint(call.name, call.input));
			if (held && held.epoch === this.stateEpoch) {
				// A refused re-run is still a repeat for the ladder: it counts and raises the same notes as an executed one.
				this.forceVerification(call, held.ok, held.output);
				await this.finish(call, held.ok, this.heldResultOutput(held));
				return "done";
			}
		}
		// Every tier: a write carrying the harness's own history placeholder would replace real code with it.
		if (WRITE_ISH.has(call.name) && writeCarriesElisionMarker(call.input)) {
			await this.finish(call, false, `Refused by write.history-placeholder: this write contains "[${ELIDED_ARG_MARKER}: …]", a placeholder the harness puts in replayed history in place of long text — it is not file content. Nothing was written. Write the actual code; the file's current content is in Working files (or read_file it).`);
			return "done";
		}
		if (this.forcingMode === "enforce" && this.deps.workspaceRoot && WRITE_ISH.has(call.name) && this.ruleMode("force.no-revert") === "enforce") {
			const revert = reintroducedForbidden(this.deps.workspaceRoot, this.runTask(), call.input);
			if (revert) {
				await this.finish(call, false, `Refused by force.no-revert: this write puts back \`${revert.construct}\`, which the task forbids ("${revert.requirement}") and which the file no longer contains. Do not trade the requirement for a green build — fix the compile error in the current code with the smallest edit, or change the plan with task_replace if this approach cannot work.`);
				// Repeated refusals mean the model does not know a working alternative: escalate
				// (research the concept, then ask the user) instead of refusing forever.
				if (await this.escalateRequirementStuck(revert.requirement, revert.construct)) return "stop";
				return "done";
			}
		}
		const isExternal = call.name !== LOG_SLICE && !TASK_TOOL_SET.has(call.name);
		return isExternal && this.tools.find((t) => t.name === call.name)?.parallel ? "parallel" : "execute";
	}

	/** Classifies a call against recent history before it is recorded. Emits a verdict when flagged or when it clears strikes. */
	private async checkLoop(call: ToolCall): Promise<Verdict> {
		const fingerprint = callFingerprint(call.name, call.input);
		// Board bookkeeping is not a repeat loop: a refused close repeated with the same words is the
		// model asking the harness again, and the board's own churn guard (board.churn) covers real churn.
		if (TASK_TOOL_SET.has(call.name)) return { level: "none", fingerprint };
		const mode = this.behavior.control?.loopControl.mode ?? "enforce";
		if (mode === "off") return { level: "none", fingerprint };
		const detectionHistory = this.repeatHistory(call, fingerprint);
		const reason = this.behavior.loopControl.detect(detectionHistory, fingerprint, this.loopCfg);
		// Rule-set mode for this detector: off = never intervenes, note = advisory warn only, never a block/strip/pause.
		const detectorMode = reason ? this.ruleMode(`loop.${reason}`) : "enforce";
		if (detectorMode === "off") return { level: "none", fingerprint };
		if (!reason) {
			if (this.state.strikes > 0) await this.emit({ type: "loop.verdict", level: "none", fingerprint });
			return { level: "none", fingerprint };
		}
		// Read-only calls escalate warn → block but never strip/pause. Warnings are
		// demonstrably ineffective on weaker models — the reasoning acknowledges
		// them and the action repeats anyway, so the second offense is refused:
		// a refusal forces a different action, a note doesn't. A blocked read
		// never strips tools or kills the run.
		// Unchanged repeats skip the warn entirely: when the last two results for
		// this exact fingerprint are byte-identical, the file has not changed
		// between reads (or the dedupe stub already served), so the re-read buys
		// literally zero information — and the dedupe stub inside the previous
		// result already WAS the warning. Blocking outright is honest bookkeeping:
		// the harness will not spend tokens re-serving what the model already has.
		// A read rhythm across edits (content actually changing) produces differing
		// hashes and keeps the gentler warn → block ladder. Re-reads after a recap
		// are unaffected either way — the history resets there.
		const level = this.behavior.loopControl.levelForStrikes(this.state.strikes);
		let unchangedRepeat = false;
		if (callIsReadOnly(call.name, call.input) && level !== "none") {
			const sameFp = this.state.history.filter((r) => r.fingerprint === fingerprint && r.resultHash !== undefined);
			const tail = sameFp.slice(-2).map((r) => r.resultHash);
			unchangedRepeat = tail.length === 2 && tail[0] === tail[1];
		}
		let capped = callIsReadOnly(call.name, call.input) && level !== "none" ? (level === "warn" && !unchangedRepeat ? "warn" : "block") : level;
		// The control plane owns intervention intensity. Detection still runs in
		// observe mode so traces measure the loop the model would have hit, but
		// enforce:false keeps strikes and the caller's block/strip/pause ladder off.
		if (mode === "limited" && (capped === "strip" || capped === "pause")) capped = "block";
		if (mode === "advise" && capped !== "none") capped = "warn";
		if (detectorMode === "note" && capped !== "none") capped = "warn";
		const exact = reason === "repeat" ? detectionHistory.filter((r) => r.fingerprint === fingerprint).length + 1 >= this.loopCfg.repeatThreshold : undefined;
		if (mode === "observe") {
			await this.emit({ type: "loop.verdict", level: capped, fingerprint, reason: reason, enforce: false });
			return { level: "none", fingerprint, reason, ...(exact === undefined ? {} : { exact }) };
		}
		await this.emit({ type: "loop.verdict", level: capped, fingerprint, reason: reason });
		return { level: capped, fingerprint, reason, ...(exact === undefined ? {} : { exact }) };
	}

	/**
	 * The history a repeat check may count. A read whose earlier result has been collapsed to
	 * a pointer is not a repeat: the model no longer holds that content, so re-reading it is
	 * recovery. Those records stop counting until they pile up past COLLAPSED_REREAD_LIMIT,
	 * which keeps a genuine cross-turn re-read loop detectable.
	 */
	private repeatHistory(call: ToolCall, fingerprint: string): readonly CallRecord[] {
		// A refused call never ran: it produced no result for the model to act on, so repeating
		// it is not a repeat. Counting it made the model read "already ran" about a call that never ran.
		const history = this.state.history.filter((r) => !r.refused);
		if (!callIsReadOnly(call.name, call.input)) return history;
		// Held = still in the model's context: the current turn's results in full, and a command's
		// verdict line (its answer survives collapse). A collapsed read holds nothing, so it is not counted.
		const lastAssistant = this.state.messages.map((m) => m.kind).lastIndexOf("assistant");
		const current = new Set(this.state.messages.slice(lastAssistant + 1).filter((m) => m.kind === "tool").map((m) => (m as { callId: string }).callId));
		const verdictHeld = new Set(this.state.messages.filter((m) => m.kind === "tool" && /^run_(command|tests?)$/.test(m.name) && !!m.envelope?.summary).map((m) => (m as { callId: string }).callId));
		const held = (callId: string) => current.has(callId) || verdictHeld.has(callId);
		// Same exact call, or any read of the same file through another tool or command (sed, cat, read_file):
		// all of them are repeats of the same content, and all of them are amnesia once collapsed.
		const target = readTargetOf(fingerprint);
		const sameRead = (r: CallRecord) => r.fingerprint === fingerprint || (target !== undefined && readTargetOf(r.fingerprint) === target);
		const collapsed = history.filter((r) => sameRead(r) && !held(r.callId));
		if (collapsed.length >= COLLAPSED_REREAD_LIMIT) return history;
		return history.filter((r) => !sameRead(r) || held(r.callId));
	}

	/** Highest streak tier already surfaced — notes don't re-fire below it. */
	private negativeStreakNoted = 0;

	/**
	 * Negative-evidence escalation. Loop control catches identical repetition
	 * and failure streaks, but the loop that actually burns users is semantic:
	 * unique search/grep variations that ALL come back empty — hunting for
	 * something that may not exist, with no exit plan. Every call is distinct
	 * (repeat detection misses it), every call "succeeds" (failure detection
	 * misses it). The honest count: consecutive negative outcomes since the
	 * last positive evidence. Neutral results (writes, board admin) neither
	 * count nor reset — they aren't evidence either way. Errors break the
	 * streak: a broken invocation is a different problem, handled elsewhere.
	 * Escalation pushes toward the exit the user actually wants: question the
	 * premise, or question the user.
	 */
	/** Hard enforcement state — while true, further investigation calls are
	 *  refused. Cleared by the escape valve: a successful non-investigation
	 *  action (write, build, ask) demonstrates the behavior change. */
	/** The rule set's mode for a loop-level rule. enforce unless the set says otherwise. */
	private ruleMode(id: string): import("../rules/ruleSet").RuleMode {
		return this.behavior.ruleSet?.modes.get(id) ?? "enforce";
	}

	private negativeEnforced = false;

	private async negativeEvidenceCheck(outcome: "positive" | "negative" | "error" | "neutral" | undefined): Promise<void> {
		const level = this.behavior.negativeEvidenceLevel ?? "notes";
		if (level === "off") return;
		if (outcome === undefined || outcome === "neutral") return;
		if (outcome === "positive" || outcome === "error") {
			this.negativeStreakNoted = 0;
			return;
		}
		// Count the trailing negative streak across the projection — the loop's
		// own counter would forget across recaps/compaction, the ledger doesn't.
		// Harness refusals ("Refused by", "Blocked:") are enforcement noise, not
		// evidence: they neither count nor break the streak — otherwise spammed
		// retries would launder the streak through their own refusals.
		let streak = 0;
		for (let i = this.state.messages.length - 1; i >= 0; i--) {
			const m = this.state.messages[i]!;
			if (m.kind !== "tool") continue;
			if (/^(Refused by|Blocked:)/.test(m.output)) continue;
			// Reading a file is not evidence about what a search would find: interleaved
			// reads must not reset the miss streak (solar ghost-hunt: 29 calls, 0 enforced).
			if (READ_NEUTRAL_FOR_STREAK.test(m.name)) continue;
			const o = m.envelope?.outcome;
			if (o === "negative") streak++;
			else if (o === "positive" || o === "error") break;
		}
		if (streak >= 5 && level === "enforce") this.negativeEnforced = true;
		if (streak >= 5 && this.negativeStreakNoted < 5) {
			this.negativeStreakNoted = 5;
			await this.noteAll([{
				rule: "evidence.negative",
				text: `Persistent negative evidence: ${streak} investigation results in a row, all empty. Continuing to search variations is a loop without an exit plan. Stop and pick one: (a) state specifically what you expect to exist and WHY — which file, which symbol, what evidence says it should be there; or (b) ask the user with ask_user what they actually mean — include what you searched for and where you looked. The request may rest on a wrong assumption; surfacing that is a correct outcome, not a failure.`,
			}]);
		} else if (streak === 3 && this.negativeStreakNoted < 3) {
			this.negativeStreakNoted = 3;
			await this.noteAll([{
				rule: "evidence.negative",
				text: `Negative-evidence check: your last 3 investigation results all came back empty. Before searching further variations, re-examine the premise — what you're looking for may not exist, may be named differently, or may live somewhere you haven't looked. Re-read what the user actually asked and consider whether their description matches this codebase.`,
			}]);
		}
	}

	private async refused(call: ToolCall, output: string): Promise<void> {
		await this.emit({ type: "tool.requested", callId: call.callId, name: call.name, input: call.input });
		await this.finish(call, false, output);
	}

	/** A repeated call's output: the note, then the result the harness already holds (failure lines when it failed). */
	/** Same command, same outcome, same first signal: the key the repeat ladder counts. */
	private verifyRepeatKey(command: string, ok: boolean, output: string): string {
		return `${command.replace(/^cd \S+ && /, "").replace(/\s+/g, " ").trim()}|${ok}|${firstSignalOf(output).slice(0, 200)}`;
	}

	private isVerificationCall(call: ToolCall): boolean {
		if (!SHELL_TOOL_NAMES.has(call.name)) return false;
		const cmd = (call.input as { command?: unknown } | undefined)?.command;
		return typeof cmd === "string" && isVerificationCommand(cmd);
	}

	private heldResultOutput(held: { ok: boolean; output: string }): string {
		const digest = failureDigest(held.output, 6).lines.map((l) => l.trim()).filter(Boolean);
		const body = digest.length > 0 ? digest.join("\n") : held.output.slice(0, 1500);
		return `Not re-run: this is the result of your identical earlier call, unchanged (${held.ok ? "it passed" : "it failed"}). Change the code or the command before running it again.\n${body}`;
	}

	/** The result of the last executed call with this fingerprint, as the note the model reads instead of a bare block. */
	private heldResultNote(fingerprint: string | undefined): string {
		const held = fingerprint ? this.lastResultByCall.get(fingerprint) : undefined;
		if (!held) return "";
		return `${this.heldResultOutput(held)}\n`;
	}

	private async finish(call: ToolCall, ok: boolean, output: string, usage?: Usage): Promise<void> {
		// Text hygiene at the single ingestion point: ANSI noise, progress redraws,
		// control characters and binary floods never reach the ledger — in a
		// stateless-replay architecture every byte is re-paid on every later turn.
		// Harness-authored messages pass through unchanged (already clean).
		output = normalizeOutput(output, { frequentLines: SHELL_TOOL_NAMES.has(call.name) }).text;
		if (this.forcingMode !== "off" || call.name === TASK_TOOL_NAMES.replace) ({ ok, output } = this.forceVerification(call, ok, output));
		if (ok && WRITE_ISH.has(call.name)) this.greenSinceLastWrite = false;
		else if (ok && SHELL_TOOL_NAMES.has(call.name)) {
			const cmd = String(((call.input ?? {}) as { command?: unknown }).command ?? "");
			if (isVerificationCommand(cmd) && !verificationExitCanBeMasked(cmd)) this.greenSinceLastWrite = true;
		}
		const envelope = normalizeToolResult({ toolExecutionId: call.callId, toolName: call.name, input: call.input, output, ok });
		// A refused call never executed — enforcement IS its resolution, so it must
		// not enter failure-resolution accounting as work waiting to be fixed. The
		// marker is derived at the single ingestion point from the harness-authored
		// prefixes rather than at each refusal call site.
		const refused = !ok && /^(Refused by|Blocked:)/.test(output);
		await this.emit({ type: "tool.finished", callId: call.callId, name: call.name, ok, output, ...(usage ? { usage } : {}), envelope, evidenceRef: envelope.evidenceRef, ...(refused ? { refused } : {}) });
		if (ok && !isInvestigationCall(call) && !this.isVerificationCall(call)) this.stateEpoch++;
		if (!refused) {
			this.lastResultByCall.set(callFingerprint(call.name, call.input), { ok, output: output.length > RESULT_KEEP_CHARS ? output.slice(0, RESULT_KEEP_CHARS) : output, epoch: this.stateEpoch });
			await this.observeAfterCall(call);
		}
		if (ok && call.name === "read_file") await this.pathFactsFromRead(call, output);
		if (ok && (call.name === "list_files" || call.name === "search_files")) await this.namedFileFacts(output);
		if (ok && WRITE_ISH.has(call.name) && !(call.name === "file_editor" && (call.input as { command?: string } | undefined)?.command === "view")) {
			this.successfulMutations += 1;
			// Evidence older than this write cannot certify the current tree —
			// acceptance coverage is judged only on commands after it.
			this.lastMutationSeq = this.state.lastSeq;
		}
		if (ok && call.name === TASK_TOOL_NAMES.replace) {
			this.sketchReplanOwed = undefined;
			this.replanPendingSinceTurn = undefined;
			this.replanNotes = 0;
			this.lastReplanTurn = -1_000;
			this.replanDecisionNoted = false;
			this.replanRefusalTurns = 0;
			this.lastReplanRefusalTurn = -1_000;
			// Initialize here, before later calls in the same batch execute, so a
			// same-batch write is not mistaken for pre-plan history. If a pre-write
			// watch already exists it is deliberately preserved: task_replace may
			// correct the plan, but it must not reset the implementation-start budget
			// and become a reconnaissance loophole. A genuinely new plan id still gets
			// a fresh baseline after the first write because refresh keys the started
			// marker by plan.
			this.refreshImplementationStartWatch();
		}
		this.planDocFromCall(call, ok, output);
		const after = await this.steering.run("afterTool", { call, ok, output, ledger: this.state.ledger, observedHash: (p: string) => this.observedHashes.get(normWorkspacePath(p, this.deps.workspaceRoot)), turn: this.state.counters.turns, firstUserInput: this.runTask(), available: this.offeredNames() });
		await this.noteAll(after.notes);
		// "Build green, requirement still unmet" twice: the model does not know the approach — research it.
		if (after.notes.some((n) => n.rule === "implementation.done-criteria") && ++this.doneCriteriaNotes === 2) {
			const criterion = extractForbiddenIds(this.runTask())[0];
			if (criterion) await this.researchRequirementConcept(criterion.phrase.trim(), `new ${criterion.id.replace(/\(\)$/, "")}(`, `done-criteria unmet after 2 green builds: ${criterion.phrase.trim()}`);
		}
		if (this.forceNotes.length) {
			const notes = this.forceNotes;
			this.forceNotes = [];
			await this.noteAll(notes);
		}
		await this.noteSymbolFacts(call, ok, output);
		await this.noteNeverThrown(call, ok, output);
		await this.noteExistingContracts(call, ok);
		await this.noteStructure(call, ok);
		await this.noteUnitConflicts(call, ok);
		await this.escalateFailureResearch(call, ok, output);
		await this.reopenContradictedSteps(call, ok, output);
		await this.negativeEvidenceCheck(envelope.outcome);
		// A saved/updated plan replaces what the run's board was built from —
		// nudge the model to realign open tasks before drift scores the new plan
		// as unproductive turns.
		if (ok && call.name === "save_plan" && !this.isWritable()) {
			// Plan mode's deliverable is the saved plan document, and saving it
			// ENDS the run — the user reviews the plan card and starts implementation
			// (or doesn't). Anything else traps the model: the board's implementation
			// tasks plus the open-work stop refusal physically force it to implement
			// the plan it just wrote, inside the mode that exists to prevent exactly
			// that. Mirrored documents never reach this point — they are refused
			// pre-execution (runExternal), so a successful save is always delivery.
			this.planDelivered = true;
		} else if (ok && call.name === "save_plan" && openSteps(this.state.ledger, this.deps.runId).length) {
			await this.noteAll([{ rule: "plan.saved", text: "Plan saved. If it replaces the current plan, realign the board now — task_replace rewrites it to the plan's phases in one call. Steps that no longer match the real work will stall and count as drift." }]);
		}
		// A replaced board strands the plan document this run works from — ask
		// the user whether to sync it, post-call so the card doesn't sit pending
		// on the question.
		if (ok && call.name === TASK_TOOL_NAMES.replace && this.planDoc) {
			const doc = this.planDoc;
			if (this.deps.onSteerAsk) {
				const sync = await this.deps.onSteerAsk(`The plan document ${doc.label} no longer matches the board — update it to the new plan?`);
				await this.noteAll([
					{
						rule: "plan.doc-sync",
						text: sync
							? `Approved: update ${doc.label} to match the new board — ${doc.how}. Keep it short: new phases, what changed, what's done.`
							: `${doc.label} stays stale as the user chose — don't update it.`,
					},
				]);
			} else {
				await this.noteAll([{ rule: "plan.doc-sync", text: `${doc.label} no longer matches the board — update it (${doc.how}) to keep the record current.` }]);
			}
		}
		if (ok && this.replanRefusalTurns > 0 && !TASK_TOOL_SET.has(call.name) && !isInvestigationCall(call)) this.replanRefusalTurns = 0;
		if (ok && this.negativeEnforced && call.name !== LOG_SLICE && !TASK_TOOL_SET.has(call.name) && !isInvestigationCall(call)) {
			this.negativeEnforced = false;
			await this.noteAll([{ rule: "evidence.negative", text: "Investigation re-enabled — but search with a hypothesis this time: what exactly do you expect to find, and why should it exist?" }]);
		}
		// file_editor "view"/"symbols" are reads — they must not retire the sketch (same
		// predicate successfulMutations uses at line ~2076).
		if (ok && WRITE_ISH.has(call.name) && !(call.name === "file_editor" && (call.input as { command?: string } | undefined)?.command === "view")) await this.retireSketchOnImplementation(call);
		await this.trackDivergence(call, ok);
		await this.advanceBoard(call, ok);
		// Acceptance is bookkeeping the harness owns: a model-run verification that exercises an
		// open task's acceptance command means the real check can run now — and two ignored
		// verify-starvation refusals mean the model will not trigger it, so the harness does.
		// After advanceBoard, so the steps this same call proves are already closed.
		if (ok && SHELL_TOOL_NAMES.has(call.name)) {
			const cmd = String(((call.input ?? {}) as { command?: unknown }).command ?? "");
			if (isVerificationCommand(cmd) && !verificationExitCanBeMasked(cmd)) await this.harnessAcceptanceCheck(cmd);
		} else if (!ok && output.startsWith("Refused by implementation.verify-starvation") && ++this.starvationRefusals >= 2) {
			await this.harnessAcceptanceCheck();
		}
	}

	/**
	 * Board advancement, driven by the harness — never the model. A finished ok
	 * call satisfies the current step's predicted `signal` (first open step per
	 * task, callId cited as evidence). Then open tasks and their first open
	 * steps move to in_progress. All transitions are pre-checked, so this is a
	 * no-op when the board is already current.
	 */
	/** Write/run tools that count as work for divergence purposes — reads never do. */
	private static readonly DIVERGENCE_WRITES = new Set(["write_file", "edit_file", "file_editor", "append_file", "insert_lines", "apply_patch", "rename_symbol", "run_command", "start_process"]);

	/**
	 * Divergence tracking: the same on-plan test as the plan.offstep tripwire,
	 * but instead of only warning, the harness records the work as a board task
	 * (origin: divergence) with the normal lifecycle — opened pending →
	 * in_progress on the first off-plan write/run call, closed STALE (terminal
	 * history, never done — nothing about unplanned work is certified) when the
	 * model returns to plan work. Episodes left open at run end stay in_progress
	 * — the honest state of abandoned divergence. Reads and board edits are
	 * neutral: they neither extend nor close an episode. When no open step
	 * carries a signal the board predicts nothing, so nothing can diverge —
	 * an open episode closes there rather than branding all post-plan work.
	 */
	private async trackDivergence(call: ToolCall, _ok: boolean): Promise<void> {
		if (this.behavior.boardControl === "none") return;
		if (TASK_TOOL_SET.has(call.name) || call.name === LOG_SLICE) return;
		if (callIsReadOnly(call.name, call.input)) return;
		if (!HarnessLoop.DIVERGENCE_WRITES.has(call.name)) return;
		// Resume-safe: the episode lives in the ledger, so rebuild the in-memory
		// pointer once rather than trusting constructor state.
		if (!this.divergenceScanned) {
			this.divergenceScanned = true;
			this.divergenceId = tasksOfRun(this.state.ledger, this.deps.runId)
				.filter((id) => this.state.ledger.tasks[id]?.origin === "divergence" && this.state.ledger.tasks[id]?.status === "in_progress")
				.at(-1);
		}
		const planTasks = tasksOfRun(this.state.ledger, this.deps.runId).filter((id) => {
			const t = this.state.ledger.tasks[id];
			return t && t.origin !== "divergence" && t.status !== "stale";
		});
		// Tracking is active once the board carries any signaled step, settled or
		// not — a fully-worked plan doesn't license unchecked writing: post-plan
		// writes are the purest divergence. A board that never had signals (a
		// signal-less board) predicts nothing, so nothing can diverge from it.
		// Signals are scoped to the ACTIVE plan epoch: a replaced plan's done
		// tasks keep their signals on the board as history, but they predict the
		// old plan's work, not the current one's — run 7a84ceaf had tracking
		// armed by the finished investigation plan while the active step-less
		// replacement predicted nothing, so every write diverged by construction.
		const activePlan = activePlanId(this.state.ledger, this.deps.runId);
		const anySignals = planTasks.some((id) => {
			const t = this.state.ledger.tasks[id];
			if (!t) return false;
			if (activePlan && t.planId && t.planId !== activePlan) return false;
			return (t.steps ?? []).some((s) => s.signal);
		});
		if (!anySignals) {
			if (this.divergenceId) await this.closeDivergence();
			return;
		}
		// The strict on-plan test lives in core/divergence.ts — the
		// board.divergence-cap steering rule applies the identical definition.
		if (callServesPlan(this.state.ledger, this.deps.runId, call, observedWritesOf(this.state, call.callId))) {
			if (this.divergenceId) await this.closeDivergence();
			return;
		}
		if (!this.divergenceId) {
			// First off-plan call: open the episode. Ids use the x-prefix so they
			// never collide with plan tasks (t-prefix) — still scanned for safety.
			// planId records which plan epoch the work diverged FROM — the
			// divergence-cap steering rule counts episodes per epoch, so an
			// honest task_replace re-licenses tracking.
			let n = 0;
			for (const id of Object.keys(this.state.ledger.tasks)) {
				const m = /^x(\d+)$/.exec(id);
				if (m) n = Math.max(n, Number(m[1]));
			}
			let id = `x${n + 1}`;
			while (this.state.ledger.tasks[id]) id = `x${++n + 1}`;
			this.divergenceId = id;
			const planId = activePlanId(this.state.ledger, this.deps.runId);
			const target = typeof (call.input as { path?: unknown })?.path === "string" ? ` ${(call.input as { path: string }).path.split("/").pop()}` : "";
			await this.emit({
				type: "task.created",
				task: { id, title: `Unplanned work — starting with ${call.name}${target}`, acceptance: { kind: "none" }, dependsOn: [], status: "pending", steps: [], evidence: [], runId: this.deps.runId, origin: "divergence", ...(planId ? { planId } : {}) },
			});
			if (checkTransition(this.state.ledger, id, "in_progress").ok) {
				await this.emit({ type: "task.updated", id, to: "in_progress" });
			}
		}
		// Divergence-to-plan reconciliation (PLAN-024 6.5a): an off-plan call can
		// still be an open step's real work whose signal didn't predict this exact
		// invocation. Once per episode+step, say so — the model either closes the
		// step with this call's evidence or confirms the divergence stands.
		const soft = softMatchStep(this.state.ledger, this.deps.runId, call);
		if (soft) {
			const key = `${this.divergenceId}:${soft.taskId}/${soft.step.id}`;
			if (!this.divergenceNoted.has(key)) {
				this.divergenceNoted.add(key);
				await this.noteAll([{
					rule: "board.divergence-reconcile",
					text: `Recorded as divergence ${this.divergenceId}, but this call touches the same artifact as open step ${soft.taskId}/${soft.step.id} ("${soft.step.text.slice(0, 100)}"). If it is that step's evidence, close the step with task_step_update citing this call — or correct the step's signal if it names the wrong target. Otherwise the divergence record stands.`,
				}]);
			}
		}
	}

	private async closeDivergence(): Promise<void> {
		const id = this.divergenceId!;
		this.divergenceId = undefined;
		// The episode ENDED — nothing about the work was certified. done would be
		// a lie twice over: the task is a harness bookkeeping artifact, not a work
		// commitment, and acceptance:none means no criterion ever existed to verify
		// against. Measured live (qwen r10): a compile failure inside the episode
		// followed by "Task x1 is done" on the board — the harness contradicting
		// reality in the state the model is supposed to trust. stale is the
		// ledger's honest terminal-history state: the record stays, the success
		// claim doesn't. Episodes still open at run end stay in_progress — the
		// honest state of abandoned divergence.
		if (checkTransition(this.state.ledger, id, "stale").ok) {
			await this.emit({ type: "task.updated", id, to: "stale" });
		}
	}

	private async advanceBoard(call?: ToolCall, ok = false): Promise<void> {
		if (this.behavior.boardControl === "none") return;
		// The board is run-scoped: only this run's tasks (incl. adopted ones) advance.
		const runTasks = () => tasksOfRun(this.state.ledger, this.deps.runId);
		// Steps only move on tasks that are actually running — a dep-blocked
		// task can't start, so its steps can't either (keeps startedSeq honest).
		const running = async (id: string): Promise<boolean> => {
			const task = this.state.ledger.tasks[id];
			if (!task || task.status === "done" || task.status === "blocked") return false;
			if (task.status === "in_progress") return true;
			if (checkTransition(this.state.ledger, id, "in_progress").ok) {
				await this.emit({ type: "task.updated", id, to: "in_progress" });
				return this.state.ledger.tasks[id]?.status === "in_progress";
			}
			return false;
		};
		if (call && ok) {
			// First hit only: identical verify commands recur across phases (every
			// plan ends each phase with the same `mvn compile`), and one run must
			// close exactly one step — the earliest open one — not all of them.
			for (const id of runTasks()) {
				const task = this.state.ledger.tasks[id];
				if (!task || task.status === "done" || task.status === "blocked") continue;
				// Scan ALL unsettled steps for a signal hit, not just the first.
				// Planners naturally lead with signal-free exploration steps, and a
				// first-only scan lets one such step deadlock every signaled step
				// behind it: the model reads the exact file the step demands, the
				// evidence is real, and the board cannot see it.
				const openStepsList = task.steps.filter((st) => !stepSettled(st));
				// A pathless run_command signal can never close a step: it hits ANY
				// successful shell call, so `ls` or a compile pass would green a step
				// whose text demands tests passing (measured live 2026-12-16: kimi's
				// "compile and run tests; fix any failures" closed on `mvn compile`
				// BUILD SUCCESS while tests went on to fail 12 more times). A
				// verification step that names no command has no measurable evidence
				// criterion — it must be closed explicitly, citing real evidence.
				const hitIdx = openStepsList.findIndex((st) => {
					if (!st.signal) return false;
					if ((st.signal.tool === "run_command" || st.signal.tool === "start_process") && !st.signal.path) return false;
					return this.matchesStepProof(task, st, call);
				});
				if (hitIdx === -1) continue;
				if (!(await running(id))) continue;
				// Signal-free predecessors cascade-close on the downstream evidence:
				// they carry no verification criteria of their own, so the only
				// honest test of "explore the repo" is that the work demonstrably
				// moved past it. Signaled predecessors stay open — they demand
				// their own evidence and the ledger does not infer.
				for (const pre of openStepsList.slice(0, hitIdx).filter((st) => !st.signal)) {
					if (pre.status !== "in_progress" && checkStepUpdate(this.state.ledger, id, pre.id, "in_progress", [], this.state.outcomes).ok) {
						await this.emit({ type: "step.updated", taskId: id, stepId: pre.id, to: "in_progress", callIds: [] });
					}
					if (checkStepUpdate(this.state.ledger, id, pre.id, "done", [call.callId], this.state.outcomes).ok) {
						await this.emit({ type: "step.updated", taskId: id, stepId: pre.id, to: "done", callIds: [call.callId] });
					}
				}
				const step = openStepsList[hitIdx]!;
				if (step.status !== "in_progress" && checkStepUpdate(this.state.ledger, id, step.id, "in_progress", [], this.state.outcomes).ok) {
					await this.emit({ type: "step.updated", taskId: id, stepId: step.id, to: "in_progress", callIds: [] });
				}
				if (!this.awaitingGreen(step) && checkStepUpdate(this.state.ledger, id, step.id, "done", [call.callId], this.state.outcomes).ok) {
					await this.emit({ type: "step.updated", taskId: id, stepId: step.id, to: "done", callIds: [call.callId] });
				}
				break;
			}
		}
		const activateAndProve = async (): Promise<boolean> => {
			let changed = false;
			for (const id of runTasks()) {
				const before = this.state.ledger.tasks[id]?.status;
				if (!(await running(id))) continue;
				if (before !== "in_progress" && this.state.ledger.tasks[id]?.status === "in_progress") changed = true;
				const current = this.state.ledger.tasks[id];
				const step = current?.steps.find((s) => !stepSettled(s));
				if (!step) continue;
				if (step.status === "pending" && checkStepUpdate(this.state.ledger, id, step.id, "in_progress", [], this.state.outcomes).ok) {
					await this.emit({ type: "step.updated", taskId: id, stepId: step.id, to: "in_progress", callIds: [] });
					changed = true;
				}
				// Re-check the window for already-running steps too — a proving call
				// may have landed before the step opened or under an earlier signal.
				const proof = this.state.ledger.tasks[id]?.steps.find((s) => s.id === step.id)?.status === "in_progress" && !this.awaitingGreen(step) ? this.windowProof(id, step) : undefined;
				if (proof && checkStepUpdate(this.state.ledger, id, step.id, "done", [proof], this.state.outcomes).ok) {
					await this.emit({ type: "step.updated", taskId: id, stepId: step.id, to: "done", callIds: [proof] });
					changed = true;
				}
			}
			return changed;
		};

		const implementationSignal = (tool: string): boolean => WRITE_ISH.has(tool) || tool === "run_command" || tool === "start_process";
		const investigationOnlyBoard = (): boolean => {
			if (!this.isWritable()) return false;
			const ids = runTasks().filter((id) => this.state.ledger.tasks[id]?.origin !== "divergence" && (this.state.ledger.tasks[id]?.steps.length ?? 0) > 0);
			return ids.length > 0 && ids.every((id) => this.state.ledger.tasks[id]!.steps.every((st) => !st.signal || !implementationSignal(st.signal.tool)));
		};

		// Investigation sketches cannot name their real targets up front, so some
		// reconnaissance and synthesis steps arrive signal-free. They still represent
		// distinct questions, though: one broad read must not close half the board.
		// Each signal-free step consumes a different investigation call as its evidence.
		// Signal-free predecessors of a concrete signaled step remain the exception —
		// those cascade on the downstream evidence in the direct signal path above,
		// because the work moving past them is their evidence. Implementation boards
		// keep the stricter manual/acceptance rule.
		const closeInvestigationSignalFree = async (): Promise<boolean> => {
			if (!investigationOnlyBoard()) return false;
			let changed = false;
			const usedManualProofs = new Set<string>();
			for (const taskId of runTasks()) {
				for (const step of this.state.ledger.tasks[taskId]?.steps ?? []) {
					if (!step.signal) for (const callId of step.callIds) usedManualProofs.add(callId);
				}
			}
			for (const id of runTasks()) {
				if (!(await running(id))) continue;
				const task = this.state.ledger.tasks[id];
				if (!task || task.origin === "divergence" || task.acceptance.kind !== "none") continue;
				const signaled = task.steps.filter((st) => st.signal);
				if (!signaled.every((st) => st.status === "done")) continue;
				const manual = task.steps.filter((st) => !stepSettled(st) && !st.signal);
				if (!manual.length) continue;
				const since = Math.max(task.createdSeq ?? 0, this.runStartSeq);
				const investigations = settledCalls(this.state, since).reverse().filter((s) => isInvestigationCall(s.call));
				if (!investigations.length) continue;
				for (const step of manual) {
					// A concrete retrieval step ("read/trace/inspect") must not close on a
					// bare filename search — that recreates the illusion of grounding.
					// Synthesis steps ("note/determine/constraints") have no stricter
					// machine criterion; the gathered investigation evidence is their input.
					const concreteRetrieval = /\b(read|trace|inspect|examine|review|search|find|locate|identify|map|explore)\b/i.test(step.text);
					// Concrete retrieval is never guessed after the fact: the parser repairs
					// clear workspace reconnaissance omissions into signals, and anything too
					// ambiguous for that repair must be closed deliberately by the model or
					// covered by acceptance. Synthesis is different — it is the consumption of
					// evidence already gathered, so once the signaled retrieval is done the
					// latest investigation call can close it. Two synthesis steps still may not
					// lean on the same call as their separate evidence.
					if (concreteRetrieval) break;
					const proof = investigations.find((s) => !usedManualProofs.has(s.call.callId));
					if (!proof) break;
					if (step.status !== "in_progress" && checkStepUpdate(this.state.ledger, id, step.id, "in_progress", [], this.state.outcomes).ok) {
						await this.emit({ type: "step.updated", taskId: id, stepId: step.id, to: "in_progress", callIds: [] });
						changed = true;
					}
					if (checkStepUpdate(this.state.ledger, id, step.id, "done", [proof.call.callId], this.state.outcomes).ok) {
						await this.emit({ type: "step.updated", taskId: id, stepId: step.id, to: "done", callIds: [proof.call.callId] });
						usedManualProofs.add(proof.call.callId);
						changed = true;
					}
				}
			}
			return changed;
		};

		// Mid-run completion: an acceptance-none task whose steps all closed on
		// evidence is done NOW, not at closeout. Without this, nothing completes
		// tasks outside stopCheck — upstream tasks linger in_progress, their
		// dependents can never activate, and the whole chain deadlocks with the
		// evidence already produced. Command-acceptance tasks still wait for
		// closeout — running their verify command speculatively after every call
		// would be noise.
		const completeAcceptanceNoneTasks = async (): Promise<boolean> => {
			let changed = false;
			for (const id of runTasks()) {
				const task = this.state.ledger.tasks[id];
				if (!task || task.origin === "divergence") continue;
				if (task.status !== "pending" && task.status !== "in_progress") continue;
				if (task.acceptance.kind !== "none" || !task.steps.length) continue;
				if (!task.steps.every((s) => s.status === "done")) continue;
				if (task.status === "pending" && !(await running(id))) continue;
				// acceptance:none carries no machine-checkable criterion — the steps
				// closing on evidence ARE the evidence basis; the ledger no longer
				// demands (and the harness no longer fabricates) a verification event.
				if (!checkTransition(this.state.ledger, id, "done").ok) continue;
				await this.emit({ type: "task.updated", id, to: "done" });
				changed = true;
			}
			return changed;
		};

		// Activation, retroactive proof, investigation-sketch closure and task
		// completion cascade as one fixpoint: completing inv1 can activate inv2,
		// whose evidence may already have been gathered before activation.
		for (let guard = 0; guard < 8; guard++) {
			const proved = await activateAndProve();
			const closed = await closeInvestigationSignalFree();
			const completed = await completeAcceptanceNoneTasks();
			if (!proved && !closed && !completed) break;
		}
		await this.noteCompletionMomentum();
	}

	/** True while the active board still contains open implementation action. Verification-only tails do not keep the start gate alive. */
	private hasOpenImplementationAction(): boolean {
		if (!this.isWritable() || this.runIntent !== "implementation") return false;
		return tasksOfRun(this.state.ledger, this.deps.runId).some((id) => {
			const task = this.state.ledger.tasks[id];
			if (!task || task.origin === "divergence" || task.status === "stale" || task.status === "done") return false;
			return task.steps.some((step) => step.status !== "done" && step.status !== "failed" && step.status !== "blocked" && stepHasImplementationAction(step));
		});
	}

	/** Initializes or resets the implementation-write investigation watch. The baseline is
	 *  captured when the implementation board appears, so a write later in the same batch as
	 *  task_replace correctly counts as progress. Every successful write resets the budget but
	 *  keeps the gate armed: post-verification investigation collapse — re-reading the same
	 *  files for dozens of turns "preparing" the next write that never happens — is the same
	 *  avoidance shape as pre-first-write reconstruction, one step later (measured in the
	 *  streaming ExcelReader eval: 23 of 60 turns lost after a green compile). The verification
	 *  obligation and failure-repair gates compose inside this budget: they already force
	 *  compile/repair before and after writes, so investigation turns can only accumulate in
	 *  the post-pass window this watch exists to bound. */
	private refreshImplementationStartWatch(): boolean {
		if (!this.hasOpenImplementationAction()) {
			this.implementationStartWatch = undefined;
			return false;
		}
		if (this.implementationStartWatch && this.state.counters.writes > this.implementationStartWatch.baselineWrites) {
			this.implementationStartWatch = {
				baselineWrites: this.state.counters.writes,
				investigationTurns: 0,
				lastInvestigationTurn: -1_000,
				noted: false,
				refusalTurns: 0,
				lastRefusalTurn: -1_000,
				started: true,
			};
			return true;
		}
		this.implementationStartWatch ??= {
			baselineWrites: this.state.counters.writes,
			investigationTurns: 0,
			lastInvestigationTurn: -1_000,
			noted: false,
			refusalTurns: 0,
			lastRefusalTurn: -1_000,
			started: false,
		};
		return true;
	}

	/** Counts an investigation decision turn while implementation write work is open. The gate permits a short targeted lookup bridge; once that budget is exhausted, enforce-level profiles narrow execution to real file mutation or board/user exits until the next write lands. */
	private observeImplementationStart(call: ToolCall): { enforced: boolean; note?: string } {
		if (!this.refreshImplementationStartWatch()) return { enforced: false };
		const watch = this.implementationStartWatch!;
		const turn = this.state.counters.turns;
		if (isInvestigationCall(call) && watch.lastInvestigationTurn !== turn) {
			watch.investigationTurns += 1;
			watch.lastInvestigationTurn = turn;
		}
		const note = isInvestigationCall(call) && watch.investigationTurns >= IMPLEMENTATION_START_NOTE_TURNS && !watch.noted
			? `Your implementation plan has open write work, but investigation has continued for ${watch.investigationTurns} turns without a write. Targeted lookup is only a short bridge, not the work. On the next action, write the smallest compiling increment for the next open step: a skeleton/new file or one localized edit. Do not design the whole implementation before acting; compile and repair in small loops.${this.behavior.negativeEvidenceLevel === "enforce" ? ` Further reconstruction will be refused once it passes ${IMPLEMENTATION_START_REFUSE_TURNS} investigation turns.` : ""}`
			: undefined;
		if (note) watch.noted = true;
		const exempt = isImplementationMutationCall(call) || TASK_TOOL_SET.has(call.name);
		return {
			// Note only: reads are never refused here. The model decides whether to investigate further.
			enforced: false,
			...(note ? { note } : {}),
		};
	}

	/** Once the pre-write investigation budget is exhausted, narrow the next turn's
	 *  offered tools too. A refusal after the fact is the backstop; hiding the
	 *  reconstruction tools is what makes the write exit salient to weak models. */
	private implementationStartLockActive(): boolean {
		if (!this.refreshImplementationStartWatch()) return false;
		// Note only: the read tools stay offered (see observeImplementationStart).
		return false;
	}

	/** Completion momentum — the one advisory the evidence fully justifies. When
	 * every step of every non-divergence task has closed on evidence, the work is
	 * factually done, but nothing in the turn stream ever SAYS so: anxious models
	 * (measured: solar-mini re-verified for 20+ turns after green, each command
	 * novel so loop control correctly never fired) keep re-confirming because no
	 * authoritative voice confirms completion. This note is evidence-readback,
	 * not prescription — it states what the ledger knows and nothing more. A
	 * model with genuine remaining work loses nothing by reading it. Fires once
	 * per green state; re-arms if the board reopens (task_replace, new tasks). */
	private momentumNoted = false;
	private replanNotes = 0;
	private lastReplanTurn = -1_000;
	/** The last executed result per call fingerprint: a repeated call is answered with it (heldResultNote). */
	private readonly lastResultByCall = new Map<string, { ok: boolean; output: string; epoch?: number }>();
	/** Advances whenever the workspace may have changed; a verification re-run at the same epoch proves nothing new. */
	private stateEpoch = 0;
	private replanDecisionNoted = false;
	/** Distinct model turns refused by the informed-replan gate; one multi-call batch is one decision. */
	private replanRefusalTurns = 0;
	private lastReplanRefusalTurn = -1_000;
	private replanExitsNoted = false;
	/** Model turn when the investigation sketch first went green and implementation replanning became owed. */
	private replanPendingSinceTurn: number | undefined;
	/** Successful mutating write-ish calls this run — the evidence test for whether implementation actually happened (file_editor views are reads, not writes). */
	private successfulMutations = 0;
	private lastMutationSeq = 0;
	/** Requested end product for this run. Writable mode only permits writes; it does not by itself make the ask implementation-shaped. */
	private runIntent: RunIntent = "implementation";
	/** Active while an implementation board has open write action. Tracks investigation turns since the last successful write (or since the board appeared, pre-first-write). */
	private implementationStartWatch: ImplementationStartWatch | undefined;
	/** Consecutive decision turns whose calls were ALL board tools while implementation write work is open. Empty/truncated turns are neutral; any external call resets. */
	private boardOnlyTurns = 0;
	private boardChurnNoted = false;
	/** Set when a step was legitimately reopened (done → in_progress after a
	 *  later verification failure) in the current batch — resets churn counting. */
	private reopenedThisBatch = false;

	/** True when a verification command — a model-run build/test or a harness
	 *  verifier result — failed at a seq after this step closed. Lazy over the
	 *  durable log so resumed runs answer identically. */
	private async verificationFailedAfterStepDone(taskId: string, stepId: string): Promise<boolean> {
		const events = await this.deps.log.read().catch(() => [] as SessionEvent[]);
		const commands = new Map<string, string>();
		let doneSeq = -1;
		let failedVerificationSeq = -1;
		for (const e of events) {
			if (e.runId !== this.deps.runId) continue;
			if (e.type === "tool.requested" && SHELL_TOOL_NAMES.has(e.name)) {
				const cmd = (e.input as { command?: unknown } | undefined)?.command;
				if (typeof cmd === "string") commands.set(e.callId, cmd);
			} else if (e.type === "step.updated" && e.taskId === taskId && e.stepId === stepId && e.to === "done") {
				doneSeq = e.seq;
			} else if (e.type === "verifier.result" && !e.ok) {
				if (e.seq > failedVerificationSeq) failedVerificationSeq = e.seq;
			} else if (e.type === "tool.finished" && !e.ok) {
				const cmd = commands.get(e.callId);
				if (cmd && isVerificationCommand(cmd) && !verificationOutcomeHidden(e.output) && e.seq > failedVerificationSeq) failedVerificationSeq = e.seq;
			}
		}
		return doneSeq >= 0 && failedVerificationSeq > doneSeq;
	}
	/** Stops refused by the integration-gap gate; the third stop pauses instead. */
	private integrationGapRefusals = 0;
	/** Serialized names of the currently-hidden tool set — one note per hide episode. */
	private hiddenToolsNoteKey = "";
	private searchDownNoted = false;
	// ---- forcing (control.steering.forcing === "enforce"; lean-force tier) ----
	/** Keep the literal request separate from injected IDE context and from resume messages. */
	private testRequest?: { seq: number; explicit: boolean };

	private recordedWritePaths(): string[] {
		return settledCalls(this.state, this.testRequest?.seq ?? this.runStartSeq).flatMap(({ call }) => {
			if (!isImplementationMutationCall(call)) return [];
			const p = (call.input as { path?: unknown } | undefined)?.path;
			return typeof p === "string" ? [p] : [];
		});
	}
	/** Successful-mutation count when a test command last ran (undefined: never this run). */
	private testRunAtMutations?: number;
	/** Successful-mutation count when the done-check nudge last fired (once per change). */
	private acceptanceNudgedAt?: number;
	/** Identical-verification streak with no successful write in between. */
	private forceVerify = { key: "", count: 0, mutations: -1 };
	/** A failed verification is open (no successful write since). */
	private forceFailedOpen = false;
	/** Read-only calls since the open failed verification. */
	private forceReadsSinceFail = 0;
	private forceEditLockNoted = false;
	/** A passing (unforced-green) verification has landed since the last successful write. */
	private greenSinceLastWrite = true;
	/** Set when a loop is detected; the next turn pauses the run instead of calling the model. */
	private forcePauseReason: string | undefined;
	/** Forcing intensity from the control matrix: enforce (l0/l1) constrains, advise (l2) notes, off (l3) observes. */
	private get forcingMode(): "enforce" | "advise" | "off" {
		const m = this.behavior.control?.steering.forcing;
		return m === "enforce" || m === "advise" ? m : "off";
	}
	private forceNotes: Array<{ rule: string; text: string }> = [];
	/** Open board steps of this run, in plan order (divergence episodes excluded). */
	private openStepTexts(): string[] {
		const ledger = this.state.ledger;
		const out: string[] = [];
		for (const id of ledger.order) {
			const t = ledger.tasks[id];
			if (!t || t.runId !== this.deps.runId || t.origin === "divergence" || t.status === "done" || t.status === "stale" || t.status === "blocked") continue;
			for (const st of t.steps) if (!stepSettled(st) && st.status !== "blocked") out.push(st.text);
		}
		return out;
	}
	/** The current plan has a test-writing step already marked done. */
	private planHasClosedTestStep(): boolean {
		const ledger = this.state.ledger;
		return ledger.order.some((id) => {
			const t = ledger.tasks[id];
			return !!t && t.runId === this.deps.runId && t.origin !== "divergence" && t.status !== "stale" && t.steps.some((st) => st.status === "done" && isTestWritingStep(st.text));
		});
	}
	/** The last two web_search results were both backend failures (successes are numbered hit lists). */
	private searchUnavailable(): boolean {
		const results = this.state.messages.filter((m): m is Extract<import("./projections").Message, { kind: "tool" }> => m.kind === "tool" && m.name === "web_search").slice(-2);
		return results.length === 2 && results.every((m) => /^web_search: /.test(m.output));
	}

	/** Enforce-level evidence: a step whose evidence is writing a source file is not done until the
	 *  code it wrote passes a verification — a write alone proves an attempt, not the step (measured
	 *  2026-12-16: the board closed "create the streaming reader" while it failed to compile for 20
	 *  turns, and forced interventions named the wrong step). The next board pass after a green
	 *  verification closes it, citing the write. */
	private awaitingGreen(step: Task["steps"][number]): boolean {
		if (this.forcingMode !== "enforce" || this.greenSinceLastWrite) return false;
		const signal = step.signal;
		return !!signal && WRITE_ISH.has(signal.tool) && /\.(java|kt|scala|ts|tsx|js|jsx|mjs|cjs|py|go|rs|cs|cpp|cc|c|h|hpp|swift|rb|php)$/i.test(signal.path ?? "");
	}
	/** The board's next open step — the reason every forced intervention names. */
	private firstOpenStep(): string | undefined {
		return this.openStepTexts()[0];
	}
	/** The open step a failure is about: the first one naming a file the failure names, else the
	 *  board's first open step. Audit F5 (2m-r5): the edit-only note named a stale reconnaissance
	 *  step ("Read ExcelReader…") while the error sat in the step that writes that file. */
	private stepForFailure(output: string): string | undefined {
		const steps = this.openStepTexts();
		const files = new Set([...output.matchAll(/([\w-]+\.(?:java|kt|ts|tsx|js|py|go|rs|cs))\b/g)].map((m) => m[1]!));
		return steps.find((t) => [...files].some((f) => t.includes(f) || t.includes(f.replace(/\.\w+$/, "")))) ?? steps[0];
	}
	private forceFailOutput = "";
	/** The user's verbatim request for this run (user.input.prompt). Never the composed message: that
	 *  carries IDE state and the repo's AGENTS.md, whose prose ("instead of constructing …") would be
	 *  mined as forbidden constructs and research queries. */
	private runPrompt?: string;
	private runTask(): string {
		return this.runPrompt ?? this.state.messages.find((m): m is Extract<import("./projections").Message, { kind: "user" }> => m.kind === "user" && m.seq > this.runStartSeq)?.text ?? "";
	}

	/**
	 * Read tools the model kept calling after repeated harness refusals
	 * (hideRefusedTools). Derived from the projection like strikes — the
	 * tool.finished stream already records every "Refused by" denial and every
	 * escape-category success, so rebuilt state reproduces the same set after
	 * recovery. A successful escape call (write, task tool, verification
	 * command) clears every counter.
	 */
	private hiddenAfterRefusal(): Set<string> {
		const counts = new Map<string, number>();
		const calls = new Map<string, ToolCall>();
		for (const m of this.state.messages) {
			if (m.kind === "assistant") for (const c of m.toolCalls) calls.set(c.callId, c);
			if (m.kind !== "tool") continue;
			if (m.ok) {
				const call = calls.get(m.callId);
				if (call && isEscapeCall(call)) counts.clear();
				continue;
			}
			if (READ_ONLY_TOOL_NAMES.has(m.name) && !LANGUAGE_INTEL_TOOLS.has(m.name) && m.output.startsWith("Refused by ")) {
				counts.set(m.name, (counts.get(m.name) ?? 0) + 1);
			}
		}
		const hidden = new Set<string>();
		for (const [name, count] of counts) if (count >= 2) hidden.add(name);
		return hidden;
	}
	private symbolFactsNotes = 0;
	/** Symbols already probed this run — a repeated compile failure on the same
	 *  invented name must not re-probe (each is a language-server round-trip). */
	/** Requirement-concept asks only; the verification ladder derives its state from the log (failureEpisode). */
	private readonly pauseAskedSignatures = new Set<string>();
	private readonly researchedSignatures = new Set<string>();
	private researchRuns = 0;
	private readonly symbolProbed = new Set<string>();
	private readonly symbolProbeAttempts = new Map<string, number>();

	/**
	 * implementation.symbol-facts: after a FAILED, non-masked model-run
	 * verification, probe the unresolved-symbol sites against the language
	 * server and emit one note with the real package members/type matches —
	 * the measured failure shape is a model inventing plausible API names
	 * (XSSFWorkbookEventReader, RowEventOnlyFilter) when the error only says
	 * "cannot find symbol". Probe-absent or parse-empty stays silent.
	 */
	/** First error-ish line of a verification failure, normalized into a stuck
	 *  signature — digits, paths and line numbers scrubbed so the SAME failure
	 *  recompiles to the same key across retries. */
	private failureSignature(output: string): string | undefined {
		// The first line naming the actual error — never a build-tool header or harness banner.
		const line = primaryErrorLine(output.replace(/^tool error: /, ""));
		if (!line || !/error|cannot find symbol|does not exist|unresolved|failed|FAILURE|Exception|Tests run/i.test(line)) return undefined;
		return line
			.trim()
			// One placeholder per path, not per segment (measured 2m-r5: "<path><path>…×13" reached the user).
			.replace(/(?:[\w.-]*\/)+[\w.-]+/g, "<path>")
			.replace(/\d+/g, "N")
			.replace(/\s+/g, " ")
			.slice(0, 120);
	}

	/** Harness-initiated reopen: the board is harness-owned FACT, and a verification
	 *  failure after a verification-shaped step closed contradicts the green state
	 *  that step certified. The reopen path existed only when the MODEL asked —
	 *  measured live 2026-12-16: kimi's board asserted "done" through 12 post-closure
	 *  test failures until the model itself noticed the lie. Scoped to run_command-
	 *  signaled steps: a verification step asserts the build/tests pass, so a later
	 *  failure directly contradicts it; writes/reads shaped steps certify artifacts,
	 *  which a failed build does not contradict. */
	private async reopenContradictedSteps(call: ToolCall, ok: boolean, output = ""): Promise<void> {
		if (ok || verificationOutcomeHidden(output)) return;
		if (!SHELL_TOOL_NAMES.has(call.name)) return;
		const command = String((call.input as { command?: unknown } | undefined)?.command ?? "");
		if (!command || !isVerificationCommand(command)) return;
		for (const id of tasksOfRun(this.state.ledger, this.deps.runId)) {
			const task = this.state.ledger.tasks[id];
			if (!task || task.origin === "divergence") continue;
			for (const step of task.steps) {
				// Read live state: an earlier step's reopen in this loop has already moved the task, so the
				// snapshot above is stale (v11: a second reopen emitted "already in_progress" and failed the run).
				const live = this.state.ledger.tasks[id];
				if (!live || live.status === "blocked") break;
				if (live.steps.find((s) => s.id === step.id)?.status !== "done") continue;
				if (!step.signal || (step.signal.tool !== "run_command" && step.signal.tool !== "start_process")) continue;
				// Family-scoped: a failing `mvn test` contradicts steps that certified
				// tests, not steps that certified compilation. Pathless signals (legacy
				// closures) certify nothing precise — any verification failure contradicts.
				if (step.signal.path && verificationFamily(step.signal.path) !== verificationFamily(command)) continue;
				if (!(await this.verificationFailedAfterStepDone(id, step.id))) continue;
				// The task must reopen before the step transition validates — a step
				// move inside a done task is rejected by the ledger (same ordering as
				// the model-initiated reopen path).
				if (this.state.ledger.tasks[id]?.status === "done") await this.emit({ type: "task.updated", id, to: "in_progress" });
				if (checkStepUpdate(this.state.ledger, id, step.id, "in_progress", [], this.state.outcomes, REOPEN_REASON).ok) {
					await this.emit({ type: "step.updated", taskId: id, stepId: step.id, to: "in_progress", callIds: [], reason: REOPEN_REASON });
					this.reopenedThisBatch = true;
				}
			}
		}
	}

	/** Positive-guidance escalation ladder (PLAN-026). Rung order: local facts
	 *  (symbol probe, upstream) → harness-side web research → a specific question
	 *  for the user. Everything here is awaited inline in the finish() path: the
	 *  model's next turn cannot race ahead of the injection — the loop's strict
	 *  phase sequencing IS the pause the design requires. A passing verification
	 *  resets every signature — resolution, not repetition, clears stuckness. */
	private async escalateFailureResearch(call: ToolCall, ok: boolean, output: string): Promise<void> {
		if (!SHELL_TOOL_NAMES.has(call.name)) return;
		// A refused verification never ran: its "failure" is the harness's own text (measured: research
		// fired on three verify-before-reconstruction refusals and searched for "mvn clean compile").
		if (!ok && /^(Refused by|Blocked:|Refused:)/.test(output)) return;
		const command = String((call.input as { command?: unknown } | undefined)?.command ?? "");
		if (!command || !isVerificationCommand(command) || verificationOutcomeHidden(output)) return;
		// A pass ends the episode for its own family only (`mvn compile` passing must not erase a recurring
		// `mvn test` failure — measured 2026-12-16: compile-pass/test-fail alternation reset the streak every
		// cycle). The episode is read back from the durable log, so a pass needs no bookkeeping here.
		if (ok) return;
		const family = verificationFamily(command);
		const signature = this.failureSignature(output);
		if (!signature) return;
		const ep = await this.failureEpisode(family, signature, call.callId);
		const count = ep.count;
		const guidance = this.behavior.control?.guidance;
		const afterFailures = guidance?.researchAfterFailures ?? 3;
		const perRun = guidance?.researchPerRun ?? 3;
		const askAfterTurns = guidance?.askAfterTurns ?? 24;
		const research = this.deps.research;

		// Behaviour rungs: the build is green but tests fail on assertions — no compiler or web answer
		// exists, the cause is in this code. Facts first (the library contracts of the calls the run wrote),
		// then a method (observe values instead of rewriting). Measured qwen 2m-r2: ~40 turns / 900k tokens
		// on one wrong library call with neither offered.
		if (isBehaviorFailure(output)) {
			if (!ep.rules.has("behavior.contracts") && (ep.behaviorCount >= Math.max(1, afterFailures - 1) || ep.turns >= Math.ceil(askAfterTurns / 3))) {
				const facts = await this.contractFactsFor(ep.writtenFiles);
				if (facts) {
					await this.noteAll([{ rule: "behavior.contracts", text: `The code compiles but the tests still fail on its behaviour. These are the documented contracts of the library calls in the code you wrote (from the library's own sources) — check each call site against its contract before changing anything else:\n${facts}` }]);
					return;
				}
			}
			if (!ep.rules.has("behavior.observe") && (ep.behaviorCount >= afterFailures || ep.turns >= Math.ceil((2 * askAfterTurns) / 3))) {
				const test = failingTestName(output);
				await this.noteAll([{ rule: "behavior.observe", text: `The same tests keep failing on behaviour (${ep.behaviorCount} runs, ${ep.turns} turns). Stop rewriting and observe instead: 1) take ${test ? `\`${test}\`` : "the simplest failing test"} and trace its input through your code; 2) add a temporary print of the intermediate values on that path (parsed indices, row/field values, what each library call returned), run only that test, and read the output; 3) the first value that differs from what the test expects is the bug — fix that line, then remove the prints. Check each library call on that path against its documented contract (get_type_api with \`member\`).` }]);
				return;
			}
		}
		const researchAvailable = !!research && perRun > 0;
		// Unresolved-symbol failures: local facts (classpath signatures, the symbol probe) are the source,
		// and only the model knows which API it meant — harness web searches on "cannot find symbol" injected
		// noise twice (measured 2026-12-16/17). So the harness suggests documentation lookup instead, once.
		if (researchAvailable && count === afterFailures && !ep.rules.has("research.suggest") && /cannot find symbol|package \S+ does not exist|cannot be resolved|Cannot find (name|module)|has no exported member/.test(output)) {
			const symbol = extractUnresolvedSymbols(output)[0]?.symbol;
			const canSearch = this.turnTools.has("web_search") && !this.searchUnavailable();
			await this.noteAll([{ rule: "research.suggest", text: `The same unresolved-symbol error has repeated ${count} times${symbol ? ` (${symbol})` : ""}: that name is not on the project's classpath as written. Check the real signatures in the Facts section${canSearch ? `, and if you need the library's documentation for the right class or method, look it up with web_search (for example "<library> <class> <method> javadoc")` : ""}. Use an API that exists, not a guess.` }]);
			return;
		}
		// Harness-side web research, once per signature and capped per run (both read from the log). Language-
		// rule and assertion failures are not knowledge gaps the web can fill (audit F2) — they skip this rung.
		if (researchAvailable && count === afterFailures && !ep.researched && !webResearchUseless(output) && ep.runResearch < perRun) {
			this.researchedSignatures.add(signature);
			this.researchRuns = ep.runResearch + 1;
			const sites = extractUnresolvedSymbols(output);
			const commandCore = command.replace(/^\s*cd\s+\S+\s*&&\s*/, "").split("|")[0].trim();
			const subject = sites[0]?.symbol
				?? (/[a-z][\w]*(\.[A-Za-z][\w]*){2,}/.exec(output)?.[0])
				?? (/[A-Z][\w]+(\.[A-Z][\w]+)+/.exec(output)?.[0])
				?? commandCore.split(/\s+/).slice(0, 3).join(" ");
			const errorLines = output.split("\n").filter((l) => /error|cannot|symbol|failed/i.test(l)).slice(0, 5).join("\n");
			const goal = (this.state.messages.find((m): m is Extract<import("./projections").Message, { kind: "user" }> => m.kind === "user" && m.seq > this.runStartSeq)?.text ?? "").slice(0, 300);
			const language = /\.java\b|pom\.xml|maven|\bmvn\b/.test(output + command) ? "java" : undefined;
			await this.emit({ type: "research.requested", subject, trigger: `${count} consecutive failures: ${signature}`, signature });
			const t0 = Date.now();
			let result;
			try {
				const attempted = this.attemptedClassQuery(output);
				result = await research!.research({ subject, goal, evidence: errorLines, ...(attempted ? { searchTerms: [attempted, `${subject.split(".").pop()} ${attempted.split(" ")[1] ?? ""}`.trim()] } : {}), ...(language ? { language } : {}) });
			} catch {
				result = undefined;
			}
			const latencyMs = Date.now() - t0;
			await this.emit({
				type: "research.facts",
				subject,
				source: result?.source === "web" ? "web" : "none",
				facts: result?.facts ?? "",
				citations: result?.citations ?? [],
				latencyMs,
				signature,
			});
			// An excerpt that is not about the failing subject is dropped, not framed as a lead: the
			// model pays its bytes on every replayed turn. The research event still records it.
			if (result?.facts && researchRelevant(result.facts, subject)) {
				await this.noteAll([
					{
						rule: "research.facts",
						text: `${researchFraming(result.facts, subject)} ${result.facts}${result.citations.length ? ` Sources: ${result.citations.join(", ")}` : ""}`,
					},
				]);
			}
			return;
		}

		// Last rung: the user is the cheapest oracle. Reached by repetition (the same failure kept recurring
		// past every earlier rung's chance) OR by cost (turns sunk into this unresolved episode) — weak models
		// verify rarely, so repetition alone never got here (measured: 1 question in 484 recorded runs). It is
		// asked through user.question, the same channel as ask_user, so the chat shows a question, not a
		// limit stop; the user's reply resumes the run with the answer. Once per episode.
		if (!ep.asked && (count >= afterFailures + 3 || ep.turns >= askAfterTurns)) {
			if (ep.researched || ep.rules.has("research.suggest")) {
				// Once per run, durably (resumes construct fresh instances — measured 10x in one qwen run).
				await this.seedNoteBudgets();
				if (!(this.noteRuleTotals.get("research.exhausted") ?? 0)) await this.noteAll([{ rule: "research.exhausted", text: "Local facts and web research have not cleared this failure — the run is paused with a question for the user." }]);
			}
			const question = this.stuckQuestion(command, output, ep);
			await this.emit({ type: "user.question", questions: [{ question, options: ["Keep trying a different approach", "Stop here — I'll take it from here"] }] });
			// The same post-batch path as ask_user: an unattended host may answer in-loop (eval jobs), else the
			// run pauses on the question and the user's reply resumes it.
			this.userAsked = true;
			this.askedQuestion = question;
		}
	}

	/** The unresolved failure episode of one verification family, read from the durable log: everything
	 *  since that family's last real pass in this run. Log-derived on purpose — resumes construct fresh loop
	 *  instances, and in-memory counters restarted every episode from zero. */
	private async failureEpisode(family: string, signature: string, currentCallId: string): Promise<{
		count: number; behaviorCount: number; failures: number; turns: number; asked: boolean; researched: boolean; runResearch: number; rules: Set<string>; writtenFiles: string[];
	}> {
		let events: readonly SessionEvent[] = [];
		try {
			events = await this.deps.log.read();
		} catch {
			events = [];
		}
		const calls = new Map<string, ToolCall>();
		let start: number | undefined;
		let count = 0;
		let behaviorCount = 0;
		let failures = 0;
		let turns = 0;
		let startTurn = 0;
		let asked = false;
		let researched = false;
		let runResearch = 0;
		let sawCurrent = false;
		const rules = new Set<string>();
		const written = new Set<string>();
		for (const e of events) {
			if (e.seq <= this.runInputSeq) continue;
			if (e.type === "model.response") {
				turns++;
				for (const c of e.toolCalls) calls.set(c.callId, c);
			} else if (e.type === "research.requested") {
				runResearch++;
				if (e.signature === signature) researched = true;
			} else if (e.type === "steer.note" && start !== undefined && e.seq >= start) {
				rules.add(e.rule);
			} else if (e.type === "user.question" && start !== undefined && e.seq >= start) {
				asked = true;
			} else if (e.type === "tool.finished") {
				const call = calls.get(e.callId);
				if (!call) continue;
				if (e.ok && WRITE_ISH.has(call.name)) for (const p of writeTargetPaths(call.input)) written.add(this.deps.workspaceRoot ? normWorkspacePath(p, this.deps.workspaceRoot) : p);
				if (!SHELL_TOOL_NAMES.has(call.name)) continue;
				const cmd = String((call.input as { command?: unknown } | undefined)?.command ?? "");
				if (!cmd || !isVerificationCommand(cmd) || verificationFamily(cmd) !== family) continue;
				if (/^(Refused by|Blocked:|Refused:)/.test(e.output) || verificationOutcomeHidden(e.output)) continue;
				if (e.callId === currentCallId) sawCurrent = true;
				if (e.ok) {
					start = undefined;
					count = behaviorCount = failures = 0;
					asked = false;
					rules.clear();
					continue;
				}
				if (start === undefined) {
					start = e.seq;
					startTurn = turns;
				}
				failures++;
				if (this.failureSignature(e.output) === signature) count++;
				if (isBehaviorFailure(e.output)) behaviorCount++;
			}
		}
		if (!sawCurrent) {
			// The current result not yet in the log (a host whose append lags): count it here.
			if (start === undefined) startTurn = turns;
			failures++;
			count++;
		}
		return { count, behaviorCount, failures, turns: turns - startTurn, asked, researched, runResearch, rules, writtenFiles: [...written] };
	}

	/** Library contracts for the files the run wrote: the host's probe, else the local sources-jar reader. */
	private async contractFactsFor(files: readonly string[]): Promise<string | undefined> {
		if (!files.length) return undefined;
		try {
			if (this.deps.contractFacts) return await this.deps.contractFacts(files);
			if (this.deps.workspaceRoot) return await libraryContractFacts(this.deps.workspaceRoot, files);
		} catch {
			return undefined;
		}
		return undefined;
	}

	/** The question for the user, in user language: what keeps failing, for how long, and what was tried. */
	private stuckQuestion(command: string, output: string, ep: { failures: number; turns: number; rules: Set<string>; researched: boolean }): string {
		const check = command.replace(/^\s*cd\s+\S+\s*&&\s*/, "").split(/\s*(?:\||2>&1)/)[0]!.trim().slice(0, 80);
		const digest = stuckFailureSummary(output.replace(/^tool error: /, ""));
		const tried = [
			ep.rules.has("behavior.contracts") ? "checked the library calls against their documentation" : "",
			ep.rules.has("behavior.observe") ? "asked for the intermediate values to be traced" : "",
			ep.researched || ep.rules.has("research.facts") ? "looked the error up online" : "",
			ep.rules.has("research.suggest") ? "pointed it to the library's documentation" : "",
			ep.rules.has("implementation.symbol-facts") || ep.rules.has("classpath.facts") ? "looked up the real API signatures" : "",
		].filter(Boolean);
		return `I'm stuck: \`${check}\` has failed ${ep.failures} time${ep.failures === 1 ? "" : "s"} over ${ep.turns} turn${ep.turns === 1 ? "" : "s"}${digest ? ` (${digest})` : ""}${tried.length ? `, and I've already ${tried.join(", ")}` : ""}. Do you know what's wrong, or have a hint on where to look?`;
	}

	/** The model's own wrong idea, as a search query: the class it actually tried (named in its last failed
	 *  build) plus the task's verb. Measured 2026-12-16: "SXSSF reading" found the 31-vote answer that
	 *  corrects exactly that mistake, where queries built from the task alone found off-topic answers. */
	private attemptedClassQuery(output?: string, exclude: readonly string[] = []): string | undefined {
		const source = output ?? [...this.state.messages].reverse().find((m): m is Extract<import("./projections").Message, { kind: "tool" }> =>
			m.kind === "tool" && !m.ok && SHELL_TOOL_NAMES.has(m.name) && !/^(Refused by|Blocked:|Refused:)/.test(m.output) && /ERROR|error:/.test(m.output))?.output;
		if (!source) return undefined;
		const { fqcns, simple } = classesInCompileErrors(source);
		// The attempted class is the unresolved one (javac's "symbol: class X"), never the project's own
		// class the error is located in ("location: class x.Reader").
		const symbolClasses = [...source.matchAll(/symbol:\s+class\s+([A-Z][\w]*)/g)].map((m) => m[1]!);
		const ownClasses = new Set(this.deps.workspaceRoot ? listWorkspaceFiles(this.deps.workspaceRoot).map((f) => f.split("/").pop()!.replace(/\.\w+$/, "")) : []);
		const candidates = [...symbolClasses, ...fqcns.map((f) => f.split(".").pop()!), ...simple].filter((c) => !exclude.includes(c) && !ownClasses.has(c) && !/^(String|Object|Integer|List|Map|Exception|IOException)$/.test(c));
		const full = candidates[0];
		if (!full) return undefined;
		// Leading acronym when there is one (SXSSFWorkbook → SXSSF): titles name the concept, and the
		// search matches whole words ("Apache POI Streaming (SXSSF) for Reading").
		const cls = /^[A-Z]{3,}(?=[A-Z][a-z])/.exec(full)?.[0] ?? full;
		const verb = /\b(read|reader|reading|parse|parsing|stream|streamed|streaming)\b/i.test(this.runTask()) ? "reading" : "";
		return `${cls} ${verb}`.trim();
	}

	/**
	 * Concept research for a requirement the model is not meeting (once per requirement, within the tier's
	 * research cap). Two triggers share it: the revert guard refusing the same requirement twice, and the
	 * done-criteria check reporting "build green, requirement still unmet" twice (measured 2026-12-16: that
	 * note fired twice and was ignored while qwen spent 25 more turns on SXSSFWorkbook).
	 */
	private async researchRequirementConcept(requirement: string, construct: string, trigger: string): Promise<void> {
		const signature = `requirement: ${requirement}`;
		const research = this.deps.research;
		const perRun = this.behavior.control?.guidance.researchPerRun ?? 3;
		if (!research || perRun <= 0 || this.researchRuns >= perRun || this.researchedSignatures.has(signature)) return;
		this.researchedSignatures.add(signature);
		this.researchRuns++;
		const task = this.runTask();
		// The task usually names the intended approach ("Use Apache POI streaming/XSSF event reader APIs…").
		const approach = task.split(/(?<=[.!?])\s+/).find((s) => /\b(use|using|via|with)\b/i.test(s) && /[A-Z][\w]+|api|library|reader|stream/i.test(s)) ?? task.slice(0, 200);
		const language = /\.java\b|\bjava\b|maven|\bmvn\b|POI/i.test(task + construct) ? "java" : undefined;
		// Concise search terms from the task's own approach — never the forbidden construct.
		const techWords = [...new Set((approach.match(/[A-Za-z][\w-]*/g) ?? []).filter((w) => /^[A-Z]/.test(w) || /^(streaming|stream|event|events|sax|reader|iterator|rows?|api|parser|cursor|lazy|chunked?)$/i.test(w)).filter((w) => !/^(Use|Using|Done|The|Add|Rework)$/.test(w)))].slice(0, 7);
		const artifact = (task.match(/\b(xlsx|csv|json|xml|pdf|docx|parquet)\b/i)?.[1] ?? "").toLowerCase();
		const forbiddenId = construct.match(/new\s+([A-Z][\w]*)/)?.[1] ?? construct.split(/[\s(=]/).find((w) => /^[A-Z]/.test(w)) ?? "";
		const attempted = this.attemptedClassQuery(undefined, forbiddenId ? [forbiddenId] : []);
		const searchTerms = [
			...(attempted ? [attempted] : []),
			`${language ?? ""} ${techWords.join(" ")} read ${artifact} example`.replace(/\s+/g, " ").trim(),
			// The rejected class plus the goal finds the canonical correction ("why not X for large files").
			...(forbiddenId ? [`${forbiddenId} large ${artifact} streaming memory`.replace(/\s+/g, " ").trim()] : []),
			`${language ?? ""} ${techWords.slice(0, 4).join(" ")} large ${artifact} without loading whole file`.replace(/\s+/g, " ").trim(),
		];
		const subject = techWords.join(" ") || approach.slice(0, 80);
		await this.emit({ type: "research.requested", subject, trigger, signature });
		const t0 = Date.now();
		let result;
		try {
			result = await research.research({ subject, goal: task.slice(0, 300), evidence: `Forbidden by the task: ${requirement}.`, searchTerms, ...(forbiddenId ? { avoid: [forbiddenId] } : {}), ...(language ? { language } : {}) });
		} catch {
			result = undefined;
		}
		await this.emit({ type: "research.facts", subject, source: result?.source === "web" ? "web" : "none", facts: result?.facts ?? "", citations: result?.citations ?? [], latencyMs: Date.now() - t0, signature });
		if (result?.facts)
			await this.noteAll([{ rule: "research.facts", text: `Harness research — how to do this without ${construct.split("(")[0]!.trim()} (the task forbids it: "${requirement}"). Use this approach: ${result.facts}${result.citations.length ? ` Sources: ${result.citations.join(", ")}` : ""}` }]);
	}

	/** Done-criteria notes seen this run ("build green, requirement still unmet"). */
	private doneCriteriaNotes = 0;
	/** Refusals per forbidden requirement — the stuck signal when no build is even being attempted. */
	private requirementRefusals = new Map<string, number>();
	/**
	 * Requirement-stuck ladder (measured 2026-12-16, qwen l1: 10 consecutive no-revert refusals — it
	 * swapped XSSFWorkbook for SXSSFWorkbook, a streaming WRITE API, then only knew the forbidden way
	 * back). Repeated refusals are a concept gap, not a facts gap: the 2nd refusal researches the
	 * approach the task asks for; if refusals continue 3 more times after that, the run pauses with
	 * the specific question — the user is the cheapest oracle. Returns true when the run paused.
	 */
	private async escalateRequirementStuck(requirement: string, construct: string): Promise<boolean> {
		const count = (this.requirementRefusals.get(requirement) ?? 0) + 1;
		this.requirementRefusals.set(requirement, count);
		const signature = `requirement: ${requirement}`;
		if (count === 2) {
			await this.researchRequirementConcept(requirement, construct, `${count} refusals: ${signature}`);
			return false;
		}
		if (count >= 5 && !this.pauseAskedSignatures.has(signature)) {
			this.pauseAskedSignatures.add(signature);
			await this.emit({ type: "steer.note", rule: "force.requirement-stuck", text: `The model keeps reaching for ${construct.split("(")[0]!.trim()}, which the task forbids, and has not found another way — stopped and waiting.` });
			// The batch path pauses with stopReason once the gate returns "stop".
			this.stopReason = `needs input: the task requires "${requirement}", but the model keeps trying to use ${construct.split("(")[0]!.trim()} and has not found a working alternative${this.researchedSignatures.has(signature) ? " even after harness research" : ""}. What approach or API should it use?`;
			return true;
		}
		return false;
	}

	/** Workspace text of a file before a write, keyed by call, so the structure check can compare. */
	private structureBefore = new Map<string, { rel: string; text: string | undefined }>();
	private structureNotes = 0;

	private snapshotForStructure(call: ToolCall): void {
		if (!this.deps.workspaceRoot || !WRITE_ISH.has(call.name)) return;
		const input = call.input as { path?: unknown } | undefined;
		if (typeof input?.path !== "string") return;
		const rel = normWorkspacePath(input.path, this.deps.workspaceRoot);
		this.structureBefore.set(call.callId, { rel, text: readWorkspaceText(this.deps.workspaceRoot, rel) });
	}

	/** An edit that changes a file's bracket balance, drops a declaration or an import, or leaves a
	 *  string/comment open gets a note naming the change, before the model's next turn. Notes only. */
	private async noteStructure(call: ToolCall, ok: boolean): Promise<void> {
		const before = this.structureBefore.get(call.callId);
		this.structureBefore.delete(call.callId);
		if (!ok || !before || !this.deps.workspaceRoot || this.structureNotes >= 8) return;
		const after = readWorkspaceText(this.deps.workspaceRoot, before.rel);
		if (after === undefined || after === before.text) return;
		const issues = structureIssues(before.rel, before.text, after);
		if (!issues.length) return;
		this.structureNotes++;
		await this.emit({
			type: "steer.note",
			rule: "implementation.structure",
			text: `Your edit to ${before.rel} changed its structure: ${issues.join("; ")}. Check that this is what you meant; the build will confirm it.`,
		});
	}

	private conflictsNoted = new Set<string>();

	/** After a write to a test file, a unit the run's tests expect at two precisions gets named once per unit:
	 *  no single formatting rule satisfies both, so the conflict is the fact, not the next formatter guess. */
	private async noteUnitConflicts(call: ToolCall, ok: boolean): Promise<void> {
		if (!ok || !this.deps.workspaceRoot || !WRITE_ISH.has(call.name)) return;
		const input = call.input as { path?: unknown } | undefined;
		if (typeof input?.path !== "string" || !isTestSourcePath(normWorkspacePath(input.path, this.deps.workspaceRoot))) return;
		const fresh = unitPrecisionConflicts(this.deps.workspaceRoot).filter((c) => !this.conflictsNoted.has(c.unit));
		const quantity = unitQuantityConflicts(this.deps.workspaceRoot).filter((q) => !this.conflictsNoted.has(`bytes:${q.bytes}`));
		if (!fresh.length && !quantity.length) return;
		for (const c of fresh) this.conflictsNoted.add(c.unit);
		for (const q of quantity) this.conflictsNoted.add(`bytes:${q.bytes}`);
		const written = normWorkspacePath(input.path, this.deps.workspaceRoot);
		const quantityTexts = quantity.map((q) => {
			const rows = q.variants.map((v) => `  - ${v.path}:${v.line} (${v.unit}):\n    ${v.text}`).join("\n");
			return `Your tests spell the same size (${q.bytes} bytes) in different units:\n${rows}\nOne formatting rule returns one unit for a byte count, so these expectations cannot all hold. Choose one unit for ${q.bytes} bytes and make every expectation above agree with it.`;
		});
		await this.emit({
			type: "steer.note",
			rule: "implementation.test-conflict",
			text: [...fresh.map((c) => {
				const rows = c.variants.map((v) => `  - ${v.path}:${v.line} (${v.decimals} decimal${v.decimals === 1 ? "" : "s"}):\n    ${v.text}`).join("\n");
				// The formatter is shared, and the expectations that already ship pin behaviour that must not change.
				// When exactly one precision comes from a test that was NOT just written, that precision is the rule:
				// name it, and say which new expectations to change. Otherwise the conflict is between existing tests.
				const existing = c.variants.filter((v) => normWorkspacePath(v.path, this.deps.workspaceRoot) !== written);
				const precisions = new Set(existing.map((v) => v.decimals));
				if (existing.length && precisions.size === 1) {
					const rule = existing[0]!;
					const changed = c.variants.filter((v) => v.decimals !== rule.decimals);
					return `Your new test expects ${c.unit} values at ${changed[0]?.decimals ?? "a different"} decimal${changed[0]?.decimals === 1 ? "" : "s"}, but the existing tests already pin ${rule.decimals} decimal${rule.decimals === 1 ? "" : "s"} (${rule.path}:${rule.line}). The formatter is shared, so ${c.unit} values use ${rule.decimals} decimal${rule.decimals === 1 ? "" : "s"}. Change your new expectation${changed.length === 1 ? "" : "s"} to match:\n${changed.map((v) => `  - ${v.path}:${v.line}: ${v.text}`).join("\n")}`;
				}
				return `Your tests expect ${c.unit} values at different precision. One formatting rule cannot produce all of these expectations:\n${rows}\nChoose one rule for ${c.unit} values, then make every expectation above agree with it.`;
			}), ...quantityTexts].join("\n\n"),
		});
	}

	private contractsNoted = new Set<string>();
	private contractNotes = 0;

	/** A write that declares a function/type, or introduces a literal, that the repo's tests already
	 *  call or assert gets those test lines as a fact, once per name/value per run. Notes only. */
	private async noteExistingContracts(call: ToolCall, ok: boolean): Promise<void> {
		if (!ok || !this.deps.workspaceRoot || !WRITE_ISH.has(call.name) || this.contractNotes >= 6) return;
		const input = call.input as { path?: unknown; content?: unknown; new_text?: unknown; edits?: unknown } | undefined;
		const edits = Array.isArray(input?.edits) ? (input!.edits as Array<{ new_text?: unknown }>).map((e) => e?.new_text) : [];
		const text = [input?.content, input?.new_text, ...edits].filter((v): v is string => typeof v === "string").join("\n");
		if (!text) return;
		const written = typeof input?.path === "string" ? normWorkspacePath(input.path, this.deps.workspaceRoot) : "";
		const facts = writtenFacts(text, written);
		const fresh = {
			symbols: facts.symbols.filter((v) => !this.contractsNoted.has(`s:${v}`)),
			quoted: facts.quoted.filter((v) => !this.contractsNoted.has(`q:${v}`)),
			sizes: facts.sizes.filter((v) => !this.contractsNoted.has(`z:${v.value}${v.unit}`)),
		};
		for (const v of fresh.symbols) this.contractsNoted.add(`s:${v}`);
		for (const v of fresh.quoted) this.contractsNoted.add(`q:${v}`);
		for (const v of fresh.sizes) this.contractsNoted.add(`z:${v.value}${v.unit}`);
		const found = existingTestContracts(this.deps.workspaceRoot, fresh, 4);
		if (!found.length) return;
		this.contractNotes++;
		await this.emit({
			type: "steer.note",
			rule: "implementation.existing-contract",
			text: `Existing tests pin behavior this write touches: ${found.map((f) => `${f.path}:${f.line} (${f.why}) "${f.text}"`).join("; ")}. Keep those expectations true, or change the test deliberately; do not flip the code back and forth between them.`,
		});
	}

	private neverThrownNotes = 0;
	private neverThrownNoted = new Set<string>();

	/** A failed build says a catch clause can never run. The fix depends on the try body's callee
	 *  (its throws clause), which the workspace states exactly — give it, so the model does not guess. */
	private async noteNeverThrown(call: ToolCall, ok: boolean, output: string): Promise<void> {
		if (ok || this.neverThrownNotes >= 4 || !SHELL_TOOL_NAMES.has(call.name)) return;
		const command = String((call.input as { command?: unknown } | undefined)?.command ?? "");
		if (!command || !isVerificationCommand(command)) return;
		const facts = (await neverThrownFacts(this.deps.workspaceRoot ?? "", output)).filter((f) => !this.neverThrownNoted.has(f));
		if (!facts.length) return;
		for (const f of facts) this.neverThrownNoted.add(f);
		this.neverThrownNotes++;
		await this.emit({
			type: "steer.note",
			rule: "implementation.never-thrown",
			text: `Facts from the workspace for the failing catch: ${facts.join(" ")} Change the catch or the callee's declaration so they agree; the build will not accept a catch for an exception nothing throws.`,
		});
	}

	private async noteSymbolFacts(call: ToolCall, ok: boolean, output: string): Promise<void> {
		const probe = this.deps.symbolProbe;
		if (!probe || ok || this.symbolFactsNotes >= 6) return;
		if (!SHELL_TOOL_NAMES.has(call.name)) return;
		const command = String((call.input as { command?: unknown } | undefined)?.command ?? "");
		// Masking only makes a PASS untrusted — a masked command that failed
		// still provably failed, and solar pipes every compile through
		// tail/grep/head (run ee9051a5: 9/9 masked → zero probes fired).
		if (!command || !isVerificationCommand(command)) return;
		const sites = extractUnresolvedSymbols(output);
		if (!sites.length) return;
		const items: string[] = [];
		let probeMs = 0;
		for (const site of sites.slice(0, 3)) {
			const rel = normWorkspacePath(site.path, this.deps.workspaceRoot);
			const keys = [site.symbol ? `sym:${site.symbol}` : undefined, `loc:${rel}:${site.line}`].filter((k): k is string => k !== undefined);
			// `symbolProbed` is the definitive-answer cache (facts found — the classpath
			// cannot change mid-run). `symbolProbeAttempts` separately caps retries at 2:
			// a cold-language-server timeout or error must not permanently blacklist the
			// symbol, which consuming the key before probing did (run 7a84ceaf).
			if (keys.some((k) => this.symbolProbed.has(k))) continue;
			if (keys.every((k) => (this.symbolProbeAttempts.get(k) ?? 0) >= 2)) continue;
			for (const k of keys) this.symbolProbeAttempts.set(k, (this.symbolProbeAttempts.get(k) ?? 0) + 1);
			const t0 = Date.now();
			let facts;
			let errored = false;
			try {
				facts = await probe.resolve({
					path: rel,
					line: site.line,
					...(site.symbol ? { symbol: site.symbol } : {}),
					...(site.locationClass ? { locationClass: site.locationClass } : {}),
				});
			} catch {
				errored = true;
			}
			const latency = Date.now() - t0;
			probeMs += latency;
			await this.emit({
				type: "symbol.probe",
				path: rel,
				line: site.line,
				...(site.symbol ? { symbol: site.symbol } : {}),
				outcome: errored ? "error" : facts ? "facts" : "empty",
				latencyMs: latency,
				...(facts?.packageMembers ? { members: facts.packageMembers.members.length } : {}),
				...(facts?.receiverMembers ? { receiverMembers: facts.receiverMembers.members.length } : {}),
				...(facts?.matches ? { matches: facts.matches.length } : {}),
			});
			if (!facts) continue;
			for (const k of keys) this.symbolProbed.add(k);
			const sym = site.symbol ?? "?";
			// A member that exists on another class and is not in scope needs an import, not a new name.
			const staticHit = facts.staticImports?.find((s) => s.name === sym);
			if (staticHit) {
				items.push(`${rel}:${site.line} ${sym}: not in scope here; it is a static member of ${staticHit.qualifier} — add \`import static ${staticHit.qualifier}.${sym};\`.`);
				continue;
			}
			let item = `${rel}:${site.line} ${sym}:`;
			if (facts.receiverMembers) {
				const { receiver, members } = facts.receiverMembers;
				item += ` ${receiver} members: ${members.slice(0, 60).join(", ")}`;
				if (sym !== "?" && !members.includes(sym)) item += ` — ${sym} does not exist there`;
			}
			if (facts.packageMembers) {
				const { pkg, members } = facts.packageMembers;
				item += ` package ${pkg} contains ${members.slice(0, 60).join(", ")}`;
				if (sym !== "?" && !members.includes(sym)) item += ` — ${sym} does not exist there`;
			}
			if (facts.matches?.length)
				item += `; types named like ${sym}: ${facts.matches.map((m) => (m.container ? `${m.container}.${m.name}` : m.name)).slice(0, 10).join(", ")}`;
			items.push(item);
		}
		if (!items.length) return;
		this.symbolFactsNotes++;
		await this.emit({
			type: "steer.note",
			rule: "implementation.symbol-facts",
			text: `Language-server facts (from the project's real classpath) for the failing symbols: ${items.join(" ")} Use only these names; do not guess another class.`,
			latencyMs: probeMs,
		});
	}

	private async noteCompletionMomentum(): Promise<void> {
		const ids = tasksOfRun(this.state.ledger, this.deps.runId).filter((id) => this.state.ledger.tasks[id]?.origin !== "divergence");
		const withSteps = ids.filter((id) => (this.state.ledger.tasks[id]?.steps.length ?? 0) > 0);
		if (!withSteps.length) return;
		const allStepsDone = withSteps.every((id) => this.state.ledger.tasks[id]!.steps.every((st) => st.status === "done"));
		if (!allStepsDone) {
			this.momentumNoted = false;
			return;
		}
		if (this.momentumNoted) return;
		// Investigation-first (PLAN-021): whether a green sketch owes a second
		// board depends on the requested deliverable, not on writable mode alone.
		// Exploration/answer tasks ARE the investigation, so momentum is correct
		// for them. Implementation tasks owe write/edit action; operation tasks owe
		// command execution. Signals are only the machine-close optimization —
		// natural-language action verbs also count as actionability here.
		const hasImplementationAction = withSteps.some((id) =>
			this.state.ledger.tasks[id]!.steps.some((st) => stepHasImplementationAction(st)),
		);
		const hasOperationAction = withSteps.some((id) =>
			this.state.ledger.tasks[id]!.steps.some((st) => stepHasOperationAction(st)),
		);
		// Evidence over text: implementation-shaped step verbs ("plan the implementation",
		// "draft the refactor") can cascade-close on read evidence alone, so a board that
		// merely TALKS about implementation satisfies the action check vacuously while
		// nothing was ever written. A green board with zero successful mutations is a
		// reconnaissance sketch regardless of what the step text claims — the write work
		// still owes planning and execution.
		const investigationSketch = this.isWritable() &&
			((this.runIntent === "implementation" && (!hasImplementationAction || this.successfulMutations === 0)) || (this.runIntent === "operation" && !hasOperationAction));
		const turn = this.state.counters.turns;
		if (investigationSketch) {
			this.replanPendingSinceTurn ??= turn;
			if (this.replanNotes < 2) {
				if (turn - this.lastReplanTurn >= 3) {
					const reminder = this.replanNotes > 0;
					this.replanNotes += 1;
					this.lastReplanTurn = turn;
					const operation = this.runIntent === "operation";
					const text = operation
						? `${reminder ? "Reminder: " : ""}The investigation is complete, but the requested execution has not been planned yet — this board was the reconnaissance sketch only. Now replan with evidence, in one task_replace call: concrete operation/verification steps naming the commands to run, informed by what you found. Then execute that plan and report the results. If the needed command or prerequisite does not exist, ask_user or finish with a clear mismatch report.${reminder ? " Continuing broad reconnaissance is not one of the exits." : ""}`
						: `${reminder ? "Reminder: " : ""}The investigation is complete, but no implementation action exists yet — this board was the reconnaissance sketch only. Now replan with evidence, in one task_replace call: a flat set of tasks that actually do the work — modify the production target(s) the ask names, add or update the tests that prove it, run compile/tests, and repair failures — each with concrete write/edit/create/refactor steps and verification commands informed by what you actually found in the workspace. Before the task_replace, read the existing tests of each file the ask changes and list the expectations they already pin (values, formats, counts, test names). For each one, state in the plan whether it stays or changes and why; a change the ask did not request must be called out, not made silently. Encode the ask's requirements as acceptance checks and step text on the tasks that do the work, never as a separate task whose only job is restating requirements — a task with no signaled implementation step can never close, and anything depending on it deadlocks instead of executing. Shape implementation as small compiling increments — a skeleton or localized edit first, then one concern at a time — not one giant rewrite. Acceptance commands must exercise the changed behavior: running tests that cover the new code, never compile-only or test-skipping invocations — and when the ask states structural done-criteria (a construct that must not appear, an API that must be used), encode them as failure-closed checks joined with && (e.g. ! grep -q forbidden path && mvn test). Include the test-writing step before the final verification step. Use fresh task ids (t1, t2…), not the sketch's inv- ids. Then execute that plan. If the evidence instead shows the asked-for code or workspace does not exist, do not invent it: ask_user which workspace/version they meant, or finish with a clear mismatch report naming what is absent.${reminder ? " Continuing broad reconnaissance is not one of the exits." : ""}`;
					await this.emit({
						type: "steer.note",
						rule: "informed.replan",
						text,
					});
				}
				return;
			}
			// After the second reminder, give the model a short chance to answer it;
			// then state the decision point once in completion-shaped language. Unlike
			// generic momentum, this does not imply the asked-for change exists: the
			// honest no-write exit is an explicit mismatch/no-change report.
			if (turn - this.lastReplanTurn < 3) return;
			if (!this.replanDecisionNoted) {
				this.replanDecisionNoted = true;
				await this.emit({
					type: "steer.note",
					rule: "informed.replan.decision",
					text: this.runIntent === "operation"
						? "The reconnaissance board is complete, but completing it is not the requested execution. Do not summarize this as completion. Choose exactly one endgame now: task_replace the informed execution board and run it; ask_user which prerequisite or target they meant; or finish with an explicit mismatch report naming the evidence and what is absent."
						: "The reconnaissance board is complete, but completing it is not implementation progress. Do not summarize this as a completed change. Choose exactly one endgame now: task_replace the informed implementation board and execute it; ask_user which workspace/version or prerequisite they meant; or finish with an explicit mismatch/no-change report naming the evidence and what is absent.",
				});
			}
			return;
		}
		this.momentumNoted = true;
		// Plan-mode inversion (PLAN-021 stage 2): a green board here is a finished
		// reconnaissance sketch — the deliverable document does not exist yet.
		// Momentum's summarize-and-finish is never correct advice in plan mode
		// (save_plan ends the run, so every pre-delivery turn is unfinished), so
		// the only advisory is the authorship direction, bounded like the others.
		if (this.isPlanMode()) {
			if (this.replanNotes >= 2) return;
			this.replanNotes += 1;
			const mirrorWarning = this.deps.modelTraits?.includes("board-mirrorer")
				? " Remember the hard rule: no task ids, step ids, or board statuses anywhere in it — documents containing them are rejected."
				: "";
			await this.emit({
				type: "steer.note",
				rule: "plan.authorship",
				text: "The investigation is complete — everything the plan needs is now in the evidence you gathered. Write the plan document now: the informed assessment, the proposal, and how it will be verified, grounded in what you actually found — then save it with save_plan. The document is the deliverable; the run ends when it is saved." + mirrorWarning,
			});
			return;
		}
		// Report the evidence state honestly: acceptance-command tasks formally
		// verify at closeout, but a passing run of the acceptance command during
		// the work is evidence worth stating — it is often the step evidence itself.
		// Momentum may say "finish" only when every acceptance check has passed. Otherwise the
		// pending checks are named as still open: they run at finish, and a failure means the work is
		// not done (csv-solar-v15 seq 184: "nothing further changes the outcome" with 2 of 6 checks
		// unverified kept the run going on a stale premise).
		// Only command acceptance is a check the harness runs at finish; a sketch or no-acceptance task never is.
		const pending = withSteps.filter((id) => this.state.ledger.tasks[id]?.acceptance?.kind === "command" && !this.state.ledger.verified.includes(id));
		if (pending.length === 0) {
			await this.emit({
				type: "steer.note",
				rule: "completion.momentum",
				text: "Every step on the board is complete, and all acceptance checks have passed. If you were about to re-verify what already passed, you don't need to: summarize what you did for the user and finish.",
			});
			return;
		}
		const names = pending.map((id) => {
			const acc = this.state.ledger.tasks[id]?.acceptance;
			return acc?.kind === "command" ? `\`${acc.command}\`` : id;
		}).join(", ");
		await this.emit({
			type: "steer.note",
			rule: "completion.momentum",
			text: `Every step on the board is complete, but ${pending.length} acceptance check(s) have not passed yet: ${names}. The harness runs them when you finish. If one fails, the work is not done: repair from its output. Do not re-run checks that already passed.`,
		});
	}

	/**
	 * Harness close-out at StopCheck: the model said it is done, so the harness
	 * verifies the board itself. A task is eligible once no open step still
	 * waits on a signal — its acceptance check then covers any remaining
	 * unsignaled steps. Open signaled steps must complete during work; they are
	 * never force-closed, so a premature finish just refuses without spending
	 * an acceptance run.
	 */
	/** True when this run's tools can fire a step signal (read_files counts for read_file signals). */
	private signalable(tool: string): boolean {
		const available = new Set(this.deps.tools.specs().map((s) => s.name));
		if (available.has(tool) || (tool === "read_file" && available.has(READ_FILES))) return true;
		// Interchangeability counts: a write-shaped signal is callable when ANY
		// write-shaped tool exists (write_file satisfies edit_file evidence), and
		// likewise for reads. Stripping the signal instead would silently break
		// board closure in partial toolsets — the exact divergence misclassification
		// chain where real work gets branded unplanned.
		if (WRITE_ISH.has(tool) && [...WRITE_ISH].some((t) => available.has(t))) return true;
		if (READ_ISH.has(tool) && [...READ_ISH].some((t) => available.has(t))) return true;
		return false;
	}

	/** Set when implementation started off the investigation sketch; cleared by task_replace. */
	private sketchReplanOwed?: { turn: number; refusals: number; lastRefusalTurn: number };

	/** Durable form of sketchReplanOwed: this run emitted plan.owed and no task_replace has succeeded
	 *  since. Read from the log, so a resumed loop (a fresh instance) still knows the plan is owed. */
	private planOwedInLog(): boolean {
		let owed = false;
		for (const m of this.state.messages) {
			if ((m.seq ?? 0) < this.runStartSeqOfRun()) continue;
			if (m.kind === "system" && m.rule === "plan.owed") owed = true;
			else if (m.kind === "tool" && m.name === TASK_TOOL_NAMES.replace && m.ok) owed = false;
		}
		return owed;
	}
	/** Seq of the user.input that started this run (survives resumes; set by run() and recover()). */
	private runInputSeq = 0;
	private runStartSeqOfRun(): number {
		return this.runInputSeq;
	}

	/**
	 * Implementation work retires the investigation sketch (bookkeeping is facts). The sketch is the
	 * planner's reconnaissance board (inv-ids); once the model writes production work the
	 * investigation is over whether or not every sketch step closed. Measured (qwen 2m-r2): a
	 * research step researched with web_search never closed, the sketch never greened,
	 * informed.replan never fired, and the run worked 90 turns off a dead board — no acceptance,
	 * no forcing, every write an off-plan divergence. The sketch goes stale (history, honest: it
	 * certified nothing) and the model is asked for its implementation plan, enforced at l0/l1.
	 */
	private async retireSketchOnImplementation(call: ToolCall): Promise<void> {
		if (!this.isWritable() || this.runIntent !== "implementation" || this.sketchReplanOwed) return;
		const ids = tasksOfRun(this.state.ledger, this.deps.runId);
		const live = ids.filter((id) => {
			const t = this.state.ledger.tasks[id];
			return !!t && t.status !== "done" && t.status !== "stale" && t.origin !== "divergence";
		});
		const sketch = live.filter((id) => id.startsWith("inv"));
		// Only when the open board is nothing but a reconnaissance sketch: no step anywhere on it
		// predicts a write or a command. A planner board with implementation steps is a real plan.
		if (sketch.length && sketch.length === live.length) {
			const predictsWork = sketch.some((id) => {
				const task = this.state.ledger.tasks[id];
				if (!task) return true;
				// An inspection acceptance (find/grep/ls/dependency:tree) checks the survey, not the work —
				// audit F6 (2m-r3/r5): any non-none acceptance counted as "predicts work", so a sketch whose
				// acceptance was `find src -name '*.xlsx'` was never retired and the run worked off a dead board.
				if (task.acceptance.kind === "reviewer") return true;
				if (task.acceptance.kind === "command" && !isInspectionCommand(task.acceptance.command)) return true;
				// Kernel-minted inv-ids + acceptance none ARE the sketch's construction; step verbs are not
				// evidence ("Review current test Excel files" matched the operation regex on a noun, 2m-r3).
				return task.steps.some((st) => !!st.signal && (WRITE_ISH.has(st.signal.tool) || st.signal.tool === "start_process" || (st.signal.tool === "run_command" && !isInspectionCommand(st.signal.path ?? ""))));
			});
			if (!predictsWork) {
				for (const id of sketch) {
					if (checkTransition(this.state.ledger, id, "stale").ok) {
						await this.emit({ type: "task.updated", id, to: "stale", reason: "superseded: implementation started — the investigation sketch is history" });
					}
				}
				// The model writes the plan. The harness does not guess it from the first write: a plan derived
				// from one touched file narrowed the task to that file and the run then verified only that
				// (measured nemotron r25: no CLI routing, no tests). The model gets the plan request as a note.
				this.sketchReplanOwed = { turn: this.state.counters.turns, refusals: 0, lastRefusalTurn: -1 };
				if (this.forcingMode === "off") return;
				await this.noteAll([{
					rule: "plan.owed",
					text: "You started implementing, so the investigation sketch is retired. Write your implementation plan in ONE task_replace: tasks that do the work, each with concrete steps naming the files and an acceptance command that runs the tests (e.g. `mvn test`). The harness then tracks the work and closes tasks for you.",
				}]);
			}
			return;
		}
		// Mixed board: once real implementation work has landed, open investigation-only
		// tasks are superseded regardless of id prefix — they go stale (honest history)
		// so dependents unblock. Measured (solar l0): task_replace minted inv2 + t1(dep
		// inv2) + t2; inv2's signal-free steps could not close on read evidence, so t1
		// waited on it forever and implementation.start paused the run pre-write.
		// Step shape decides, not the acceptance gate: a compile acceptance on a
		// reconnaissance task is window dressing, not work.
		if (this.successfulMutations === 0) return;
		const predictsWorkTask = (id: string): boolean => {
			const task = this.state.ledger.tasks[id];
			if (!task) return true;
			return task.steps.some((st) =>
				(!!st.signal && (WRITE_ISH.has(st.signal.tool) || st.signal.tool === "start_process" || (st.signal.tool === "run_command" && !isInspectionCommand(st.signal.path ?? "")))) ||
				(!st.signal && stepHasImplementationAction(st)));
		};
		const leftover = live.filter((id) => !predictsWorkTask(id));
		if (!leftover.length || leftover.length === live.length) return;
		for (const id of leftover) {
			if (checkTransition(this.state.ledger, id, "stale").ok) {
				await this.emit({ type: "task.updated", id, to: "stale", reason: "superseded: implementation is underway — the investigation task is history" });
			}
		}
		await this.noteAll([{
			rule: "plan.retire",
			text: `Investigation task(s) ${leftover.join(", ")} retired as superseded — implementation is underway and their open steps gated dependent work. If one still holds a fact the implementation needs, re-add it via task_replace; otherwise continue the implementation plan.`,
		}]);
	}

	/** verify-starvation refusals since the harness last ran an acceptance check itself. */
	private starvationRefusals = 0;

	/**
	 * Harness-run acceptance (bookkeeping is facts). For each started, unverified command-acceptance
	 * task — restricted to tasks whose acceptance `servedBy` exercises when given — run the real
	 * verifier and record the verdict. A pass on a task whose steps are all settled closes it.
	 * Measured (qwen 2m-r1): t1's acceptance would have passed at the model's green compile, but
	 * only a model task_update could trigger the verifier; the model never issued one and
	 * verify-starvation refused 20+ identical edits until the run paused with no progress.
	 */
	/** Successful shell verification commands and passing verdicts recorded since the
	 *  last mutation — the haystack compound-acceptance segments are matched against.
	 *  A write invalidates earlier proof, so the window opens at the last mutation. */
	private commandsSinceMutation(): string[] {
		const since = Math.max(this.lastMutationSeq, this.runStartSeq);
		const commands = settledCalls(this.state, since).flatMap(({ call }) => {
			if (!SHELL_TOOL_NAMES.has(call.name)) return [];
			const cmd = (call.input as { command?: unknown } | undefined)?.command;
			return typeof cmd === "string" && isVerificationCommand(cmd) && !verificationExitCanBeMasked(cmd) ? [cmd] : [];
		});
		const verdicts = this.state.verdicts.filter((v) => v.ok && v.seq > since).map((v) => v.command);
		return [...commands, ...verdicts];
	}

	private async harnessAcceptanceCheck(servedBy?: string): Promise<void> {
		if (!this.deps.verifier || !this.isWritable() || this.successfulMutations === 0) return;
		const notes: Array<{ rule: string; text: string }> = [];
		let closed = false;
		const coveredCommands = servedBy !== undefined ? this.commandsSinceMutation() : [];
		for (const id of tasksOfRun(this.state.ledger, this.deps.runId)) {
			const task = this.state.ledger.tasks[id];
			if (!task || task.status !== "in_progress" || task.origin === "divergence" || task.acceptance.kind !== "command") continue;
			const command = task.acceptance.command;
			const served = servedBy !== undefined && commandServesAcceptance(command, servedBy);
			// Compound acceptances (`compile && test`) are also eligible once every
			// segment has passed somewhere since the last write — separate runs are
			// the same evidence as one compound run.
			const covered = !served && coveredCommands.length > 0 && acceptanceCovered(command, coveredCommands);
			if (servedBy !== undefined && !served && !covered) continue;
			if (this.reusableProof(task)) continue;
			this.starvationRefusals = 0;
			const verdict = await this.deps.verifier.check(task);
			await this.emit({ type: "verifier.result", taskId: id, ok: verdict.ok, detail: verdict.detail, command });
			if (!verdict.ok) {
				// Maven output leads with [INFO] noise — quote the error lines, not the head.
				const errors = verdict.detail.split("\n").filter((l) => /\[ERROR\]|\bFAIL|Tests run:.*(?:Failures|Errors): [1-9]|error:|Exception/.test(l)).slice(0, 8);
				const shown = errors.length ? errors.join("\n") : `${verdict.detail.slice(0, 1200)}${/^failed: [^\n]*\n?\s*$/.test(verdict.detail) ? " (no output: a guard in the command — e.g. a ! grep — failed)" : ""}`;
				notes.push({ rule: "acceptance.harness-check", text: `The harness ran ${id}'s acceptance check \`${command}\`: FAILED —\n${shown}\nRepair from this output.` });
				continue;
			}
			if (checkTransition(this.state.ledger, id, "done").ok) {
				await this.emit({ type: "task.updated", id, to: "done", reason: "harness: acceptance check passed" });
				closed = true;
				notes.push({ rule: "acceptance.harness-check", text: `The harness ran ${id}'s acceptance check \`${command}\`: PASSED, and closed ${id}.` });
			} else {
				const open = (this.state.ledger.tasks[id]?.steps ?? []).filter((st) => !stepSettled(st)).map((st) => `${st.id} "${st.text}"`);
				notes.push({ rule: "acceptance.harness-check", text: `The harness ran ${id}'s acceptance check \`${command}\`: PASSED. Still open in ${id}: ${open.join("; ")} — do that work next; edits to already-passing code are not needed.` });
			}
		}
		// A harness close unblocks dependents exactly as a model close would.
		if (closed) await this.advanceBoard();
		if (notes.length) await this.noteAll(notes);
	}

	/** A write-mode run that has made no successful write and run no successful command. */
	private noWriteEvidence(): boolean {
		return this.isWritable() && !!this.deps.nudgeWrites && this.state.counters.writes === 0 && this.state.counters.commands === 0;
	}


	/** Finish-time acceptance re-verification. A passing verdict is proof of the state
	 *  at its seq — writes after it can silently regress the behavior it certified, and
	 *  confident fast models are the most likely to do exactly that (verify early, polish
	 *  late, finish). Before the run may complete, every done task whose latest passing
	 *  acceptance predates a later mutation is re-run; a failure reopens the task and the
	 *  model is sent back with the regression evidence. Passes record fresh verdicts
	 *  through the normal verifier.result projection, so this converges in one pass. */
	private async reverifyStaleAcceptance(): Promise<boolean> {
		if (!this.deps.verifier || !this.isWritable()) return false;
		const ledger = this.state.ledger;
		let reopened = false;
		for (const id of tasksOfRun(ledger, this.deps.runId)) {
			const task = ledger.tasks[id];
			if (!task || task.status !== "done" || task.origin === "divergence") continue;
			if (task.acceptance.kind !== "command") continue;
			const acceptanceCommand = task.acceptance.command;
			const mine = this.state.verdicts.filter((v) => v.command === acceptanceCommand && v.seq > this.runStartSeq);
			const last = mine[mine.length - 1];
			if (!last?.ok) continue;
			const stale = settledCalls(this.state, last.seq).some((s) => !callIsReadOnly(s.call.name, s.call.input));
			if (!stale) continue;
			const verdict = await this.deps.verifier.check(task);
			await this.emit({ type: "verifier.result", taskId: id, ok: verdict.ok, detail: verdict.detail, command: acceptanceCommand });
			if (verdict.ok) continue;
			if (checkTransition(this.state.ledger, id, "in_progress").ok) {
				await this.emit({ type: "task.updated", id, to: "in_progress", reason: "acceptance regressed: writes after the passing verification broke it" });
			}
			reopened = true;
			await this.emit({
				type: "steer.note",
				rule: "finish.acceptance-regressed",
				text: `${id} "${task.title}" passed its acceptance earlier, but files changed after that check and it now FAILS: ${verdict.detail.slice(0, 1500)} — repair the regression and do not break verified work again: before finishing, re-run the acceptance and confirm it stays green.`,
			});
		}
		return reopened;
	}

	/**
	 * This run's production-source writes, split into files it created
	 * (write output `Created …`) and pre-existing files it modified. The
	 * integration gate reads the event log rather than tool internals so any
	 * write tool producing the same output shape counts.
	 */
	private productionWrites(): { created: Set<string>; modified: Set<string> } {
		const paths = new Map<string, string>();
		for (const m of this.state.messages) {
			if (m.kind !== "assistant") continue;
			for (const c of m.toolCalls) {
				const p = (c.input as { path?: unknown } | undefined)?.path;
				if (typeof p === "string" && p) paths.set(c.callId, p.replace(/\\/g, "/").replace(/^\.\//, ""));
			}
		}
		const created = new Set<string>();
		const modified = new Set<string>();
		for (const m of this.state.messages) {
			if (m.kind !== "tool" || !m.ok || m.seq <= this.runStartSeq || !WRITE_ISH.has(m.name)) continue;
			const p = paths.get(m.callId);
			if (!p || !isProductionPath(p)) continue;
			if (m.output.startsWith("Created ")) created.add(p);
		}
		for (const m of this.state.messages) {
			if (m.kind !== "tool" || !m.ok || m.seq <= this.runStartSeq || !WRITE_ISH.has(m.name)) continue;
			const p = paths.get(m.callId);
			if (!p || !isProductionPath(p) || created.has(p)) continue;
			modified.add(p);
		}
		return { created, modified };
	}

	/**
	 * Integration-gap finish gate: a run that created production files whose
	 * stems nothing in the existing codebase references — while editing no
	 * pre-existing production file — built a parallel-universe artifact, not an
	 * implementation. Refuse the stop twice, then pause honestly; recomputed on
	 * every stop so fixing it (or deleting the files) passes. Probe-absent or
	 * probe-unavailable keeps the gate off. Orphans referencing only each other
	 * still orphan: created files are excluded, and test-only references don't
	 * count — a file referenced solely by its own test is still unused.
	 */
	private async integrationGapStop(): Promise<boolean> {
		const probe = this.deps.referenceProbe;
		if (!probe || !this.isWritable() || this.runIntent !== "implementation") return false;
		const { created, modified } = this.productionWrites();
		if (created.size === 0 || modified.size > 0) return false;
		const taskText = this.state.messages
			.filter((m): m is Extract<typeof m, { kind: "user" }> => m.kind === "user" && m.seq > this.runStartSeq)
			.map((m) => m.text)
			.join("\n");
		const orphans: string[] = [];
		for (const file of created) {
			const stem = pathStem(file);
			if (!stem || wordAppearsIn(stem, taskText)) continue;
			let refs: string[] | undefined;
			try {
				refs = await probe.referencedBy(stem, { exclude: [...created], extensions: sourceExtFamily(file) });
			} catch (error) {
				await this.emit({ type: "harness.error", site: "finish.integration-gap", message: error instanceof Error ? error.message : String(error) });
				continue;
			}
			// Probe unavailable — an unprovable orphan is not evidence of a gap.
			if (refs === undefined) continue;
			if (!refs.some((r) => isProductionPath(r) && !created.has(r.replace(/\\/g, "/").replace(/^\.\//, "")))) orphans.push(file);
		}
		if (!orphans.length) return false;
		const text = `Finish is not allowed yet: this run created new production code that nothing in the existing codebase uses — ${orphans.join(", ")} — and modified no existing production file. Work the request into the existing code path it targets (edit the file(s) that currently implement the behavior so they use the new code), or delete the unused files. If the request genuinely asks for a new standalone component, name it explicitly in your reply.`;
		if (this.integrationGapRefusals >= 2) {
			await this.emit({ type: "steer.note", rule: "finish.integration-gap", text: `The run is paused, not complete: ${text}` });
			await this.pause(`integration gap: new production code unreachable from existing code: ${orphans.join(", ")}`);
			return true;
		}
		this.integrationGapRefusals++;
		await this.emit({ type: "steer.note", rule: "finish.integration-gap", text });
		await this.emit({ type: "stop.refused", openTaskIds: [] });
		this.enter("ModelCall");
		return true;
	}

	/**
	 * Full-suite finish gate: a done task whose acceptance carried a
	 * test-selection filter (-Dtest=…, --tests …, -k …) only proved a slice. At
	 * finish the broadened command must also be green after the last mutating
	 * call — otherwise the suite the task skipped is exactly where the breakage
	 * hides. Each broadened command runs at most once per stop.
	 */
	private async fullSuiteGate(): Promise<boolean> {
		if (!this.deps.verifier || !this.isWritable()) return false;
		const checks = new Map<string, string>();
		for (const id of tasksOfRun(this.state.ledger, this.deps.runId)) {
			const task = this.state.ledger.tasks[id];
			if (!task || task.status !== "done" || task.origin === "divergence" || task.acceptance.kind !== "command") continue;
			const broadened = broadenTestCommand(task.acceptance.command);
			if (broadened && !checks.has(broadened)) checks.set(broadened, id);
		}
		for (const [broadened, id] of checks) {
			const mine = this.state.verdicts.filter((v) => v.command === broadened && v.seq > this.runStartSeq);
			const last = mine[mine.length - 1];
			if (last?.ok && !settledCalls(this.state, last.seq).some((s) => !callIsReadOnly(s.call.name, s.call.input))) continue;
			const task = this.state.ledger.tasks[id]!;
			const verdict = await this.deps.verifier.check({ ...task, acceptance: { kind: "command", command: broadened } });
			await this.emit({ type: "verifier.result", taskId: id, ok: verdict.ok, detail: verdict.detail, command: broadened });
			if (verdict.ok) continue;
			if (checkTransition(this.state.ledger, id, "in_progress").ok) {
				await this.emit({ type: "task.updated", id, to: "in_progress", reason: "full suite fails though the test-filtered acceptance passed" });
			}
			await this.emit({
				type: "steer.note",
				rule: "finish.full-suite",
				text: `${id} "${task.title}" passed its filtered acceptance, but the project's full suite \`${broadened}\` FAILS: ${verdict.detail.slice(0, 1500)} — repair it; finishing requires the full suite green.`,
			});
			return true;
		}
		return false;
	}

	private async closeBoard(): Promise<void> {
		if (this.behavior.boardControl === "none") return;
		// Only this run's tasks close — prior runs' plans are their own record.
		for (const id of [...tasksOfRun(this.state.ledger, this.deps.runId)]) {
			const task = this.state.ledger.tasks[id];
			// Stale (superseded by task_replace) tasks are history, not work — they
			// must never produce finish evidence-unmatched noise.
			if (!task || task.status === "done" || task.status === "blocked" || task.status === "stale") continue;
			// Divergence records are harness-managed — they close on the return to
			// plan work or stay honestly in_progress, never force-closed here.
			if (task.origin === "divergence") continue;
			// A blocked dependency can never go done, so its dependents can't either.
			const blockedDep = task.dependsOn.find((d) => this.state.ledger.tasks[d]?.status === "blocked");
			if (blockedDep) {
				await this.blockTask(id, `dependency ${blockedDep} is blocked`);
				continue;
			}
			if (task.dependsOn.some((d) => { const s = this.state.ledger.tasks[d]?.status; return s !== "done" && s !== "stale"; })) continue;
			// Closeout must recover evidence that landed while a dependency kept the
			// step inactive: nothing new needs to run for the board to see that proof.
			for (const step of task.steps.filter((s) => !stepSettled(s) && s.status !== "blocked" && s.signal)) {
				const proof = this.windowProof(id, step);
				if (!proof) continue;
				if (step.status !== "in_progress" && checkStepUpdate(this.state.ledger, id, step.id, "in_progress", [], this.state.outcomes).ok) {
					await this.emit({ type: "step.updated", taskId: id, stepId: step.id, to: "in_progress", callIds: [] });
				}
				if (checkStepUpdate(this.state.ledger, id, step.id, "done", [proof], this.state.outcomes).ok) {
					await this.emit({ type: "step.updated", taskId: id, stepId: step.id, to: "done", callIds: [proof] });
				}
			}
			const openSteps = (this.state.ledger.tasks[id]?.steps ?? []).filter((s) => !stepSettled(s) && s.status !== "blocked");
			// Signals for tools this run can't call (mode-stripped or adopted from
			// a different tool set) can't deadlock the board — acceptance covers them.
			const stranded = openSteps.filter((s) => s.signal && this.signalable(s.signal.tool));
			if (stranded.length) {
				// A write-mode run with no successful write or command has not done its work: the stranded
				// steps stay open so the stop pauses the run, instead of blocking them and closing it green.
				if (this.noWriteEvidence()) continue;
				const missing = stranded.map((s) => `"${task.title}" — step "${s.text}" (expected ${s.signal!.tool}${s.signal!.path ? ` ${s.signal!.path}` : ""})`).join("; ");
				await this.emit({
					type: "steer.note",
					rule: "finish.evidence-unmatched",
					text: `Finish is not allowed yet: ${missing}. Perform the missing work or verification. If the target or signal is wrong, correct the board (task_replace, or fail the step with a replacement). Manually marking a step done uses the same evidence check.`,
				});
				continue;
			}
			if (task.status !== "in_progress" && checkTransition(this.state.ledger, id, "in_progress").ok) {
				await this.emit({ type: "task.updated", id, to: "in_progress" });
			}
			let verified = this.state.ledger.verified.includes(id);
			let failDetail = "";
			if (!verified) {
				const current = this.state.ledger.tasks[id]!;
				if (current.acceptance.kind === "none") {
					// no machine-checkable criterion exists — nothing to verify against;
					// the steps' evidence is the basis, no phantom verification event.
					verified = true;
				} else if (current.acceptance.kind === "command" && this.deps.verifier) {
					const verdict = await this.acceptanceVerdict(current, this.deps.verifier);
					await this.emit({ type: "verifier.result", taskId: id, ok: verdict.ok, detail: verdict.detail, command: current.acceptance.command });
					verified = verdict.ok;
					failDetail = verdict.detail ?? "";
				}
			}
			if (!verified) {
				const acceptance = this.state.ledger.tasks[id]?.acceptance;
				const acceptanceCommand = acceptance?.kind === "command" ? acceptance.command : undefined;
				await this.emit({
					type: "steer.note",
					rule: "finish.acceptance-unverified",
					text: `Finish is not allowed yet: "${task.title}" has no passing acceptance evidence${failDetail ? ` — latest failure: ${failDetail.slice(0, 1200)}` : ""}. Repair the smallest failing behavior, rerun ${acceptanceCommand ? `\`${acceptanceCommand}\`` : "the acceptance check"} failure-closed, and only then finish.`,
				});
				continue;
			}
			// Read-only runs never force-close unsettled steps: there is no
			// implementation evidence to close on, and an acceptance-none task would
			// otherwise be marked done with empty callIds after the model did
			// literally nothing — a silent lie that hides the work entirely. Steps
			// that already settled on real evidence (signal auto-close or the model's
			// own evidenced close) still let the task complete here; anything else
			// stays open for stopCheck's partitioning — the stop is refused for
			// read-only-shaped work and write-shaped work is blocked, named.
			if (this.isWritable()) {
				for (const step of this.state.ledger.tasks[id]!.steps.filter((s) => !stepSettled(s))) {
					if (step.status !== "in_progress" && checkStepUpdate(this.state.ledger, id, step.id, "in_progress", [], this.state.outcomes).ok) {
						await this.emit({ type: "step.updated", taskId: id, stepId: step.id, to: "in_progress", callIds: [] });
					}
					// Bare closeout is honest ONLY for signal-free steps — they carry
					// no verification criterion, so nothing is contradicted. Signaled
					// steps without proof stay open and the finish is refused: the
					// board does not green against missing evidence. The reason rides
					// the durable event — replay revalidates the transition from it.
					const reason = "closeout: signal-free step carries no verification criterion";
					if (checkStepUpdate(this.state.ledger, id, step.id, "done", [], this.state.outcomes, reason).ok) {
						await this.emit({ type: "step.updated", taskId: id, stepId: step.id, to: "done", callIds: [], reason });
					}
				}
			}
			if (checkTransition(this.state.ledger, id, "done").ok) await this.emit({ type: "task.updated", id, to: "done" });
		}
	}

	/** Where a dep-blocked model should actually work: walk the dependency chain to the deepest unfinished task and name its first open step. */
	private depRedirect(depId: string): string {
		let current = depId;
		for (let depth = 0; depth < 8; depth++) {
			const task = this.state.ledger.tasks[current];
			if (!task) break;
			const waiting = task.status === "pending" ? task.dependsOn.find((d) => { const s = this.state.ledger.tasks[d]?.status; return s !== "done" && s !== "stale"; }) : undefined;
			if (waiting) {
				current = waiting;
				continue;
			}
			const open = task.steps.find((s) => s.status === "in_progress") ?? task.steps.find((s) => s.status !== "done" && s.status !== "failed" && s.status !== "blocked");
			if (open) return ` The open step is ${current}/${open.id} "${open.text.slice(0, 80)}" — work on that.`;
			return ` Finish ${current} first.`;
		}
		return ` Finish ${depId} first.`;
	}

	/** Emit task.updated → blocked when the transition is legal, with the reason recorded on the event. */
	private async blockTask(id: string, reason: string): Promise<void> {
		const task = this.state.ledger.tasks[id];
		if (!task || task.status === "done" || task.status === "blocked") return;
		if (task.status !== "in_progress" && checkTransition(this.state.ledger, id, "in_progress").ok) {
			await this.emit({ type: "task.updated", id, to: "in_progress" });
		}
		if (checkTransition(this.state.ledger, id, "blocked").ok) {
			await this.emit({ type: "task.updated", id, to: "blocked", reason });
		}
	}

	/** Returns session-log events by seq so the model can recover elided output. Capped to keep the reply small. */
	private async runLogSlice(call: ToolCall): Promise<ToolResult> {
		const input = (call.input ?? {}) as { from?: unknown; to?: unknown };
		if (!Number.isInteger(input.from) || !Number.isInteger(input.to) || (input.from as number) < 1 || (input.to as number) < (input.from as number)) {
			return { ok: false, output: "log_slice needs integers from and to, with 1 <= from <= to." };
		}
		// Observability copies (whole wire requests, manifests) are never model content — a range
		// over them would return the model's own past requests instead of the results it asked for.
		const OBSERVABILITY = new Set(["model.request", "model.wire", "context.manifest"]);
		const events = (await this.deps.log.read()).filter((e) => e.seq >= (input.from as number) && e.seq <= (input.to as number) && !OBSERVABILITY.has(e.type));
		// A tool result comes back as the text the model originally saw, not as the event record
		// around it: the JSON wrapper escaped the file content, and the model re-asked for ranges.
		const text = events.map((e) => (e.type === "tool.finished" ? e.output : JSON.stringify(e))).join("\n");
		if (!text) return { ok: true, output: "No events in that range." };
		if (text.length <= LOG_SLICE_CAP) return { ok: true, output: text };
		const head = Math.floor(LOG_SLICE_CAP / 6);
		return { ok: true, output: `${text.slice(0, head)}\n…[${text.length - LOG_SLICE_CAP} chars of this range omitted — narrow the range for them]…\n${text.slice(-(LOG_SLICE_CAP - head))}` };
	}

	private async runExternal(call: ToolCall): Promise<ToolResult> {
		// Board-mirroring interception, BEFORE the write hits disk: a mirrored
		// document is defective as a deliverable, and letting it land means the
		// rewrite (typically under a different slug) leaves it as litter in
		// plans/ — the user sees the board-dump file next to the real plan.
		// Refuse without writing; the model rewrites; the next save is accepted
		// regardless (bounded — never dead-end the deliverable).
		if (call.name === "save_plan" && !this.isWritable() && !this.planMirrorWarned) {
			const content = typeof (call.input as { content?: unknown })?.content === "string" ? (call.input as { content: string }).content : "";
			if (content && planMirrorsBoard(content)) {
				this.planMirrorWarned = true;
				await this.noteAll([{
					rule: "save_plan.mirror",
					text: "This plan document reproduces the board — ledger ids, statuses, board-mapping sections. The board is working state, never content: whoever reads the plan never sees it. Rewrite in user language before saving again: what changes, why, how it is verified — as a standalone document.",
				}]);
				return { ok: false, output: "Not saved — the document reproduces the board (ledger ids, statuses). Nothing was written. Rewrite it in user language — what changes, why, how it is verified — and save again." };
			}
		}
		this.snapshotForStructure(call);
		try {
			return await this.deps.tools.execute(call.name, call.input, call.callId, { signal: this.abort.signal });
		} catch (err) {
			// A failing tool is a result the model can react to, not a failed run.
			return { ok: false, output: `tool error: ${err instanceof Error ? err.message : String(err)}` };
		}
	}

	/** Plan text plus workspace file paths the model has actually touched. Class-style
	 *  step prose ("in ExcelReader") may resolve against evidence, but never against
	 *  invented paths — the file must have appeared in real tool use or plan text. */
	private stepInferenceContext(planText: string): string {
		const paths = new Set<string>();
		const addPath = (value: unknown): void => {
			if (typeof value === "string" && value && !value.includes("*")) paths.add(value.replace(/\\/g, "/"));
		};
		for (const message of this.state.messages) {
			if (message.kind !== "assistant") continue;
			for (const toolCall of message.toolCalls) {
				const input = (toolCall.input ?? {}) as { path?: unknown; files?: unknown };
				addPath(input.path);
				if (Array.isArray(input.files)) for (const file of input.files as Array<{ path?: unknown }>) addPath(file?.path);
			}
		}
		return `${planText}\n${[...paths].slice(-80).join("\n")}`;
	}

	private async applyTaskTool(call: ToolCall): Promise<ToolResult> {
		const rejected = (message: string): ToolResult => ({ ok: false, output: message });
		try {
			switch (call.name) {
				case TASK_TOOL_NAMES.create: {
					const input = parseTaskCreateInput(call.input);
					if (input.acceptance.kind === "reviewer") return rejected("Reviewer acceptance is not enabled yet; use kind command.");
					if (input.acceptance.kind === "command") {
						const problem = acceptanceProblem(input.acceptance.command);
						const repaired = problem ? repairAcceptanceCommand(input.acceptance.command) : undefined;
						if (problem && !repaired) return rejected(`Refused: ${problem}`);
						if (problem && repaired) {
							await this.emit({ type: "steer.note", rule: "acceptance.normalized", text: `Task ${input.id}'s acceptance check was rewritten from \`${input.acceptance.command}\` to \`${repaired}\`: ${problem}` });
							input.acceptance = { ...input.acceptance, command: repaired };
						}
					}
					const planContext = this.stepInferenceContext(input.steps.map((s) => s.text).join("\n"));
					const task: Task = {
						id: input.id,
						title: input.title,
						acceptance: input.acceptance,
						dependsOn: input.dependsOn,
						status: "pending",
						steps: input.steps.map((s) => {
						// Same deterministic inference seeded steps get: a step naming a
						// backticked file or command is implementation-shaped regardless of
						// whether the model spelled the signal out — finish partitioning,
						// auto-close and drift detection all depend on it.
						const signal = s.signal ?? inferStepSignal(s.text, planContext);
						return { id: s.id, text: s.text, status: "pending" as const, callIds: [], ...(signal ? { signal } : {}) };
					}),
						evidence: [],
						planId: activePlanId(this.state.ledger, this.deps.runId) ?? nextPlanId(this.state.ledger),
					};
					const check = checkCreate(this.state.ledger, task);
					if (!check.ok) return rejected(check.message);
					await this.emit({ type: "task.created", task });
					return { ok: true, output: `Created task ${task.id} with ${task.steps.length} step(s).` };
				}
				case TASK_TOOL_NAMES.replace: {
					// Whole-board replacement: the model declares the current plan
					// stale and supplies the new one atomically. Everything is
					// validated against a simulated ledger first — a bad
					// replacement leaves the old board untouched.
					const { tasks } = parseTaskReplaceInput(call.input);
					// Verification integrity: a replacement may not carry trivially-passing or
					// impossible acceptance commands — rewriting the board is not a way out of verification.
					for (const t of tasks) {
						if (t.acceptance.kind === "command") {
							const problem = acceptanceProblem(t.acceptance.command);
							const repaired = problem ? repairAcceptanceCommand(t.acceptance.command) : undefined;
							if (problem && !repaired) return rejected(`Refused: task ${t.id} — ${problem}`);
							if (problem && repaired) {
								await this.emit({ type: "steer.note", rule: "acceptance.normalized", text: `Task ${t.id}'s acceptance check was rewritten from \`${t.acceptance.command}\` to \`${repaired}\`: ${problem}` });
								t.acceptance = { ...t.acceptance, command: repaired };
							}
						}
					}
					const planId = nextPlanId(this.state.ledger);
					const prevPlan = activePlanId(this.state.ledger, this.deps.runId);
					// The old plan isn't deleted — its unfinished tasks go stale so
					// the board keeps the superseded plan as visible history.
					const drop = tasksOfRun(this.state.ledger, this.deps.runId).filter((id) => {
						const t = this.state.ledger.tasks[id];
						return t?.origin !== "divergence" && t?.status !== "done" && t?.status !== "stale";
					});
					let sim = this.state.ledger;
					for (const id of drop) sim = applyLedgerEvent(sim, { type: "task.updated", id, to: "stale" });
					// Topo-order the new tasks so dependsOn resolves declaration-independently.
					const known = new Set(sim.order);
					const emitted = new Set(sim.order);
					const pending = [...tasks];
					const ordered: typeof tasks = [];
					while (pending.length) {
						const idx = pending.findIndex((t) => t.dependsOn.every((d) => emitted.has(d) || pending.every((p) => p.id !== d)));
						if (idx < 0) return rejected(`replacement board has unsatisfiable dependsOn: ${pending.map((t) => t.id).join(", ")}`);
						const [t] = pending.splice(idx, 1);
						ordered.push(t!);
						emitted.add(t!.id);
					}
					const built: Task[] = [];
					// Model-supplied ids are payload-local aliases, not global identifiers —
					// the same ownership shape as tool call ids: the caller references, the
					// harness mints. A weak model cannot track which ids done/stale history
					// already owns, and refusing collisions measurably deadlocks replanning
					// (v9 eval: the same colliding task_replace reissued 7+ times while the
					// integration step never landed). Colliding aliases are remapped to fresh
					// harness-minted ids, dependsOn rewritten consistently, and the mapping
					// returned in the result so the model can correct its references.
					const aliasToReal = new Map<string, string>();
					const minted: string[] = [];
					const usedIds = new Set<string>(sim.order);
					// Sibling aliases are reserved too: minting into one would cascade the
					// collision onto the sibling and scramble every dependsOn reference.
					const siblingAliases = new Set(ordered.map((o) => o.id));
					const mintFreshId = (taken: string): string => {
						const match = /^(.*?)(\d+)$/.exec(taken);
						// Sketch ids (inv*) are the harness's reconnaissance namespace: a replacement task that collides
						// with one takes a task id (t*), so the live board never reads as the sketch still open (v9-r2).
						const stem = /^inv/.test(taken) ? "t" : match ? match[1] : taken;
						let n = match && stem !== "t" ? Number(match[2]) + 1 : 2;
						while (usedIds.has(`${stem}${n}`) || siblingAliases.has(`${stem}${n}`)) n++;
						return `${stem}${n}`;
					};
					const replaceFiles = this.deps.workspaceRoot ? listWorkspaceFiles(this.deps.workspaceRoot) : undefined;
					const replacementContext = this.stepInferenceContext(ordered.flatMap((t) => t.steps.map((s) => s.text)).join("\n"));
					const replaceWritable = this.isWritable();
					let normalizedSignals = 0;
					for (const input of ordered) {
						if (input.acceptance.kind === "reviewer") return rejected("Reviewer acceptance is not enabled yet; use kind command.");
						let realId = input.id;
						if (usedIds.has(realId)) {
							realId = mintFreshId(input.id);
							minted.push(`${input.id}→${realId}`);
						}
						if (!aliasToReal.has(input.id)) aliasToReal.set(input.id, realId);
						const builtIds = new Set(built.map((t) => t.id));
						const task: Task = {
							id: realId,
							title: input.title,
							acceptance: input.acceptance,
							dependsOn: input.dependsOn.map((d) => aliasToReal.get(d) ?? d).filter((d) => known.has(d) || builtIds.has(d)),
							status: "pending",
							steps: (() => {
								// A step-less task is a board the harness cannot work: no
								// signals means no on-plan test (every write diverges by
								// construction), no auto-close, no drift measurement — run
								// 7a84ceaf deadlocked exactly here when solar's "clean" replan
								// arrived as bare titles. Synthesize one step from the task's
								// own title so inference/normalization get input; the step
								// restates the task's intent, it never invents new work.
								const sourceSteps = input.steps.length || !replaceWritable
									? input.steps
									: [{ id: "s1", text: input.title, status: "pending" as const, callIds: [] as string[] }];
								const inferred = sourceSteps.map((s) => {
									const signal = s.signal ?? inferStepSignal(s.text, replacementContext);
									return { id: s.id, text: s.text, status: "pending" as const, callIds: [], ...(signal ? { signal } : {}) };
								});
								const norm = normalizeStepSignals(inferred, { writable: replaceWritable });
								normalizedSignals += norm.normalized;
								// A pathless run signal ("Run the test suite" → run_command) has no evidence criterion of its
								// own; in a task whose acceptance is a command, that command IS the criterion. Without this
								// the harness ran and passed `npm test`, then told the model the run-tests step was still
								// open and refused its close (step-replay of a gpt-6.2-sol-pro code-multiply run).
								if (input.acceptance.kind === "command") {
									const acceptanceCommand = input.acceptance.command;
									norm.steps = norm.steps.map((st) => st.signal && !st.signal.path && (st.signal.tool === "run_command" || st.signal.tool === "start_process") ? { ...st, signal: { ...st.signal, path: acceptanceCommand } } : st);
								}
								// The model's replan paths can be guesses too; the harness resolves them to real files.
								return replaceFiles ? resolveStepPaths(norm.steps, replaceFiles).steps : norm.steps;
							})(),
							evidence: [],
							planId,
						};
						const check = checkCreate(sim, task);
						if (!check.ok) return rejected(check.message);
						usedIds.add(realId);
						sim = applyLedgerEvent(sim, { type: "task.created", task });
						built.push(task);
					}
					// A replacement answering informed.replan must escape the reconnaissance
					// shape it was meant to replace — but the required shape comes from the
					// requested deliverable, not merely from writable mode. Signals are not
					// the requirement: a prose step like "Replace the read path in ExcelReader"
					// is implementation-shaped even when signal inference cannot yet resolve
					// the file. What is invalid is a board that only restates requirements.
					if (this.isWritable() && this.replanPendingSinceTurn !== undefined && this.runIntent !== "answer") {
						const needsImplementation = this.runIntent === "implementation";
						const actionable = built.some((task) => task.steps.some((step) => (needsImplementation ? stepHasImplementationAction(step) : stepHasOperationAction(step))));
						if (!actionable) {
							return rejected(
								needsImplementation
									? "Refused: this replacement restates requirements but has no implementation action step. Include steps that actually write, edit, create, refactor, or fix concrete workspace files plus verification commands, then task_replace again."
									: "Refused: this replacement restates requirements but has no executable operation step. Include the concrete commands to run and how their results will be checked, then task_replace again.",
							);
						}
					}
					// Board normalization (PLAN-024 5.2): a task with no executable
					// step and no acceptance can never produce evidence — edges into
					// it deadlock every dependent (the Deliverables-container failure).
					// Strip those bookkeeping edges instead of rejecting the board; the
					// container stays as a leaf the model can close itself. Edges that
					// point against the listed order are reported, not rejected —
					// submission order alone is not proof of intent.
					const containerIds = new Set(
						built
							.filter((t) => t.acceptance.kind === "none" && !t.steps.some((s) => s.signal || stepHasImplementationAction(s) || stepHasOperationAction(s)))
							.map((t) => t.id),
					);
					const strippedDeps: string[] = [];
					const invertedDeps: string[] = [];
					// `ordered` is topo-sorted, so a dependency listed after its
					// dependent in the model's own submission silently reorders —
					// compare against submission order (`tasks`) to catch boards
					// whose declared order contradicts their edges.
					const submissionPos = new Map(tasks.map((t, i) => [t.id, i] as const));
					for (const t of tasks) {
						for (const d of t.dependsOn) {
							const depPos = submissionPos.get(d);
							const ownPos = submissionPos.get(t.id);
							if (depPos !== undefined && ownPos !== undefined && depPos > ownPos) invertedDeps.push(`${aliasToReal.get(t.id) ?? t.id}→${aliasToReal.get(d) ?? d}`);
						}
					}
					for (const t of built) {
						t.dependsOn = t.dependsOn.filter((d) => {
							if (containerIds.has(d)) {
								strippedDeps.push(`${t.id}→${d}`);
								return false;
							}
							return true;
						});
					}
					const normNotes = [
						normalizedSignals
							? `Normalized ${normalizedSignals} step signal(s): implementation steps close on a write, verification steps on the command — reads never close implementation.`
							: "",
						strippedDeps.length
							? `Normalized ${strippedDeps.length} dependency edge(s) into step-less container task(s) — ${[...new Set(strippedDeps.map((e) => e.split("→")[1]))].join(", ")} can never produce evidence, so dependents no longer wait on it.`
							: "",
							invertedDeps.length
							? `Note: ${invertedDeps.length} dependency edge(s) point at tasks listed later (${invertedDeps.slice(0, 4).join(", ")}${invertedDeps.length > 4 ? ", …" : ""}) — the board was reordered to match; list each task before its dependents next time.`
							: "",
					].filter(Boolean).join(" ");
					for (const id of drop) await this.emit({ type: "task.updated", id, to: "stale" });
					for (const task of built) await this.emit({ type: "task.created", task });
					const mintedNote = minted.length ? ` Colliding ids were remapped to fresh ones — use the new ids from now on: ${minted.join(", ")}.` : "";
					return { ok: true, output: `Plan ${planId} replaces ${prevPlan ?? "the old board"}: ${drop.length} task(s) marked stale, ${built.length} created. The stale plan is history on the board — leave it alone and work ${planId}'s steps.${mintedNote}${normNotes ? ` ${normNotes}` : ""}` };
				}
				case TASK_TOOL_NAMES.stepAdd: {
					const { taskId: rawTaskId, step } = parseTaskStepAddInput(call.input);
					const taskId = resolveTaskId(this.state.ledger, rawTaskId);
					const check = checkStepAdd(this.state.ledger, taskId, step);
					if (!check.ok) return rejected(check.message);
					await this.emit({ type: "step.added", taskId, step });
					return { ok: true, output: `Added step ${step.id} to ${taskId}.` };
				}
				case TASK_TOOL_NAMES.stepUpdate: {
					const input = parseTaskStepUpdateInput(call.input);
					input.taskId = resolveTaskId(this.state.ledger, input.taskId);
					const step = this.state.ledger.tasks[input.taskId]?.steps.find((s) => s.id === input.stepId);
					if (step?.signal && input.status === "done" && step.status !== "done") {
						// The model is closing this step explicitly: it may cite a write another step already used.
						const proof = this.windowProof(input.taskId, step, true);
						if (!proof) return { ok: true, output: `Step ${step.id} stays open: no successful call in this task matches its target and action yet. Close it after the work that proves it; the task's acceptance check also closes it once it passes.` };
						input.callIds = [proof];
					}
					// Full-continuous (boardControl: "none"): no board invariants —
					// apply the transition directly. The model owns the board.
					if (this.behavior.boardControl === "none") {
						const stepTask0 = this.state.ledger.tasks[input.taskId];
						const step00 = stepTask0?.steps.find((s) => s.id === input.stepId);
						if (step00 && step00.status === input.status) return { ok: true, output: `Step ${input.stepId} is already ${input.status}.` };
						if (input.status !== "pending" && stepTask0?.status === "pending")
							await this.emit({ type: "task.updated", id: input.taskId, to: "in_progress" });
						await this.emit({ type: "step.updated", taskId: input.taskId, stepId: input.stepId, to: input.status, callIds: input.callIds, ...(input.reason ? { reason: input.reason } : {}) });
						if (input.replacement) await this.emit({ type: "step.added", taskId: input.taskId, step: { ...input.replacement, status: "pending" as const, callIds: [] } });
						return { ok: true, output: `Step ${input.stepId} is now ${input.status}.` };
					}
					const stepTask = this.state.ledger.tasks[input.taskId];
					const step0 = stepTask?.steps.find((s) => s.id === input.stepId);
					if (step0 && step0.status === input.status) return { ok: true, output: `Step ${input.stepId} is already ${input.status}.` };
					// A dep-blocked task can't run, so its steps can't move — finish the dependency first.
					const depBlock = stepTask?.status === "pending" ? stepTask.dependsOn.find((d) => this.state.ledger.tasks[d]?.status !== "done") : undefined;
					if (depBlock && input.status !== "pending") return rejected(`task ${input.taskId} is waiting on ${depBlock} — its steps can't move until the dependency is done.${this.depRedirect(depBlock)}`);
					// Reopen: a verification that failed AFTER this step closed
					// contradicts "done" — the transition back is a real state
					// correction, not board churn.
					if (step0 && step0.status === "done" && input.status === "in_progress") {
						if (!(await this.verificationFailedAfterStepDone(input.taskId, input.stepId)))
							return rejected(`step ${input.stepId} is done and no verification has failed since it closed — reopen is only for steps a later failing build/test contradicts`);
						if (stepTask?.status === "done") await this.emit({ type: "task.updated", id: input.taskId, to: "in_progress" });
						await this.emit({ type: "step.updated", taskId: input.taskId, stepId: input.stepId, to: "in_progress", callIds: [], reason: REOPEN_REASON });
						this.reopenedThisBatch = true;
						return { ok: true, output: `Step ${input.stepId} reopened — a verification failure after it closed contradicts done.` };
					}
					const check = checkStepUpdate(this.state.ledger, input.taskId, input.stepId, input.status, input.callIds, this.state.outcomes, input.reason);
					if (!check.ok) return rejected(check.message);
					if (input.replacement && input.status !== "failed") return rejected("A replacement step only goes with status failed.");
					const replacement = input.replacement ? { ...input.replacement, status: "pending" as const, callIds: [] } : undefined;
					if (replacement) {
						const added = checkStepAdd(this.state.ledger, input.taskId, replacement);
						if (!added.ok) return rejected(added.message);
					}
					// Cited ids must point at real external work — harness-owned calls can't prove a step.
					if (input.callIds.length) {
						const names = new Map(this.state.messages.flatMap((m) => (m.kind === "assistant" ? m.toolCalls.map((c) => [c.callId, c.name] as const) : [])));
						const harnessCite = input.callIds.find((id) => TASK_TOOL_SET.has(names.get(id) ?? "") || names.get(id) === LOG_SLICE);
						if (harnessCite) return rejected(`step ${input.stepId} can't be proven by ${names.get(harnessCite)} — cite the external calls that did the work.`);
					}
					// A step moving on a pending task starts the task — emit the transition so the board and proof window stay honest.
					const task = this.state.ledger.tasks[input.taskId];
					if (input.status !== "pending" && task?.status === "pending" && checkTransition(this.state.ledger, input.taskId, "in_progress").ok)
						await this.emit({ type: "task.updated", id: input.taskId, to: "in_progress" });
					await this.emit({ type: "step.updated", taskId: input.taskId, stepId: input.stepId, to: input.status, callIds: input.callIds, ...(input.reason ? { reason: input.reason } : {}) });
					if (replacement) await this.emit({ type: "step.added", taskId: input.taskId, step: replacement });
					return { ok: true, output: `Step ${input.stepId} is now ${input.status}${replacement ? `; replacement step ${replacement.id} added` : ""}.` };
				}
				case TASK_TOOL_NAMES.remove: {
					const { id } = parseTaskRemoveInput(call.input);
					const resolved = resolveTaskId(this.state.ledger, id);
					const check = checkRemove(this.state.ledger, resolved);
					if (!check.ok) return rejected(check.message);
					await this.emit({ type: "task.removed", id: resolved });
					return { ok: true, output: `Removed task ${resolved}.` };
				}
				default:
					return await this.updateTask(parseTaskUpdateInput(call.input));
			}
		} catch (err) {
			if (err instanceof SchemaError) return rejected(`invalid input: ${err.message}`);
			// A ledger rule the proposal broke is the model's error to correct, not a
			// run failure: escaping here would leave the tool call without its result.
			if (err instanceof LedgerError) return rejected(err.message);
			throw err;
		}
	}

	/** The acceptance check of a task passed: the check is the evidence for its open steps. Closes them
	 *  (harness bookkeeping, noted) so the task's own close is not refused on steps the model never got
	 *  to cite. Cites the latest passing run of the acceptance command when the model ran one. */
	private async closeStepsOnAcceptance(taskId: string, command: string): Promise<void> {
		const task = this.state.ledger.tasks[taskId];
		if (!task) return;
		const open = task.steps.filter((st) => st.status !== "done");
		if (!open.length) return;
		const proof = settledCalls(this.state, task.startedSeq ?? 0).filter(({ call }) => {
			if (!SHELL_TOOL_NAMES.has(call.name)) return false;
			const cmd = (call.input as { command?: unknown } | undefined)?.command;
			return typeof cmd === "string" && isVerificationCommand(cmd) && commandServesAcceptance(cmd, command);
		}).at(-1)?.call.callId;
		for (const st of open) {
			if (st.status === "pending") await this.emit({ type: "step.updated", taskId, stepId: st.id, to: "in_progress", callIds: [] });
			await this.emit({ type: "step.updated", taskId, stepId: st.id, to: "done", callIds: proof ? [proof] : [] });
		}
		await this.emit({ type: "steer.note", rule: "step.closed-on-acceptance", text: `Steps ${open.map((st) => st.id).join(", ")} of ${taskId} are closed: the acceptance check \`${command}\` passed, and that check is their evidence.` });
	}

	private async updateTask(input: { id: string; status: Task["status"]; reason?: string }): Promise<ToolResult> {
		const rejected = (message: string): ToolResult => ({ ok: false, output: message });
		input.id = resolveTaskId(this.state.ledger, input.id);
		const reasonField = input.reason === undefined ? {} : { reason: input.reason };
		if (this.state.ledger.tasks[input.id]?.status === input.status) return { ok: true, output: `Task ${input.id} is already ${input.status}.` };
		// Full-continuous (boardControl: "none"): no board invariants — apply directly.
		if (this.behavior.boardControl === "none") {
			await this.emit({ type: "task.updated", id: input.id, to: input.status, ...reasonField });
			return { ok: true, output: `Task ${input.id} is now ${input.status}.` };
		}
		const check = checkTransition(this.state.ledger, input.id, input.status);
		if (check.ok) {
			await this.emit({ type: "task.updated", id: input.id, to: input.status, ...reasonField });
			return { ok: true, output: `Task ${input.id} is now ${input.status}.` };
		}
		const task = this.state.ledger.tasks[input.id];
		// Open steps on a command-acceptance task are settled by its acceptance check (below), not refused here.
		const settleByAcceptance = input.status === "done" && task?.acceptance.kind === "command" && !!task.steps.some((st) => st.status !== "done");
		if (check.code !== "needs_verification" && !settleByAcceptance) return rejected(check.message);
		if (!task) return rejected(`unknown task ${input.id}`);
		if (task.acceptance.kind === "command") {
			if (!this.deps.verifier) return rejected("No acceptance verifier is configured, so a task cannot be marked done.");
			const verdict = await this.acceptanceVerdict(task, this.deps.verifier);
			await this.emit({ type: "verifier.result", taskId: input.id, ok: verdict.ok, detail: verdict.detail, command: task.acceptance.command });
			if (!verdict.ok) return rejected(`Acceptance check failed for ${input.id}: ${verdict.detail}`);
			await this.closeStepsOnAcceptance(input.id, task.acceptance.command);
		} else {
			return rejected("Reviewer acceptance is not enabled; use a command check");
		}
		const recheck = checkTransition(this.state.ledger, input.id, input.status);
		if (!recheck.ok) return rejected(recheck.message);
		await this.emit({ type: "task.updated", id: input.id, to: input.status, ...reasonField });
		return { ok: true, output: `Task ${input.id} is done; the acceptance check passed.` };
	}

	/** The model ended its turn with a user-directed question — waiting for the
	 *  answer is the correct state, not a premature finish. The run pauses and
	 *  the user's reply continues the session. */
	private endsWithUserQuestion(): boolean {
		const last = [...this.state.messages].reverse().find((m) => m.kind === "assistant");
		if (!last || last.kind !== "assistant" || last.toolCalls.length) return false;
		return last.text.trimEnd().replace(/[*_`#>\s]+$/g, "").endsWith("?");
	}

	/** Open tasks partitioned by step shape: write/run-signaled steps are
	 *  implementation work a read-only mode physically cannot finish; signal-free
	 *  or read-signaled steps are exactly what ask/plan modes are for. */
	private partitionOpenWork(ledger: Ledger, open: readonly string[]): { writeShaped: string[]; readOnlyShaped: string[] } {
		const WRITE_STEP_TOOLS = new Set(["write_file", "edit_file", "file_editor", "append_file", "insert_lines", "apply_patch", "run_command"]);
		const writeShaped: string[] = [];
		const readOnlyShaped: string[] = [];
		for (const id of open) {
			const task = ledger.tasks[id];
			const openSteps = (task?.steps ?? []).filter((st) => st.status !== "done");
			const needsWrites = openSteps.some((st) => st.signal !== undefined && WRITE_STEP_TOOLS.has(st.signal.tool));
			(needsWrites ? writeShaped : readOnlyShaped).push(id);
		}
		return { writeShaped, readOnlyShaped };
	}

	private async stopCheck(): Promise<void> {
		// Full-continuous (boardControl: "none"): the model owns the board entirely.
		// No board gates — finish is allowed regardless of board state. Still
		// detect user-directed questions (that's user interaction, not board control).
		if (this.behavior.boardControl === "none") {
			const asksUser = this.endsWithUserQuestion();
			if (asksUser) {
				const last = [...this.state.messages].reverse().find((m) => m.kind === "assistant");
				const question = last?.kind === "assistant" ? last.text : "";
				if (!(await this.tryAnswerQuestion(question))) return this.pause("question");
				return;
			}
			return this.enter("Verify");
		}
		// A delivered plan ends the run regardless of board state — the plan document is
		// the deliverable, and the stripped closing turn cannot close open work anyway.
		// The board still settles first: closeBoard is evidence-based in read-only runs
		// (it never force-closes unsettled steps), so investigation the model actually
		// did closes green and work it skipped stays honestly open in the report.
		if (this.planDelivered) {
			await this.closeBoard();
			return this.enter("Done");
		}
		// A user-directed question pauses before any board mutation — the model is
		// waiting for an answer, not claiming the work is done. Except in read-only
		// runs when the question is an evasion: zero investigation (no tool calls at
		// all) plus open work the model could finish in-mode means the question is
		// process-dithering ("should I update the doc?", "present in chat first?"),
		// not a genuine blocker. A question asked after real investigation is better
		// informed anyway — fall through and treat the turn as a stop attempt.
		const asksUser = this.endsWithUserQuestion();
		const ledgerEarly: Ledger = this.state.ledger;
		const openEarly = openTasks(ledgerEarly, this.deps.runId).filter((id) => ledgerEarly.tasks[id]?.origin !== "divergence");
		if (asksUser) {
			const evasive = !this.isWritable() && this.window.externalCalls === 0 && this.partitionOpenWork(ledgerEarly, openEarly).readOnlyShaped.length > 0;
			if (!evasive) {
				const last = [...this.state.messages].reverse().find((m) => m.kind === "assistant");
				const question = last?.kind === "assistant" ? last.text : "";
				if (!(await this.tryAnswerQuestion(question))) return this.pause("question");
				return;
			}
		}
		await this.closeBoard();
		const ledger: Ledger = this.state.ledger;
		// Divergence episodes are harness-synthesized bookkeeping the model never
		// created and cannot close — they must never gate completion (the steering
		// finish gate excludes them; the kernel check must match, or a phantom x-task
		// blocks the finish of completed work and the model scrambles to "do" it).
		const open = openTasks(ledger, this.deps.runId).filter((id) => ledger.tasks[id]?.origin !== "divergence");
		// Plan-mode inversion (PLAN-021): the board greening means the investigation
		// is done — it says nothing about the deliverable. The document is the
		// deliverable, so a stop without save_plan is refused (bounded like every
		// refusal) with the authorship direction, not silently completed empty.
		if (open.length === 0 && this.isPlanMode() && !this.planDelivered && this.window.refusals < this.limits.maxRefusals) {
			this.window.refusals++;
			await this.emit({
				type: "steer.note",
				rule: "finish.plan.deliverable",
				text: "The run isn't finished — the plan document is the deliverable and it has not been saved. Write it now, grounded in what the investigation found, and save it with save_plan. Ending with a chat summary instead is not completion.",
			});
			await this.emit({ type: "stop.refused", openTaskIds: [] });
			return this.enter("ModelCall");
		}
		// Write/execution-evidence challenge: a green (or empty) board in a writable
		// run whose every call was a read is reconnaissance masquerading as completion —
		// but only when the requested deliverable was implementation or operation.
		// Answer/exploration asks legitimately complete as text with zero mutations.
		// Once per run: if the ask truly needed no changes, the model says so and
		// the next stop sails through. Counters are session-wide — a continuation
		// run inherits the evidence of the work it continues, which is permissive.
		if (open.length === 0 && this.isWritable() && this.runIntent !== "answer" && this.deps.nudgeWrites && !this.writeEvidenceChallenged && this.window.refusals < this.limits.maxRefusals) {
			const { writes, commands } = this.state.counters;
			if (writes === 0 && commands === 0) {
				this.writeEvidenceChallenged = true;
				this.window.refusals++;
				await this.emit({
					type: "steer.note",
					rule: "finish.write-evidence",
					text: this.runIntent === "operation"
						? "The board is green but nothing was executed — every call this run was a read. That is reconnaissance, not the requested operation. If the investigation is done, replace the board with the execution plan (task_replace) and run the requested command now. If execution is impossible, say exactly what prerequisite is missing — in user language, in your reply."
						: "The board is green but nothing was written or executed — every call this run was a read. That is reconnaissance, not completion. If the investigation is done, replace the board with the implementation plan (task_replace) and do the work now. If this ask genuinely needed no changes, say what you found and why nothing needed to change — in user language, in your reply.",
				});
				await this.emit({ type: "stop.refused", openTaskIds: [] });
				return this.enter("ModelCall");
			}
		}
		// No write evidence and no real answer: the run never did the work and never said
		// why. The write-evidence challenge is spent (once per run), so without this the
		// stop would sail through to "completed" (solar: four tool calls written as text,
		// then completed with zero writes). Pause honestly instead.
		if (open.length === 0 && this.isWritable() && this.deps.nudgeWrites && this.state.counters.writes === 0 && this.state.counters.commands === 0 && !this.lastAnswer) {
			await this.emit({ type: "steer.note", rule: "finish.no-evidence", text: "The run ended with no successful write or command and no answer. It is paused, not complete: resume to do the work, or reply with what you found and why nothing needed to change." });
			return this.pause("no write evidence: no successful write or command, and no answer");
		}
		// Plan owed: the sketch was retired because implementation started, and the model never wrote the
		// implementation plan. Nothing is open — the sketch is stale history — so without this the stop
		// would complete work no board tracked and no acceptance verified (step-replay of qwen 2m-r5 T24–T28:
		// failing build, plan never written, text-only stop → "completed"). Refuse like open work, then pause.
		if (open.length === 0 && this.isWritable() && this.planOwedInLog()) {
			if (this.window.refusals < this.limits.maxRefusals) {
				this.window.refusals++;
				await this.emit({ type: "steer.note", rule: "finish.plan-owed", text: "The run isn't finished: you started implementing, so the investigation sketch was retired, and the implementation plan was never written — nothing tracks or verifies the changes. Write the plan now in one task_replace (tasks with the write/edit steps for the files you changed and an acceptance command that runs the tests), then finish the work it describes." });
				await this.emit({ type: "stop.refused", openTaskIds: [] });
				return this.enter("ModelCall");
			}
			return this.pause("plan owed: implementation started but no implementation plan tracks or verifies it");
		}
		if (open.length === 0 && (await this.forceRequirementsAtFinish())) return this.enter("ModelCall");
		if (open.length === 0) {
			// Integration gap: created production code nothing existing references,
			// with zero pre-existing-file edits, is a parallel-universe artifact —
			// refuse twice, then pause. Never completed. Probe-absent = off.
			if (await this.integrationGapStop()) return;
			// Verified-once is not verified-forever: re-run any acceptance that
			// predates later writes before completion is allowed. A regression
			// reopens the task and the model repairs it; only genuinely green
			// boards reach Verify.
			if (await this.reverifyStaleAcceptance()) return this.enter("ModelCall");
			// Test-filtered acceptances prove a slice; the broadened full suite
			// must also be green after the last mutating call before finishing.
			if (await this.fullSuiteGate()) return this.enter("ModelCall");
			const verdict = await this.steering.run("onStop", { ledger });
			await this.noteAll(verdict.notes);
			if (verdict.verdict.kind === "allow") {
				const blocked = blockedTasks(ledger).filter((id) => ledger.tasks[id]?.runId === this.deps.runId).map((id) => {
					const t = ledger.tasks[id]!;
					return `${id} ${t.title}${t.evidence.length ? ` — ${t.evidence.at(-1)}` : ""}`;
				});
				if (blocked.length) await this.emit({ type: "steer.note", rule: "finish.blocked", text: `Finished with blocked task(s): ${blocked.join("; ")}` });
				if (this.deps.nudgeWrites && this.window.calls === 0 && !this.window.nudged) {
					this.window.nudged = true;
					await this.emit({ type: "steer.note", rule: "nudge.proceed", text: "You ended the run without calling any tools or changing files. If the task asks for implementation or exploration, do it now using your tools. If you are blocked on something only the user can provide, state exactly what is missing." });
					return this.enter("ModelCall");
				}
				return this.enter("Verify");
			}
		}
		if (open.length && !this.isWritable()) {
			// Write/run-signaled steps genuinely cannot finish in a read-only mode,
			// but signal-free or read-signaled steps (survey, analysis, prioritization)
			// are exactly what ask/plan modes are FOR — ending there and blocking them
			// is a false negative. Refuse the stop for read-only-completable work so
			// the model finishes it in-mode; blocked-finish only the write-shaped rest.
			const { writeShaped, readOnlyShaped } = this.partitionOpenWork(ledger, open);
			if (readOnlyShaped.length && this.window.refusals < this.limits.maxRefusals) {
				this.window.refusals++;
				const names = readOnlyShaped.map((id) => `${id} "${ledger.tasks[id]?.title ?? ""}"`).join(", ");
				// Name the concrete closure for each open step — "finish the work"
				// alone reads as process noise to small models, which then narrate the
				// board instead of doing the investigation that would close it.
				const stepHints = readOnlyShaped.flatMap((id) =>
					(ledger.tasks[id]?.steps ?? [])
						.filter((s) => s.status !== "done" && s.status !== "blocked")
						.map((s) =>
							s.signal
								? `"${s.text}" closes on a ${s.signal.tool} call${s.signal.path ? ` (${s.signal.path})` : ""} — any read/search/explore investigation call counts`
								: `"${s.text}" is analysis — do it now in your reply text, no tool call needed`,
						),
				);
				const hintText = stepHints.length ? ` Open steps and what closes them: ${stepHints.join("; ")}.` : "";
				await this.emit({ type: "steer.note", rule: "finish.readonly.inmode", text: `These tasks are read-only work — finish them in this mode instead of ending: ${names}. Reading, searching and analyzing are all allowed here; write-shaped steps are the only ones that need a code-mode run.${hintText} Do not restate the board or describe blockers — do the investigation and answer.` });
				await this.emit({ type: "stop.refused", openTaskIds: open });
				return this.enter("ModelCall");
			}
			// Only write-shaped work remains (or the model kept refusing to do the
			// read-only work it was given). End honestly: blocked, named, with the
			// reason distinguishing which is which.
			const names = open.map((id) => `${id} "${ledger.tasks[id]?.title ?? ""}"`).join(", ");
			for (const id of open) {
				const reason = writeShaped.includes(id) ? "read-only run ended — implementation belongs to a code-mode run" : "read-only run ended with the read-only work unfinished";
				await this.emit({ type: "task.updated", id, to: "blocked", reason });
			}
			await this.emit({ type: "steer.note", rule: "finish.readonly", text: `Run ended in a read-only mode with task(s) unfinished here: ${names}` });
			return this.enter("Verify");
		}
		if (this.window.refusals >= this.limits.maxRefusals) {
			const names = open.map((id) => `${id} "${ledger.tasks[id]?.title ?? ""}"`).join(", ");
			const question = `The agent keeps trying to finish but these tasks are still open: ${names}. Continue working? Choosing no pauses the run for your direction — unfinished work will not be reported as complete.`;
			const proceed = this.deps.onSteerAsk ? await this.deps.onSteerAsk(question) : false;
			if (proceed) {
				// Fresh refusal window — the user chose to let it keep working.
				this.window.refusals = 0;
			} else {
				if (this.noWriteEvidence()) {
					await this.emit({ type: "steer.note", rule: "finish.no-evidence", text: `The run ended with open work and no successful write or command: ${names}. It is paused, not complete — resume to do the work.` });
					return this.pause("no write evidence: open work ended with no successful write or command");
				}
				await this.emit({ type: "steer.note", rule: "finish.open-paused", text: `The run is paused, not complete: ${names} remain open. Resume to repair the evidence or correct the plan; ending here must never be scored as completion.` });
				return this.pause(`open work requires user direction: ${names}`);
			}
		}
		this.window.refusals++;
		await this.emit({ type: "stop.refused", openTaskIds: openTasks(this.state.ledger, this.deps.runId) });
		this.enter("ModelCall");
	}

	private async verify(): Promise<void> {
		const ledger: Ledger = this.state.ledger;
		// Divergence episodes are report-only bookkeeping: they never gate
		// completion (stopCheck excludes them) and episodes open at run end stay
		// honestly in_progress by design — the invariant must match, or any run
		// that ever wandered fails at the finish line with the work done.
		const open = openTasks(ledger, this.deps.runId).filter((id) => ledger.tasks[id]?.origin !== "divergence");
		if (open.length && this.behavior.boardControl !== "none") throw new Error(`invariant: finish reached with open tasks ${open.join(", ")}`);
		// acceptance:none tasks carry no machine-checkable criterion, so nothing
		// exists to verify them against — their evidence basis is their steps.
		// The invariant enforces verification only where a criterion exists.
		const unverified = tasksOfRun(ledger, this.deps.runId).filter((id) => {
			const t = ledger.tasks[id];
			return t?.status === "done" && t.acceptance.kind !== "none" && !ledger.verified.includes(id);
		});
		if (unverified.length && this.behavior.boardControl !== "none") throw new Error(`invariant: done without a passing check: ${unverified.join(", ")}`);
		this.enter("Done");
	}
}

/** Failures the web cannot answer better than the compiler or the test already did. */
/** A test run that compiled and executed, then failed on this code's behaviour: assertion failures or
 *  test errors, with no compile/API gap in the same output. The web cannot answer it; the code can. */

/** What is failing, in a sentence a user can act on: "7 of 11 tests failing — Class.test: message; …"
 *  for test runs (surefire's per-test summary lines), else the first distilled error lines. */
export function stuckFailureSummary(output: string): string {
	const totals = [...output.matchAll(/Tests run: (\d+), Failures: (\d+), Errors: (\d+)/g)].at(-1);
	const failing = totals ? Number(totals[2]) + Number(totals[3]) : 0;
	const tests = [...new Set([...output.matchAll(/^\[ERROR\]\s+([A-Z]\w*\.\w+):\d+\s+(.+?)(?:\s+==>.*)?$/gm)].map((m) => `${m[1]}: ${m[2]!.trim()}`))].slice(0, 2);
	const lead = totals && failing ? `${failing} of ${totals[1]} tests failing` : "";
	const detail = tests.length ? tests.join("; ")
		: renderFailureDigest(output, 3).split("\n").map((l) => l.trim().replace(/(?:\/?[\w.-]+\/)+([\w.-]+)/g, "$1")).filter((l) => l && !/Tests run:|BUILD FAILURE|^\[INFO\]/.test(l)).slice(0, 2).join("; ");
	return [lead, detail].filter(Boolean).join(" — ").slice(0, 300);
}

/** The first failing test named in runner output (surefire `Class.method`, jest/vitest `✕ name`). */
export function failingTestName(output: string): string | undefined {
	return /\b([A-Z]\w*Test\w*\.\w+)(?::\d+)?\s/.exec(output)?.[1] ?? /(?:✕|×)\s+(.+?)\s*(?:\(\d+\s*ms\))?$/m.exec(output)?.[1]?.trim();
}

export function webResearchUseless(output: string): boolean {
	if (/unreported exception|must be caught or declared to be thrown|[Aa]lternatives in a multi-catch|might not have been initialized|missing return statement|unreachable statement|is already defined in|non-static \w+ .* cannot be referenced from a static context|is not abstract and does not override/.test(output)) return true;
	// Assertions about this code's behaviour, with no unresolved API in the same output.
	const assertion = /AssertionFailedError|AssertionError|expected:\s*<[^>]*> but was:\s*<|Tests run: \d+, Failures: [1-9]/.test(output);
	const apiGap = /cannot find symbol|does not exist|NoSuchMethodError|NoClassDefFoundError|ClassNotFoundException|cannot be applied to given types/.test(output);
	return assertion && !apiGap;
}

/** The research note's framing. "Trust these facts over recall" is earned only when the excerpt is
 *  about the failing subject: it names it, or names an identifier sharing two or more meaningful camel
 *  tokens with it (an invented XSSFWorkbookEventReader is answered by the real XSSFReader). Otherwise it
 *  is a lead to check, not ground truth (audit F2: R3 T14 injected a POI component page cut at the
 *  SXSSF paragraph as "Use this approach"). */
/** Whether an excerpt is about the failing subject. A bare exception class is never the subject: every
 *  web page about IOException is about IOException in general, not about this call (r22: a mark/reset
 *  answer was framed as ground truth for `runnable.run()`). */
export function researchRelevant(facts: string, subject: string): boolean {
	const simple = subject.replace(/\(.*$/, "").split(/[.#]/).filter(Boolean).pop() ?? "";
	if (/(?:Exception|Error|Throwable)$/.test(simple)) return false;
	return researchRelevantTo(facts, simple);
}

function researchRelevantTo(facts: string, simple: string): boolean {
	const camel = (w: string) =>
		w
			.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|_/)
			.map((t) => t.toLowerCase().replace(/s$/, ""))
			.filter((t) => t.length > 2 && !["get", "set", "new", "the"].includes(t));
	const wanted = new Set(camel(simple));
	const idents = new Set(facts.match(/[A-Za-z_][\w$]*/g) ?? []);
	return simple.length >= 3 && (idents.has(simple) || [...idents].some((id) => camel(id).filter((t) => wanted.has(t)).length >= Math.min(2, wanted.size)));
}

export function researchFraming(facts: string, subject: string): string {
	const simple = subject.replace(/\(.*$/, "").split(/[.#]/).filter(Boolean).pop() ?? "";
	const camel = (w: string) =>
		w
			.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|_/)
			.map((t) => t.toLowerCase().replace(/s$/, ""))
			.filter((t) => t.length > 2 && !["get", "set", "new", "the"].includes(t));
	const wanted = new Set(camel(simple));
	const idents = new Set(facts.match(/[A-Za-z_][\w$]*/g) ?? []);
	const relevant = simple.length >= 3 && (idents.has(simple) || [...idents].some((id) => camel(id).filter((t) => wanted.has(t)).length >= Math.min(2, wanted.size)));
	return relevant
		? `Harness research for the repeated failure (it covers ${simple} — trust these facts over recall):`
		: "Harness research for the repeated failure (a web excerpt that does not mention the failing symbol — a lead to check against the project's real API, not ground truth):";
}

/** A command that only inspects the project (reads, searches, dependency listings) — never a build,
 *  test or mutation. Used to tell a reconnaissance sketch's checks from real acceptance work. */
export function isInspectionCommand(command: string): boolean {
	const c = command.replace(/^\s*cd\s+\S+\s*&&\s*/, "").trim();
	if (!c) return false;
	if (isReadOnlyCommand(c)) return true;
	// find … -exec <reader> {} \; — the exec'd program decides (R5 inv1: `-exec grep -l -i … {} \;`).
	// Quoted text is literal (a `\|` alternation inside a grep pattern is not a pipe).
	const unquotedC = c.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
	const execd = /^find\b[^|;&]*?\s-exec(?:dir)?\s+(\S+)[^|;]*?(?:\\;|\s\+)\s*((?:\|\s*(?:head|tail|wc|sort|uniq|grep)\b[^|;&>]*)*)$/.exec(unquotedC);
	if (execd && /^(?:grep|egrep|fgrep|rg|cat|head|tail|wc|ls|file|stat)$/.test(execd[1]!)) return true;
	const head = c.split("|")[0]!.trim();
	return /^(?:\.\/mvnw|mvn)\b(?:\s+-\S+)*\s+dependency:(?:tree|list|analyze|resolve|build-classpath)\b/.test(head) ||
		/^(?:\.\/gradlew|gradle)\b.*\bdependencies\b/.test(head) ||
		/^(?:npm|pnpm|yarn)\s+(?:ls|list|why)\b/.test(head);
}
