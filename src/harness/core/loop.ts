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

/** See LoopRunner.rollbackOn: the rollback to the last passing build is switched off. */
const ROLLBACK_ENABLED = false;

export { isBehaviorFailure } from "../tools/failureKind";
import { APPROACH_RULE, approachesGiven, approachNote, nextApproach } from "../tools/approach";
import { noteWantedLines, type WantedLine } from "../../tools/wantedLines";
import { compareBehaviour } from "../tools/compareBehaviour";
import { namedVersion, type Packages } from "../../languages/engine/packages";
import type { LibraryStep } from "./contracts/events";
import { fetchFailure, toolVersions, type FetchFailure, type ToolVersion } from "../../languages/fetch";
import { FETCH_WAITS } from "../tools/fetchRetry";
import { stagePlan } from "../planning/stages";
import { failingAssertionSites } from "../tools/assertionSource";
import { clearJvmClassOutputs } from "../../tools/staleBuild";
import { noteShownLines } from "../../tools/fileTools";
import { printSiteOf, renderSite } from "../tools/printSites";
import { optionVariants, optionsAfterInputs, printedText } from "../tools/optionOrder";
import { classifyCompileErrors, hasUnknownApiError, workspaceDeclarations, type WorkspaceDeclarations } from "../tools/compileErrorKind";
import { isBehaviorFailure } from "../tools/failureKind";
import {
	SchemaError,
	type ImageInput,
	type CompletionCheck,
	type EventBody,
	type LoopDetectorConfig,
	type ModelPort,
	type ModelRequest,
	type ModelResponse,
	type ReasoningEffort,
	type SessionEvent,
	type Task,
	type ToolCall,
	type ToolPort,
	type ToolResult,
	type ToolSpec,
	type Usage,
	type VerifierPort,
	type StoppedRun,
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
import { lineStats } from "../../diff/hunks";
import { snapshotHarnessExecutionState } from "../../context/adapters/harnessStateSnapshot";
import { buildRunCloseout } from "../../context/compaction/taskCloseout";
import { buildHarnessContextManifest, captureWireMessages } from "../../context/adapters/harnessManifest";
import { nextKey } from "../../context/ingest/repeatedNext";
import { allRequirementsMet, mustWrite, plainNext, sinceSaid, testsGreenNow, TEST_MISSING, stuckBuild, STUCK_ATTEMPTS, STUCK_BUILD_ATTEMPTS, STUCK_BUILD_TURNS, STUCK_OUTPUT_TOKENS, planAnalysis, sharedMissing, collectWorkingFiles, knownFiles, freshJavaFindings, valueTraceForCheck, editRecovery, knownCause, failedEditRegion, fullFileBlocks, guideNames, noOpEditFix, FULL_TURNS, isWriteToolCall, pathsOfInput, rangeWorkingCopy, shortCommand, holdsTest, testFilesIn, testUpNext, toolInputsByCallId, standingWrites, verificationTimeline, factsHeldBack, WORKING_COPY_PREFIX } from "../../context/adapters/harnessProjection";
import { unfilteredCommand } from "../tools/commandText";
import type { ExecutionStateStore } from "../../context/contracts/ports";
import type { CheckpointProvider } from "./policies/checkpoint";
import type { ReferenceProbe } from "./policies/references";
import type { SymbolProbe } from "./policies/symbols";
import type { WorkspaceObserver } from "./policies/workspace";
import { broadenTestCommand, isProductionPath, pathStem, sourceExtFamily, wordAppearsIn } from "../tools/finishGates";
import { callServesPlan, softMatchStep } from "./divergence";
import { ELIDED_ARG_MARKER, fabricatedCallLines, initialState, primaryErrorLine, project, reduce, writeCarriesElisionMarker, type HarnessState, observedWriteCallIds, observedWritesOf } from "./projections";
import { modelWireEvent } from "./wireCapture";
import { identifyCalls } from "./toolCallIds";
import { callIsReadOnly, READ_ONLY_TOOL_NAMES, SteeringRegistry } from "../defaults/steering";
import { CircuitBreakerRegistry, isEscapeCall, type CircuitBreakerMode } from "../defaults/circuitBreaker";
import { applyRuleMode } from "../rules/applyMode";
import { inferStepSignal, IMPLEMENTATION_ACTION, normalizeStepSignals, OPERATION_ACTION } from "../planning/stepSignals";
import { repeatedOutput } from "./repeatedOutput";
import { observe, currentObservation, independentVerdicts, type IndependentHost } from "../verification/independent";
import { compilesTestSources, isVerificationCommand, verificationExitCanBeMasked, verificationFamily, verificationOutcomeHidden } from "../tools/verification";
import { resolveStepPaths, workspaceFiles as listWorkspaceFiles } from "../tools/pathResolve";
import { classesInCompileErrors, classpathIndex } from "../../languages/java/classpathFacts";
import { missingClassOf, withDependencyClasspath } from "../../languages/java/runClasspath";
import * as path from "node:path";
import { callersLeft, sayUsers, usersOf } from "../../languages/engine/callers";
import { withMeant } from "../../languages/engine/meant";
import { notAsStated, shapeKey, statedShapes } from "../../languages/engine/stated";
import { droppedNote } from "../../languages/engine/dropped";
import { docUpTo } from "../../languages/engine/guide";
import { testFilter } from "../tools/testScope";
import { editHistory, UNDO_EDIT } from "../../tools/undoEdits";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { ruleOffInArm } from "./arms";
import { libraryContractFacts } from "../tools/contractFacts";
import { missingPathFacts } from "../tools/pathFacts";
import { extractForbiddenIds } from "../defaults/doneCriteria";
import { asksForTests, besidesTests, forbiddenHits, isTestPath, isTestWritingStep, reintroducedForbidden, forbiddenName, requirementFailure, runsTests, taskAcceptanceCommand, unmetRequirements } from "../tools/requirementCheck";
import { extractUnresolvedSymbols } from "../tools/symbolFacts";
import { LANGUAGE_INTEL_TOOLS, SHELL_TOOL_NAMES } from "../tools/readOnly";
import { existingTestContracts, unitPrecisionConflicts, unitQuantityConflicts, writtenFacts } from "../tools/formatContracts";
import { fileSyntaxIssues, readWorkspaceText, structureIssues } from "../tools/structure";
import { isTestSourcePath } from "../tools/verification";
import { testFiles } from "../tools/formatContracts";
import { betterRank, checkKey, describeRank, rankCheck, type CheckRank } from "../tools/progress";
import { changesRun, isBuildFile, checksStatus, currentFileHash, currentTextHash, extractRequirements, isPlainRequest, isSettled, isSourceEditPath, namedChecks, provesFail, provesPass, resolveProtected, stepConflict, type CheckRun, type ProtectedFile } from "../tools/requirements";
import { announcedCall } from "../tools/announced";
import { leavesNothing, saysInPlace } from "../tools/inPlace";
import { COMPARE_FIRST, hasParts, lookedFor, sayMissing, type StatedNames } from "../tools/requestNames";
import { PLAN_GUESS, ANY_TEST, conditionalExits, describeMessage, isSuiteCheck, isWordOnly, hasOwnCheck, checkRequirement, isBehaviorRequirement, judgeRequirement, lackedIn, readWorkspaceFile, runCheckOutcome, type CheckContext, type CheckStatus } from "../tools/completionChecks";
import { completePlan, parsePlanText, planTextRequest, type PlanInput } from "../planning/planText";
import { parseAnalysis, planProblems, planRequest, planReturned, SHARED_ASKED, SHARED_FROM, withRunCommands } from "../planning/planRequest";
import { aboutRequirement, checksForBuildTool, checksThatOnlyBuild, collapseGaps, dropUnfailable, planGaps, repairClassNames, repairPlan, splitPlan, stepScore, testFileFor, testFileNamed, testFileWritten, testIsFor, withSuiteChecks, wordsLost } from "../planning/planChecks";
import { exampleCommand, exampleRun } from "../tools/exampleRun";
import { missingImportHint } from "../../languages/java/jdkImports";
import { lookedUp } from "../../languages/looks";
import { redactForModel } from "../../tools/redact";
import { languageNamedIn, settledHints, withBasis, programName, type SourcePast, buildErrors, buildExcerpts, buildFacts, buildHintsIn, entryFile, languageOf, runProgramCommand, sourceName, testRunDied, type BuildError, type CodeFinding, type Language, programNameIn, programStartedBy } from "../../languages";
import { leftoversIn, leftoversNote, stripWorkingOutInput, type Leftover } from "../tools/leftovers";
import { fixedValueReason, fixedValues } from "../tools/fixedValues";
import { inToolForm } from "../../tools/callForm";
import { guessPath } from "../../tools/missingPath";
import { restorePackageLine } from "../../languages/java/packageLine";
import { failingProjectFile } from "../tools/failingFile";
import { renderFinding } from "../../languages/findings";
import { workspaceFiles } from "../tools/pathResolve";
import { findRowDrop, gateHolds, javaClasspath, javaLiteral, lostDecimals, methodProbeCommand, parseProbe, probeCommand, staticSignature } from "../../languages/java/rowDrop";
import { sizeBytes } from "../tools/valueMismatch";

import { paramCount, rememberSignatures, signatureChanges, signatureConflictText, testCallsOf } from "../../languages/java/signatureConflict";
import { analyzeShell, isCheckCommand } from "../tools/shellPlan";
import { compiledByProject, detectProjectTestCommand, runWithInput } from "../tools/projectTest";
import { inferRunIntent, type RunIntent } from "../planning/taskIntent";
import { defaultInput, gatherInitialFacts, runsWithoutArgs, protectedApiFacts, requestDataFiles, rowFormatSources, type InitialFacts } from "../tools/initialFacts";
import { correctExpects, csvRows, parseSize, projectRowFormat, renderRow, xlsxRows, type DataRows, type RowFormat } from "../tools/outputFormat";
import { editCapture, editHash, type EditBase } from "../../tools/editCapture";
import { argumentGuess, exitGuess, fileInvocation, groundedCheck, literalSources } from "../verification/integrity";
import { wrongClaims } from "../tools/dataClaims";
import { cleanCommandOutput, limitOutput } from "../../context/ingest/commandOutput";
import { failedTests } from "../../context/ingest/testFailures";
import { expectedRun, programArgs, programRules, refusalWords, refusedExtension, requestProse, skipsBlankRows, rowPrefixes, unprintedExpects, unreadableValues, withoutInventedWording, statesData, type ExpectedRun, type ProgramRules } from "../tools/expectedOutput";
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
	activeTask,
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
	firstPlanTool,
	PROVEN,
	SET_ASIDE,
	BUILD_FAILED_WAS,
	type Ledger,
} from "./taskLedger";
import { wrongDirection } from "./policies/research";
import { certainEdit, importsOf } from "../tools/certainEdit";
import { restOfFix } from "../tools/halfFix";
import type { BuildHint, FollowPlan, TraceWanted } from "../../languages/types";
import { foldProgress, focusOf, GIVE_UP_FACTOR, MAX_SET_ASIDE, otherWork, ownersOf, MENDED_ROUNDS, STUCK_ROUNDS, STUCK_TURNS, type TaskProgress } from "../planning/taskFocus";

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
export const bareArgsToolCall = (text: string, specs: readonly { name: string; inputSchema: unknown }[]): string | undefined => {
	// A quote is only ever a string here: when it could also be plain text, prose with many quotes and one unclosed `{`
	// was tried in 2^n ways and froze the run (nemotron adv-focus-r26 T35: 17k characters, 17 minutes, until stopped).
	for (const m of text.matchAll(/\{(?:[^{}"]|"(?:[^"\\\n]|\\.)*")*\}/g)) {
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

/** How often in a row a reply that only announces a call is asked for the call, before it counts as a stop. */
const ANNOUNCED_RETRIES = 3;

/** A turn that only announces the next step ("I'll start by…") answers nothing: the work it names has not happened. */
const INTENT_OPENER = /^\s*(i['’]?ll|i will|i['’]?m going to|i am going to|let me|let['’]s|now i['’]?ll|next,? i['’]?ll|first,? i['’]?ll)\s+(start|begin|reproduce|check|look|read|find|search|explore|map|inspect|review|examine|open|run|fix|implement|add|update|change|edit|write|trace|locate|identify|continue|proceed|gather|investigate|verify|test|build|compile|make|do)\b/i;
const REPORTS_RESULT = /\b(nothing|already|no change|because|so that|result|found|confirmed)\b/i;
export const isIntentOnly = (text: string): boolean => INTENT_OPENER.test(text) && text.trim().length < 400 && !REPORTS_RESULT.test(text);

/** A reply without its `suggestions` block. The system prompt asks for that block, a JSON list of next steps, at the end of a
 *  summary; its `id`, `title` and `steps` read as the arguments of a task call, and a finished run was told that nothing ran. */
export const withoutSuggestions = (text: string): string => text.replace(/```suggestions\s*\n[\s\S]*?(?:```|$)/g, "");

export const textToolCall = (reply: string, specs: readonly { name: string; inputSchema: unknown }[]): string | undefined => {
	const text = withoutSuggestions(reply);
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

/** Tools that write the paths they are given and no others. */
const FILE_TOOLS = /^(write_file|undo_edit|edit_file|file_editor|append_file|insert_lines|replace_lines|replace_function)$/;

/** The build tool, or something it needs, could not be downloaded after every try: nothing was built or tested. */
class ToolUnavailable extends Error {
	constructor(readonly failure: FetchFailure, readonly command: string) { super(`${failure.tool} could not download ${failure.what}`); }
}

export type LoopPhase = "Idle" | "ModelCall" | "ToolBatch" | "StopCheck" | "Verify" | "Done" | "Paused" | "Failed";

export interface HarnessLimits {
	/** Model calls allowed per window (a window is one run or one resume). */
	maxTurns: number;
	/** Input tokens allowed for the whole session. */
	/** The most input a sub-run may send. Absent: the model's own ceiling (HarnessBehavior.inputTokenCeiling), if it has one. */
	maxInputTokens?: number;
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
/** Consecutive board-only decision turns while implementation write work is open.
 *  Board administration is the one always-sanctioned channel, so cornered weak
 *  models escape into it: measured eval shape — the final 12 turns pure
 *  task_replace/task_step_update churn, no external work, artifact stalled. */
const BOARD_ONLY_NOTE_TURNS = 3;
/** Turns the model gets to write the test that shows a missing exit code before the user is asked. */
const EXIT_TEST_TURNS = 3;
const BOARD_ONLY_STOP_TURNS = 6;
/** Marker reason on a legal done → in_progress step reopen — replay admits
 *  the transition only on this prefix (taskLedger.ts). */
const REOPEN_REASON = "reopened: verification failed after this step closed";
/** log_slice is the expansion contract — "full detail is always recoverable" — so it returns
 *  whole results; this only bounds a pathological range (head + tail, failures live at the tail). */
const LOG_SLICE_CAP = 50_000;

/** What an event holds that a model can read: a result's output, and for a single event it asked for its own reply and
 *  calls. Undefined for the harness's records, and for the request and the project facts, which every request shows. */
function sliceText(e: SessionEvent, few: boolean): string | undefined {
	if (e.type === "tool.finished" || e.type === "harness.check" || e.type === "example.result") return e.output || undefined;
	if (e.type === "verifier.result" || e.type === "check.result") return e.detail || undefined;
	if (e.type !== "model.response" || !few) return undefined;
	return [e.text, ...e.toolCalls.map((c) => `${c.name} ${JSON.stringify(c.input)}`)].filter(Boolean).join("\n") || undefined;
}

/** Turns a library is asked for before the work goes on without asking. */
const LIBRARY_TURNS = 4;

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

export const DEFAULT_LIMITS: HarnessLimits = { maxTurns: 50, maxRefusals: 3 };

/** ModelCall retry cadence for a dropped connection (postStream's own short
 *  retries already failed — this backstop waits out longer outages). */
/** From here on a test suite is too slow to run on every change. */
const SLOW_TESTS_MS = 60_000;
const NETWORK_RETRY_DELAYS_MS = [5_000, 15_000, 30_000];
/** Forcing: identical verifications (same command, same result, no write between) before the run pauses.
 *  2 = the first unchanged re-run. A re-run with nothing changed carries no new information, and a failed one
 *  is already refused after the first failure at l0/l1; each wasted repeat is a full turn of replayed context. */
export const FORCE_REPEAT_PAUSE = 2;
/** A failed check run again without a change costs a turn and shows nothing new, which the second run is told. Asking the user
 *  is for a model that goes on after that: after the second it had not had one turn to act on what it was told. */
export const SAME_FAILURE_PAUSE = 5;
/** Prefix of the loop's answer to a read of a pinned-current path (it never executes). */
export const PINNED_READ_PREFIX = "The current content of ";
/** Tasks reordered so each comes after the tasks it depends on (stable otherwise): the ledger creates them in order
 *  and refuses a dependency on a task not created yet. A cycle keeps the plan's own order. */
function dependencyOrder(tasks: Task[]): Task[] {
	const ids = new Set(tasks.map((t) => t.id));
	const placed = new Set<string>();
	const out: Task[] = [];
	let left = [...tasks];
	while (left.length) {
		const next = left.find((t) => (t.dependsOn ?? []).every((d) => !ids.has(d) || placed.has(d)));
		if (!next) return [...out, ...left];
		out.push(next);
		placed.add(next.id);
		left = left.filter((t) => t !== next);
	}
	return out;
}

/** Source files whose write steps wait for a passing build before they close. */
const SOURCE_STEP_PATH = /\.(java|kt|scala|ts|tsx|js|jsx|mjs|cjs|py|go|rs|cs|cpp|cc|c|h|hpp|swift|rb|php)$/i;
/** Prefix of the loop's answer to a read of a file the run's facts hold whole and unchanged (it never executes). */
export const FACTS_READ_PREFIX = "Already in Project facts: ";
/** Prefix of the loop's answer to a whole read of a file whose current text is the run's own recent write_file call. */
export const HELD_COPY_PREFIX = "Already shown whole: ";
export const WRITE_COPY_PREFIX = "Already in your write_file call: ";
/** Turns the plan is the only offered call while the facts-first plan is owed; then every tool comes back. */
const PLAN_FORCED_TURNS = 3;
/** Edits the first task may take over the method the later ones build on, before the run goes on without it. */
const SHARED_ROUNDS = 3;
/** Turns the model may take without an edit before the same request is let go: it looked, and found nothing to change. */
const SHARED_LOOKS = 2;
/** Turns after which a comparison that was asked for is over, and one that names something no file has. */
const COMPARE_LOOKS = 4;
/** Replies in all since the question, edits between them included. After that the requirement closes without an answer. */
const COMPARE_MOST = 12;
const NAME_LOOKS = 3;
/** Cap on the recorded output of the request's example run: it is replayed in Current state every turn. */
/** Forcing: reads allowed after a failed verification before tools narrow to edits. */
// Two reads after a failure the request already locates, then only edits (r15 T11-T14: four reads of the same lines
// while the next move named the failure).
export const FORCE_READ_BUDGET = 2;

/** Rules that are off unless a rule set turns them on. `force.edit-only` narrowed the tools to edits after two reads
 *  of a failing state; in nemotron adv-v10-plan-r26 it fired after T11, and the edit it forced (T13) broke the build. */
export const DEFAULT_OFF_RULES: ReadonlySet<string> = new Set(["force.edit-only"]);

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
	independent?: IndependentHost;
	/** The project's own test command for the stop-time fallback; defaults to detection from workspaceRoot. */
	projectTestCommand?: () => string | undefined;
	limits?: Partial<HarnessLimits>;
	/** Called when a window hits maxTurns. Returning true extends the ceiling by the configured amount; false/undefined pauses. */
	onTurnLimit?: (used: number, limit: number) => Promise<boolean>;
	/** Rules out a steering "ask" verdict (e.g. a failed plan). True continues the
	 *  run; false or absent pauses with the question as the reason. */
	onSteerAsk?: (question: string) => Promise<boolean>;
	/** A user decision point (token budget reached, no progress, a stuck loop): the question says where the work
	 *  stands. True continues the same run; false or absent pauses on the question, and a reply resumes it.
	 *  Unattended hosts leave it out — spending more is never decided for the user. */
	onContinue?: (question: string) => Promise<boolean>;
	loop?: Partial<LoopDetectorConfig>;
	/** Resolved provider/model behavior; defaults to the shared implementations. */
	behavior?: HarnessBehavior;
	/** The run's workspace root — when known, model call paths are normalized
	 *  to workspace-relative at intake so every per-file state map (steering,
	 *  ledger signals, working files) keys the same file identically whether
	 *  the model named it relative or absolute. */
	workspaceRoot?: string;
	secretValues?: () => Iterable<string>;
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
	/** Facts-first start (PLAN-026 phase 4, `control.planning.factsFirst`): the project facts read before the first
	 *  turn. Absent = the local reader over `workspaceRoot` (src/harness/tools/initialFacts.ts); a host whose workspace
	 *  is not on this machine (the cloud sandbox) injects its own or gets the planner sketch, as undefined does. */
	initialFacts?: (input: { request: string; protectedPaths: readonly string[] }) => Promise<InitialFacts | undefined>;
	/** Opt-in workspace observation: tracked files are hashed after every call that can change files and
	 *  before every model request, and any difference is logged as `workspace.changed` — the fact the
	 *  Working-files pins and staleness checks follow, instead of guessing writes from command text.
	 *  Absent = command-text inference only. */
	workspaceObserver?: WorkspaceObserver;
	/** Build check run after a successful Java edit that passes the syntax check: compiles the project
	 *  and returns the verdict with its output. It never emits a verifier result and never refuses a write;
	 *  the loop turns a failure into a steer note naming the first errors. Absent = no build check. */
	postEditCheck?: () => Promise<{ ok: boolean; output: string; command?: string; purged?: number } | undefined>;
	/** Reads the run's Java files with the JDK's compiler API after each post-edit build (languages/java/javaCheck.ts). Logged as
	 *  java.findings; undefined = it could not run. Absent = no check. */
	inspectSources?: (files: readonly string[]) => Promise<CodeFinding[] | undefined>;
	/** Optional pause before each model turn, so a person watching the run can read what just happened
	 *  (tool results painted, the board updated) before the next action. Hosts set it for interactive
	 *  runs only; unattended evals leave it unset. */
	pace?: () => Promise<void>;
	/** Positive-guidance ladder rung 3: harness-side research when repeated
	 *  same-signature failures prove parametric memory wrong. Awaited inline in
	 *  the verification-failure path — the model's next turn is gated on it, so
	 *  there is no race where the loop advances past the injection. */
	research?: import("./policies/research").ResearchProvider;
	/** Asks a package registry about a library by its name (tools/packageRegistry.ts). Absent: a library is added without a looked-up version. */
	packageRegistry?: import("../../languages/engine/packages").Get;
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
/** Results up to this size are returned whole when a repeat is answered from the held result. */
const HELD_WHOLE_CHARS = 1500;
/** A build or test result goes back whole up to here. */
const HELD_LIMIT_CHARS = 12_000;
/** Lines that name why a program failed (exception class, cause chain) — always kept in a held digest. */
const CAUSE_LINE = /^(Caused by:|Exception in thread|Error: Could not|[\w$.]+(?:Exception|Error)\b)/;
/** Prefix of a held answer: the call was not run, so its text is never stored as the call's own result. */
/** Edit tools that find their target by old_text. */
const TEXT_MATCH_EDITS = new Set(["edit_file", "file_editor"]);
const SAME_PREFIX = "It ran again, with the same result as before: nothing has changed since your identical earlier call";
/** An output without what differs from one run to the next: durations, clock times, object addresses. */
const withoutTimes = (t: string) => t.replace(/\d{4}-\d\d-\d\d[T ]?/g, "").replace(/\d+:\d\d(?::\d\d)?(?:[.,]\d+)?/g, "#").replace(/\d+(?:[.,]\d+)?\s*(?:ms|s|sec|secs|seconds?|min)\b/g, "#").replace(/@[0-9a-f]{5,}\b/g, "@#").replace(/\s+/g, " ").trim();
const HELD_PREFIX = "Not re-run: this is the result of your identical earlier call, unchanged";

/** Status rounds the stop may ask the model for per run (each one is a full model turn). */
const STATUS_ASKS_PER_RUN = 3;

/** A blocked reason naming a cause outside the workspace: something missing that the run cannot create, a
 *  permission or access, the network, credentials, or the user's decision. */
const OUTSIDE_CAUSE = /\b(?:permission|denied|not permitted|access|credential|api key|token|network|offline|cannot (?:download|install|reach|connect)|not installed|unavailable|missing (?:dependency|library|jar|tool|file|credentials?)|(?:file|dependency|library) (?:is )?(?:missing|not found)|user (?:must|has to|needs to|decides?)|needs? (?:the user|approval|a decision)|out of scope)\b/i;

/** Replies over this many characters with no tool call are noted (nemotron adv-pkg-r41: one reply of 126k characters). */
const OVERSIZED_REPLY_CHARS = 20_000;
/** Replies shorter than this are not compared: a one-line "Next" is naturally alike. */
const REPEAT_MIN_CHARS = 200;
/** Word-set similarity (Jaccard) at which two replies count as the same reply. */
const REPEAT_SIMILARITY = 0.8;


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
	/** Replies in a row that announced a call and held none. */
	private announcedStrikes = 0;
	private budgetWarned = false;
	/** Turn at which the run last made progress (a successful edit or command), and the count it reached then. */
	private progressMark = { done: 0, turn: 0, seq: 0 };
	private progressNoted = false;
	/** Session input counter when this run began — the run's own spend is measured from here. */
	private runSpendStart = 0;
	private runCachedStart = 0;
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
	/** Replies in a row stopped for repeating themselves. */
	private repeatedInReply = 0;
	/** Consecutive responses that consumed the whole output reserve without visible text or calls. */
	private outputTruncations = 0;
	/** When the latest planned task closed. What the model repeats is counted from there: the task before it is finished work. */
	private lastTaskClosed(): number {
		return Math.max(-1, ...Object.values(this.state.ledger.tasks).map((t) => (t.origin === "divergence" ? -1 : (t.doneSeq ?? -1))));
	}
	private repliesSince = -1;

	/** Word sets of the last replies that carried text (repeated-reply detection). */
	private replyWords: Set<string>[] = [];
	private repeatedReplies = 0;
	/** The first build error of the last failed build, and how many failed builds in a row showed it. */
	private errorSig?: string;
	private errorStreak = 0;
	/** The model's reply the last counted build followed. */
	private errorReply = -2;
	/** Resolved provider/model policies. The kernel holds all invariants; these hold the per-model judgment. */
	private readonly behavior: HarnessBehavior;
	/** Request lifecycle for this model — the port's own strategy, or the stateless projection default. */
	private readonly strategy: RequestStrategy;

	private readonly deps: HarnessDeps;
	constructor(given: HarnessDeps) {
		const deps = this.deps = this.withDownloads(given);
		deps.signal?.addEventListener("abort", () => this.abort.abort(), { once: true });
		if (deps.signal?.aborted) this.abort.abort();
		this.limits = { ...DEFAULT_LIMITS, ...deps.limits };
		this.turnWindow = this.limits.maxTurns;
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

	/** A check whose tool could not be downloaded has no outcome, so no caller may read one from it. */
	private withDownloads(given: HarnessDeps): HarnessDeps {
		const { verifier, postEditCheck } = given;
		return {
			...given,
			...(verifier ? { verifier: { check: async (task) => {
				const v = await verifier.check(task);
				const failure = v.ok ? undefined : fetchFailure(v.detail);
				if (failure) throw new ToolUnavailable(failure, task.acceptance.kind === "command" ? task.acceptance.command : "");
				return v;
			} } } : {}),
			...(postEditCheck ? { postEditCheck: async () => {
				const v = await postEditCheck();
				const failure = v && !v.ok ? fetchFailure(v.output) : undefined;
				if (failure) throw new ToolUnavailable(failure, v!.command ?? "");
				return v;
			} } : {}),
		};
	}

	/** The versions of the build tools the project asks for by the user's choice: when the run began, or as the user changed them since. */
	private versionsAtStart: ToolVersion[] | undefined;
	private readonly userChanged = new Map<string, string>();
	private toolDown: ToolUnavailable | undefined;

	private versions(): ToolVersion[] { return this.deps.workspaceRoot ? toolVersions(this.deps.workspaceRoot) : []; }

	/** Whether a call of this run changed the file (not the user, or their editor). */
	private changedByRun(file: string): boolean {
		const root = this.deps.workspaceRoot;
		if (this.state.fileChanges?.some((r) => r.callId && r.changes.some((c) => normWorkspacePath(c.path, root) === file))) return true;
		return settledCalls(this.state, this.runStartSeq).some((s) => !callIsReadOnly(s.call.name, s.call.input) && pathsOfInput(s.call.input).some((p) => normWorkspacePath(p, root) === file));
	}

	/** A download failed on every try. When the run itself asked for a version that is not here, the version from before is
	 *  the way on; else it is the user's network or the user's change, and the user is asked. */
	private async toolMissing(down: ToolUnavailable): Promise<void> {
		this.toolDown = undefined;
		const { tool, what } = down.failure;
		const now = this.versions().find((v) => v.tool === tool);
		const was = this.versionsAtStart?.find((v) => v.tool === tool);
		const cmd = down.command ? `\`${down.command.split(/\s+&&\s+/)[0]!}\`` : "the build";
		const changed = !!now && !!was && now.version !== was.version;
		const here = now?.installed.length ? ` Versions on this machine: ${now.installed.join(", ")}.` : "";
		const facts = `${tool} could not download ${what}, after ${FETCH_WAITS.ms.length + 1} tries. Nothing was built or tested, so this says nothing about the code.${changed ? ` ${now.file} line ${now.line} asks for ${tool} ${now.version}; it was ${was.version} before this run changed it.${here}` : this.userChanged.has(tool) ? ` ${this.userChanged.get(tool)}${here}` : ""}`;
		const back = changed && was.installed.includes(was.version) && this.changedByRun(now.file);
		if (back) {
			await this.emit({ type: "steer.note", rule: "tool.unavailable", text: facts, move: `in ${now.file} line ${now.line}, set the version back from ${now.version} to ${was.version}, which is on this machine. Change nothing else for it; then run ${cmd}.` });
			if (this.phase !== "Paused") this.enter("ModelCall");
			return;
		}
		await this.emit({ type: "steer.note", rule: "tool.unavailable", text: facts, move: `run ${cmd} again; the download may work now. The code is not the cause, so change nothing for it.` });
		if (!(await this.askToContinue(`download failed: ${tool} could not get ${what}`, facts, "Try the download again?", ["Try again"]))) return;
		// The edits no build has seen are built now, not after the model's next one.
		try {
			await this.flushPostEditBuild();
		} catch (err) {
			if (!(err instanceof ToolUnavailable)) throw err;
			return this.toolMissing(err);
		}
		if (this.phase !== "Paused") this.enter("ModelCall");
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
			await this.emit({ type: "harness.control", control: { ...this.behavior.control, ...(rs ? { ruleSet: { id: rs.id, version: rs.version, hash: rs.hash, overrides: rs.modes.size } } : {}), ...(this.behavior.experimentArm ? { arm: this.behavior.experimentArm } : {}) } });
		}
		await this.emit({ type: "run.system", text: this.system });
		// Internal steps the harness performed before the loop (reading AGENTS.md,
		// parsing the plan document) are surfaced as durable notes — visible in the
		// chat like every other harness decision, and replayed with the session.
		await this.emit({ type: "user.input", text: context ? `${context}\n\n${text}` : text, prompt: text, ...(images?.length ? { images } : {}) });
		this.runInputSeq = this.state.lastSeq;
		await this.setRequirements(text);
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
		if (opts?.plan && !(await this.startWithFacts(text))) await this.planBoard(text);
		await this.noteRequirementConflicts();
		if (this.phase !== "Paused") this.enter("ModelCall");
		return this.guarded(() => this.drive());
	}

	/**
	 * Facts-first start (PLAN-026 phase 4): instead of a planner sketch that hands the model reconnaissance tasks, the
	 * harness reads the project and runs the baseline check, logs the facts (`run.facts`, part of the cached prefix) and
	 * asks for the plan as the first call. Only for implementation asks in writable runs at tiers with
	 * `planning.factsFirst: "on"`; false means the caller plans as before (no facts, another intent, or a read-only run).
	 * Measured nemotron adv-v7-r1: turns 2–6 read what the harness could have read, on a sketch whose tasks were
	 * "List project root" and "Search for ThreadEstimator.java".
	 */
	private async startWithFacts(taskText: string): Promise<boolean> {
		if (this.behavior.control?.planning.factsFirst !== "on" || !this.isWritable() || this.isPlanMode()) return false;
		const intent = inferRunIntent(taskText, { writable: true });
		if (intent !== "implementation") return false;
		const protectedPaths = this.protectedFiles().map((f) => f.path);
		let facts: InitialFacts | undefined;
		try {
			facts = this.deps.initialFacts
				? await this.deps.initialFacts({ request: taskText, protectedPaths })
				: this.deps.workspaceRoot ? gatherInitialFacts({ root: this.deps.workspaceRoot, request: taskText, protectedPaths, ...(this.exampleCoverId() ? { exampleCovers: this.exampleCoverId() } : {}) }) : undefined;
		} catch (error) {
			await this.emit({ type: "harness.error", site: "facts.initial", message: error instanceof Error ? error.message : String(error) });
			return false;
		}
		if (!facts) return false;
		this.runIntent = intent;
		this.guideText = taskText;
		const [baseline, guide] = await Promise.all([facts.baselineCommand ? this.baselineFacts(facts.baselineCommand) : undefined, this.libraryGuide()]);
		const users = this.usersOfNamed(taskText);
		const text = [facts.text, users, baseline].filter(Boolean).join("\n\n");
		await this.emit({ type: "run.facts", text, ...(facts.files.length ? { files: facts.files } : {}), ...(facts.checkExample ? { checkExample: facts.checkExample } : {}) });
		this.noteFactsShown(facts.files);
		if (guide) await this.noteAll([guide]);
		const keyed = !!this.requirementsOfRun()?.keyed;
		await this.emit({
			type: "steer.note",
			rule: "plan.first",
			text: keyed ? (this.behavior.planForm === "json" ? planRequest(this.programRunCommand()) : planTextRequest(!!this.programRunCommand(), this.plainId(), this.languagesWith("packages").sort((a, b) => b.sources.length - a.sources.length)[0]?.language.packages!.nameForm)) : `The project facts above were read for you, and they are current: do not read those files again. Your first call is the plan: one task_replace with a flat set of tasks that do the work, tests after the code they test (dependsOn), and where a requirement needs data from a file that must stay unchanged, a step that says how the code gets it (the facts say what that file returns), each with the files it changes and an acceptance command`,
		});
		return true;
	}

	/** The first requirement about the program, when the request is written in plain sentences. */
	private plainId(): string | undefined {
		return this.runPrompt && isPlainRequest(this.runPrompt) ? this.planRequirements().find((r) => !asksForTests(r.text))?.id : undefined;
	}

	/** What the plan says the request comes down to, once: shown beside the requirement when it is compared with the code. */
	private async notePoints(): Promise<void> {
		const means = this.planMeans;
		this.planMeans = undefined;
		const first = this.plainId();
		const reqs = this.requirementsOfRun();
		if (!means?.length || !first || !reqs || reqs.points) return;
		const points: Record<string, string[]> = {};
		for (const m of means) (points[m.id && reqs.items.some((r) => r.id === m.id) ? m.id : first] ??= []).push(m.text);
		await this.emit({ type: "requirements.points", points });
	}
	private planMeans: PlanInput["means"];
	/** Libraries and things from the user that the plan names, until the plan is taken. */
	private planNeeds: { libraries: NonNullable<PlanInput["libraries"]>; fromUser: string[] } | undefined;

	/** The command that starts this project's program, arguments at the end. */
	private programRunCommand(): string | undefined {
		const root = this.deps.workspaceRoot;
		return root ? runProgramCommand(root, workspaceFiles(root)) : undefined;
	}

	/** Why the last plan sent as text did not become a call. */
	private planTextProblems: string | undefined;

	/** The task_replace call a plan in plain text stands for; the response as it is when it holds no plan, or one that goes
	 *  back once (planRequest.ts). */
	private planFromText(response: ModelResponse, turn: number): ModelResponse {
		const run = this.programRunCommand();
		const main = this.mainClassFile();
		const read = parsePlanText(response.text, {
			args: !!run,
			...(main ? { program: sourceName(main) } : {}),
			testFile: (name) => testFileNamed(name, this.projectFiles()) ?? testFileFor(main, this.projectFiles())?.replace(/[^/]+(\.\w+)$/, `${name}$1`),
		});
		const { providerItems: _items, ...rest } = response;
		const take = (plan: object): ModelResponse => ({ ...rest, text: "", toolCalls: [{ callId: `plan${turn}`, name: TASK_TOOL_NAMES.replace, input: plan }] });
		const shared = main ? languageOf(main)?.shared : undefined;
		if (this.planWithoutShared) {
			// Whatever came back, the plan is taken: with the method when the reply names one.
			const plan = this.planWithoutShared;
			this.planWithoutShared = undefined;
			const line = /\bSHARED\b\W*([^\n]+)/i.exec(response.text)?.[1] ?? response.text.slice(0, 400);
			return take(shared?.signature(line) ? { ...plan, analysis: { ...(plan as { analysis?: object }).analysis, shared: line.replace(/\*\*/g, "").trim() } } : plan);
		}
		const reqs = (this.requirementsOfRun()?.items ?? []).filter((r) => r.id !== "done").map((r) => ({ id: r.id, text: r.text, tests: asksForTests(r.text) }));
		// Completed again after the split: a tests task it made waits for the code too.
		if (read?.means) this.planMeans = read.means;
		if (read?.libraries || read?.fromUser) this.planNeeds = { libraries: read.libraries ?? [], fromUser: read.fromUser ?? [] };
		if (read) { delete read.means; delete read.libraries; delete read.fromUser; }
		const input = read && completePlan(this.splitTextPlan(completePlan(read, reqs, stepScore), reqs), reqs, stepScore);
		if (!input) {
			this.planTextProblems = `That reply holds no plan. A plan has lines that start with "TASK 1:", "COVERS:", "NEEDS:" and "DO:", as in the form above; no code and no JSON.`;
			return response;
		}
		const look = (plan: object) => planProblems({ tasks: parseTaskReplaceInput(withRunCommands(plan, run)).tasks, analysis: parseAnalysis(plan), requirements: this.planRequirements(), staged: this.taskFocusOn });
		const problems = this.firstPlanProblems(input, parseTaskReplaceInput(withRunCommands(input, run)).tasks);
		if (problems.length) {
			this.planTextProblems = planReturned(problems, true);
			this.firstTextPlan = input;
			return response;
		}
		// Written again, a plan is not always better: of the two, the one with less to put right.
		const plan = this.firstTextPlan && look(this.firstTextPlan).length < look(input).length ? this.firstTextPlan : input;
		// Only while the next turn still takes a plan as text.
		if (shared && this.taskFocusOn && this.behavior.planReview !== "off" && this.planForcedTurns < PLAN_FORCED_TURNS && this.planRequirements().length >= SHARED_FROM && !shared.signature(parseAnalysis(plan)?.shared ?? "")) {
			this.planWithoutShared = plan;
			this.planTextProblems = SHARED_ASKED;
			return response;
		}
		return take(plan);
	}

	/** A plan that is taken once the reply about its shared method is in. */
	private planWithoutShared: object | undefined;

	/** The plan in text that went back. */
	private firstTextPlan: object | undefined;

	/** A task for many requirements whose DO lists the parts is split by them here, so it is not sent back for what its own
	 *  words already say; a small task keeps its parts as one step. */
	private splitTextPlan(plan: PlanInput, reqs: ReadonlyArray<{ id: string; text: string }>): PlanInput {
		const taken = new Set(plan.tasks.map((t) => t.id));
		const mint = (base: string) => { let id = base; for (let n = 2; taken.has(id); n++) id = `${base}_${n}`; taken.add(id); return id; };
		const split = splitPlan(reqs, plan.tasks as unknown as Task[], mint, (text) => asksForTests(text) || isTestWritingStep(text), isTestWritingStep, this.testedFile(plan.tasks), this.projectFiles()).tasks;
		return { ...plan, tasks: split.map((t) => ({
			id: t.id, title: t.title, covers: t.covers ?? [], dependsOn: t.dependsOn, ...(t.needs ? { needs: t.needs } : {}),
			steps: (t.covers ?? []).length < 3 && t.steps.length > 1 ? [{ id: "s1", text: t.steps.map((s) => s.text.replace(/[\s.;:]+$/, "")).join("; ") }] : t.steps.map((s, i) => ({ id: `s${i + 1}`, text: s.text })),
			checks: [...(t.checks ?? [])],
			acceptance: { kind: "none" as const },
		})) };
	}

	/** The request's requirements about what the program does and its tests, not about the build. */
	private planRequirements() {
		return (this.requirementsOfRun()?.items ?? []).filter((r) => r.id !== "done" && (isBehaviorRequirement(r) || asksForTests(r.text)));
	}

	/** The first plan went back once already. */
	private planReturnedOnce = false;

	/** What the first plan has to put right before it goes on the board, once per run (planRequest.ts). */
	private firstPlanProblems(input: unknown, tasks: ReadonlyArray<ReturnType<typeof parseTaskReplaceInput>["tasks"][number]>): string[] {
		const reqs = this.requirementsOfRun();
		if (this.planReturnedOnce || this.behavior.planReview === "off" || !this.requirementChecksOn || !reqs?.keyed || this.runIntent === "answer" || !this.planFirstOwedInLog()) return [];
		const problems = planProblems({ tasks, analysis: parseAnalysis(input), requirements: this.planRequirements(), staged: this.taskFocusOn });
		if (problems.length) this.planReturnedOnce = true;
		return problems;
	}

	/** The baseline check, run once before the model starts: whether the project builds and which tests pass today. */
	private async baselineFacts(command: string): Promise<string | undefined> {
		if (!this.deps.verifier) return undefined;
		const started = Date.now();
		try {
			const task = { id: "baseline", title: "Baseline check", acceptance: { kind: "command" as const, command }, dependsOn: [], status: "pending" as const, steps: [], evidence: [] };
			// A clean build, like the post-edit check: class files the IDE wrote, or is writing, are not the project's
			// state (r14: the baseline failed in 3s on ExcelReader "not found", untouched and passing in r11-r13).
			if (this.deps.workspaceRoot) clearJvmClassOutputs(this.deps.workspaceRoot);
			let verdict = await this.deps.verifier.check(task);
			let output = verdict.detail.replace(/^(?:passed|failed): [^\n]*\n?/, "");
			// A declined approval ran nothing: there is no baseline, which is not a failing one.
			if (!verdict.ok && /^Acceptance command was not approved\.?$/.test(output.trim())) return undefined;
			// Nothing has changed yet, so a failure is checked once more from a clean output: one that does not repeat
			// raced a build writing the same directory, and is not a fact about the project.
			if (!verdict.ok && this.deps.workspaceRoot) {
				clearJvmClassOutputs(this.deps.workspaceRoot);
				verdict = await this.deps.verifier.check(task);
				output = verdict.detail.replace(/^(?:passed|failed): [^\n]*\n?/, "");
			}
			const totals = output.match(/Tests run:\s*\d+,\s*Failures:\s*\d+,\s*Errors:\s*\d+(?:,\s*Skipped:\s*\d+)?/g)?.at(-1);
			const failing = verdict.ok ? [] : renderFailureDigest(output, 8).split("\n").filter(Boolean);
			const secs = Math.round((Date.now() - started) / 1000);
			return verdict.ok
				? `Baseline check, before any change: \`${command}\` passes${totals ? ` (${totals})` : ""}, ${secs}s.`
				: `Baseline check, before any change: \`${command}\` FAILS today${totals ? ` (${totals})` : ""}, ${secs}s. Already failing:\n${failing.join("\n") || output.trim().split("\n").slice(-6).join("\n")}`;
		} catch (error) {
			if (error instanceof ToolUnavailable) return `Baseline check, before any change: \`${command}\` could not run, because ${error.message}. Whether the project builds today is not known.`;
			await this.emit({ type: "harness.error", site: "facts.baseline", message: error instanceof Error ? error.message : String(error) });
			return undefined;
		}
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
		// A run recorded before requirements were locked (or by an older build) gets its list now, from the run's
		// own request, so requirement-keyed completion applies to it too.
		if (this.runPrompt && !this.requirementsOfRun()) await this.setRequirements(this.runPrompt, { atResume: true });
		this.progressMark = { ...this.progressMark, turn: this.state.counters.turns, seq: this.state.lastSeq };
		this.progressNoted = false;
		this.enter("ModelCall");
		return this.guarded(async () => {
			if (this.deps.independent || this.requirementsOfRun()?.observations) await this.refreshRequirements();
			return this.drive();
		});
	}

	private begin(): void {
		if (this.running) throw new Error("a run is already in progress");
		this.running = true;
		this.runSpendStart = this.state.counters.inputTokens;
		this.versionsAtStart ??= this.versions();
		this.runCachedStart = this.state.counters.cachedTokens;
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

	private readonly editBases = new Map<string, EditBase>();
	private readonly recordedVersions = new Set<string>();

	private async emit(body: EventBody): Promise<void> {
		if (body.type === "user.input") scanAttachments((body as { text?: string }).text, this.attachedPaths);
		// Validate before the log sees it: an event the ledger rejects must never be persisted. Measured
		// nemotron r29: a step close the ledger refused (its proof call had not finished) was appended
		// at seq 206, the caller turned the refusal into a tool error, and the next event (207) failed
		// with "does not follow 205" — the run died on a rejection that was otherwise handled.
		reduce(this.state, { ...body, runId: this.deps.runId, seq: this.state.lastSeq + 1, at: 0 } as SessionEvent);
		const event = await this.deps.log.append({ ...body, runId: this.deps.runId });
		if (event.type === "tool.requested" && event.name === "write_file") {
			const content = (event.input as { content?: unknown } | null)?.content;
			if (typeof content === "string") this.recordedVersions.add(editHash(content));
		}
		if (event.type === "workspace.changed") {
			for (const change of event.changes) if (!change.unsaved && change.content !== undefined) this.recordedVersions.add(editHash(change.content));
		}
		if (event.type === "tool.finished" && event.editBase && "hash" in event.editBase) this.recordedVersions.add(event.editBase.hash);
		if (!this.testRequest && event.type === "user.input") {
			this.testRequest = { seq: event.seq, explicit: asksForTests(event.prompt ?? event.text) };
			this.runPrompt = event.prompt ?? event.text;
		}
		this.state = reduce(this.state, event);
		if (body.type === "task.updated" && body.to === "done") this.taskRecapPending = true;
		// The harness's own passing check is a green build like the model's. Without this, a run whose model
		// masks its exits (`mvn … | head; echo $?`) never counted as green, and every write step stayed
		// "waiting for a green build" after the harness's acceptance check passed (solar adv-v11 T43: the model
		// was told it had no evidence for a file it had written 19 times).
		if (body.type === "verifier.result" && body.ok) this.greenSinceLastWrite = true;
		// So is the post-edit build it runs itself: a write step closes on it (r7: s1 read done on a write that did not compile).
		if (body.type === "harness.check" && body.check === "build" && body.ok === true) this.greenSinceLastWrite = true;
		this.noteFailure(event);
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

	/** Latest verdict of each harness-run check (the build, the request's example, each task check). A note that says
	 *  "verification passed, advance" is withheld while one of them is red: the harness's own evidence contradicts it
	 *  (nemotron adv-r17 seq 130: "Verification passed… advance the board" while the example still failed). */
	private readonly harnessRed = new Map<string, boolean>();
	private harnessIsRed(): boolean {
		return [...this.harnessRed.values()].some((red) => red);
	}

	private async noteAll(notes: Array<{ rule: string; text: string }>): Promise<void> {
		await this.seedNoteBudgets();
		for (const note of notes) {
			if (ruleOffInArm(this.behavior.experimentArm, note.rule)) continue;
			if (note.rule === "implementation.verify-success-next-step" && (this.harnessIsRed() || this.focus())) continue;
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
						// The combined build runs even when the batch throws or pauses: edits already made to disk
						// must be checked, and a silent skip would leave the model with no word on them.
						try {
							await this.toolBatch();
						} finally {
							await this.flushPostEditBuild();
						}
						if (this.toolDown) await this.toolMissing(this.toolDown);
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
				if (err instanceof ToolUnavailable) {
					await this.closeUnpairedCalls(await this.deps.log.read());
					await this.toolMissing(err);
					continue;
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
		const verification = SHELL_TOOL_NAMES.has(call.name) && !!command && isCheckCommand(command, this.deps.workspaceRoot) && !verificationExitCanBeMasked(command, output);
		if (!verification) {
			// Expansion (log_slice) recovers a result the model was shown reduced — not a re-read.
			// Language-intel lookups and reads answered from the pinned Working files are not reconstruction:
			// one costs no file bytes and answers the exact API question the repair needs, the other never
			// executed (audit F5, 2m-r5 E8: a get_repair_context hover counted toward the edit-only lock).
			// A read answered from the pinned copy, the facts or the write's own copy still spends a turn with no edit,
			// so it counts too (r15 T11-T14: four such reads, none counted, the lock never closed).
			if (this.forceFailedOpen && callIsReadOnly(call.name, call.input) && call.name !== LOG_SLICE && !LANGUAGE_INTEL_TOOLS.has(call.name)) this.forceReadsSinceFail++;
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
				if (mode === "enforce" && this.forceVerify.count >= SAME_FAILURE_PAUSE) this.forcePauseReason = `${reason} — stopped and waiting.`;
				else if (this.forceVerify.count === FORCE_REPEAT_PAUSE) this.forceNotes.push({ rule: "force.repeat", text: `${reason} Change the code${this.planStands() ? "" : ", change the plan with task_replace"}, or say what blocks you — re-running gives the same result.` });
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
	/** A failure the harness found itself (its post-edit build, the request's example, a plan check) opens the same
	 *  read budget a failed model-run verification does: the model ran no build in r15, so the lock never armed. */
	private armEditLock(output: string, harnessFound = false): void {
		if (this.forcingMode !== "enforce") return;
		// A check of the program fails by construction while the program is not written yet: that is the plan not being
		// done, not a failure to repair, so reading it is not avoidance (r25 T4: the lock fired after two reads of the
		// untouched ThreadEstimator, which the plan's next step rewrites).
		if (harnessFound) {
			const main = this.mainClassFile();
			if (main && !this.writtenSince(normWorkspacePath(main, this.deps.workspaceRoot), this.runStartSeqOfRun())) return;
		}
		this.forceFailedOpen = true;
		this.forceFailOutput = output;
		this.forceReadsSinceFail = 0;
		this.forceEditLockNoted = false;
	}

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

	/** A harness decision point that belongs to the user (spend more, keep going after no progress, wire in new
	 *  code): instead of a bare limit stop, the run pauses on a question that says how close the work is. The
	 *  chat shows the question; any reply resumes the run (a fresh loop window: turns, refusals and the token
	 *  allowance restart), and a free-text reply reaches the model as the user's direction. The durable pause
	 *  reason stays precise for reports and evals. Never answered in-loop: spending more is the user's call. */
	private async askToContinue(reason: string, situation: string, ask = "Continue?", options = ["Continue"], inLoop = true): Promise<boolean> {
		const question = `${situation} ${this.progressSummary()} ${ask}`.replace(/\s+/g, " ").trim();
		if (inLoop && this.deps.onContinue && (await this.deps.onContinue(question).catch(() => false))) {
			// The user's answer is part of the record, like any reply.
			await this.emit({ type: "user.input", text: "Continue", prompt: "Continue", auto: true });
			return true;
		}
		await this.emit({ type: "user.question", questions: [{ question: `${question} Reply "Continue", or tell me what to do instead.`, options }], about: "continue" });
		await this.pause(reason);
		return false;
	}

	/** A check's outcome as progress (durable, so the stall meter survives resumes). A check's first run counts
	 *  as progress only when it beats the best result so far: a new command variant is not an improvement. */
	private async recordProgress(call: ToolCall, ok: boolean, output: string): Promise<void> {
		const command = (call.input as { command?: unknown } | undefined)?.command;
		if (typeof command !== "string") return;
		const rank = rankCheck(ok, output);
		if (!rank) return;
		const key = checkKey(command);
		const p = this.state.progress?.runId === this.deps.runId ? this.state.progress : undefined;
		const prev = p?.bests[key];
		let overall: CheckRank | undefined;
		for (const r of Object.values(p?.bests ?? {})) if (betterRank(r, overall)) overall = r;
		const improved = prev === undefined ? overall === undefined || betterRank(rank, overall) : betterRank(rank, prev);
		await this.emit({ type: "progress.checked", callId: call.callId, key, rank, improved, inputTokens: this.state.counters.inputTokens });
	}

	/** "No diagnostics" from the language server while the latest build failed, with no source edit since: the build
	 *  is the authority (v21-r1 seq 336: no diagnostics for CsvReader.java right after the build failed on its line 51).
	 *  The result then says so and quotes the build's first error. */
	private diagnosticsAgainstBuild(output: string): string {
		if (!/^\s*No diagnostics/i.test(output)) return output;
		const { runs, writes } = verificationTimeline(this.state, toolInputsByCallId(this.state));
		const last = runs.filter((r) => r.seq > this.runStartSeqOfRun()).at(-1);
		if (!last || last.ok || last.masked || writes.some((w) => w.seq > last.seq && changesRun(w.path))) return output;
		const first = failureDigest(last.output, 1).lines[0]?.trim();
		if (!first) return output;
		return `${output.trim()}\nBut the last build (seq ${last.seq}, \`${last.command.slice(0, 60)}\`) failed and no source file changed since, so that failure still stands: ${first}\nThe build is the authority; the language server may not have re-analyzed the file.`;
	}

	/** A reply that writes "[earlier: edit_file X — …, ok]" as text, with no such call, edited nothing. Say so plainly,
	 *  in the turn it happened: solar v21-r1 did this seven times on one compile error and rebuilt the unchanged file. */
	private async noteFabricatedCalls(text: string, calls: readonly ToolCall[]): Promise<void> {
		const made = new Set(calls.map((c) => c.name));
		const fake = fabricatedCallLines(text).filter((c) => !made.has(c.tool));
		if (!fake.length) return;
		const write = fake.find((c) => WRITE_ISH.has(c.tool));
		const first = write ?? fake[0]!;
		const quoted = first.line.length > 120 ? `${first.line.slice(0, 117)}…]` : first.line;
		const textOut = write
			? `No edit was made. Your last reply contains the text "${quoted}", but no ${write.tool} call was sent${write.path ? `, so ${write.path} is unchanged` : ""}. Writing that line does nothing. To change a file, call edit_file (or write_file).`
			: `Your last reply contains the text "${quoted}", but no ${first.tool} call was sent, so it did not run. To run it, call ${first.tool}.`;
		await this.emit({ type: "steer.note", rule: "call.not-made", text: textOut });
	}

	// ---- requirements: the request's locked spec, judged from evidence ----
	private readonly reqConflictsNoted = new Set<string>();
	private readonly reqBrokenNoted = new Set<string>();

	/** Records the request's requirements once per run, with the protected files' hashes as they are now. At a
	 *  resume the files may already have changed, so no protected-file baseline is taken then: a hash of the
	 *  changed file would record the change as the original. */
	private async setRequirements(text: string, opts: { atResume?: boolean } = {}): Promise<void> {
		if (this.requirementsOfRun()) return;
		const items = extractRequirements(text);
		if (!items.length) return;
		const root = this.deps.workspaceRoot;
		let files = root && !opts.atResume ? resolveProtected(root, [...new Set(items.flatMap((r) => r.protects))]) : [];
		// Baselines use the observer's hash when there is one, so later observations compare like with like.
		const observer = this.deps.workspaceObserver;
		if (files.length && observer) {
			const obs = await observer.observe(files.map((f) => f.path), 0).catch(() => [] as import("./policies/workspace").FileObservation[]);
			files = files.map((f) => {
				const o = obs.find((x) => normWorkspacePath(x.path, root) === normWorkspacePath(f.path, root));
				return o?.exists && o.hash ? { ...f, hash: o.hash } : f;
			});
		}
		await this.emit({ type: "requirements.set", requirements: items.map((r) => {
			const m = opts.atResume ? { names: [], examples: [] } : this.namesNowhere(r);
			return { id: r.id, text: r.text, checks: r.checks, protects: files.filter((f) => r.protects.includes(f.name)), brings: [...m.names, ...m.examples, ...(m.places ?? []).map((p) => `${p.name} in ${p.file}`), ...(m.untouched ?? []), ...(opts.atResume ? [] : this.shapesMissing(r.text).map((x) => shapeKey(x.shape)))] };
		}), ...(this.requirementChecksOn ? { keyed: true } : {}) });
	}

	private requirementsOfRun(): import("./projections").RequirementsState | undefined {
		const r = this.state.requirements;
		return r && r.runId === this.deps.runId ? r : undefined;
	}

	private protectedFiles(): ProtectedFile[] {
		const seen = new Map<string, ProtectedFile>();
		for (const r of this.requirementsOfRun()?.items ?? []) for (const f of r.protects) seen.set(f.path, f);
		return [...seen.values()];
	}

	/** A protected file's hash now: the observer's last observation, else the disk. undefined = unknown. */
	private protectedHashNow(rel: string): string | null | undefined {
		const key = normWorkspacePath(rel, this.deps.workspaceRoot);
		if (this.observedHashes.has(key)) return this.observedHashes.get(key);
		if (this.deps.workspaceObserver || !this.deps.workspaceRoot) return undefined;
		return currentFileHash(this.deps.workspaceRoot, rel);
	}

	/** Whether a protected file differs from its run-start text. Judged by content from the local disk when the
	 *  baseline carries a text hash (a file edited back to its original is unchanged); else by the raw hash. */
	private protectedChanged(f: ProtectedFile): boolean {
		const root = this.deps.workspaceRoot;
		if (f.textHash && root) {
			const now = currentTextHash(root, f.path);
			if (now !== undefined) return now !== f.textHash;
		}
		const now = this.protectedHashNow(f.path);
		return now !== undefined && now !== f.hash;
	}

	/** PLAN-026: requirements are judged by the checks of the tasks that cover them, and a stop is refused
	 *  while one is not met. Off at l2/l3 and in logs that predate the control. */
	private get requirementChecksOn(): boolean {
		return this.behavior.control?.planning.requirementChecks === "enforce" && this.isWritable();
	}

	/** What the completion checks are judged against: this run's build/test runs (the model's and the
	 *  harness's acceptance runs), its latest source edit, the workspace files, and harness `run` results. */
	/** The tests this run wrote that start the program and assert an exact exit code, for the requirement each is about. */
	private exitTestsOf(id: string, written: readonly string[]): { file: string; name: string; code: number }[] {
		const root = this.deps.workspaceRoot;
		const program = this.mainClassFile()?.split("/").pop()?.replace(/\.\w+$/, "");
		const items = (this.requirementsOfRun()?.items ?? []).filter((r) => isBehaviorRequirement(r) && !asksForTests(r.text));
		const own = items.find((r) => r.id === id);
		if (!root || !program || !own) return [];
		const others = items.filter((r) => r.id !== id).map((r) => r.text);
		return written.flatMap((file) => {
			const text = readWorkspaceFile(root, file);
			return (text === undefined ? [] : languageOf(file)?.tests?.exits?.(text, program) ?? [])
				.filter((t) => aboutRequirement(t.about, own.text, others))
				.map(({ name, code }) => ({ file, name, code }));
		});
	}

	/** A test this run wrote is for what the task covers, by its name: the work was done with an earlier task (nemotron
	 *  tiers-r5-spring-rooms: `returns404ForUnknownRoom` was green, and r2 stayed open for the wording of a reply). */
	private hasOwnTest(taskId: string, testFiles: readonly string[]): boolean {
		const root = this.deps.workspaceRoot;
		const all = (this.requirementsOfRun()?.items ?? []).filter((r) => r.id !== "done");
		const owned = all.filter((r) => this.state.ledger.tasks[taskId]?.covers?.includes(r.id));
		if (!root || !owned.length) return false;
		const names = testFiles.flatMap((f) => {
			const read = languageOf(f)?.tests?.names;
			const before = new Set(read?.(this.originals.get(f) ?? "") ?? []);
			return (read?.(readWorkspaceFile(root, f) ?? "") ?? []).filter((n) => !before.has(n));
		});
		return owned.every((r) => names.some((n) => testIsFor(n, r, all)));
	}

	/** Asked to compare the open requirements with its code, the model said that everything is there, and changed nothing since. */
	private saidInPlace(lastEditSeq: number, taskId: string): boolean {
		// Next asks for it when the task comes up: the answer counts then, beside a tool call too.
		const task = this.state.ledger.tasks[taskId];
		const since = Math.max(lastEditSeq, task?.startedSeq ?? Number.POSITIVE_INFINITY);
		if (this.state.messages.some((m) => m.kind === "assistant" && m.seq > since && (saysInPlace(m.text, task?.covers ?? []) || (!m.toolCalls.length && leavesNothing(m.text))))) return true;
		const asked = this.state.messages.find((m) => m.kind === "system" && m.rule === "finish.requirements-unmet" && (m.seq ?? 0) > lastEditSeq)?.seq;
		return asked !== undefined && this.state.messages.some((m) => m.kind === "assistant" && m.seq > asked && (saysInPlace(m.text, task?.covers ?? []) || (!m.toolCalls.length && m.text.trim().length > 0)));
	}

	/** A requirement that only a green test run shows is compared once, by the model: which part does no test show? One edit
	 *  after the question, its word that all is there, or two turns end it. A name the request states and no file has is asked
	 *  for a little longer, and never holds the run: the request may mean it another way. */
	private toCompare(r: { id: string; text?: string; checks: readonly string[] }, taskIds: readonly string[]): string | undefined {
		this.unanswered.delete(r.id);
		const missing = this.missingNames(r);
		const lacks = missing.names.length + (missing.places?.length ?? 0) + (missing.unread?.length ?? 0) + (missing.untouched?.length ?? 0);
		// A request of one plain sentence has its parts in the plan: what the model said it comes down to.
		if (!lacks && !missing.examples.length && !hasParts(besidesTests(r.text ?? "")) && !this.requirementsOfRun()?.points?.[r.id]?.length) {
			// One plain sentence is not asked about again. Green tests confirm it when one of them is about it, or the model says so.
			const began = Math.min(...taskIds.map((id) => this.state.ledger.tasks[id]?.startedSeq ?? Number.POSITIVE_INFINITY));
			const edit = Math.max(-1, ...verificationTimeline(this.state, toolInputsByCallId(this.state)).writes.filter((w) => changesRun(w.path)).map((w) => w.seq));
			if (!this.testedByRun(r.id) && !this.state.messages.some((m) => m.kind === "assistant" && m.seq > Math.max(began, edit) && saysInPlace(m.text, [r.id]))) this.unanswered.add(r.id);
			return undefined;
		}
		const asked = this.requirementsOfRun()?.comparedFrom?.[r.id];
		const up = Math.min(...taskIds.map((id) => this.state.ledger.tasks[id]?.startedSeq ?? Number.POSITIVE_INFINITY));
		const said = sayMissing(missing);
		const cut = this.untested.get(r.id);
		const names = cut && this.testNamesNow().join(" ").toLowerCase();
		const still = cut?.words.filter((w) => !names!.includes(w)) ?? [];
		const reason = `${COMPARE_FIRST}${said ? `; ${said}` : ""}${still.length ? `; no test is named for ${still.map((w) => `\`${w}\``).join(", ")} since ${cut!.gone.join(", ")} went` : ""}`;
		const replies = (since: number) => this.state.messages.flatMap((m) => (m.kind === "assistant" && m.seq > since ? [m] : []));
		// The question that names every requirement not shown was answered after the last edit: it is not asked twice, also
		// when the answer came beside a tool call and before the task of the requirement was up.
		const edited = Math.max(-1, ...verificationTimeline(this.state, toolInputsByCallId(this.state)).writes.filter((w) => changesRun(w.path)).map((w) => w.seq));
		const all = this.state.messages.find((m) => m.kind === "system" && m.rule === "finish.requirements-unmet" && (m.seq ?? 0) > edited && m.text.includes(`- ${r.id} "`))?.seq;
		// A general "done" ends the question, and confirms nothing: the same words came with a right solution and with every
		// one that had a requirement left out (eval/walk-unfinished.json).
		const settles = (since: number, general: (text: string) => boolean): boolean => {
			const said = replies(since);
			if (said.some((m) => saysInPlace(m.text, [r.id]))) return true;
			if (!said.some((m) => !m.toolCalls.length && leavesNothing(m.text) && general(m.text))) return false;
			this.unanswered.add(r.id);
			return true;
		};
		if (all !== undefined && !lacks && settles(all, () => true)) return undefined;
		const stands = (since: number) => settles(since, (text) => !/\br\d+\b/i.test(text) || new RegExp(`\\b${r.id}\\b`, "i").test(text));
		// Its word given before the names were shown does not answer for them.
		// Nor does a word given before the last edit answer for the code after it.
		if (!lacks && Number.isFinite(up) && replies(Math.max(up, edited)).some((m) => saysInPlace(m.text, [r.id]))) return undefined;
		// Shown what is missing, it said twice that the work is done: the user is told, and the run ends (eval:walk, node-settings).
		if (lacks && all !== undefined && replies(all).filter((m) => !m.toolCalls.length && leavesNothing(m.text)).length > 1) return undefined;
		if (asked === undefined) return reason;
		// Beside the requirement that was up, Next showed the others that wait for the same and lack nothing: one answer is for
		// all of them. One turn for each paused a run that had solved its task (eval:walk, python-bookings).
		if (!lacks && !missing.examples.length) {
			const { ledger } = this.state;
			const seen = Object.entries(this.requirementsOfRun()?.comparedFrom ?? {}).filter(([id]) => id !== r.id).flatMap(([id, from]) => {
				const started = Math.min(...Object.values(ledger.tasks).flatMap((t) => (t.covers?.includes(id) && t.status !== "stale" && t.startedSeq !== undefined ? [t.startedSeq] : [])));
				return Number.isFinite(started) ? [Math.max(from, started)] : [];
			});
			if (seen.length && stands(Math.max(asked, edited, Math.min(...seen)))) return undefined;
		}
		if (!Number.isFinite(up)) return reason;
		const since = Math.max(asked, up);
		if (stands(Math.max(since, edited))) return undefined;
		if (lacks) return replies(since).length >= NAME_LOOKS ? undefined : reason;
		// An edit made in answer to the question is new code: the question holds for it again (nemotron excel-focus-r5: r2 closed
		// on the edit that wrote its tests, and nobody looked at the parts those tests leave out).
		if (replies(Math.max(since, edited)).length < COMPARE_LOOKS && replies(since).length < COMPARE_MOST) return reason;
		this.unanswered.add(r.id);
		return undefined;
	}
	/** A test this run wrote is about this requirement, by its name. */
	private testedByRun(id: string): boolean {
		const all = (this.requirementsOfRun()?.items ?? []).filter((r) => r.id !== "done");
		const r = all.find((x) => x.id === id);
		const before = new Set(Object.values(this.requirementsOfRun()?.testsBefore ?? {}).flat());
		return !!r && this.testNamesNow().some((n) => !before.has(n) && testIsFor(n, r, all));
	}

	/** Requirements that closed on green tests alone: nobody confirmed that the code has all of them. */
	private unanswered = new Set<string>();

	private namesAt: { edit: number; files: { path: string; text: string }[] } | undefined;
	/** The names and examples a requirement states that stand in no source or configuration file. */
	private missingNames(r: { id: string; text?: string; checks: readonly string[] }): StatedNames {
		// `getCust` in "rename getCust() to customer()" was said to be missing from a right solution (eval:walk, java-refactor).
		const brings = this.requirementsOfRun()?.items.find((x) => x.id === r.id)?.brings ?? [];
		const now: StatedNames = brings.length ? this.namesNowhere(r) : { names: [], examples: [] };
		return { names: now.names.filter((n) => brings.includes(n)), examples: now.examples.filter((x) => brings.includes(x)), places: (now.places ?? []).filter((p) => brings.includes(`${p.name} in ${p.file}`) && !now.names.includes(p.name)), unread: (now.unread ?? []).filter((n) => brings.includes(n)), untouched: (now.untouched ?? []).filter((x) => brings.includes(x)) };
	}

	private shapesAt: { edit: number; sources: Map<Language, Array<{ path: string; text: string }>> } | undefined;
	/** What a requirement states of the code, types, parameters and return types, and the code has otherwise. */
	private shapesMissing(text: string): ReturnType<typeof notAsStated> {
		const root = this.deps.workspaceRoot;
		const shapes = statedShapes(text);
		if (!root || !shapes.length) return [];
		const edit = this.state.lastSeq;
		if (this.shapesAt?.edit !== edit) {
			const sources = new Map<Language, Array<{ path: string; text: string }>>();
			for (const f of workspaceFiles(root)) { const l = languageOf(f); const t = l?.declares && readWorkspaceText(root, f); if (l && typeof t === "string") sources.set(l, [...(sources.get(l) ?? []), { path: f, text: t }]); }
			this.shapesAt = { edit, sources };
		}
		const each = [...this.shapesAt.sources].map(([l, files]) => notAsStated(shapes, files, l.declares!));
		// Of several languages, one that has it is enough.
		return (each[0] ?? []).filter((x) => each.every((list) => list.some((y) => shapeKey(y.shape) === shapeKey(x.shape))));
	}

	/** Why a requirement cannot be met yet whatever the tests say: what it states and the code contradicts. Only what was not
	 *  so when the run began; a resumed run does not know that. nemotron tiers-r9-java-billing-1 ended as completed with
	 *  `Totals.sum` still returning a `long`, because the old tests were green. */
	private notThere(r: { id: string; text?: string }): string | undefined {
		const brings = this.requirementsOfRun()?.items.find((x) => x.id === r.id)?.brings ?? [];
		const left = brings.length ? this.shapesMissing(r.text ?? "").filter((x) => brings.includes(shapeKey(x.shape))) : [];
		return left.length ? left.slice(0, 4).map((x) => x.said).join("; ") : undefined;
	}

	private namesNowhere(r: { text?: string; checks: readonly string[] }): StatedNames {
		const root = this.deps.workspaceRoot;
		if (!root) return { names: [], examples: [] };
		const edit = this.state.lastSeq;
		if (this.namesAt?.edit !== edit) this.namesAt = { edit, files: workspaceFiles(root).filter((f) => languageOf(f) || /\.(?:json|ya?ml|xml|properties|toml|gradle|kts|html|sql)$/i.test(f)).flatMap((f) => { const text = readWorkspaceText(root, f); return text === undefined ? [] : [{ path: f, text }]; }) };
		const { files } = this.namesAt;
		return files.length ? lookedFor(r, this.runPrompt ?? "", files, (f) => !!languageOf(f) && !isTestSourcePath(f)) : { names: [], examples: [] };
	}

	/** The model answered a comparison with its plan's own expected text: a reply that names the requirement or the text. "Done"
	 *  alone does not say that it compared: it is asked again, and when no answer comes the user decides. */
	private saidRight(seq: number, taskId: string, check: { command: string; expect: readonly string[] }, lastEditSeq: number): "requirement" | "text" | undefined {
		const answers = (after: number, id: string) => {
			const ids = this.state.ledger.tasks[id]?.covers?.filter((c) => c !== "done") ?? [];
			return this.state.messages.some((m) => {
				if (m.kind !== "assistant" || m.seq <= after) return false;
				const said = m.toolCalls.length ? m.toolCalls.some((c) => c.name === "task_update" && (c.input as { status?: string } | undefined)?.status === "done") : !/\?\s*$/.test(m.text);
				return said && (ids.some((r) => new RegExp(`\\b${r}\\b`, "i").test(m.text)) || check.expect.some((e) => m.text.includes(e)));
			});
		};
		if (answers(seq, taskId)) return "requirement";
		// The same text from the same command, answered on this code for another task: asking again would be the same question.
		const same = Object.entries(this.requirementsOfRun()?.guesses ?? {}).some(([key, g]) => {
			const [id, index] = key.split("#") as [string, string];
			const c = this.state.ledger.tasks[id]?.checks?.[Number(index)];
			return id !== taskId && g.seq > lastEditSeq && c?.kind === "run" && c.command === check.command && c.expect.join("\n") === check.expect.join("\n") && answers(g.seq, id);
		});
		return same ? "text" : undefined;
	}


	/** A test file of the run that shows more than it did: a new one, a new test in it, or more that is asserted. Its old tests
	 *  adapted to a new signature are no test that was asked for. What it held before is not known after a resume. */
	private addsTests(file: string): boolean {
		const root = this.deps.workspaceRoot;
		const before = this.originals.get(root ? normWorkspacePath(file, root) : file);
		const now = root ? readWorkspaceFile(root, file) : undefined;
		const names = languageOf(file)?.tests?.names;
		if (before === undefined || now === undefined || !names) return true;
		// Asked to bring the tests up to date, changing them is the work.
		if (this.requirementsOfRun()?.items.some((r) => /\bupdate\b[^.;\n]*\btests?\b/i.test(r.text))) return true;
		const had = new Set(names(before));
		const asserted = (t: string) => (t.match(/\b(?:assert\w*|expect\w*|verify|raises|rejects|throws)\s*[.(]|^\s*assert\s/gm) ?? []).length;
		return names(now).some((n) => !had.has(n)) || asserted(now) > asserted(before);
	}

	private checkContext(): CheckContext {
		const since = this.runStartSeqOfRun();
		const { runs, writes } = verificationTimeline(this.state, toolInputsByCallId(this.state));
		const outputOf = new Map(this.state.messages.filter((m) => m.kind === "system").map((m) => [m.seq, m.text] as const));
		const harnessRuns: CheckRun[] = this.state.verdicts
			.filter((v) => v.seq > since)
			.map((v) => ({ seq: v.seq, command: v.command.replace(/^\s*cd\s+\S+\s*&&\s*/, ""), ok: v.ok, output: (outputOf.get(v.seq) ?? "").replace(/^Acceptance check for \S+ (?:passed|failed): /, ""), masked: false }));
		const all = [...runs.filter((r) => r.seq > since), ...harnessRuns].sort((a, b) => a.seq - b.seq);
		const lastEditSeq = Math.max(-1, ...writes.filter((w) => w.seq > since && changesRun(w.path)).map((w) => w.seq));
		const root = this.deps.workspaceRoot;
		const held = this.requirementsOfRun();
		const results: Record<string, { seq: number; ok: boolean; exitCode?: number; detail: string; command: string; guess?: boolean }> = { ...held?.checks, ...Object.fromEntries(Object.entries(held?.guesses ?? {}).map(([k, g]) => [k, { ...g, ok: false, guess: true }])) };
		const standing = standingWrites(this.state, writes);
		const testFiles = [...new Set(standing.filter((w) => w.seq > since && isTestPath(w.path)).map((w) => w.path))].filter((p) => this.addsTests(p));
		const branches = !this.deps.independent && this.requirementsOfRun()?.items.some((r) => conditionalExits(r.text).length);
		const program = branches ? this.mainClassFile() : undefined;
		return {
			exitTests: program && languageOf(program)?.tests?.exits ? (id) => this.exitTestsOf(id, testFiles) : undefined,
			trustedTest: this.deps.independent ? (id, file, name) => !!root
				&& !writes.some(w => w.seq > since && w.path === file)
				&& !!this.deps.independent?.trustedTests?.some(t => t.requirement === id && t.file === file && t.name === name && t.source === readWorkspaceFile(root, file)) : undefined,
			independent: id => independentVerdicts(this.deps.independent, this.requirementsOfRun()?.observations ?? {}, id, lastEditSeq),
			runs: all,
			lastEditSeq,
			writtenTests: testFiles,
			testsAsked: this.testsAsked(),
			hasTestCommand: !!this.projectTests(),
			saidInPlace: (id) => this.saidInPlace(lastEditSeq, id),
			saidRight: (seq, taskId, check) => this.saidRight(seq, taskId, check, lastEditSeq),
			workedOn: (id) => {
				const start = this.state.ledger.tasks[id]?.startedSeq;
				return this.saidInPlace(lastEditSeq, id) || this.hasOwnTest(id, testFiles) || (start !== undefined && standing.some((w) => w.seq > start && changesRun(w.path) && !(isBuildFile(w.path) && this.addsLibrary(w.seq))));
			},
			toCompare: (r, tasks) => this.toCompare(r, tasks),
			notThere: (r) => this.notThere(r),
			leftOut: (r) => {
				const m = this.missingNames(r);
				// An example no test uses leaves it open only while nobody confirmed the rest either: other values may show the same.
				return sayMissing({ ...m, examples: [] }) ? sayMissing(m) : this.unanswered.has(r.id) ? sayMissing(m) || "no test is named for it, and the model did not confirm it part by part" : "";
			},
			readFile: (rel) => (root ? readWorkspaceFile(root, rel) : undefined),
			testsWritten: standing.some((w) => isTestPath(w.path) && this.addsTests(w.path)),
			runResult: (taskId, index) => {
				const result = results[`${taskId}#${index}`];
				const task = this.state.ledger.tasks[taskId];
				const check = task?.checks?.[index];
				if (!result || check?.kind !== "run" || result.command !== check.command || result.seq <= (task?.createdSeq ?? -1)) return undefined;
				return result;
			},
		};
	}

	/** A task may close only when the requirements it covers are shown met by their checks (PLAN-026). Its run
	 *  checks run first (once per source edit), or a task whose only proof is a run check could never close. */
	private async requirementsAllowClose(task: Task): Promise<boolean> {
		if (!this.requirementChecksOn || !task.covers?.length) return true;
		// This task's checks and those of every task covering the same requirements: what the close is judged on.
		if (task.checks?.some((c) => c.kind === "run")) await this.runRequirementRunChecks(this.liveRunTasks().filter((t) => t.id === task.id || t.covers?.some((r) => task.covers!.includes(r))));
		return this.coveredRequirementsNotMet(this.state.ledger.tasks[task.id] ?? task).length === 0 && !(await this.sharedOwed(task));
	}

	/** The first task's checks pass: before the next one starts, the program has to use the method the plan has the later
	 *  tasks build on. In adv-focus-r19 the first task passed with a reader that prints, and each task after it rebuilt that
	 *  reader. Judged from the code, once per edit. Nothing is owed when the plan names no method, when the program already
	 *  does all the request asks, or after `SHARED_ROUNDS` edits: then the plan was wrong about it, and the run goes on. */
	private async sharedOwed(task: Task): Promise<boolean> {
		const root = this.deps.workspaceRoot;
		if (!root || !this.taskFocusOn || !this.focus() || this.successfulMutations === 0) return false;
		const before = this.requirementsOfRun()?.design;
		if (before && (before.status === "ok" || before.status === "waived" || before.taskId !== task.id)) return false;
		if (!before && tasksOfRun(this.state.ledger, this.deps.runId).some((id) => { const t = this.state.ledger.tasks[id]!; return t.status === "done" && !!t.covers?.length; })) return false;
		const edit = this.checkContext().lastEditSeq;
		if (before && before.seq > edit) {
			// It holds right work up otherwise: only an edit ended it (nemotron tiers-r4-spring-rooms T10-T17).
			if (this.state.messages.filter((m) => m.kind === "assistant" && m.seq > before.seq).length < SHARED_LOOKS) return true;
			await this.emit({ type: "design.shared", taskId: task.id, signature: before.signature, status: "waived", ...(before.name ? { name: before.name } : {}), ...(before.path ? { path: before.path } : {}), ...(before.line ? { line: before.line } : {}) });
			return false;
		}
		const program = this.mainClassFile();
		const shared = program ? languageOf(program)?.shared : undefined;
		const method = shared?.signature(planAnalysis(this.state)?.shared ?? "");
		if (!shared || !method) return false;
		// A method the request itself names is what it asks for, whoever calls it.
		if (new RegExp(`\\b${method.name}\\b`).test(this.runTask())) return false;
		if (!before) {
			// A first write that does the whole program owes nothing: no later task is left to build on it.
			await this.runRequirementRunChecks("all");
			await this.refreshRequirements();
		}
		const reqs = this.requirementsOfRun()!;
		const later = reqs.items.some((r) => r.id !== "done" && !task.covers?.includes(r.id) && !isSettled(reqs.status[r.id]?.status) && !asksForTests(r.text) && isBehaviorRequirement(r));
		if (!later) return false;
		const files = workspaceFiles(root).filter((f) => languageOf(f)?.shared === shared && !isTestSourcePath(f)).flatMap((f) => { const text = readWorkspaceText(root, f); return text === undefined ? [] : [{ path: f, text }]; });
		const now = shared.state(files, method, program);
		const waived = now.status !== "ok" && (before?.owedFor ?? 0) >= SHARED_ROUNDS;
		await this.emit({ type: "design.shared", taskId: task.id, signature: method.text, ...now, status: waived ? "waived" : now.status });
		return now.status !== "ok" && !waived;
	}

	/** The plan stands: one task at a time, each requirement with a check. The harness makes the tasks, their order and
	 *  their checks from the request, so a new plan could only drop work. A plan the harness could not complete, or a word
	 *  from the user since, opens it again; an answer nobody gave does not. */
	private planStands(): boolean {
		const reqs = this.requirementsOfRun();
		// With everything done and shown there is no task in focus, and nothing left to plan either.
		if (!reqs || (!this.focus() && !(this.taskFocusOn && this.isWritable() && this.allMet()))) return false;
		const plan = [...this.state.messages].reverse().find((m) => m.kind === "tool" && m.name === TASK_TOOL_NAMES.replace && m.ok);
		if (!plan || this.state.messages.some((m) => m.kind === "user" && !m.auto && (m.seq ?? 0) > (plan.seq ?? 0))) return false;
		const tasks = this.liveRunTasks();
		return reqs.items.every((r) => r.id === "done" || (tasks.some((t) => t.covers?.includes(r.id)) && !/\bno check\b|no task covers/.test(reqs.status[r.id]?.reason ?? "")));
	}

	/** Validates and repairs a replacement plan against the run's requirements (PLAN-026 phase 3). A plan is never
	 *  refused: the harness fixes what it can (`repairPlan`), adds a task for each requirement no task covers, and
	 *  names what is still open with the example that closes it. The stop gate holds until every requirement is met. */
	private async validatePlanChecks(tasks: readonly Task[]): Promise<{ tasks: Task[]; add: Task[]; accepted?: string }> {
		const plan = await this.stagedPlan(tasks);
		const reqs = this.requirementsOfRun();
		const sim = plan.accepted && reqs ? this.simulation(reqs.items) : undefined;
		if (!sim) return plan;
		// The steps' words are used up to here to sort the work; what is wrong in them is said last.
		const column = sim.fmt.args.find((a) => a.size)?.column;
		const o = { rowsOf: sim.rowsOf, files: sim.inputs, ...(sim.rules.dedupe ? { key: sim.rules.dedupe } : {}), ...(column && sim.fmt.size ? { size: { column, base: sim.fmt.size.base } } : {}) };
		const said: string[] = [];
		const checked = (t: Task): Task => ({ ...t, steps: t.steps.map((s) => {
			const wrong = wrongClaims(s.text, o);
			said.push(...wrong.map((w) => `- ${t.id}: ${w}`));
			return wrong.length ? { ...s, text: `${s.text} [Not so, by the files: ${wrong.join(" ")} Go by this.]` } : s;
		}) });
		const out = { ...plan, tasks: plan.tasks.map(checked), add: plan.add.map(checked) };
		return said.length ? { ...out, accepted: `The plan says something about the input files that they do not hold:\n${[...new Set(said)].join("\n")}\n${plan.accepted}` } : out;
	}

	/** Names in the plan that the project's libraries do not have, said before code is written around them. */
	private async notePlannedNames(plan: unknown): Promise<void> {
		// As the model wrote it: the board may have the request's words in place of its steps.
		const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
		const text = strings(plan).join("\n");
		this.plannedText = { text, asked: 0 };
		this.guideText = `${this.runPrompt ?? ""}\n${text}${this.libraryNames()}`;
		this.guideAsked = undefined;
		await this.showGuide();
		await this.checkPlannedNames();
	}

	private libraryNames = (): string => Object.values(this.state.libraries ?? {}).filter((l) => l.status !== "declined" && l.status !== "unknown").map((l) => `\n\`${l.name}\`${l.why ? ` for ${l.why}` : ""}`).join("");

	/** The libraries a plan needs and the project does not have: each is looked up in its registry by name. One the request
	 *  names is to be added; one only the model chose is the user's to allow, and so is anything only the user can give. The
	 *  harness installs nothing: the model makes the change, under the normal approval of commands. */
	private async notePlannedLibraries(): Promise<void> {
		const needs = this.planNeeds;
		this.planNeeds = undefined;
		const root = this.deps.workspaceRoot;
		if (!needs || !root || !this.isWritable()) return;
		const owes = needs.fromUser.filter((x) => !this.state.userOwes?.includes(x));
		if (owes.length) await this.emit({ type: "user.owes", items: [...(this.state.userOwes ?? []), ...owes] });
		// The language most of the project is in comes first: `requests` is a package of PyPI and of npm.
		const languages = this.languagesWith("packages").sort((a, b) => b.sources.length - a.sources.length).map((l) => l.language.packages!);
		const get = this.behavior.looks === "off" ? undefined : this.deps.packageRegistry;
		const steps = await Promise.all(needs.libraries.map(async ({ name: written, why }): Promise<LibraryStep | undefined> => {
			const { name, version: wanted } = namedVersion(written);
			const known = this.state.libraries?.[name];
			if (!languages.length || (known && known.status !== "left") || languages.some((p) => p.declared(root, name))) return undefined;
			if ((await Promise.all(languages.map((p) => p.builtIn(name)))).some(Boolean)) return undefined;
			const near: string[] = [];
			let silent: Packages | undefined;
			for (const p of languages) {
				const found = get && (await p.lookup(root, name, get).catch(() => undefined));
				if (!found) { silent ??= p; continue; }
				if ("near" in found) { near.push(...found.near); continue; }
				// A version the user names is the one to use.
				const version = wanted && this.runPrompt?.includes(wanted) ? wanted : found.version;
				return { name: found.name, registry: p.registry, status: this.requestNames(found.name) ? "needed" : "asked", version, ...(found.about ? { about: found.about } : {}), ...(found.needs ? { needs: found.needs } : {}), add: p.add(root, found.name, version), ...(why ? { why } : {}) };
			}
			if (silent) return { name, registry: silent.registry, status: this.requestNames(name) ? "needed" : "asked", ...(wanted ? { version: wanted } : {}), add: silent.add(root, name, wanted), ...(why ? { why } : {}) };
			return { name, registry: languages[0]!.registry, status: "unknown", near: near.slice(0, 3) };
		}));
		const mine = steps.filter((x): x is LibraryStep => !!x);
		for (const step of mine) await this.emit({ type: "library.step", ...step });
		const unknown = mine.filter((x) => x.status === "unknown");
		if (unknown.length) await this.noteAll([{ rule: "plan.libraries", text: unknown.map((x) => `${x.registry} has no library \`${x.name}\`${x.near?.length ? `; names like it: ${x.near.map((n) => `\`${n}\``).join(", ")}` : ((form) => (form && !/[:/]/.test(x.name) ? `; it names a library as ${form}` : ""))(languages.find((p) => p.registry === x.registry)?.nameForm)}.`).join("\n") }]);
		const ask = mine.filter((x) => x.status === "asked");
		if (!ask.length && !owes.length) return;
		const question = [
			...(ask.length ? [`The plan adds ${ask.length > 1 ? "libraries" : "a library"} this project does not have: ${ask.map((x) => `\`${x.name}\`${x.version ? ` ${x.version}` : ""} (${x.registry}${x.about ? `: ${x.about}` : ""})${x.why ? `, for ${x.why}` : ""}`).join("; ")}. Add ${ask.length > 1 ? "them" : "it"}? Say no, or name another way, and the work goes on without.`] : []),
			...(owes.length ? [`${ask.length ? "It also needs" : "The work needs"} what only you can give: ${owes.join("; ")}. Where does the program find it (an environment variable, a settings file)? Please do not paste a key or a password here.`] : []),
		].join("\n");
		await this.emit({ type: "user.question", questions: [{ question }] });
		this.userAsked = true;
		this.askedQuestion = question;
	}

	/** The request says this library's name: in full, or its main word written as a name ("Jackson" for jackson-databind). */
	private requestNames(name: string): boolean {
		const text = this.runPrompt ?? "";
		const last = name.split(/[/:]/).pop()!;
		const whole = (w: string) => new RegExp(`(?<![\\w-])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i");
		if ([name, last].some((n) => whole(n).test(text))) return true;
		// A capital inside a sentence makes it a name; at its start any word has one.
		return last.split(/[-_.]/).filter((w) => w.length > 2).some((w) => [...text.matchAll(new RegExp(whole(w).source, "gi"))].some((m) => /^[A-Z]/.test(m[0]) && /[\w,;:)]\s+$/.test(text.slice(0, m.index))));
	}

	/** A build file written while a library was still to be added: that names the library, and is not the task's work yet. */
	private addsLibrary = (seq: number): boolean => Object.values(this.state.libraries ?? {}).some((l) => l.status === "needed" || ((l.status === "added" || l.status === "left") && seq < l.seq));

	/** Batches a needed library was asked for. */
	private readonly libraryTurns = new Map<string, number>();
	/** Once the project names it, a library is there; after four turns without, it is not asked for any more. */
	private async settleLibraries(): Promise<void> {
		const root = this.deps.workspaceRoot;
		const open = Object.values(this.state.libraries ?? {}).filter((l) => l.status === "needed");
		if (!root || !open.length) return;
		const languages = this.languagesWith("packages").map((l) => l.language.packages!);
		for (const { seq: _seq, ...l } of open) {
			const turns = (this.libraryTurns.get(l.name) ?? 0) + 1;
			this.libraryTurns.set(l.name, turns);
			const there = languages.some((p) => p.declared(root, l.name));
			if (there || turns >= LIBRARY_TURNS) await this.emit({ type: "library.step", ...l, status: there ? "added" : "left" });
			if (there) { this.guideAsked = undefined; }
		}
	}

	/** What library guides are looked up for: the request, then the plan with it. */
	private guideText?: string;
	/** The state of the project's libraries when the text was last looked up, and how often it was asked while they were read. */
	private guideAsked?: { stamp: string; tries: number; done: boolean };

	/** The project's languages that can do something, each with its source files. */
	private languagesWith(can: "unknownNames" | "guide" | "packages"): Array<{ language: Language; sources: Array<{ path: string; text: string }> }> {
		const root = this.deps.workspaceRoot;
		if (!root) return [];
		const files = workspaceFiles(root).filter((f) => languageOf(f)?.[can]).slice(0, 200);
		return [...new Set(files.map((f) => languageOf(f)!))].map((language) => ({ language, sources: files.filter((f) => languageOf(f) === language).flatMap((f) => { const t = readWorkspaceFile(root, f); return t === undefined ? [] : [{ path: f, text: t }]; }) }));
	}

	/** A library feature the work needs and the project never used, looked up once; again when the project's libraries
	 *  change, since what was missing may be there now. */
	private async libraryGuide(): Promise<{ rule: string; text: string } | undefined> {
		const root = this.deps.workspaceRoot;
		const text = this.guideText ?? this.runPrompt;
		if (!root || !text || !this.isWritable()) return undefined;
		const found = this.languagesWith("guide");
		const stamp = found.map(({ language }) => language.libraries?.(root) ?? "").join("|");
		const asked = this.guideAsked?.stamp === stamp ? this.guideAsked : { stamp, tries: 0, done: false };
		this.guideAsked = asked;
		if (asked.done || ++asked.tries > 6) return undefined;
		const shown = this.state.messages.flatMap((m) => (m.kind === "system" && m.rule === "library.guide" ? [m.text] : []));
		if (shown.length >= 3) return undefined;
		const done = new Set(shown.flatMap(guideNames));
		let reading = false;
		for (const { language, sources } of found) {
			const guide = await language.guide!(root, text, sources, done).catch(() => null);
			if (guide === undefined) reading = true;
			else if (guide && !shown.includes(guide.text)) { asked.done = true; return { rule: "library.guide", text: guide.text }; }
		}
		asked.done = !reading;
		return undefined;
	}

	private async showGuide(): Promise<void> {
		const guide = await this.libraryGuide();
		if (guide) await this.noteAll([guide]);
	}

	/** The plan's text while the libraries it names were still being read: asked again after each batch. */
	private plannedText?: { text: string; asked: number };

	private async checkPlannedNames(): Promise<void> {
		const root = this.deps.workspaceRoot;
		const due = this.plannedText;
		if (!root || !due) return;
		// Their names are not in the project before the library is.
		if (Object.values(this.state.libraries ?? {}).some((l) => l.status === "needed" || l.status === "asked")) return;
		if (++due.asked > 6) { this.plannedText = undefined; return; }
		const { text } = due;
		const said: string[] = [];
		for (const { language, sources } of this.languagesWith("unknownNames")) {
			const found = await language.unknownNames!(root, text, sources).catch(() => []);
			if (!found) return;
			// What a guide shows with its calls is only named here.
			const guided = this.state.messages.flatMap((m) => (m.kind === "system" && m.rule === "library.guide" ? guideNames(m.text) : []));
			said.push(...found.map((f) => (guided.some((g) => f.includes(g)) ? f.split("\n")[0]!.replace(/ [^.]*:$/, "") : f)));
		}
		this.plannedText = undefined;
		if (said.length) await this.noteAll([{ rule: "plan.names", text: `The plan names what the project's libraries do not have:\n${said.map((s) => `- ${s}`).join("\n")}` }]);
	}

	private async stagedPlan(tasks: readonly Task[]): Promise<{ tasks: Task[]; add: Task[]; accepted?: string }> {
		const plan = await this.repairedPlan(tasks);
		const reqs = this.requirementsOfRun();
		if (!plan.accepted || !this.taskFocusOn || !reqs?.keyed) return plan;
		const taken = new Set([...Object.keys(this.state.ledger.tasks), ...plan.tasks.map((t) => t.id), ...plan.add.map((t) => t.id)]);
		const staged = stagePlan([...plan.tasks, ...plan.add], {
			requirements: reqs.items,
			isTests: (text) => asksForTests(text) || isTestWritingStep(text),
			isBuildOnly: (r) => !isBehaviorRequirement({ id: r.id, checks: reqs.items.find((x) => x.id === r.id)?.checks ?? [] }) && !asksForTests(r.text),
			judge: (c, among) => (c.kind === "run" ? this.judgedBy(c, among.map((r) => ({ ...r, checks: reqs.items.find((x) => x.id === r.id)?.checks ?? [] }))) : undefined),
			mint: (base) => { let id = base; for (let n = 2; taken.has(id); n++) id = `${base}_${n}`; taken.add(id); return id; },
			...(this.mainClassFile() ? { programFile: this.mainClassFile()! } : {}),
			fileIn: (text) => text.split(/[\s`"'(),;]+/).map((w) => w.replace(/[.:]$/, "")).find((w) => languageOf(w)?.inspect && isSourceEditPath(w)),
		});
		if (!staged) return plan;
		const board = this.suiteChecks(this.ownSummaryOnly(reqs.items, staged));
		return { tasks: board, add: [], accepted: `${plan.accepted.split("\n").filter((l) => !/^Next: /.test(l)).join("\n")}\nThe board has one task per requirement, in the order they build on each other.\n${this.planNextMove(board)}` };
	}

	private async repairedPlan(given: readonly Task[]): Promise<{ tasks: Task[]; add: Task[]; accepted?: string }> {
		const known = this.projectFiles();
		const tasks = given.map((t) => ({ ...t, steps: t.steps.map((s) => {
			const file = s.signal && WRITE_ISH.has(s.signal.tool) && (!s.signal.path || !isTestPath(s.signal.path)) ? testFileWritten(s.text, known) : undefined;
			return file ? { ...s, signal: { ...s.signal!, path: file } } : s;
		}) }));
		const reqs = this.requirementsOfRun();
		if (!this.requirementChecksOn || !reqs || this.runIntent === "answer") return { tasks: [...tasks], add: [] };
		const root = this.deps.workspaceRoot;
		const fileExists = (rel: string) => !!root && readWorkspaceFile(root, rel) !== undefined;
		// The classes the workspace declares, by file name (a run check naming another one can never pass).
		const declared = new Set(root ? listWorkspaceFiles(root).flatMap((f) => sourceName(f) ?? []) : []);
		const taken = new Set([...Object.keys(this.state.ledger.tasks), ...tasks.map((t) => t.id)]);
		const mint = (base: string): string => {
			let n = 1;
			while (taken.has(`${base}${n > 1 ? `_${n}` : ""}`)) n++;
			const id = `${base}${n > 1 ? `_${n}` : ""}`;
			taken.add(id);
			return id;
		};
		// One task per requirement first: one task carrying r1–r8 gives the board one place for eight requirements.
		const split = splitPlan(reqs.items, tasks, mint, (text) => asksForTests(text) || isTestWritingStep(text), isTestWritingStep, this.testedFile(tasks), this.projectFiles());
		const normalized = split.tasks.map((t) => ({ ...t, steps: t.steps.map((st, i) => (st.id ? st : { id: `s${i + 1}`, text: st.text, status: "pending" as const, callIds: [] })) })) as Task[];
		// Facts the harness can supply itself: expected output as the existing code prints it, and the request's own example as a check.
		const failable = dropUnfailable(normalized);
		split.repairs.push(...failable.repairs);
		const built = checksThatOnlyBuild(failable.tasks);
		split.repairs.push(...built.repairs);
		const factual = this.factualCheckRepairs(reqs.items, built.tasks, mint);
		const named = repairClassNames(factual.tasks, declared);
		const splitTasks = named.tasks;
		split.repairs.push(...named.repairs);
		split.repairs.push(...factual.repairs);
		const unsaid = this.unchangedDataUnplanned(reqs.items, splitTasks);
		const testsMisplaced = reqs.items.some((r) => r.id !== "done" && (asksForTests(r.text) || isTestWritingStep(r.text)) && splitTasks.some((t) => t.covers?.includes(r.id)) && !splitTasks.some((t) => t.covers?.includes(r.id) && (t.steps.some((s) => isTestWritingStep(s.text) || (!!s.signal?.path && isTestPath(s.signal.path))) || (t.checks ?? []).some((c) => c.kind === "test"))));
		if (!testsMisplaced && !planGaps(reqs.items, splitTasks, fileExists, declared).length) {
			// A plan with no gap still gets the harness's own checks: which requirements have one must not depend on how the
			// model wrote its plan (nemotron adv-pkg-r42: one task claimed r1-r7 with three checks, so nothing checked the
			// duplicate count, and the sort's failure was the reason given for r1, r2, r3, r4 and r6).
			splitTasks.splice(0, splitTasks.length, ...this.ownChecks(reqs.items, splitTasks, split.repairs));
			const said = [split.repairs.length ? `The harness repaired the plan:\n${split.repairs.map((d) => `- ${d}`).join("\n")}` : "", unsaid.length ? `Not said yet:\n${unsaid.map((u) => `- ${u}`).join("\n")}` : ""].filter(Boolean);
			return { tasks: dependencyOrder(splitTasks), add: [], accepted: `Your plan is on the board. ${[...said, this.planNextMove(splitTasks)].join("\n")}` };
		}
		const testsPred = { isTestsRequirement: (text: string) => asksForTests(text) || isTestWritingStep(text), isTestStep: isTestWritingStep };
		const repairedRaw = repairPlan(reqs.items, splitTasks, testsPred);
		// Repair can join a tests requirement to a code task (describingTask): split again, so the tests step gets its
		// own task that waits for the code (nemotron adv-v10-plan-r29: the model's t1 covered r1–r6, repair added r7
		// and r8, the first split had already run, and the tests were started while r1's check failed).
		const resplit = splitPlan(reqs.items, repairedRaw.tasks, mint, testsPred.isTestsRequirement, isTestWritingStep, this.testedFile(tasks), this.projectFiles());
		split.repairs.push(...resplit.repairs);
		const repaired = { ...repairedRaw, tasks: resplit.tasks.map((t) => ({ ...t, steps: t.steps.map((st, i) => (st.id ? st : { id: `s${i + 1}`, text: st.text, status: "pending" as const, callIds: [] })) })) as Task[] };
		const template = tasks[0];
		// Where the plan writes production code: the added task's step names it, so the board reads as work.
		// Any source path a step names counts, whatever tool it names (r13 signalled `replace_function`), then the main class.
		const sourcePath = (sg?: { tool: string; path?: string }) => !!sg?.path && sg.tool !== "run_command" && sg.tool !== "command" && isSourceEditPath(sg.path) && !isTestPath(sg.path);
		const codeTarget = tasks.flatMap((t) => t.steps).map((st) => st.signal).find((sg) => !!sg && WRITE_ISH.has(sg.tool) && sourcePath(sg))?.path
			?? tasks.flatMap((t) => t.steps).map((st) => st.signal).find(sourcePath)?.path
			?? this.mainClassFile();
		const add: Task[] = [];
		const codeTasks = repaired.tasks.filter((t) => t.steps.some((st) => sourcePath(st.signal))).map((t) => t.id);
		for (const r of repaired.uncovered) {
			const id = mint(`req${r.id}`);
			const text = r.text.replace(/\s+/g, " ").trim();
			// The request's tests are about the program, whichever class the plan names first (nemotron adv-focus-r8: they
			// were sent to ExcelReaderTest.java, 304 lines, which the model then wrote over).
			const testFile = testsPred.isTestsRequirement(text) ? testFileFor(this.testedFile(tasks) ?? codeTarget, this.projectFiles()) : undefined;
			if (testFile) {
				add.push({
					id,
					title: text.length > 90 ? `${text.slice(0, 87)}…` : text,
					acceptance: { kind: "none" },
					dependsOn: codeTasks,
					status: "pending",
					steps: [{ id: "s1", text: `Write the tests in \`${testFile}\`: ${text}`, status: "pending", callIds: [], signal: { tool: "write_file", path: testFile } }],
					evidence: [],
					covers: [r.id],
					// Any test in that file, passing in the latest test run after the edit (name "*").
					checks: [{ kind: "test", file: testFile, name: "*" }],
					...(template?.runId ? { runId: template.runId } : {}),
					...(template?.planId ? { planId: template.planId } : {}),
					origin: "plan",
				});
				continue;
			}
			add.push({
				id,
				title: text.length > 90 ? `${text.slice(0, 87)}…` : text,
				acceptance: { kind: "none" },
				dependsOn: [],
				status: "pending",
				steps: [{ id: "s1", text: `Implement: ${text}${codeTarget && !/\btests?\b/i.test(text) ? ` (in ${codeTarget})` : ""}`, status: "pending", callIds: [] }],
				evidence: [],
				covers: [r.id],
				...(r.checks.length ? { checks: r.checks.map((command) => ({ kind: "build" as const, command })) } : {}),
				...(template?.runId ? { runId: template.runId } : {}),
				...(template?.planId ? { planId: template.planId } : {}),
				origin: "plan",
			});
		}
		const added = add.map((t) => t.checks?.some((c) => c.kind === "test") ? `${t.id} writes the tests ${t.covers![0]} asks for in ${(t.checks[0] as { file: string }).file}, after ${t.dependsOn.join(", ") || "the code"}; it is met when that file's tests pass.` : `${t.id} delivers ${t.covers![0]} from the request's own text.`);
		// Checks the harness can give from the rows, now that every requirement has a task.
		const checked: string[] = [];
		const withRunChecks = this.ownChecks(reqs.items, [...repaired.tasks, ...add], checked);
		const fresh = new Map(withRunChecks.map((t) => [t.id, t] as const));
		const repairedTasks = repaired.tasks.map((t) => fresh.get(t.id) ?? t);
		add.splice(0, add.length, ...add.map((t) => fresh.get(t.id) ?? t));
		const all = [...repairedTasks, ...add];
		// The harness's own tasks are not the model's to complete.
		const remaining = planGaps(reqs.items, all, fileExists, declared).filter((g) => !/^(?:example|noargs)'s /.test(g));
		const done = [...split.repairs, ...repaired.repairs, ...added, ...checked];
		const lines = [
			done.length ? `The harness repaired the plan:\n${done.map((d) => `- ${d}`).join("\n")}` : "",
			remaining.length
				? `Still open, and the run cannot finish until these have a check (a task_replace that changes only these tasks is enough):\n${collapseGaps(remaining).map((g) => `- ${g}`).join("\n")}\n${await this.checkExampleText()}`
				: "Every requirement now has a task and a check.",
			unsaid.length ? `Not said yet:\n${unsaid.map((u) => `- ${u}`).join("\n")}` : "",
		].filter(Boolean);
		return { tasks: dependencyOrder(repairedTasks), add, accepted: `Your plan is on the board. ${[...lines, this.planNextMove([...repairedTasks, ...add])].join("\n")}` };
	}

	/** The plan note's last line: the first step to do now, and where its inputs already are (nemotron adv-v10-plan-r7:
	 *  the note listed open checks, said nothing about the next move, and the model re-read five facts-held files). */
	private planNextMove(tasks: readonly Task[]): string {
		const ids = new Set(tasks.map((t) => t.id));
		const first = tasks.find((t) => t.dependsOn.every((d) => !ids.has(d)) && t.steps.length) ?? tasks.find((t) => t.steps.length);
		const step = first?.steps[0];
		if (!first || !step) return "Next: do the plan's first step.";
		const facts = this.state.messages.some((m) => m.kind === "user" && m.factsFiles?.length);
		const words = step.text.length > 140 ? `${step.text.slice(0, 137)}…` : step.text;
		return `Next: ${first.id} ${step.id} "${words}".${facts ? " The files and inputs it needs are shown whole in Project facts — write the code now, in your next tool call; no read comes first." : ""}`;
	}

	/** Check repairs from facts the harness holds. (1) An expected string in a run check is rewritten to how the
	 *  existing code prints it — its row printf and size format (r7 expected "512KB" and the literal "[reponame]";
	 *  ExcelReader prints "[alpha](…),alpha,512.00 KB"). (2) The request's own example ("done means: running the
	 *  program on …") becomes a check when no check runs it (r7: none did); it expects each input value the code
	 *  cannot parse to be reported. */
	private factualCheckRepairs(requirements: ReadonlyArray<{ id: string; text: string; protects?: ReadonlyArray<{ name: string; path: string }> }>, tasks: readonly Task[], mint: (base: string) => string): { tasks: Task[]; repairs: string[] } {
		const root = this.deps.workspaceRoot;
		if (!root) return { tasks: [...tasks], repairs: [] };
		const files = workspaceFiles(root);
		const protectedPaths = [...new Set(requirements.flatMap((r) => (r.protects ?? []).map((p) => p.path)))];
		const request = requirements.map((r) => r.text).join("\n");
		const data = csvRows(root, requestDataFiles(files, request));
		const fmt = data.length ? projectRowFormat(root, rowFormatSources(files, protectedPaths), data[0]!.header) : undefined;
		const repairs: string[] = [];
		// What only the build tool can be told was handed to the program.
		const forTool = checksForBuildTool(tasks, { launcher: runProgramCommand(root, files), tests: this.projectTests(), files, request });
		repairs.push(...forTool.repairs);
		let out = forTool.tasks;
		if (fmt) {
			out = out.map((t) => {
				if (!t.checks?.length) return t;
				const { checks, changes } = correctExpects(t.checks, fmt, data);
				if (!changes.length) return t;
				const cls = sourceName(fmt.file);
				repairs.push(`${t.id}'s run checks expected ${changes.map((c) => `"${c.from}"`).join(", ")}; ${cls} prints rows as \`${JSON.stringify(fmt.format).slice(1, -1)}\`${fmt.size ? ` and sizes as \`${fmt.size.larger}\`` : ""}, so the harness changed them to ${changes.map((c) => `"${c.to}"`).join(", ")} (see "How rows print today" in the facts).`);
				return { ...t, checks: checks as CompletionCheck[] };
			});
		}
		// A run check sees the program's whole output (r21: `| tail -1` and `| head -1` checks expected rows they cut away).
		const filtered: string[] = [];
		out = out.map((t) => {
			if (!t.checks?.some((c) => c.kind === "run" && unfilteredCommand(c.command) !== c.command)) return t;
			return { ...t, checks: t.checks.map((c) => {
				if (c.kind !== "run") return c;
				const whole = unfilteredCommand(c.command);
				if (whole !== c.command) filtered.push(`\`${shortCommand(c.command)}\``);
				return whole === c.command ? c : { ...c, command: whole };
			}) };
		});
		if (filtered.length) repairs.push(`The harness runs ${filtered.join(", ")} without ${filtered.length === 1 ? "its" : "their"} output filter (\`| head\`, \`| tail\`, \`| grep\`, \`2>/dev/null\`): a check reads the program's whole output for its expected lines and its own exit code, so the filter could only hide them.`);
		// A check on an input that is not there, that the request does not name and no step writes, can only fail
		// (ab2-minimal-r2 ran repos_weird.csv; the plan never made one).
		const written = [request, ...out.flatMap((t) => t.steps.flatMap((st) => [st.text, st.signal?.path ?? ""]))].join("\n");
		// The launcher comes from the language adapter, independently of whether this
		// project also has a provider capable of calculating its expected output.
		const launcher = runProgramCommand(root, files);
		if (launcher) out = out.map((t) => {
			if (!t.checks) return t;
			const checks = t.checks.map((c) => {
				if (c.kind !== "run" || c.exit === "nonzero" || !c.command.startsWith(launcher + " ")) return c;
				const command = fileInvocation(c.command, launcher, files, request);
				if (command === c.command) return c;
				repairs.push(`Removed an argument annotation from ${t.id}. Run \`${shortCommand(command)}\`.`);
				return { ...c, command };
			});
			return { ...t, checks };
		});
		const absent: string[] = [];
		const mainName = programName(root, files);
		out = out.map((t) => {
			const checks = t.checks?.filter((c) => {
				const missing = c.kind === "run" && mainName ? (programArgs(c.command, mainName) ?? []).find((a) => /\.(?:csv|tsv|xlsx|xls|json|txt)$/i.test(a) && !existsSync(path.resolve(root, a)) && !c.command.includes(`> ${a}`) && !written.includes(path.basename(a)) && !requirements.some((r) => refusedExtension(r.text, a))) : undefined;
				if (missing && c.kind === "run" && c.exit !== "nonzero") absent.push(`\`${shortCommand(c.command)}\` (${missing})`);
				return !missing || (c.kind === "run" && c.exit === "nonzero");
			});
			return checks && checks.length !== t.checks!.length ? { ...t, checks } : t;
		});
		// An option the request only ever writes with a value, passed without one, has no output the request decides (solar
		// adv-focus-r23: `--sort` alone, "expecting" a sentence about the input order, held r4 from T34 to the end).
		const words = requirements.map((r) => r.text).join("\n");
		const valueOnly = (a: string) => /^--[a-z][\w-]*$/i.test(a) && new RegExp(`(?<![\\w-])${a}=`, "i").test(words) && !new RegExp(`(?<![\\w-])${a}(?![\\w=-])`, "i").test(words);
		const bare: string[] = [];
		out = out.map((t) => {
			const checks = t.checks?.filter((c) => {
				const args = c.kind === "run" && c.exit !== "nonzero" && mainName ? (programArgs(c.command, mainName) ?? []) : [];
				// `--top 3` is another way to write the value, not a missing one.
				const option = args.find((a, i) => valueOnly(a) && (args[i + 1] === undefined || args[i + 1]!.startsWith("--") || existsSync(path.resolve(root, args[i + 1]!))));
				if (option && c.kind === "run") bare.push(`\`${shortCommand(c.command)}\` (${option})`);
				return !option;
			});
			return checks && checks.length !== t.checks!.length ? { ...t, checks } : t;
		});
		if (bare.length) repairs.push(`The harness removed ${bare.join(", ")}: the request gives that option a value every time, and does not say what it does without one.`);
		if (absent.length) repairs.push(`The harness removed ${absent.join(", ")}: that input is not in the workspace, and neither the request nor a step of the plan names it.`);
		// A run on a file the request says to refuse must fail, whether the plan said so or not, and its message is the
		// program's own (ab2-minimal-r2 expected ".xyz is not supported. Please use .csv or .xlsx.").
		const refusing = requirements.filter((r) => r.id !== "done").map((r) => r.text);
		const prog = programName(root, files);
		out = out.map((t) => ({ ...t, ...(t.checks ? { checks: t.checks.map((c): CompletionCheck => {
			// The same run sent as a build check (`… repos.xyz 2>&1 | grep -i "unsupported\|error"`): it runs the program, so
			// it is a run check. As a build check a red test run counted as its failure, and r1–r4 read not met on it.
			if (c.kind === "build" && prog && programArgs(c.command, prog)) {
				const args = programArgs(c.command, prog)!;
				const hit = args.flatMap((a) => refusing.flatMap((x) => { const ext = refusedExtension(x, a); return ext ? [{ ext, rule: x }] : []; }))[0];
				if (hit) return { kind: "run", command: unfilteredCommand(c.command), exit: "nonzero", any: true, expect: refusalWords(hit.rule, hit.ext) };
			}
			if (c.kind !== "run" || !prog) return c;
			const hit = (programArgs(c.command, prog) ?? []).flatMap((a) => refusing.flatMap((x) => { const ext = refusedExtension(x, a); return ext ? [{ ext, rule: x }] : []; }))[0];
			return hit ? { ...c, exit: "nonzero", any: true, expect: refusalWords(hit.rule, hit.ext) } : c;
		}) } : {}) }));
		// A failure check is held to what the request says, not to wording the plan made up (withoutInventedWording).
		const invented: string[] = [];
		out = out.map((t) => {
			if (!t.checks?.some((c) => c.kind === "run" && c.exit === "nonzero")) return t;
			return { ...t, checks: t.checks.map((c): CompletionCheck => {
				if (c.kind !== "run") return c;
				const r = withoutInventedWording(c, request);
				if (r.dropped.length) invented.push(`\`${shortCommand(c.command)}\` expected ${r.dropped.map((e) => `"${e}"`).join(", ")}`);
				return r.check;
			}) };
		});
		if (invented.length) repairs.push(`The request does not say how a failure is worded, so the harness dropped wording the plan made up: ${invented.join("; ")}. ${invented.length === 1 ? "That check now passes" : "Those checks now pass"} on a failure exit whose message names the input it rejects.`);
		// The request's own sentence as expected output: no program prints it. A check that expected nothing else goes.
		const prose: string[] = [];
		out = out.map((t) => {
			if (!t.checks?.some((c) => c.kind === "run" && c.expect.some((e) => requestProse(e, request)))) return t;
			return { ...t, checks: t.checks.flatMap((c): CompletionCheck[] => {
				if (c.kind !== "run") return [c];
				const expect = c.expect.filter((e) => !requestProse(e, request));
				if (expect.length === c.expect.length) return [c];
				prose.push(`\`${shortCommand(c.command)}\``);
				return expect.length ? [{ ...c, expect }] : [];
			}) };
		});
		if (prose.length) repairs.push(`The harness dropped a sentence of the request from what ${prose.join(", ")} must print: it says what to do, and is not output.`);
		const sim = this.simulation(requirements);
		// Expected output from the real rows: a check whose command the rules determine gets the rows it must print,
		// and its data expectations that the real output does not hold are dropped (r13 expected "512.00 KB" from
		// `--sort=size --top=3`, whose rows are Gamma Utils, kappa and beta).
		if (sim) out = out.map((t) => this.simulatedExpects(t, sim, repairs, request));
		const example = exampleRun(root, files, requirements);
		if (example && requirements.some((r) => r.id === "done")) {
			// Always the harness's own check of the request's example, whatever the plan's checks run: it is the one
			// whose expectations come from the rows, not from the plan.
			const sizeCol = fmt?.args.find((a) => a.size)?.column;
			const bad = sizeCol ? csvRows(root, example.inputs).flatMap((d) => d.rows.map((r) => r.values[sizeCol] ?? "").filter((v) => v && parseSize(v, fmt!.size?.base) === undefined)) : [];
			const run = sim ? expectedRun(sim.rules, sim.fmt, sim.rowsOf, [...example.inputs, ...example.flags], sim.defaultInput) : undefined;
			const expect = run ? [...run.stdout, ...run.reported] : [...new Set(bad)];
			const id = mint("example");
			const template = out[0];
			out.push({
				id,
				title: "Run the request's own example",
				acceptance: { kind: "none" },
				dependsOn: out.filter((t) => t.status !== "stale").map((t) => t.id),
				status: "pending",
				steps: [{ id: "s1", text: `Run \`${example.command}\` and compare its output with what the request says it prints`, status: "pending", callIds: [], signal: { tool: "run_command", path: example.command } }],
				evidence: [],
				covers: ["done"],
				checks: [{ kind: "run", command: example.command, expect, exit: run && run.printed === 0 ? "nonzero" : "zero", ...(run && sim ? (this.exactLines(sim, [...example.inputs, ...example.flags], run.stdout) ?? {}) : {}) }],
				...(template?.runId ? { runId: template.runId } : {}),
				...(template?.planId ? { planId: template.planId } : {}),
				origin: "plan",
			});
			repairs.push(run
				? `The harness added ${id}: it runs the request's own example \`${shortCommand(example.command)}\`, which must print ${run.stdout.map((l) => `"${l}"`).join(", ")}${run.reported.length ? ` and report ${run.reported.map((b) => `"${b}"`).join(", ")} on stderr` : ""} (worked out from the input rows and the request's rules).`
				: `The harness added ${id}: it runs the request's own example \`${shortCommand(example.command)}\`${bad.length ? ` and expects the bad value${bad.length === 1 ? "" : "s"} ${bad.map((b) => `"${b}"`).join(", ")} to be reported` : ""}, exit 0.`);
		}
		// What runs today must keep running: with no arguments the program reads its default input, and the rows it
		// prints are a check (a broken .xlsx path is caught).
		if (sim?.defaultInput && sim.rules.noArgsDefault) {
			const run = runProgramCommand(root, files);
			const rows = sim.rowsOf(sim.defaultInput);
			const printed = rows ? rows.rows.map((r) => renderRow(sim.fmt, r.values)).filter((x): x is string => !!x) : [];
			const covers = requirements.find((r) => r.id !== "done" && /no arguments?\b/i.test(r.text))?.id;
			if (run && printed.length && covers && !out.some((t) => (t.checks ?? []).some((c) => c.kind === "run" && runsWithoutArgs(c.command, sim.main) && printed.every((p) => c.expect.includes(p))))) {
				const id = mint("noargs");
				const template = out[0];
				out.push({
					id,
					title: "The program with no arguments prints what it prints today",
					acceptance: { kind: "none" },
					dependsOn: out.filter((t) => t.status !== "stale" && t.id !== "example" && !t.id.startsWith("example")).map((t) => t.id),
					status: "pending",
					steps: [{ id: "s1", text: `Run \`${run}\` with no arguments; it reads ${sim.defaultInput} and prints its rows as today`, status: "pending", callIds: [], signal: { tool: "run_command", path: run } }],
					evidence: [],
					covers: [covers],
					// Tagged: once the requirement has a check of its own, untagged ones no longer judge it (adv-focus-r29: r1 read
					// met for 35 turns while this check failed).
					checks: [{ kind: "run", for: covers, command: run, expect: printed, exit: "zero", ...(this.exactLines(sim, [], printed) ?? {}) }],
					...(template?.runId ? { runId: template.runId } : {}),
					...(template?.planId ? { planId: template.planId } : {}),
					origin: "plan",
				});
				repairs.push(`The harness added ${id}: with no arguments the program reads ${sim.defaultInput}, so \`${shortCommand(run)}\` must still print ${printed.map((p) => `"${p}"`).join(", ")}.`);
			}
		}
		out = this.noArgumentChecks(out, root, files, data, repairs);
		out = this.badRowCheck(requirements, out, root, files, fmt, data, repairs, sim);
		out = this.tagChecks(requirements, out);
		out = dependencyOrder(this.mainProgramOrder(out, root, files, repairs));
		return { tasks: out, repairs };
	}

	/** The harness's own check for each requirement that has none, then every check tagged with the one it judges: once
	 *  each requirement has its own, no plan check is needed by several. */
	private ownChecks(requirements: Parameters<HarnessLoop["simulation"]>[0], tasks: Task[], repairs: string[]): Task[] {
		const sim = this.simulation(requirements);
		const final = this.ownSummaryOnly(requirements, this.tagChecks(requirements, this.testFileChecks(requirements, this.requirementRunChecks(requirements, tasks, repairs, sim), repairs)));
		const request = requirements.map((r) => r.text).join("\n");
		const files = this.projectFiles();
		const main = sim?.main ?? (this.deps.workspaceRoot ? programName(this.deps.workspaceRoot, files) : undefined);
		return this.suiteChecks(final, repairs).map((task) => !task.checks ? task : { ...task, checks: task.checks.map((check) => {
			if (check.kind !== "run") return check;
			const args = main ? programArgs(check.command, main) : undefined;
			const run = args && sim && check.exit !== "nonzero" ? expectedRun(sim.rules, sim.fmt, sim.rowsOf, args, sim.defaultInput) : undefined;
			const derived = run ? [...run.stdout, ...run.reported] : [];
			// The harness's own tasks hold only what it worked out itself.
			if (/^(?:example|noargs)$/.test(task.id)) derived.push(...check.expect);
			const sourced = { ...check, sources: literalSources(check, request, derived), ...(exitGuess(check, request) ? { exitGuess: true as const } : {}), ...(args && argumentGuess(check, args, request, files) ? { argsGuess: true as const } : {}) };
			const grounded = groundedCheck(sourced, check.for ?? (task.covers?.length === 1 ? task.covers[0]! : ""), this.deps.independent);
			if (grounded !== sourced) repairs.push(`${task.id}: used the independent contract for this invocation. Unsupported extra literals are advisory. The revised check must pass on the current code.`);
			return grounded;
		}) });
	}

	private suiteChecks(tasks: Task[], repairs?: string[]): Task[] {
		const { tasks: out, given } = withSuiteChecks(this.requirementsOfRun()?.items ?? [], tasks, asksForTests);
		if (given.length) repairs?.push(`${given.join(", ")}: the plan has no run or test that shows ${given.length === 1 ? "it" : "them"}, so the project's tests do${this.testsAsked() ? `, with tests you write for ${given.length === 1 ? "it" : "them"}` : ""}.`);
		return out;
	}

	private testsAsked(): boolean {
		return !!this.testRequest?.explicit || !!this.requirementsOfRun()?.items.some((r) => asksForTests(r.text));
	}

	private ownSummaryOnly(requirements: Parameters<HarnessLoop["simulation"]>[0], out: Task[]): Task[] {
		// The summary line belongs to its own requirement's check: on the sort's check too, a wrong total read as a wrong sort.
		const head = this.simulation(requirements)?.rules.summary?.split("<")[0]?.trim();
		const owner = head ? requirements.find((r) => r.id !== "done" && r.text.includes(head))?.id : undefined;
		if (!head || !owner || !hasOwnCheck(out, owner)) return out;
		return out.map((t) => ({ ...t, ...(t.checks ? { checks: t.checks.map((c) => {
			if (c.kind !== "run" || !c.for || c.for === owner) return c;
			const expect = c.expect.filter((e) => !e.startsWith(head));
			return expect.length && expect.length < c.expect.length ? { ...c, expect } : c;
		}) } : {}) }));
	}

	/** A tests requirement on a task that writes a test file: the file's tests must exist and pass (r15: t5 wrote
	 *  ThreadEstimatorTest.java and carried no check, so r8 could never be shown). */
	private testFileChecks(requirements: ReadonlyArray<{ id: string; text: string }>, tasks: Task[], repairs: string[]): Task[] {
		const testsReqs = new Set(requirements.filter((r) => r.id !== "done" && asksForTests(r.text)).map((r) => r.id));
		return tasks.map((t) => {
			const asked = (t.covers ?? []).filter((c) => testsReqs.has(c));
			if (t.status === "stale" || !asked.length || t.checks?.some((c) => c.kind === "test")) return t;
			// The path its write step signals, or the one a step names in words.
			const file = [...t.steps.map((st) => st.signal?.path), ...t.steps.flatMap((st) => st.text.match(/[\w./-]+\.\w+\b/g) ?? [])].find((p): p is string => !!p && isTestSourcePath(p) && !!languageOf(p)?.tests)
				// None named: the test file beside the program, where the harness's own tests task puts it.
				?? testFileNamed(t.steps.map((st) => st.text).join(" "), this.projectFiles())
				?? (t.steps.some((st) => isTestWritingStep(st.text)) || asksForTests(t.title) ? testFileFor(this.testedFile(tasks), this.projectFiles()) ?? ANY_TEST : undefined);
			if (!file) return t;
			if (file === ANY_TEST) return { ...t, checks: [...(t.checks ?? []), { kind: "test" as const, file, name: ANY_TEST }] };
			repairs.push(`${t.id} writes ${file} for ${asked.join(", ")}: it is met when that file has tests and they pass after your latest change.`);
			return { ...t, checks: [...(t.checks ?? []), { kind: "test" as const, file, name: "*" }] };
		});
	}

	/** A run on an input the check writes itself: its good row must print, and none of its rows with a blank cell. */
	private blankRowsCheck(sim: NonNullable<ReturnType<HarnessLoop["simulation"]>>, run: string): CompletionCheck | undefined {
		const file = sim.inputs.find((f) => /\.csv$/i.test(f));
		const data = file ? sim.rowsOf(file) : undefined;
		const good = data?.rows.find((r) => renderRow(sim.fmt, r.values) !== undefined)?.values;
		const text = sim.fmt.args.filter((a) => !a.size).map((a) => a.column.toLowerCase());
		if (!data || !good || !text.length) return undefined;
		const cells = (row: Record<string, string>) => data.header.map((h) => row[h.toLowerCase()] ?? "").join(",");
		const blanks = [...new Set(text)].map((c) => ({ ...good, [c]: "" }));
		const lines = [data.header.join(","), cells(good), ...blanks.map(cells)];
		// Plain cells only: a quote or a comma inside one would need the program's own quoting rules.
		if (lines.some((l) => /["'\\%]/.test(l) || l.split(",").length !== data.header.length)) return undefined;
		const printed = renderRow(sim.fmt, good)!;
		const { command } = runWithInput(this.deps.workspaceRoot!, run, "rows-with-blanks.csv", lines);
		return {
			kind: "run",
			// After the build, so it shares that step with the other checks (runChecks runs a shared first step once).
			command,
			expect: [printed],
			exit: "zero",
			lines: [printed],
			rows: [printed, ...blanks.flatMap((b) => renderRow(sim.fmt, b) ?? [])],
		};
	}

	/** Runs on inputs the checks write themselves, each a good row and one whose size cannot be read, in the ways the project's
	 *  own bad row does not show. One run each, so a failure names one value. */
	private unreadableRowChecks(sim: NonNullable<ReturnType<HarnessLoop["simulation"]>>, run: string, text: string): Array<Extract<CompletionCheck, { kind: "run" }>> {
		if (!/cannot be parsed|can't be parsed|unparse?able|malformed|bad (?:row|value)|invalid/i.test(text) || !/\bskip|\bignore|\bdrop/i.test(text)) return [];
		const column = sim.fmt.args.find((a) => a.size)?.column.toLowerCase();
		const file = sim.inputs.find((f) => /\.csv$/i.test(f));
		const data = file ? sim.rowsOf(file) : undefined;
		const good = data?.rows.find((r) => renderRow(sim.fmt, r.values) !== undefined)?.values;
		const other = data?.rows.find((r) => r.values !== good && renderRow(sim.fmt, r.values) !== undefined)?.values;
		if (!column || !data || !good || !other) return [];
		const cells = (row: Record<string, string>) => data.header.map((h) => row[h.toLowerCase()] ?? "").join(",");
		const printed = renderRow(sim.fmt, good)!;
		// The message is held to what the request asks of it, no more.
		const named = /\bline(?: number)?\b/i.test(text) && /\bvalue\b/i.test(text) && /\bfile\b/i.test(text);
		return unreadableValues(data.rows.map((r) => r.values[column] ?? ""), (v) => parseSize(v, sim.fmt.size?.base) !== undefined).flatMap((value, i) => {
			const lines = [data.header.join(","), cells(good), cells({ ...other, [column]: value })];
			if (lines.some((l) => /["'\\%]/.test(l) || l.split(",").length !== data.header.length)) return [];
			const { input, command } = runWithInput(this.deps.workspaceRoot!, run, `unreadable-${i + 1}.csv`, lines);
			const name = path.basename(input);
			return [{
				kind: "run" as const,
				command,
				expect: [...(named ? [value, name] : []), printed],
				...(named ? { message: { has: [value, name], number: 3, ...(/\bstderr\b/i.test(text) ? { stderr: true } : {}) } } : {}),
				exit: "zero" as const,
				lines: [printed],
				rows: rowPrefixes(sim.rules, sim.fmt, () => ({ ...data, rows: [good, other].map((values) => ({ ...data.rows[0]!, values })) }), [input]) ?? [],
				...(sim.rules.namesStderr ? { stdout: [printed] } : {}),
			}];
		});
	}

	/** A run on an input whose header row is in capitals: its row must print as it does with the header as given. */
	private headerCaseCheck(sim: NonNullable<ReturnType<HarnessLoop["simulation"]>>, run: string): CompletionCheck | undefined {
		const file = sim.inputs.find((f) => /\.csv$/i.test(f));
		const data = file ? sim.rowsOf(file) : undefined;
		const good = data?.rows.find((r) => renderRow(sim.fmt, r.values) !== undefined)?.values;
		if (!data || !good) return undefined;
		const lines = [data.header.join(",").toUpperCase(), data.header.map((h) => good[h.toLowerCase()] ?? "").join(",")];
		if (lines[0] === data.header.join(",") || lines.some((l) => /["'\\%]/.test(l) || l.split(",").length !== data.header.length)) return undefined;
		const printed = renderRow(sim.fmt, good)!;
		const { command } = runWithInput(this.deps.workspaceRoot!, run, "header-in-capitals.csv", lines);
		return { kind: "run", command, expect: [printed], exit: "zero", lines: [printed], rows: [printed] };
	}

	/** The one requirement a check shows. A run with no arguments shows the one about running without any: it has no flag
	 *  and no quoted text to tell by. */
	private judgedBy(check: CompletionCheck, covered: Parameters<typeof checkRequirement>[1]): string | undefined {
		const root = this.deps.workspaceRoot;
		const main = check.kind === "run" && covered.length > 1 && root ? programName(root, workspaceFiles(root)) : undefined;
		const none = main && check.kind === "run" && runsWithoutArgs(check.command, main) ? covered.find((r) => r.id !== "done" && /\bno arguments?\b/i.test(r.text)) : undefined;
		const args = main && check.kind === "run" ? programArgs(check.command, main) ?? [] : [];
		return none?.id ?? covered.find((r) => args.some((a) => refusedExtension(r.text, a)))?.id ?? checkRequirement(check, covered)
			// Neither a flag nor quoted text: a run on a CSV file shows the requirement about reading CSV by its header.
			?? (args.some((a) => /\.csv$/i.test(a)) ? covered.find((r) => r.id !== "done" && /\bcsv\b/i.test(r.text) && /\bheader (?:row|name)/i.test(r.text))?.id : undefined);
	}

	/** Each run check judges one requirement: the plan's own checks get the one they show. */
	private tagChecks(requirements: ReadonlyArray<{ id: string; text: string }>, tasks: Task[]): Task[] {
		return tasks.map((t) => {
			const covered = requirements.filter((r) => t.covers?.includes(r.id)).map((r) => ({ id: r.id, text: r.text, checks: (r as { checks?: readonly string[] }).checks ?? [] }));
			if (!t.checks?.some((c) => c.kind === "run" && !c.for) || covered.length < 2) return t;
			const checks = t.checks.map((c) => (c.kind === "run" && !c.for ? (((id) => (id ? { ...c, for: id } : c))(this.judgedBy(c, covered))) : c));
			// Never leave a covered requirement with no check that judges it, here or on another task that covers it. Then one
			// check stays shared, and the others keep their tags: all of them once lost theirs for the sake of one
			// requirement, and r4, r5 and r6 failed together (nemotron adv-rules-minimal-r36-a).
			const judged = (id: string) => checks.some((c) => c.kind !== "run" || !c.for || c.for === id) || hasOwnCheck(tasks.filter((x) => x.covers?.includes(id)), id);
			if (covered.every((r) => r.id === "done" || !isBehaviorRequirement(r) || judged(r.id))) return { ...t, checks };
			const plans = t.checks.flatMap((c, i) => (c.kind === "run" && !c.for ? [i] : []));
			const tagOf = (i: number) => (checks[i] as { for?: string }).for;
			const shared = plans.find((i) => checks.some((c, k) => k !== i && c.kind === "run" && c.for === tagOf(i))) ?? plans[0]!;
			return { ...t, checks: checks.map((c, i) => (i === shared ? t.checks![i]! : c)) };
		});
	}

	/** What the harness needs to work out a run's output: the request's rules, the existing row format, the input
	 *  rows by file (csv, or the first sheet of an xlsx), the default input and the main class. */
	private simulation(requirements: ReadonlyArray<{ id: string; text: string; protects?: ReadonlyArray<{ name: string; path: string }> }>): { rules: ProgramRules; fmt: RowFormat; rowsOf: (file: string) => DataRows | undefined; defaultInput?: string; main: string; inputs: string[] } | undefined {
		const root = this.deps.workspaceRoot;
		if (!root) return undefined;
		const files = workspaceFiles(root);
		const main = programName(root, files);
		const request = requirements.map((r) => r.text).join("\n");
		const data = csvRows(root, requestDataFiles(files, request));
		const protectedPaths = [...new Set(requirements.flatMap((r) => (r.protects ?? []).map((p) => p.path)))];
		const fmt = data.length ? projectRowFormat(root, rowFormatSources(files, protectedPaths), data[0]!.header) : undefined;
		if (!main || !fmt) return undefined;
		const fallback = defaultInput(root, files);
		const cache = new Map<string, DataRows | undefined>();
		const rowsOf = (file: string) => {
			if (!cache.has(file)) cache.set(file, data.find((d) => d.file === file) ?? (/\.xlsx$/i.test(file) ? xlsxRows(root, file) : csvRows(root, [file])[0]));
			return cache.get(file);
		};
		const example = exampleRun(root, files, requirements);
		return { rules: programRules(requirements.map((r) => r.text)), fmt, rowsOf, ...(fallback?.exists ? { defaultInput: fallback.path } : {}), main, inputs: example?.inputs ?? data.map((d) => d.file) };
	}

	/** The exact lines a harness-computed run check holds the output to, and the input rows' printed starts: `stdout`
	 *  without the summary line (the summary's own check judges it), so a row printed as `0 B`, a header before every
	 *  row and `524288.0` for plain bytes fail the check (nemotron adv-v10-plan-r24's program did all three, and
	 *  substring expects passed them). Undefined when the rows' format is undetermined. */
	private exactLines(sim: NonNullable<ReturnType<HarnessLoop["simulation"]>>, args: readonly string[], stdout: readonly string[]): { lines: string[]; rows: string[]; stdout?: string[] } | undefined {
		const rows = rowPrefixes(sim.rules, sim.fmt, sim.rowsOf, args, sim.defaultInput);
		const head = sim.rules.summary?.split("<")[0]?.trim();
		// The whole computed output, not only the lines a check expects: a check about the summary line once held the
		// output to that one line, so every right row read as one "it should not print" (nemotron adv-v10-plan-r29: r6
		// NOT MET from T7 on, on a program that printed the 7 rows and the right summary).
		const whole = expectedRun(sim.rules, sim.fmt, sim.rowsOf, args, sim.defaultInput)?.stdout ?? stdout;
		const lines = whole.filter((l) => !head || whole.length === 1 || !l.startsWith(head));
		// `--format=csv` must not print the summary: the request says "default format only". A no-argument run is held to
		// neither: the request says only that it reads the default input "as today" (nemotron adv-v10-plan-r31 T26: the
		// summary read as "a row it should not" print there, and the model deleted the summary code for every run).
		const noSummary = !!head && args.includes("--format=csv");
		return rows && lines.length ? { lines, rows: noSummary ? [...rows, head!] : rows, ...(sim.rules.namesStderr ? { stdout: [...stdout] } : {}) } : undefined;
	}

	/** A task's run checks with expectations from the real rows: when the rules determine a check's output, its data
	 *  expectations the output does not hold are dropped and the rows it must print are added. Message words
	 *  ("duplicate", "error") are the model's wording and stay. */
	private simulatedExpects(t: Task, sim: NonNullable<ReturnType<HarnessLoop["simulation"]>>, repairs: string[], request: string): Task {
		if (!t.checks?.some((c) => c.kind === "run")) return t;
		const allRows = sim.inputs.flatMap((f) => sim.rowsOf(f)?.rows.map((r) => r.values) ?? []);
		const header = sim.rowsOf(sim.inputs[0] ?? "")?.header ?? [];
		const changed: string[] = [];
		const checks = t.checks.map((c): CompletionCheck => {
			if (c.kind !== "run") return c;
			const args = programArgs(c.command, sim.main);
			const run = args ? expectedRun(sim.rules, sim.fmt, sim.rowsOf, args, sim.defaultInput) : undefined;
			if (!run) return c;
			const output = [...run.stdout, ...run.reported].join("\n");
			// Also wording neither the computed run prints nor the request states: the plan's own addition, which could
			// only hold the requirement open (nemotron adv-v10-plan-r28: the T1 plan expected "Hello World!" from the
			// no-argument run, the request never asks for it, the rewritten main no longer printed it, and r1 read
			// not met on it at T16, T25, T26 and T29).
			const dropped = unprintedExpects(c.expect, output, request, c.command, (e) => statesData(e, allRows, header));
			// The name of another input: this run is not given it, so nothing it prints can hold that name (solar adv-focus-r6:
			// `repos.csv` was to print "repos_dupes.csv", and Next asked for it in five turns on a program that was right).
			dropped.push(...c.expect.filter((e) => !dropped.includes(e) && !output.includes(e) && sim.inputs.some((f) => f.split("/").pop() === e.trim()) && !args!.some((a) => a.includes(e.trim()))));
			const kept = c.expect.filter((e) => !dropped.includes(e));
			// Only the rows it prints: a skipped row's report belongs to that requirement's own check, so each check
			// fails for its own requirement only.
			const added = run.stdout.filter((x) => !kept.some((k) => k.includes(x)));
			const exact = this.exactLines(sim, args!, run.stdout);
			if (!dropped.length && !added.length) return exact ? { ...c, ...exact } : c;
			changed.push(`\`${shortCommand(c.command)}\`${dropped.length ? ` expected ${dropped.map((d) => `"${d}"`).join(", ")}, which that run does not print and the request does not ask for` : ""}; it must print ${run.stdout.map((l) => `"${l}"`).join(", ")}`);
			return { ...c, expect: [...kept, ...added], ...(exact ?? {}) };
		});
		if (changed.length) repairs.push(`${t.id}'s checks now expect what the input rows give (worked out from the rows and the request's rules): ${changed.join("; ")}.`);
		return { ...t, checks };
	}

	/** A run check of the harness's own for each behavior requirement that has none, when the rules determine one:
	 *  sorting (`--sort=size --top=1` and `--sort=name --top=1`, one row each, so the check sees the order),
	 *  `--format=csv` (the header and plain-byte rows), the summary line, and the malformed row. Each expects only
	 *  what its requirement is about. (r13: r3–r6 had no check, so they could never close.) */
	private requirementRunChecks(requirements: Parameters<HarnessLoop["simulation"]>[0], tasks: Task[], repairs: string[], sim: ReturnType<HarnessLoop["simulation"]>): Task[] {
		const run = sim ? runProgramCommand(this.deps.workspaceRoot!, workspaceFiles(this.deps.workspaceRoot!)) : undefined;
		if (!sim || !run) return tasks;
		const inputs = sim.inputs;
		const quote = (s: string) => (/^[\w./=-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
		const check = (args: string[], pick: (r: ExpectedRun) => string[]): CompletionCheck | undefined => {
			const r = expectedRun(sim.rules, sim.fmt, sim.rowsOf, args, sim.defaultInput);
			const expect = r ? pick(r).filter(Boolean) : [];
			const exact = r ? this.exactLines(sim, args, expect) : undefined;
			return r && expect.length ? { kind: "run", command: `${run} ${args.map(quote).join(" ")}`, expect, exit: r.printed ? "zero" : "nonzero", ...(exact ?? {}) } : undefined;
		};
		const rowsOnly = (r: ExpectedRun) => r.stdout.filter((l) => !sim.rules.summary || !l.startsWith(sim.rules.summary.split("<")[0]!));
		let out = tasks;
		for (const req of requirements) {
			if (req.id === "done" || !isBehaviorRequirement({ id: req.id, checks: (req as { checks?: readonly string[] }).checks ?? [] })) continue;
			const covering = out.filter((t) => t.status !== "stale" && t.covers?.includes(req.id));
			if (!covering.length) continue;
			// Per feature, not per requirement: one check on --sort=size left --sort=name unchecked (r14), so each flag
			// the requirement names, and each count it says is reported, needs a check of its own.
			// A check made for another requirement does not judge this one, whatever its output also holds: the summary line
			// was only on the sort's check, so nothing judged the summary's own requirement.
			const runs = covering.flatMap((t) => (t.checks ?? []).filter((c): c is Extract<CompletionCheck, { kind: "run" }> => {
				if (c.kind !== "run") return false;
				// The plan's own checks get their tag after this step, so the one they would get counts here: a --sort check that
				// expects the whole output holds the summary line too, and left the summary with no check (adv-rules-minimal-r36-a).
				const judges = c.for ?? this.judgedBy(c, requirements.filter((x) => t.covers?.includes(x.id)).map((x) => ({ id: x.id, text: x.text, checks: (x as { checks?: readonly string[] }).checks ?? [] })));
				return !judges || judges === req.id;
			}));
			const uses = (flag: string) => runs.some((c) => c.command.includes(flag));
			const made: Array<CompletionCheck | undefined> = [];
			if (/--sort=size/.test(req.text) && sim.rules.sortSize && sim.rules.top && !uses("--sort=size")) made.push(check([...inputs, "--sort=size", "--top=1"], rowsOnly));
			if (/--sort=name/.test(req.text) && sim.rules.sortName && sim.rules.top && !uses("--sort=name")) made.push(check([...inputs, "--sort=name", "--top=1"], rowsOnly));
			// On its own the limit keeps the rows in the order they came in: a run with a sort says nothing about that (nemotron
			// adv-focus-r40 T72: `--top` was made to sort by size for a wrong test, and the requirement stayed met).
			if (/--top=/.test(req.text) && sim.rules.top && !runs.some((c) => c.command.includes("--top=") && !c.command.includes("--sort="))) {
				const rowsOf = (args: string[]) => { const r = expectedRun(sim.rules, sim.fmt, sim.rowsOf, [...inputs, ...args], sim.defaultInput); return r && rowsOnly(r).join("\n"); };
				const sorts = [...(sim.rules.sortSize ? ["--sort=size"] : []), ...(sim.rules.sortName ? ["--sort=name"] : [])];
				const full = rowsOf([])?.split("\n").length ?? 0;
				// The first number of rows that shows the difference from every order the program can make.
				const n = [2, 1, 3, 4].find((k) => k < full && sorts.every((o) => rowsOf([`--top=${k}`]) !== rowsOf([o, `--top=${k}`])));
				made.push(check([...inputs, `--top=${n ?? 1}`], rowsOnly));
			}
			if (/--format=csv/.test(req.text) && sim.rules.csvHeader && !uses("--format=csv")) made.push(check([...inputs, "--format=csv"], (r) => r.stdout));
			const summaryHead = sim.rules.summary?.split("<")[0]!.trim();
			if (summaryHead && req.text.includes(summaryHead)) {
				const summaries = runs.filter((c) => c.expect.some((e) => e.toLowerCase().startsWith(summaryHead.toLowerCase()) && /\d/.test(e)));
				if (!summaries.some((c) => !c.command.includes("--top="))) made.push(check([...inputs], (r) => r.stdout.slice(-1)));
				// An unbounded run cannot distinguish counting available rows from counting printed rows.
				// Reuse the sort probe's arguments when possible, keeping summary evidence on its own task.
				if (sim.rules.top && /\bprinted\b/i.test(req.text) && !summaries.some((c) => /--top=1(?:\s|$)/.test(c.command))) {
					const full = expectedRun(sim.rules, sim.fmt, sim.rowsOf, inputs, sim.defaultInput);
					if (full && rowsOnly(full).length > 1) {
						const args = [...inputs, ...(sim.rules.sortSize ? ["--sort=size"] : []), "--top=1"];
						made.push(check(args, (r) => r.stdout.slice(-1).filter((line) => line.startsWith(summaryHead))));
					}
				}
			}
			// A requirement about reading CSV by its header: the request's CSV input, with the rows it must print. The example
			// runs it too, but for "done means"; r3 of the CSV request had no check of its own (ab2-full, ab2-minimal).
			if (/\bcsv\b/i.test(req.text) && /\bheader (?:row|name)/i.test(req.text) && !runs.some((c) => /\.csv\b/i.test(programArgs(c.command, sim.main)?.join(" ") ?? ""))) made.push(check([...inputs], rowsOnly));
			// A requirement that says how a .csv path is read, and no run of it on one (nemotron adv-focus-r9's plan in stages:
			// the first task closed on the .xlsx input with `.csv` still refused).
			if (/(?<![\w-])\.csv\b/i.test(req.text) && !made.length && !runs.some((c) => /\.csv\b/i.test(programArgs(c.command, sim.main)?.join(" ") ?? ""))) {
				const whole = inputs.find((f) => /\.csv$/i.test(f) && !(expectedRun(sim.rules, sim.fmt, sim.rowsOf, [f], sim.defaultInput)?.reported.length));
				if (whole) made.push(check([whole], rowsOnly));
			}
			// Header names in another case: no input the project has holds that either (csv-focus-r1 finished with every
			// requirement "met" and the header matched exactly).
			if (/\bcsv\b/i.test(req.text) && /\bheader\b/i.test(req.text) && /case-insensitive/i.test(req.text)) {
				const upper = this.headerCaseCheck(sim, run);
				if (upper && !runs.some((c) => c.command === (upper as { command: string }).command)) made.push(upper);
			}
			// Rows with a blank cell: no input the project has holds one, so the check writes its own (a good row, then the
			// same row with each text column blank in turn) under the build folder and runs that. 60 recorded runs had nothing
			// to show this requirement by.
			if (skipsBlankRows(req.text) && !asksForTests(req.text)) {
				const blank = this.blankRowsCheck(sim, run);
				if (blank) made.push(blank);
			}
			// Not for a requirement that asks for tests of the skipping: tests show that one.
			if (!asksForTests(req.text)) for (const c of this.unreadableRowChecks(sim, run, req.text)) if (!runs.some((r) => r.command === c.command)) made.push(c);
			// Count and label belong together, but the request leaves their order open.
			if (sim.rules.dedupe && sim.rules.reportDropped && /appears again is dropped/i.test(req.text)) {
				const r = expectedRun(sim.rules, sim.fmt, sim.rowsOf, inputs, sim.defaultInput);
				const want = r && r.dropped > 0 ? `${r.dropped} duplicate` : undefined;
				if (want && !runs.some((c) => c.expect.some((e) => e.toLowerCase().includes(want)))) made.push({ kind: "run", command: `${run} ${inputs.map(quote).join(" ")}`, expect: ["duplicate"], message: { has: ["duplicate"], number: r!.dropped, count: true, ...(/\bstderr\b/i.test(req.text) ? { stderr: true } : {}) }, exit: r!.printed ? "zero" : "nonzero" });
			}
			// An .xlsx input passed by path goes through the existing reader: the default input is one, so the check runs
			// it explicitly (r24: no check passed an .xlsx, and its path printed 0 rows).
			if (/\.xlsx\b/i.test(req.text) && sim.defaultInput && /\.xlsx$/i.test(sim.defaultInput) && !runs.some((c) => /\.xlsx\b/i.test(programArgs(c.command, sim.main)?.join(" ") ?? ""))) made.push(check([sim.defaultInput], rowsOnly));
			// "Any other extension is a clear error with non-zero exit": a path with an extension the request does not
			// name, expected to fail and to name the path (r25: the eval runs one, the plan never did).
			if (refusedExtension(req.text, "a.kronyx")) {
				const known = new Set([...req.text.matchAll(/\.([a-z0-9]{2,5})\b/gi)].map((m) => m[1]!.toLowerCase()));
				const odd = (arg: string) => !!refusedExtension(req.text, arg);
				if (!runs.some((c) => (programArgs(c.command, sim.main) ?? []).some(odd))) {
					const bad = known.has("txt") ? "input.dat" : "input.txt";
					// The request asks for "a clear error", not for a wording (r31, r32 and the csv-input run each had a right
					// message failed for one word it did not hold).
					made.push({ kind: "run", command: `${run} ${bad}`, expect: refusalWords(req.text, bad.slice(bad.lastIndexOf(".") + 1)), any: true, exit: "nonzero" });
				}
			}
			const checks = made.filter((c): c is CompletionCheck => !!c).map((c) => (c.kind === "run" ? { ...c, for: req.id } : c));
			if (!checks.length) continue;
			const target = covering[0]!;
			out = out.map((t) => (t === target ? { ...t, checks: [...(t.checks ?? []), ...checks] } : t));
			repairs.push(`${req.id} had no check for ${checks.length === 1 ? "one of its features" : "some of its features"}, so the harness gave ${target.id} ${checks.map((c) => `\`${shortCommand((c as { command: string }).command)}\` expecting ${c.kind === "run" && c.message?.count ? describeMessage(c.message) : (c as { any?: boolean }).any ? "a clear error in any wording" : (c as { expect: string[] }).expect.map((e) => `"${e}"`).join(", ")}`).join("; ")} (worked out from the input rows).`);
		}
		const root = this.deps.workspaceRoot!;
		const files = workspaceFiles(root);
		const data = csvRows(root, requestDataFiles(files, requirements.map((r) => r.text).join("\n")));
		return this.badRowCheck(requirements, out, root, files, sim.fmt, data, repairs, sim);
	}

	/** A run check with no arguments reads the program's default input, not the request's data files. When its
	 *  expected rows come from one data file the default input is not, the check is meant for that file: the harness
	 *  passes it. A check whose rows trace to no single file, while the default input is missing, cannot pass and is
	 *  removed (nemotron adv-v10-plan-r12: no arguments, expecting repos.csv's delta row; the default
	 *  tech_debt.xlsx is not in the workspace). */
	private noArgumentChecks(tasks: Task[], root: string, files: readonly string[], data: ReturnType<typeof csvRows>, repairs: string[]): Task[] {
		const main = programName(root, files);
		const fallback = main ? defaultInput(root, files) : undefined;
		if (!main || !fallback) return tasks;
		// The default input's own rows: a csv among the data, or an .xlsx the harness reads itself.
		const defaultRows = data.find((d) => d.file === fallback.path) ?? (fallback.exists ? (/\.csv$/i.test(fallback.path) ? csvRows(root, [fallback.path])[0] : /\.xlsx$/i.test(fallback.path) ? xlsxRows(root, fallback.path) : undefined) : undefined);
		const inRows = (d: { rows: Array<{ values: Record<string, string> }> }, expect: string) => d.rows.some((r) => Object.values(r.values).filter((v) => v.length >= 3 && expect.includes(v)).length >= 2);
		const rowFile = (expect: string): string | undefined => {
			const from = data.filter((d) => d.file !== fallback.path && inRows(d, expect)).map((d) => d.file);
			return from.length === 1 ? from[0] : undefined;
		};
		return tasks.map((t) => {
			if (!t.checks?.some((c) => c.kind === "run" && runsWithoutArgs(c.command, main))) return t;
			const checks: CompletionCheck[] = [];
			for (const c of t.checks) {
				if (c.kind !== "run" || !runsWithoutArgs(c.command, main)) {
					checks.push(c);
					continue;
				}
				const where = `a run with no arguments reads \`${fallback.path}\` (${path.basename(fallback.file)} line ${fallback.line})${fallback.exists ? "" : ", which is not in the workspace"}`;
				const rowExpects = c.expect.filter((e) => data.some((d) => inRows(d, e)) || (!!defaultRows && inRows(defaultRows, e)));
				// The rows it expects are in the default input (or the harness cannot read that input): the check stands.
				if (fallback.exists && (!defaultRows || rowExpects.every((e) => inRows(defaultRows, e)))) {
					checks.push(c);
					continue;
				}
				const sources = [...new Set(rowExpects.map(rowFile).filter((f): f is string => !!f))];
				if (sources.length === 1) {
					const at = c.command.lastIndexOf(main) + main.length;
					const command = `${c.command.slice(0, at)} ${sources[0]}${c.command.slice(at)}`;
					checks.push({ ...c, command });
					repairs.push(`${t.id}'s check ran the program with no arguments and expected rows of ${sources[0]}, but ${where}${defaultRows ? ", whose rows are different" : ""}. The harness made it run \`${shortCommand(command)}\`.`);
				} else if (!fallback.exists) {
					repairs.push(`${t.id}'s check \`${shortCommand(c.command)}\` passes no input, and ${where}, so it can print none of ${c.expect.map((e) => `"${e}"`).join(", ")}. The harness removed it; give the check the input file whose rows it expects.`);
				} else checks.push(c);
			}
			return { ...t, checks };
		});
	}

	/** The requirement about rows whose value cannot be parsed gets a run check on the file with such a row, expecting
	 *  the bad value and the file's name in the output, when no check of its tasks expects the bad value (nemotron
	 *  adv-v10-plan-r8: no check covered r3's message, and the code reported the bad row at "line 0"). */
	private badRowCheck(requirements: ReadonlyArray<{ id: string; text: string }>, tasks: Task[], root: string, files: readonly string[], fmt: ReturnType<typeof projectRowFormat>, data: ReturnType<typeof csvRows>, repairs: string[], sim?: ReturnType<HarnessLoop["simulation"]>): Task[] {
		const req = requirements.find((r) => r.id !== "done" && /cannot be parsed|can't be parsed|unparse|malformed|bad (?:row|value)|invalid/i.test(r.text));
		const sizeCol = fmt?.args.find((a) => a.size)?.column;
		const run = runProgramCommand(root, files);
		if (!req || !sizeCol || !run) return tasks;
		const bad = data.flatMap((d) => d.rows.filter((r) => r.values[sizeCol] && parseSize(r.values[sizeCol]!, fmt!.size?.base) === undefined).map((r) => ({ file: d.file, line: r.line, value: r.values[sizeCol]! })))[0];
		if (!bad) return tasks;
		const covering = tasks.filter((t) => t.covers?.includes(req.id) && t.status !== "stale");
		if (!covering.length) return tasks;
		// The message names the line ("naming the file, the line number and the bad value"), and the run continues: the
		// file's good rows still print. r15's check expected only the value and file name, so a program that reported
		// line 2 and also skipped the valid 512KB row was judged met.
		const rows = sim ? (expectedRun(sim.rules, sim.fmt, sim.rowsOf, [bad.file], sim.defaultInput)?.stdout ?? []).filter((l) => !sim.rules.summary || !l.startsWith(sim.rules.summary.split("<")[0]!)) : [];
		// The message: one line naming the value, the file and the line number, in the program's own wording (r31: the
		// literal "line 3" failed `repos_dupes.csv:3:not-a-size` for 14 turns).
		const message = { has: [bad.value, path.basename(bad.file)], number: bad.line, ...(/\bstderr\b/i.test(req.text) ? { stderr: true } : {}) };
		const said = `one line naming the file, the bad value \`${bad.value}\` and its line number ${bad.line}, in any wording`;
		const literalLine = (e: string) => new RegExp(`^line\\s*${bad.line}$`, "i").test(e.trim());
		// Only a check that runs this file alone: one that runs every input also fails on the sort, the summary and the rows
		// of other files (nemotron adv-pkg-r42).
		const others = data.map((d) => path.basename(d.file)).filter((f) => f !== path.basename(bad.file));
		const shared = covering.flatMap((t) => t.covers ?? []).filter((c) => c !== "done").length > 1;
		const readsOnly = (command: string) => !shared || !others.some((f) => command.includes(f));
		const existing = covering.flatMap((t) => (t.checks ?? []).filter((c): c is Extract<CompletionCheck, { kind: "run" }> => c.kind === "run" && c.expect.includes(bad.value) && readsOnly(c.command)).map((c) => ({ t, c })))[0];
		if (existing) {
			const missing = rows.filter((w) => !existing.c.expect.some((e) => e.toLowerCase() === w.toLowerCase()));
			if (!missing.length && existing.c.message) return tasks;
			repairs.push(`${req.id}'s check \`${shortCommand(existing.c.command)}\` now expects ${said}${missing.length ? `, and also ${missing.map((m) => `"${m}"`).join(", ")}` : ""}: the bad row is line ${bad.line} of ${bad.file}, and the file's other rows still print.`);
			return tasks.map((t) => (t === existing.t ? { ...t, checks: (t.checks ?? []).map((c) => (c === existing.c ? { ...existing.c, expect: [...existing.c.expect.filter((e) => !literalLine(e)), ...missing], message, for: req.id } : c)) } : t));
		}
		const target = covering[0]!;
		const want = [bad.value, path.basename(bad.file), ...rows];
		const check: CompletionCheck = { kind: "run", command: `${run} ${bad.file}`, expect: want, message, for: req.id };
		repairs.push(`No check showed ${req.id}'s message, so the harness added one to ${target.id}: it runs \`${shortCommand(check.command)}\` and expects ${said}, and ${rows.length ? "the file's other rows" : "nothing else"}. That row is line ${bad.line} of ${bad.file}.`);
		return tasks.map((t) => (t === target ? { ...t, checks: [...(t.checks ?? []), check] } : t));
	}

	/** The main class's source file, workspace-relative, when the project declares or has one. */
	private mainClassFile(): string | undefined {
		const root = this.deps.workspaceRoot;
		if (!root) return undefined;
		return entryFile(root, workspaceFiles(root));
	}

	private projectFiles(): string[] {
		return this.deps.workspaceRoot ? workspaceFiles(this.deps.workspaceRoot) : [];
	}

	/** The file the request's tests are about: the main class when the plan works on it (nemotron adv-focus-r8: the plan named
	 *  the reader first, and the program's tests were sent to the reader's), else the first file the plan writes. Recorded: the
	 *  plan changed Durations.java only, and its tests were sent to a MainTest.java nobody has (tiers-r6 gradle-durations). */
	private testedFile(tasks: ReadonlyArray<{ title: string; steps: ReadonlyArray<{ text: string; signal?: { tool: string; path?: string } }> }>): string | undefined {
		const main = this.mainClassFile();
		const kept = new Set(this.protectedFiles().map((f) => f.path));
		const words = tasks.flatMap((t) => [t.title, ...t.steps.map((s) => s.text)]).join(" ").split(/[\s`"'(),;]+/).map((w) => w.replace(/[.:]+$/, ""));
		const paths = [...tasks.flatMap((t) => t.steps.map((s) => s.signal?.path ?? "")), ...words].filter((p) => !!languageOf(p)?.tests && !isTestPath(p));
		if (!paths.length || (main && (paths.some((p) => p.split("/").pop() === main.split("/").pop()) || words.includes(sourceName(main)!)))) return main;
		const files = this.projectFiles();
		const real = paths.flatMap((p) => files.filter((f) => f === p || f.endsWith(`/${p}`)).slice(0, 1));
		return real.find((p) => !kept.has(p)) ?? main;
	}

	/** A task whose run check runs the main program waits for the task that writes it: run alone it cannot pass
	 *  (nemotron adv-v10-plan-r8: t1 wrote CsvReader, but its checks ran ThreadEstimator, which t2 wrote). */
	private mainProgramOrder(tasks: Task[], root: string, files: readonly string[], repairs: string[]): Task[] {
		const main = programName(root, files);
		if (!main) return tasks;
		const file = entryFile(root, files);
		if (!file) return tasks;
		const base = path.basename(file);
		// A step naming the class writes it ("Rewrite ThreadEstimator.main …"); ThreadEstimatorTest is another class.
		const cls = sourceName(file)!;
		const writes = (t: Task) => (t.steps ?? []).some((st) => (st.signal?.path && path.basename(st.signal.path) === base) || (!st.signal?.path && new RegExp(`\\b${cls}\\b`).test(st.text)));
		const writers = tasks.filter((t) => t.status !== "stale" && writes(t));
		if (!writers.length) return tasks;
		const byId = new Map(tasks.map((t) => [t.id, t] as const));
		const reaches = (from: string, to: string, seen = new Set<string>()): boolean => {
			if (from === to) return true;
			if (seen.has(from)) return false;
			seen.add(from);
			return (byId.get(from)?.dependsOn ?? []).some((d) => reaches(d, to, seen));
		};
		return tasks.map((t) => {
			if (t.status === "stale" || writes(t) || !(t.checks ?? []).some((c) => c.kind === "run" && c.command.includes(main))) return t;
			const add = writers.filter((w) => !(t.dependsOn ?? []).includes(w.id) && !reaches(w.id, t.id)).map((w) => w.id);
			if (!add.length) return t;
			repairs.push(`${t.id}'s run checks run ${main.split(".").pop()}, which ${add.join(", ")} write${add.length === 1 ? "s" : ""}: ${t.id} now depends on ${add.join(", ")}, so its checks run once the program exists.`);
			return { ...t, dependsOn: [...(t.dependsOn ?? []), ...add] };
		});
	}

	/** The command the run's baseline check ran and saw pass before any change (run.facts), if it passed. */
	private baselinePassedCommand(): string | undefined {
		const facts = [...this.state.messages].reverse().find((m) => m.kind === "user" && m.text.startsWith("Project facts"));
		return facts?.kind === "user" ? /Baseline check, before any change: `([^`]+)` passes/.exec(facts.text)?.[1] : undefined;
	}

	/** Requirements that use a must-stay-unchanged class which returns no data (it only prints), where no step of the
	 *  plan says how the code gets that data. One sentence each, for the plan note (nemotron adv-v10-plan-r5: the
	 *  plan said ".xlsx uses ExcelReader unchanged" and the model discovered while writing that nothing returns rows). */
	private unchangedDataUnplanned(requirements: ReadonlyArray<{ id: string; protects?: ReadonlyArray<{ name: string; path: string }> }>, tasks: readonly Task[]): string[] {
		const root = this.deps.workspaceRoot;
		if (!root) return [];
		const stepText = tasks.flatMap((t) => [t.title, ...t.steps.map((st) => st.text)]).join("\n");
		const out: string[] = [];
		for (const r of requirements) {
			for (const p of r.protects ?? []) {
				const api = protectedApiFacts(root, [p.path]);
				if (!api?.includes("None of these returns data")) continue;
				const how = "(?:captur\\w*|stdout|System\\.out|pars\\w*)";
				const mentioned = new RegExp(`\\b${p.name}\\b[^\\n]*\\b${how}|\\b${how}[^\\n]*\\b${p.name}\\b`, "i").test(stepText);
				if (mentioned) continue;
				out.push(`${r.id} uses ${p.name}, which must stay unchanged and returns no data (it prints its rows): add a step that says how the code gets them: capture System.out around ${p.name}'s call and parse each printed line (the project facts show the code).`);
			}
		}
		return out;
	}

	/** The requirement a checks example should cover: the one about rows that cannot be parsed, else the first behavior one. */
	private exampleCoverId(): string | undefined {
		const items = this.requirementsOfRun()?.items.filter((r) => r.id !== "done") ?? [];
		return (items.find((r) => /cannot be parsed|malformed|invalid|bad /i.test(r.text)) ?? items.find((r) => !r.checks.length) ?? items[0])?.id;
	}

	/** The checks example: this run's facts carry one with real project values; otherwise a generic task. */
	private async checkExampleText(): Promise<string> {
		const since = this.runStartSeqOfRun();
		const facts = (await this.deps.log.read()).filter((e) => e.seq > since && e.type === "run.facts").at(-1);
		if (facts?.type === "run.facts" && facts.checkExample) return `One task with this project's values:\n${facts.checkExample}`;
		const id = this.exampleCoverId() ?? "r1";
		return "One task as an example (put this project's command, files and expected text in place of these):\n" + JSON.stringify({ id: "t1", title: "Skip rows whose size cannot be parsed", covers: [id], checks: [{ kind: "run", command: "java -cp target/classes app.Main bad.csv", expect: ["bad.csv", "line 3"] }, { kind: "test", file: "src/test/java/app/MainTest.java", name: "MainTest#skipsMalformedRow" }], acceptance: { kind: "command", command: "mvn -q test" }, steps: [{ id: "s1", text: "Edit Main.java to do it" }] });
	}

	/** The requirements a task covers that its checks (and the other covering tasks') do not show met yet. */
	private coveredRequirementsNotMet(task: Task): Array<{ id: string; reason: string }> {
		if (!this.requirementChecksOn || !task.covers?.length) return [];
		const reqs = this.requirementsOfRun();
		if (!reqs) return [];
		const ctx = this.checkContext();
		const tasks = this.liveRunTasks();
		// With several tasks on one requirement, the last of them completes it: the others do not wait for it.
		const owners = this.taskFocusOn ? ownersOf(reqs.items, tasks) : undefined;
		return reqs.items
			.filter((r) => r.id !== "done" && task.covers!.includes(r.id) && (!owners || (owners.get(r.id) ?? task.id) === task.id))
			.map((r) => ({ id: r.id, v: judgeRequirement(r, tasks, ctx) }))
			.filter((x) => !isSettled(x.v.status))
			.map((x) => ({ id: x.id, reason: x.v.reason }));
	}

	/** Why `blocked` is refused for a task whose own checks fail on code the run can change: blocked is for a cause
	 *  outside the workspace (a missing file or dependency, a permission, access, the user's decision), and a failing
	 *  check is work, so the reply is that check (nemotron adv-v10-plan-r25 T14–T15 marked t1 blocked over its own
	 *  bugs: "XLSX parsing stub doesn't process rows"). undefined = blocked is allowed. */
	private unfinishedNotBlocked(task: Task, reason: string | undefined): string | undefined {
		if (!this.requirementChecksOn || !task.covers?.length) return undefined;
		// "Missing" is outside only for a file the plan does not write: a file a step of the run creates is work.
		const named = [...(reason ?? "").matchAll(/[\w./-]+\.[a-z]{1,5}\b/gi)].map((m) => m[0].split("/").pop()!);
		const planWrites = this.liveRunTasks().some((t) => t.steps.some((st) => named.some((n) => st.text.includes(n) || (st.signal?.path ?? "").endsWith(n))));
		if (OUTSIDE_CAUSE.test(reason ?? "") && !planWrites) return undefined;
		const reqs = this.requirementsOfRun();
		if (!reqs) return undefined;
		const ctx = this.checkContext();
		const tasks = this.liveRunTasks();
		const judged = reqs.items
			.filter((r) => r.id !== "done" && task.covers!.includes(r.id))
			.map((r) => ({ r, v: judgeRequirement(r, tasks, ctx) }));
		// A failing check first; with none run yet, the first requirement not shown met is still work this run can do.
		const failing = judged.find((x) => x.v.status === "unmet") ?? judged.find((x) => !isSettled(x.v.status));
		if (!failing) return undefined;
		const why = failing.v.status === "unmet" ? `its check fails on code this run can change. ${failing.r.id} is not met` : `${failing.r.id} is not shown met yet, and nothing outside the workspace stops it`;
		return `Task ${task.id} is not blocked: ${why} — ${failing.v.reason.split("; ")[0]!.replace(/`([^`]{60,})`/g, (_m, c: string) => `\`${shortCommand(c)}\``)}. Fix that next. Blocked is for a cause outside the workspace (a missing file or dependency, a permission, access, or a decision only the user can make): if that is the case, say what it is in the reason, or ask with ask_user.`;
	}

	/** Live tasks of this run's active plan (not stale, not divergence). */
	private liveRunTasks(): Task[] {
		return tasksOfRun(this.state.ledger, this.deps.runId).map((id) => this.state.ledger.tasks[id]).filter((t): t is Task => !!t && t.status !== "stale" && t.origin !== "divergence");
	}

	/** Judges every requirement from evidence and logs the ones whose status changed: a protected file whose
	 *  hash moved is unmet (restoring it makes it pass again); named checks are met only by proven passes
	 *  after the run's latest source edit. With requirementChecks on, every requirement is judged by the
	 *  checks of the tasks covering it (PLAN-026); otherwise requirements nothing can check stay open. */
	private async refreshRequirements(): Promise<void> {
		// The board is settled: its closed tasks no longer carry the checks that showed the requirements met.
		if (this.finishing) return;
		const reqs = this.requirementsOfRun();
		if (!reqs) return;
		const since = this.runStartSeqOfRun();
		const { runs, writes } = verificationTimeline(this.state, toolInputsByCallId(this.state));
		const myRuns = runs.filter((r) => r.seq > since);
		const lastEdit = Math.max(-1, ...writes.filter((w) => w.seq > since && changesRun(w.path)).map((w) => w.seq));
		const notes: Array<{ rule: string; text: string }> = [];
		const host = this.deps.independent;
		if (host && this.requirementChecksOn && lastEdit >= 0 && !this.pendingBuildFiles.size && !this.unbuiltSince(this.checkContext())) {
			for (const c of host.checks) {
				if (!reqs.items.some(r => r.id === c.requirement && r.id !== "done")) continue;
				const old = reqs.observations?.[c.id];
				if (currentObservation(old, c, lastEdit) && (old.status !== "open" || old.seq > this.runStartSeq)) continue;
				const observation = await observe(host, c, this.abort.signal);
				await this.emit({ type: "verification.observed", ...observation });
			}
		}
		const keyed = this.requirementChecksOn ? { ctx: this.checkContext(), tasks: this.liveRunTasks(), judged: new Map<string, CheckStatus>() } : undefined;
		// `done` waits on the others, so it is judged last.
		const order = [...reqs.items.filter((r) => r.id !== "done"), ...reqs.items.filter((r) => r.id === "done")];
		for (const r of order) {
			const broken = r.protects.filter((f) => {
				return this.protectedChanged(f);
			});
			let status: CheckStatus;
			let reason: string;
			if (broken.length) {
				status = "unmet";
				reason = `${broken.map((f) => f.path).join(", ")} changed, and this requirement says it stays unchanged`;
				for (const f of broken) {
					if (this.reqBrokenNoted.has(f.path)) continue;
					this.reqBrokenNoted.add(f.path);
					notes.push({ rule: "requirements.broken", text: `${f.path} was changed, but the request says: "${r.text.slice(0, 200)}". Keep that file's existing behavior, and put the new behavior in new code.` });
				}
			} else if (keyed) {
				const v = judgeRequirement(r, keyed.tasks, keyed.ctx, keyed.judged);
				status = v.status;
				reason = v.reason;
			} else if (r.checks.length) {
				const c = checksStatus(r.checks, myRuns, lastEdit);
				status = c.status;
				const list = (xs: readonly string[]) => xs.map((x) => `\`${x}\``).join(" and ");
				reason = c.status === "met" ? `${list(r.checks)} passed after the latest edit` : c.failing.length ? `${list(c.failing)} failed after the latest edit` : `${list(c.missing)} not passed since the latest edit`;
			} else {
				status = "open";
				reason = "not machine-checkable";
			}
			keyed?.judged.set(r.id, status);
			const prev = reqs.status[r.id];
			// Under requirementChecks the reason is what the model acts on (which check, why), so a changed
			// reason is news even when the status is not.
			const sameStatus = (prev?.status ?? "open") === status && (prev || status === "open");
			if (sameStatus && (!keyed || prev?.reason === reason)) continue;
			await this.emit({ type: "requirement.status", id: r.id, status, reason });
		}
		await this.noteAll(notes);
	}

	/** Runs every `run` completion check the latest source edit made stale (or that never ran), through the
	 *  verifier port (same approval gate as acceptance checks), and records each verdict as `check.result`. */
	/** Runs the plan's due run checks (not yet run since the latest source edit). `active` (after each build): the
	 *  active task's checks first, and the rest only once those pass, so a regression elsewhere is still caught when the
	 *  work moves on. `all` (before a stop is judged): every due check. adv-solar-v10-plan-r1 ran 13-17 checks of 9
	 *  tasks after every build, 393s over 15 turns, for results about tasks nobody was working on. */
	private async runRequirementRunChecks(scope: "active" | "all" | readonly Task[] = "active"): Promise<void> {
		if (!this.deps.verifier || this.successfulMutations === 0) return;
		// This batch's edits are built together when it ends, and that build runs the checks. Before it, a check that
		// does not compile judges the classes of the previous code (nemotron adv-focus-r18: r1 read NOT MET on code that
		// was right, for nine turns).
		if (this.pendingBuildFiles.size) return;
		let ctx = this.checkContext();
		const blocked = (command: string) => {
			const build = this.state.harnessBuilds?.at(-1);
			if (!build || build.ok || build.seq <= ctx.lastEditSeq || !unbuilt) return false;
			return buildErrors(build.output).some(e => languageOf(e.path)?.build?.blocksSetup?.(e.path, build.command, command));
		};
		type Due = { task: Task; index: number; check: Extract<CompletionCheck, { kind: "run" }> };
		const dueOf = (tasks: readonly Task[]): Due[] => {
			const out: Due[] = [];
			for (const task of tasks) {
				for (const [index, check] of (task.checks ?? []).entries()) {
					if (check.kind !== "run") continue;
					const prev = ctx.runResult(task.id, index);
					if (prev && prev.seq > ctx.lastEditSeq) continue;
					if (unbuilt && (!isVerificationCommand(check.command) || blocked(check.command))) continue;
					out.push({ task, index, check });
				}
			}
			return out;
		};
		let unbuilt = false;
		const live = this.liveRunTasks();
		// An edit no batch build covered (a shell write) is built now. After a failed build only the checks that compile
		// for themselves run: the others would judge the last code that did.
		if (this.unbuiltSince(ctx)) {
			if (dueOf(live).some((d) => !isVerificationCommand(d.check.command))) {
				await this.buildUnbuiltEdits(ctx.lastEditSeq);
				ctx = this.checkContext();
			}
			unbuilt = this.unbuiltSince(ctx);
		}
		if (Array.isArray(scope)) {
			const mine = dueOf(live.filter((t) => scope.some((x) => x.id === t.id)));
			if (mine.length) await this.runChecks(mine);
			return;
		}
		// Share raw observations only inside this pass. Each requirement still
		// judges its own assertions and receives its own durable verdict.
		const observations = new Map<string, { ok: boolean; output: string; exitCode?: number }>();
		const active = scope === "active" ? activeTask(this.state.ledger, this.deps.runId) : undefined;
		if (active && live.some((t) => t.id === active.id)) {
			// With them, what closed tasks showed: a change that breaks one is news now, not at the finish.
			const closed = this.taskFocusOn ? live.filter((t) => t.status === "done") : [];
			const mine = dueOf([active, ...closed]);
			if (mine.length) {
				if (!(await this.runChecks(mine, observations))) return;
				ctx = this.checkContext();
			}
			// The active task's run checks all pass on this code: the others run now, to catch what the change broke.
		}
		const rest = dueOf(live);
		if (rest.length) await this.runChecks(rest, observations);
	}

	/** Set when the host has a build hook but the build gave no verdict: checks then run as they are. */
	private buildUnavailable = false;

	/** Whether the latest source edit has no passing build after it, on a host that builds. */
	private unbuiltSince(ctx: CheckContext): boolean {
		if (!this.deps.postEditCheck || this.buildUnavailable || ctx.lastEditSeq < 0) return false;
		const { runs } = verificationTimeline(this.state, toolInputsByCallId(this.state));
		return !runs.some((r) => r.seq > ctx.lastEditSeq && r.ok && !r.masked);
	}

	/** Builds edits no build has seen yet. A build that already failed on them is not repeated. */
	private async buildUnbuiltEdits(lastEditSeq: number): Promise<void> {
		if ((this.state.harnessBuilds ?? []).some((b) => b.seq > lastEditSeq)) return;
		const built = this.state.harnessBuilds?.at(-1)?.seq ?? -1;
		const { writes } = verificationTimeline(this.state, toolInputsByCallId(this.state));
		for (const w of writes) if (w.seq > built && changesRun(w.path)) this.pendingBuildFiles.add(normWorkspacePath(w.path, this.deps.workspaceRoot));
		await this.buildBeforeBatchEnd();
	}

	/** Builds what is queued now; the batch's end still settles the task on those files. */
	private async buildBeforeBatchEnd(): Promise<void> {
		for (const p of this.pendingBuildFiles) this.builtEarly.add(p);
		await this.buildPending();
	}

	/** Runs checks and logs each result; returns whether every one passed. A setup segment several checks share
	 *  (`mvn -q compile dependency:build-classpath … && java …`) runs once per distinct setup, so a check without it
	 *  (`mvn -q test`) no longer makes every other check rebuild; identical commands run once; the request's example,
	 *  when the harness just ran it, answers its own command. */
	private async runChecks(due: ReadonlyArray<{ task: Task; index: number; check: Extract<CompletionCheck, { kind: "run" }> }>, results = new Map<string, { ok: boolean; output: string; exitCode?: number; stderr?: string }>()): Promise<boolean> {
		const ctx = this.checkContext();
		const norm = (c: string) => c.replace(/\s+2>&1\s*$/, "").trim();
		const verify = async (command: string) => {
			// The host returns both streams; a trailing `2>&1` would only hide which line came on which.
			const verdict = await this.deps.verifier!.check({ ...due[0]!.task, acceptance: { kind: "command", command: norm(command) } });
			return { ok: verdict.ok, exitCode: verdict.exitCode, ...(verdict.stderr === undefined ? {} : { stderr: verdict.stderr }), output: verdict.detail.replace(/^(?:passed|failed): [^\n]*\n?/, "") };
		};
		// Setups are shared only by checks with 2+ segments whose first segment repeats.
		const firsts = new Map<string, number>();
		for (const d of due) {
			const seg = d.check.command.split(/\s+&&\s+/);
			if (seg.length > 1) firsts.set(seg[0]!, (firsts.get(seg[0]!) ?? 0) + 1);
		}
		const setups = new Map<string, { ok: boolean; output: string; exitCode?: number; stderr?: string }>();
		const example = this.state.requirements?.example;
		if (example && example.seq > ctx.lastEditSeq && (example.ok || (example.exitCode !== undefined && !example.command.includes("&&")))) results.set(norm(example.command), { ok: example.ok, output: example.output, exitCode: example.exitCode, ...(example.stderr === undefined ? {} : { stderr: example.stderr }) });
		let allOk = true;
		let probed = false;
		let valueProbed = false;
		let stopTried = false;
		let traces = 0;
		const guesses: Array<{ due: (typeof due)[number]; output: string; shown: string; exitCode?: number }> = [];
		const unheard: Array<{ check: Extract<CompletionCheck, { kind: "run" }>; output: string }> = [];
		for (const d of due) {
			const key = norm(d.check.command);
			let r = results.get(key);
			if (!r) {
				const seg = d.check.command.split(/\s+&&\s+/);
				const setup = seg.length > 1 && ((firsts.get(seg[0]!) ?? 0) > 1 || (d.check.exit === "nonzero" && isVerificationCommand(seg[0]!))) ? seg[0]! : undefined;
				if (setup && !setups.has(setup)) {
					const s = await verify(setup);
					if (!s.ok && /^Acceptance command was not approved\.?$/.test(s.output.trim())) return false;
					setups.set(setup, s);
				}
				const s = setup ? setups.get(setup)! : undefined;
				// The shared setup failed: every check after it fails the same way.
				const invocation = setup ? seg.slice(1).join(" && ") : d.check.command;
				r = s && !s.ok ? { ok: false, output: "Setup failed before the program ran.\n" + s.output } : await verify(invocation);
				// The shell cannot attribute a failing chain's status to its final program.
				if (!r.ok && invocation.includes("&&")) r = { ...r, exitCode: undefined };
				results.set(key, r);
			}
			if (!r.ok && /^Acceptance command was not approved\.?$/.test(r.output.trim())) continue;
			let outcome: ReturnType<typeof runCheckOutcome> = runCheckOutcome(d.check, r.ok, r.output, r.exitCode, r.stderr);
			const fixed = outcome.ok ? await this.fixedValue(d.check, r.output, verify, ctx.lastEditSeq) : undefined;
			if (fixed) outcome = { ok: false, reason: fixed };
			const shown = limitOutput(r.output.trim());
			this.harnessRed.set(`check:${d.task.id}:${d.index}`, !outcome.ok && !outcome.guess);
			if (outcome.guess) {
				// Nothing is looked for in the code: whether it is wrong at all is not known.
				await this.emit({ type: "check.result", ...(r.exitCode === undefined ? {} : { exitCode: r.exitCode }), taskId: d.task.id, check: d.index, command: d.check.command, ok: false, guess: true, detail: `${outcome.reason}\n${shown}`, ...(r.stderr?.trim() ? { stderr: limitOutput(r.stderr.trim()) } : {}) });
				allOk = false;
				if (r.ok) { unheard.push({ check: d.check, output: r.output }); guesses.push({ due: d, output: r.output, shown, exitCode: r.exitCode }); }
				continue;
			}
			// It ended with an error no check asked for: the values where it gave up say more than what it printed.
			let stopped = !outcome.ok && !r.ok && d.check.exit !== "nonzero" && !stopTried ? await this.stoppedRun(d.task, d.check.command, r.output) : undefined;
			if (stopped) stopTried = true;
			// What it did, line by line. Each program run is one more start of it, so a few per round.
			// A crash shows itself where a value arrives; the record says where it was made.
			// It ended because something was empty, and what emptied it is not known: the row that went missing leads there.
			const emptied = !!stopped && !stopped.thrown && !stopped.origin && !!d.check.lines?.length && stopped.values.some((v) => /(?:^|=)empty\b/.test(v.value));
			const traced = !outcome.ok && !fixed && (!stopped || stopped.thrown || emptied) && traces < 3 && !/^Setup failed/.test(r.output) ? await this.tracedRun(d.task, d.check, r.output) : undefined;
			if (!outcome.ok) traces++;
			if (emptied && traced) stopped = undefined;
			await this.emit({ type: "check.result", ...(r.exitCode === undefined ? {} : { exitCode: r.exitCode }), taskId: d.task.id, check: d.index, command: d.check.command, ok: outcome.ok, detail: outcome.ok ? shown : `${outcome.reason}\n${shown}`, ...(r.stderr?.trim() ? { stderr: limitOutput(r.stderr.trim()) } : {}), ...(stopped ? { stopped } : {}), ...(traced ? { traced } : {}) });
			if (!outcome.ok) {
				allOk = false;
				this.armEditLock(`${outcome.reason}\n${shown}`, true);
				if (fixed) continue;
				if (r.ok && d.check.exit !== "nonzero") unheard.push({ check: d.check, output: r.output });
				if (!probed) probed = await this.probeRowDrop(d, r.output, ctx.lastEditSeq);
				if (!valueProbed) valueProbed = await this.probeTraceMethod(d.check.command, `${outcome.reason}\n${shown}`, ctx.lastEditSeq);
			}
		}
		const unused = await this.probeOptions(unheard, results, verify, ctx.lastEditSeq);
		// Measured now: an option of the check changes nothing. With that the missing text is a fault, not a guess.
		for (const g of unused ? guesses.filter((x) => x.due.check.command === unused) : []) {
			const { sources: _s, exitGuess: _e, argsGuess: _a, ...certain } = g.due.check;
			this.harnessRed.set(`check:${g.due.task.id}:${g.due.index}`, true);
			await this.emit({ type: "check.result", ...(g.exitCode === undefined ? {} : { exitCode: g.exitCode }), taskId: g.due.task.id, check: g.due.index, command: g.due.check.command, ok: false, detail: `${runCheckOutcome(certain, true, g.output, g.exitCode).reason}\n${g.shown}` });
			this.armEditLock(g.shown, true);
		}
		// A new result changes what the requirements' statuses are, whichever path asked for it.
		await this.refreshRequirements();
		return allOk;
	}

	/** What the runs with a changed input showed since the last source edit, by value and command. */
	private fixedProbed = { at: -1, said: new Map<string, string>() };

	/** A passing check whose expected text comes from an input file and also stands in the program's own code: the same run on
	 *  a copy of that file with the value changed. The copy lives in the system's temporary folder for that one run. Returns why
	 *  the check is not met after all, when the output does not change with the input. */
	private async fixedValue(check: Extract<CompletionCheck, { kind: "run" }>, output: string, verify: (command: string) => Promise<{ ok: boolean; output: string }>, lastEditSeq: number): Promise<string | undefined> {
		const root = this.deps.workspaceRoot;
		if (!root || check.exit === "nonzero") return undefined;
		if (this.fixedProbed.at !== lastEditSeq) this.fixedProbed = { at: lastEditSeq, said: new Map() };
		const segments = check.command.split(/\s+&&\s+/);
		const inputs = [...new Set(segments.at(-1)!.split(/\s+/).filter((w) => /^[\w./-]+\.(?:csv|tsv|txt|json|xml|log|ya?ml|properties|ini|md)$/i.test(w) && !w.startsWith("-") && existsSync(path.join(root, w))))];
		if (!inputs.length) return undefined;
		const written = [...new Set(verificationTimeline(this.state, toolInputsByCallId(this.state)).writes.map((w) => normWorkspacePath(w.path, root)))];
		const sources = written.filter((p) => languageOf(p) && !isTestSourcePath(p)).flatMap((p) => { const text = readWorkspaceText(root, p); return text === undefined ? [] : [{ path: p, text }]; });
		const given = `${check.command}\n${(this.state.requirements?.items ?? []).map((r) => r.text).join("\n")}`;
		const expected = [...check.expect, ...(check.lines ?? []), ...(check.message?.has ?? [])];
		for (const file of inputs) {
			const text = readWorkspaceText(root, file);
			for (const v of text === undefined ? [] : fixedValues(expected, text, given, sources)) {
				const key = `${v.value}\n${check.command}`;
				if (!this.fixedProbed.said.has(key)) {
					if (this.fixedProbed.said.size >= 4) return undefined;
					const dir = mkdtempSync(path.join(tmpdir(), "kronyx-input-"));
					try {
						const copy = path.join(dir, path.basename(file));
						writeFileSync(copy, v.copy);
						const again = await verify([...segments.slice(0, -1), segments.at(-1)!.split(/(\s+)/).map((w) => (w === file ? copy : w)).join("")].join(" && "));
						this.fixedProbed.said.set(key, fixedValueReason(v, file, output, again.output.split(copy).join(file)) ?? "");
					} finally {
						rmSync(dir, { recursive: true, force: true });
					}
				}
				const said = this.fixedProbed.said.get(key);
				if (said) return said;
			}
		}
		return undefined;
	}

	private optionsProbedAt = -1;

	/** Runs a failing check's program without its options and, when that prints the same, with them in front of its inputs:
	 *  the two runs say whether the options are read at all and whether their place decides it. Once per source edit, on at most
	 *  two sets of options. Returns the command whose options change nothing. */
	private async probeOptions(failing: ReadonlyArray<{ check: Extract<CompletionCheck, { kind: "run" }>; output: string }>, results: ReadonlyMap<string, { ok: boolean; output: string }>, verify: (command: string) => Promise<{ ok: boolean; output: string; exitCode?: number }>, lastEditSeq: number): Promise<string | undefined> {
		if (this.optionsProbedAt === lastEditSeq) return undefined;
		const last = (c: string) => c.split(/\s+&&\s+/).at(-1)!;
		const tried = new Set<string>();
		for (const { check, output } of failing) {
			const v = optionVariants(last(check.command));
			const names = v?.options.map((o) => o.split("=")[0]).join(" ");
			if (!v || !output.trim() || tried.has(names!)) continue;
			if (tried.size >= 2) return undefined;
			tried.add(names!);
			this.optionsProbedAt = lastEditSeq;
			const key = v.without.replace(/\s+2>&1\s*$/, "").trim();
			const known = [...results].find(([c]) => last(c) === key)?.[1];
			const without = known ?? (await verify(v.without));
			if (!without.ok || printedText(without.output) !== printedText(output)) continue;
			const first = v.first ? await verify(v.first) : undefined;
			const file = this.mainClassFile();
			const root = this.deps.workspaceRoot;
			const text = root && file ? readWorkspaceText(root, file) : undefined;
			const loop = text ? languageOf(file!)?.program?.optionLoop?.(text, v.options) : undefined;
			if (loop) noteShownLines(root!, file!, loop.from, loop.to);
			await this.emit({
				type: "options.probe", command: check.command, options: v.options,
				...(first ? { first: { differs: first.ok && printedText(first.output) !== printedText(output), passes: runCheckOutcome(check, first.ok, first.output, first.exitCode).ok } } : {}),
				...(loop ? { path: file!, from: loop.from, end: loop.to, ...(loop.stop ? { stop: loop.stop } : {}) } : {}),
			});
			return check.command;
		}
		return undefined;
	}

	/** The change the tests' own commands were last run for, with the commands. */
	private testsRecorded = { at: -1, tests: new Set<string>() };
	private testsProbed = { at: -1, commands: new Set<string>() };

	/** The same after a red test run of the model's own. */
	private async probeRedTests(): Promise<void> {
		const { runs, writes } = verificationTimeline(this.state, toolInputsByCallId(this.state));
		const red = runs.at(-1);
		const task = activeTask(this.state.ledger, this.deps.runId);
		if (task && red && !red.ok && !red.harness && runsTests(red.command) && !writes.some((w) => w.seq > red.seq && changesRun(w.path))) await this.probeTests(task, red.output, red.command);
	}

	/** The files that hold the failing tests: those at hand, and those the run never opened, found on disk. */
	private failingTestFiles(output: string): string[] {
		const held = testFilesIn(this.state, toolInputsByCallId(this.state), output);
		const root = this.deps.workspaceRoot;
		if (!root) return held;
		const missing = failedTests(output).filter((f) => !held.some((p) => holdsTest(p, readWorkspaceText(root, p) ?? "", f)));
		if (!missing.length) return held;
		return [...held, ...workspaceFiles(root).filter((p) => {
			if (held.includes(p) || !isTestSourcePath(p)) return false;
			const text = readWorkspaceText(root, p);
			return text !== undefined && missing.some((f) => holdsTest(p, text, f));
		})];
	}

	/** Runs up to two failing tests again, each once per change, and keeps what the program they start was given and printed. */
	private async recordTests(task: Task, output: string, command: string): Promise<void> {
		const root = this.deps.workspaceRoot;
		const main = this.mainClassFile();
		const program = main ? this.programRunCommand()?.split(/\s+&&\s+/).at(-1) : undefined;
		const name = program && programNameIn(program);
		if (!root || !name || !this.deps.verifier) return;
		if (this.testsRecorded.at !== this.successfulMutations) this.testsRecorded = { at: this.successfulMutations, tests: new Set() };
		const files = this.failingTestFiles(output);
		for (const f of failedTests(output)) {
			const file = files.find((x) => x.split("/").pop()!.replace(/\.\w+$/, "") === f.cls);
			const key = `${f.cls}#${f.name}`;
			if (!file || f.threw || this.testsRecorded.tests.has(key)) continue;
			if (this.testsRecorded.tests.size >= 2) return;
			const plan = await languageOf(file)?.tests?.record?.(command, name, f);
			if (!plan) continue;
			this.testsRecorded.tests.add(key);
			const v = await this.deps.verifier.check({ ...task, acceptance: { kind: "command", command: plan.command } });
			const runs = plan.read().slice(0, 4).map((r) => ({ ...r, stdout: limitOutput(r.stdout), stderr: limitOutput(r.stderr) }));
			if (/^Acceptance command was not approved\.?$/.test(v.detail.trim())) return;
			if (runs.length) await this.emit({ type: "test.record", path: file, cls: f.cls, test: f.name, command: plan.command, runs });
			// Next may show the helper that wrote the test's input, with its line numbers.
			const text = readWorkspaceText(root, file);
			for (const x of text === undefined ? [] : runs.flatMap((r) => r.files)) {
				const w = languageOf(file)?.tests?.writer?.(text!, f.name, x.name);
				if (w) noteShownLines(root, file, w.from, w.to);
			}
		}
	}

	private testsFollowed = { at: -1, tests: new Set<string>() };

	/** Runs up to two failing tests again, each once per change, and follows them through the project's code. */
	private async followTests(task: Task, output: string, command: string): Promise<void> {
		const root = this.deps.workspaceRoot;
		if (!root || !this.deps.verifier) return;
		if (this.testsFollowed.at !== this.successfulMutations) this.testsFollowed = { at: this.successfulMutations, tests: new Set() };
		const files = this.failingTestFiles(output);
		// The one Next takes up is always followed, and first.
		const up = testUpNext(this.state, toolInputsByCallId(this.state));
		const isUp = (f: { cls: string; name: string }) => f.cls === up?.cls && f.name === up.name;
		for (const f of failedTests(output).sort((a, b) => Number(isUp(b)) - Number(isUp(a)))) {
			const path: string | undefined = files.find((x) => x.split("/").pop()!.replace(/\.\w+$/, "") === f.cls) ?? files.find((x) => languageOf(x)?.tests?.follow && readWorkspaceText(root, x)?.includes(`class ${f.cls}`));
			const key = `${f.cls}#${f.name}`;
			if (!path || this.testsFollowed.tests.has(key)) continue;
			if (this.testsFollowed.tests.size >= 2 && !isUp(f)) return;
			try {
				const follow: NonNullable<Language["tests"]>["follow"] = languageOf(path)?.tests?.follow;
				let plan: FollowPlan | undefined = await follow?.(root, command, { path, name: f.name, line: f.line });
				if (!plan) continue;
				this.testsFollowed.tests.add(key);
				const go = (p: FollowPlan) => this.deps.verifier!.check({ ...task, acceptance: { kind: "command", command: p.command } });
				let v = await go(plan);
				let said = plan.read();
				// A busy machine can cost the record: once more, with far more time. A run of ours is cheap, a turn without it is not.
				if (!v.ok && plan.lost?.() && !/^Acceptance command was not approved\.?$/.test(v.detail.trim())) {
					const again: FollowPlan | undefined = await follow?.(root, command, { path, name: f.name, line: f.line }, true);
					if (again) { plan = again; v = await go(again); said = again.read() ?? said; }
				}
				if (/^Acceptance command was not approved\.?$/.test(v.detail.trim())) return;
				// Passing now, it either comes and goes or fails only after the other tests: the command itself, once more, tells which.
				if (v.ok) {
					const all = plan.command.endsWith(command) ? v : await this.deps.verifier.check({ ...task, acceptance: { kind: "command", command } });
					const left = all.ok ? [] : failedTests(all.detail);
					const same = left.some((x) => x.name === f.name && x.cls === f.cls);
					// Red again, and for another test: nothing certain is known of this one.
					if (!all.ok && !same) continue;
					await this.emit({ type: "test.followed", path, cls: f.cls, test: f.name, command: plan.command, text: "", passed: true, ...(same ? { alone: true as const } : {}) });
					if (same) continue;
					return;
				}
				if (!said) continue;
				await this.emit({ type: "test.followed", path, cls: f.cls, test: f.name, command: plan.command, text: said.text, ...(said.calls ? { calls: said.calls } : {}) });
				// Next shows these lines with their numbers: replace_lines may use them.
				for (const [file, lines] of Object.entries(said.lines)) for (const n of lines) noteShownLines(root, file, n, n);
			} catch (e) {
				if (e instanceof ToolUnavailable) throw e;
			}
		}
	}

	/** Runs the program the way its failing tests start it and keeps what it prints: a test shows only its assertion, not the
	 *  error the program ended with (nemotron adv-focus-r33: 17 turns on "expected: <true> but was: <false>", over "Could not
	 *  find or load main class repos.csv"). At most three commands per change, and only ones the test spells out in full. */
	private async probeTests(task: Task, output: string, command: string): Promise<void> {
		await this.recordTests(task, output, command);
		await this.followTests(task, output, command);
		const root = this.deps.workspaceRoot;
		// Next shows the code of a failing test with its line numbers: replace_lines may use them.
		for (const path of root ? this.failingTestFiles(output) : []) {
			const text = readWorkspaceText(root!, path);
			for (const f of text === undefined ? [] : failedTests(output)) {
				const at = holdsTest(path, text!, f) ? languageOf(path)?.tests?.assertion?.(text!, f.name, f.line) : undefined;
				if (at) noteShownLines(root!, path, at.from, at.to);
			}
		}
		const run = this.programRunCommand()?.split(/\s+&&\s+/).at(-1);
		// A check of the plan has run: the program is built and its class path is there.
		if (!root || !run || !this.deps.verifier || !Object.keys(this.state.requirements?.checks ?? {}).length) return;
		const program = programNameIn(run);
		if (!program) return;
		if (this.testsProbed.at !== this.successfulMutations) this.testsProbed = { at: this.successfulMutations, commands: new Set() };
		const quote = (a: string) => (/^[\w./=:@%+,-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`);
		for (const path of this.failingTestFiles(output)) {
			const text = readWorkspaceText(root, path);
			for (const l of text === undefined ? [] : languageOf(path)?.tests?.launches?.(text, program) ?? []) {
				if (!l.args || !new RegExp(`\\b${l.test}\\b`).test(output)) continue;
				const command = [l.nameless ? run.slice(0, run.lastIndexOf(program)).trim() : run, ...l.args.map(quote)].join(" ");
				if (this.testsProbed.commands.has(command)) continue;
				if (this.testsProbed.commands.size >= 3) return;
				this.testsProbed.commands.add(command);
				const v = await this.deps.verifier.check({ ...task, acceptance: { kind: "command", command } });
				const printed = v.detail.replace(/^(?:passed|failed): [^\n]*\n?/, "").trim();
				if (/^Acceptance command was not approved\.?$/.test(printed)) return;
				await this.emit({ type: "test.probe", path, test: l.test, command, args: l.args, ...(v.exitCode === undefined ? {} : { exitCode: v.exitCode }), output: limitOutput(printed), ...(l.nameless ? { nameless: l.nameless } : {}), wants: l.wants });
				// The missing name is one fault for every test that goes through this helper.
				if (l.nameless) return;
			}
		}
	}

	/** Runs a failing check's program once more, recorded line by line, and says which lines led to what is wrong. */
	private async tracedRun(task: Task, check: Extract<CompletionCheck, { kind: "run" }>, printed: string): Promise<string | undefined> {
		const root = this.deps.workspaceRoot;
		const main = this.mainClassFile();
		const program = main ? languageOf(main)?.program : undefined;
		if (!root || !program?.tracePlan) return undefined;
		try {
			const plan = await program.tracePlan(check.command);
			if (!plan) return undefined;
			const go = (command: string) => this.deps.verifier!.check({ ...task, acceptance: { kind: "command", command } });
			const ran = await go(plan.command);
			const files = workspaceFiles(root).filter((f) => languageOf(f)?.program === program && !isTestSourcePath(f)).flatMap((f) => { const t = readWorkspaceText(root, f); return t === undefined ? [] : [{ path: f, text: t }]; });
			// An expected text is part of a line: one the output has already is not missing (adv-focus-r5 T27: the message with
			// "not-a-size" in it was followed as if it stood where "not-a-size" belongs, and the two wrong rows were not).
			// With `any`, one of the texts is enough: none of them is a line that has to be there.
			const lines = [...new Set([...(check.lines ?? []), ...(check.any ? [] : check.expect).filter((e) => !printed.includes(e) && !(check.lines ?? []).some((l) => l.includes(e)))])];
			// The inputs the command names; one that is not text, or none, leaves what the program read unknown.
			const inputs = check.command.split(/\s+/).filter((w) => /^[\w./-]+\.\w+$/.test(w) && !w.startsWith("-") && existsSync(path.join(root, w)));
			const texts = inputs.map((w) => (/\.(?:csv|tsv|txt|json|xml|log|ya?ml|properties|ini|md)$/i.test(w) ? readWorkspaceText(root, w) : undefined));
			const want: TraceWanted = { lines, exact: !!check.lines?.length, ...(texts.length && texts.every((x) => x !== undefined) ? { data: texts.join("\n") } : {}), fine: check.expect.filter((e) => printed.includes(e) && !(check.lines ?? []).some((l) => l.includes(e))), ...(check.exit ? { exit: check.exit } : {}), ...(check.exitCode === undefined ? {} : { exitCode: check.exitCode }) };
			const why = plan.why(want, files);
			if (!plan.lost?.() || /^Acceptance command was not approved\.?$/.test(ran.detail.trim())) return why;
			// The record was lost, as on a busy machine: once more, with far more time.
			const again = await program.tracePlan(check.command, true);
			if (!again) return why;
			await go(again.command);
			return again.why(want, files);
		} catch {
			return undefined;
		}
	}

	/** Runs a failing command of the program once more, stopped where it gave up, and reads its variables there. */
	private async stoppedRun(task: Task, command: string, output: string): Promise<StoppedRun | undefined> {
		const root = this.deps.workspaceRoot;
		const file = this.mainClassFile();
		const program = file ? languageOf(file)?.program : undefined;
		const text = root && file ? readWorkspaceText(root, file) : undefined;
		if (!text || !program?.stopPlan || !program.readStop) return undefined;
		try {
			const plan = await program.stopPlan(command, text, output);
			if (!plan) return undefined;
			const verdict = await this.deps.verifier!.check({ ...task, acceptance: { kind: "command", command: plan.command } });
			const at = program.readStop(verdict.detail);
			if (!at) return undefined;
			const from = Math.max(1, at.line - 9);
			const files = workspaceFiles(root!).filter((f) => languageOf(f)?.program === program && !isTestSourcePath(f)).flatMap((f) => { const t = readWorkspaceText(root!, f); return t === undefined ? [] : [{ path: f, text: t }]; });
			const origin = plan.thrown ? undefined : program.emptyOrigin?.(files, { path: file!, line: at.line, values: at.values });
			return { path: file!, ...at, from, lines: text.split("\n").slice(from - 1, at.line + 1), ...(origin ? { origin } : {}), ...(plan.thrown ? { thrown: plan.thrown } : {}) };
		} catch {
			return undefined;
		}
	}

	/** Checks the methods a failing check's value went through before Next blames one (nemotron adv-v10-plan-r30: Next
	 *  said "It is made by `formatSize(row.filesizeBytes)`" for 14 turns, and formatSize was right; adv-focus-r31: only
	 *  the deepest one, the parser, was run, and the formatter after it was wrong). Each static one-parameter method
	 *  is called on the right value, from the print call back, until one answers wrong: `value.probe` says what it
	 *  returned. A method whose right answer is not known is left out. Once per command, file and method per source edit.
	 *  Returns whether a probe ran. */
	private async probeTraceMethod(command: string, detail: string, lastEditSeq: number): Promise<boolean> {
		const root = this.deps.workspaceRoot;
		if (!root || !this.deps.verifier) return false;
		const data = valueTraceForCheck(this.state, toolInputsByCallId(this.state), { command, detail });
		if (!data?.t.source) return false;
		const text = data.file.lines.join("\n");
		const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(text)?.[1];
		const cls = /\b(?:public\s+)?(?:final\s+)?class\s+([A-Z]\w*)/.exec(text)?.[1];
		if (!cls) return false;
		const wanted = sizeBytes(data.d.want);
		// The row's own size is exact (`1234567`); the printed one is rounded (`1.18 MB`).
		const exact = data.raw ? sizeBytes(data.raw.value) : undefined;
		const bytes = exact !== undefined && wanted !== undefined && Math.abs(exact - wanted) <= wanted * 0.01 ? exact : wanted;
		let ran = false;
		for (const c of data.t.calls) {
			const last = this.state.requirements?.valueProbes?.[`${command}|${data.file.path}|${c.method}`];
			if (last && last.seq > lastEditSeq) {
				if (!last.right) return ran;
				continue;
			}
			const sig = staticSignature(data.file.lines, c.declared);
			if (!sig) continue;
			const deepest = c === data.t.calls.at(-1);
			const numericOut = /^(?:long|int|double|float|Long|Integer|Double)$/.test(sig.returns);
			// What to call it with, and what it should give back.
			let arg: string | number | undefined;
			let expected: string | undefined;
			if (sig.param === "String") {
				// Only the deepest one is known to get the row's own text.
				if (!deepest) continue;
				arg = data.t.stopped ? data.d.want : data.raw?.value ?? data.d.want;
				expected = numericOut ? (bytes !== undefined ? String(bytes) : undefined) : data.d.want;
			} else if (bytes !== undefined && !numericOut && /[KMGT]?i?B$/i.test(data.d.want.trim()) && !/(?:kb|mb|gb|kib|mib)\s*\)/i.test(data.file.lines[c.declared - 1] ?? "")) {
				// A number in, a number out is some conversion: its right answer is not known here.
				arg = bytes;
				expected = data.d.want;
			}
			const literal = arg === undefined ? undefined : javaLiteral(sig.param, arg);
			if (literal === undefined || expected === undefined) continue;
			const run = methodProbeCommand(pkg ? `${pkg}.${cls}` : cls, c.method, sig.param, [literal], javaClasspath(command));
			if (!run) continue;
			let returned: string | undefined;
			try {
				const verdict = await this.deps.verifier.check({ id: "probe", title: "probe", status: "in_progress", steps: [], dependsOn: [], evidence: [], acceptance: { kind: "command", command: run } } as unknown as Task);
				returned = parseProbe(verdict.detail, 1)[0];
			} catch {
				return ran;
			}
			if (returned === undefined) return ran;
			// Throwing on the right value is a wrong answer too. A method that gives the number of `1.50 MB` without its unit is right.
			const right = returned.startsWith("threw ") ? false : numericOut ? Math.abs(Number(returned) - Number(expected)) < 0.5 : returned.trim() === expected.trim() || returned.trim() === expected.trim().replace(/\s*[KMGT]?B$/i, "");
			const why = right ? undefined : lostDecimals(data.file.lines, c.declared, returned, expected);
			await this.emit({ type: "value.probe", command, path: data.file.path, method: c.method, input: literal, returned, expected, right, ...(why ? { why } : {}) });
			ran = true;
			if (!right) return true;
		}
		return ran;
	}

	/** Run checks that failed on the current code (no source edit since they ran), with the command and the reason. */
	private failingChecksOnCurrentCode(): Array<{ command: string; reason: string; covers: string[] }> {
		const ctx = this.checkContext();
		const out: Array<{ command: string; reason: string; covers: string[] }> = [];
		for (const [key, r] of Object.entries(this.state.requirements?.checks ?? {})) {
			if (r.ok || r.seq < ctx.lastEditSeq) continue;
			const [taskId, index] = key.split("#");
			const task = this.state.ledger.tasks[taskId!];
			if (!task || task.runId !== this.deps.runId) continue;
			if (out.some((o) => o.command === r.command)) continue;
			out.push({ command: r.command, reason: wholeEntries(r.detail.split("\n")[0]!, 200), covers: task.checks?.[Number(index)] && "for" in task.checks[Number(index)]! && (task.checks[Number(index)] as { for?: string }).for ? [(task.checks[Number(index)] as { for: string }).for] : (task.covers ?? []) });
		}
		return out;
	}

	/** The plan note's line for failures that stand through a replan: each failing check, and the new task that runs
	 *  it, or that none does. */
	private failingCarriedNote(failing: ReadonlyArray<{ command: string; reason: string; covers: string[] }>, tasks: readonly Task[]): string {
		const norm = (c: string) => shortCommand(c).replace(/\s+2>&1\s*$/, "").trim();
		const lines = failing.slice(0, 4).map((f) => {
			const owner = tasks.find((t) => (t.checks ?? []).some((c) => c.kind === "run" && norm(c.command) === norm(f.command)));
			return `- \`${shortCommand(f.command)}\`${f.covers.length ? ` (${f.covers.join(", ")})` : ""}: ${f.reason}. ${owner ? `${owner.id} runs it.` : "No task of this plan runs it, and the requirement still needs it."}`;
		});
		return `A new plan does not change the code: these checks failed on the code as it is now, and they still fail until the code changes:\n${lines.join("\n")}\nFix these first; a task whose own checks already pass does not move them.`;
	}

	/** Where a failing run check's rows went, when it printed none of the rows it expects (nemotron adv-v10-plan-r29
	 *  T8–T25: the program read the reader's printed rows and kept a row only when `parseFormattedSizeBack(line) >= 0`;
	 *  on the whole line that returned -1, every row was dropped without a message, and Next said only "It printed
	 *  nothing"). The drop site is read from the run's written Java files (`findRowDrop`), and the harness calls its
	 *  method on the first expected row as printed, and on that row's last field, through the verifier port. Once per
	 *  check per source edit. Returns whether a probe ran. */
	private async probeRowDrop(d: { task: Task; index: number; check: Extract<CompletionCheck, { kind: "run" }> }, output: string, lastEditSeq: number): Promise<boolean> {
		const root = this.deps.workspaceRoot;
		const rows = d.check.lines ?? [];
		if (!root || !this.deps.verifier || !rows.length) return false;
		const printed = new Set(output.split("\n").map((l) => l.trim()));
		if (rows.some((l) => printed.has(l.trim()))) return false;
		const key = `${d.task.id}#${d.index}`;
		const last = this.state.requirements?.probes?.[key];
		if (last && last.seq > lastEditSeq) return false;
		const since = this.runStartSeqOfRun();
		const written = [...new Set(verificationTimeline(this.state, toolInputsByCallId(this.state)).writes.filter((w) => w.seq > since).map((w) => normWorkspacePath(w.path, root)))];
		let site: ReturnType<typeof findRowDrop>;
		for (const f of written.filter((f) => /\.java$/.test(f) && !isTestSourcePath(f))) {
			const text = readWorkspaceText(root, f);
			if (text !== undefined && (site = findRowDrop(f, text))) break;
		}
		if (!site) return false;
		const row = rows[0]!.trim();
		const field = row.includes(",") ? row.slice(row.lastIndexOf(",") + 1).trim() : undefined;
		const inputs = field && field !== row ? [row, field] : [row];
		let answers: Array<string | undefined>;
		try {
			const verdict = await this.deps.verifier.check({ ...d.task, acceptance: { kind: "command", command: probeCommand(site, inputs, javaClasspath(d.check.command)) } });
			answers = parseProbe(verdict.detail, inputs.length);
		} catch {
			return false;
		}
		if (answers.every((a) => a === undefined)) return false;
		const probe = {
			path: site.path,
			method: site.method,
			declLine: site.declLine,
			loopLine: site.loopLine,
			loopText: site.loopText,
			callLine: site.callLine,
			callText: site.callText,
			gateLine: site.gateLine,
			gate: site.gate,
			gateKind: site.gateKind,
			silent: site.silent,
			expected: rows.length,
			inputs: inputs.map((value, i) => {
				const returned = answers[i];
				const holds = returned === undefined ? undefined : gateHolds(site!, returned);
				const kept = holds === undefined ? undefined : site!.gateKind === "keep" ? holds : !holds;
				return { value, ...(returned !== undefined ? { returned } : {}), ...(kept !== undefined ? { kept } : {}) };
			}),
		};
		await this.emit({ type: "probe.result", taskId: d.task.id, check: d.index, probe });
		// The lines the note quotes with their numbers, so replace_lines takes them.
		for (const line of [site.loopLine, site.callLine, site.gateLine]) noteShownLines(root, site.path, line, line);
		return true;
	}

	/** The note after a turn that spent the whole output allowance on hidden reasoning. With a plan on the board it
	 *  names the next open step: "emit the smallest action" sent nemotron adv-v10-plan-r6 back to reads, then to a
	 *  skeleton calling three helpers it never wrote. */
	private truncationNote(outputReserve: number, implementationStart: boolean): string {
		const head = `Your last response used the whole ${outputReserve}-token output allowance on hidden reasoning and produced no text or tool call, so nothing ran.`;
		const lowered = this.behavior.thinking?.afterEmpty ? " This turn has a lower reasoning limit and must make a tool call." : "";
		const next = tasksOfRun(this.state.ledger, this.deps.runId)
			.map((id) => this.state.ledger.tasks[id])
			.filter((t): t is Task => !!t && t.origin !== "divergence" && (t.status === "pending" || t.status === "in_progress"))
			.flatMap((t) => t.steps.filter((st) => !stepSettled(st)).map((st) => ({ t, st })))[0];
		if (this.planFirstOwedInLog()) return `${head}${lowered} Send the plan now: one task_replace. Do not draft code in your reasoning; the plan only names the work.`;
		if (next) {
			const file = next.st.signal?.path ? ` in ${next.st.signal.path}` : "";
			return `${head}${lowered} Do the next open step of the plan, ${next.t.id}/${next.st.id} "${next.st.text}"${file}: write the code for that step in this response, as the tool call itself, not in your reasoning. Write each helper you call in the same edit, so the file compiles.`;
		}
		return implementationStart
			? `${head}${lowered} Write the code as the tool call itself, not in your reasoning: one file or one edit that compiles, with every helper it calls.`
			: `${head}${lowered} Make the one tool call you need now, or give a short final answer.`;
	}

	/** This turn's own output cap (requestControls), when lower than the reserve. */
	private turnOutputCap: number | undefined;

	/** Turns this run offered only task_replace while the facts-first plan was owed. */
	private planForcedTurns = 0;

	/** Build errors a thinking turn was spent on, with how often and at which try. */
	private readonly thoughtOn = new Map<string, { times: number; attempts: number }>();

	/** This turn's tool choice and reasoning effort (HarnessBehavior.thinking), and the line logged on model.request. */
	private requestControls(planForced: boolean): { wire: { toolChoice?: ModelRequest["toolChoice"]; reasoningEffort?: ReasoningEffort; maxOutputTokens?: number }; logged: { toolChoice?: string; reasoningEffort?: string; maxOutputTokens?: number; why?: string } } {
		const thinking = this.behavior.thinking;
		const afterEmpty = this.outputTruncations > 0;
		const firstWrite = !planForced && this.runIntent === "implementation" && this.successfulMutations === 0 && !this.planFirstOwedInLog() && tasksOfRun(this.state.ledger, this.deps.runId).some((id) => this.state.ledger.tasks[id]?.origin !== "divergence");
		// After a turn that emitted nothing at the cap, the same settings would repeat it: lower the effort and require a call.
		// Three tries at one build error without thinking are enough: this turn may think, inside a cap it cannot talk past
		// (nemotron adv-focus-r28 T7-T35: 29 turns on one line, reasoning off on every one). Twice per error at most.
		const stuck = !afterEmpty && !planForced && thinking && thinking.stuck !== "none" ? stuckBuild(this.state, toolInputsByCallId(this.state)) : undefined;
		const thought = stuck ? this.thoughtOn.get(stuck.key) : undefined;
		const think = !!stuck && stuck.attempts >= STUCK_ATTEMPTS && (!thought || (thought.times < 2 && stuck.attempts >= thought.attempts + 2));
		if (think) this.thoughtOn.set(stuck!.key, { times: (thought?.times ?? 0) + 1, attempts: stuck!.attempts });
		const effort = think ? thinking!.stuck ?? "low" : afterEmpty ? thinking?.afterEmpty : planForced ? thinking?.plan : firstWrite ? thinking?.firstWrite : thinking?.default;
		const owedWrite = !planForced && !afterEmpty && thinking ? mustWrite(this.state, toolInputsByCallId(this.state), this.deps.runId) : undefined;
		const toolChoice: ModelRequest["toolChoice"] | undefined = planForced ? { name: TASK_TOOL_NAMES.replace } : owedWrite && this.repeatedInReply === 0 ? { name: owedWrite } : ((afterEmpty || this.announcedStrikes > 0) && thinking) || (this.repeatedInReply > 0 && !planForced) ? "required" : undefined;
		// The plan turn's cap: effort is a hint the provider may ignore, the cap is not (r9 T1: low, 32k of reasoning).
		const planCap = thinking?.planOutputTokens;
		const thinkCap = thinking?.stuckOutputTokens ?? STUCK_OUTPUT_TOKENS;
		const cap = planForced && planCap && planCap < this.behavior.context.outputReserveTokens ? planCap : think && thinkCap < this.behavior.context.outputReserveTokens ? thinkCap : undefined;
		const why = think ? `${stuck!.attempts} tries at one build error` : afterEmpty ? "after an empty turn at the output cap" : planForced ? "the plan is owed" : owedWrite ? "what is missing is known, and the last replies only looked" : firstWrite && effort ? "before the first write" : effort ? "profile default" : undefined;
		return {
			wire: { ...(toolChoice ? { toolChoice } : {}), ...(effort ? { reasoningEffort: effort } : {}), ...(cap ? { maxOutputTokens: cap } : {}) },
			logged: { ...(toolChoice ? { toolChoice: typeof toolChoice === "string" ? toolChoice : toolChoice.name } : {}), ...(effort ? { reasoningEffort: effort } : {}), ...(cap ? { maxOutputTokens: cap } : {}), ...(why ? { why } : {}) },
		};
	}

	/** The request's example command, derived once per run (undefined: the request names no runnable example). */
	private exampleCmd: { command?: string } | undefined;

	/** After a passing build that follows a source edit, the harness runs the request's own example once and records
	 *  the program's output (`example.result`) for Current state. A fact, never a verdict: the model reads it against
	 *  the request. Measured nemotron adv-v10-plan-r5: a green build printed every size as 0 and nothing showed it. */
	/** Where the program printed its first message, in the run's production Java sources (`printSiteOf`), with those
	 *  lines registered as shown so replace_lines takes their numbers. */
	private outputSite(output: string, requirements: Parameters<HarnessLoop["simulation"]>[0], command = ""): ReturnType<typeof printSiteOf> {
		const root = this.deps.workspaceRoot;
		if (!root) return undefined;
		// Every printed line, error-looking ones first: r19's first line was a skipped-row report
		// (`repos_dupes.csv:3:not-a-size`), and the line that stopped the run came after it.
		const printed = output.split("\n").map((l) => l.trim()).filter((l) => l && !/StatusLogger|SLF4J|log4j|Picked up JAVA_TOOL_OPTIONS|^WARNING:/i.test(l));
		const ordered = [...printed.filter((l) => /\b(?:error|exception|unknown|invalid|cannot|failed)\b/i.test(l)), ...printed.filter((l) => !/\b(?:error|exception|unknown|invalid|cannot|failed)\b/i.test(l))];
		if (!ordered.length) return undefined;
		const sources = workspaceFiles(root).filter((f) => /\.java$/.test(f) && !isTestSourcePath(f)).flatMap((f) => {
			const text = readWorkspaceText(root, f);
			return text === undefined ? [] : [{ path: f, text }];
		});
		let base: number | undefined;
		try {
			base = this.simulation(requirements)?.fmt.size?.base;
		} catch {
			base = undefined;
		}
		const flags = [...new Set(requirements.flatMap((r) => [...r.text.matchAll(/--[a-z][\w-]*/g)].map((m) => m[0])))];
		// The example's own arguments after the main class: options there that the message does not name may be what reached it.
		const args = command.split(/\s+/).filter((a) => /^--[a-z]/.test(a));
		let site: ReturnType<typeof printSiteOf>;
		for (const line of ordered.slice(0, 6)) if ((site = printSiteOf(line, sources, base, flags, args))) break;
		if (site) noteShownLines(root, site.path, site.from, site.from + site.lines.length - 1);
		if (site?.cause) noteShownLines(root, site.path, site.cause.from, site.cause.from + site.cause.lines.length - 1);
		return site;
	}

	private async runRequestExample(call?: ToolCall): Promise<void> {
		const root = this.deps.workspaceRoot;
		const reqs = this.requirementsOfRun();
		if (!this.requirementChecksOn || !reqs || !root || !this.deps.verifier) return;
		const cmd = String((call?.input as { command?: unknown } | undefined)?.command ?? "");
		if (call && verificationExitCanBeMasked(cmd)) return;
		const lastEdit = this.checkContext().lastEditSeq;
		if (lastEdit < 0 || (this.state.requirements?.example?.seq ?? -1) > lastEdit) return;
		this.exampleCmd ??= { command: exampleCommand(root, workspaceFiles(root), reqs.items) };
		const command = this.exampleCmd.command;
		if (!command) return;
		try {
			const verdict = await this.deps.verifier.check({ id: "example", title: "The request's example", acceptance: { kind: "command", command }, dependsOn: [], status: "pending", steps: [], evidence: [] });
			const output = verdict.detail.replace(/^(?:passed|failed): [^\n]*\n?/, "");
			// A declined approval ran nothing: no output to report.
			if (!verdict.ok && /^Acceptance command was not approved\.?$/.test(output.trim())) return;
			const trimmed = output.trim();
			const shown = limitOutput(trimmed);
			const site = verdict.ok ? undefined : this.outputSite(trimmed, reqs.items, command);
			this.harnessRed.set("example", !verdict.ok);
			await this.emit({ type: "example.result", command, ok: verdict.ok, output: shown, ...(verdict.stderr === undefined ? {} : { stderr: limitOutput(verdict.stderr) }), ...(site ? { site } : {}) });
			if (!verdict.ok) this.armEditLock(shown, true);
		} catch (error) {
			if (error instanceof ToolUnavailable) throw error;
			await this.emit({ type: "harness.error", site: "example.run", message: error instanceof Error ? error.message : String(error) });
		}
	}

	private notMetAtStop: number | undefined;

	/** The stop gate of requirement-keyed completion (PLAN-026): a green board is not done while a requirement
	 *  is not shown met by its checks. Refused (bounded by maxRefusals) with each requirement in the request's
	 *  words and why; then the run asks the user instead of completing. */
	private async requirementsStop(): Promise<"refused" | "paused" | undefined> {
		if (!this.requirementChecksOn || !this.requirementsOfRun()) return undefined;
		await this.runRequirementRunChecks("all");
		await this.refreshRequirements();
		// The reply that ended here may stand by the code: then the tests decide, and they run now.
		const focus = this.focus();
		if (focus) await this.runTestsFor(focus.active, focus.owned);
		// What the reply settled closes its task here: Next went on asking for work on a task that was shown (eval:walk).
		if (this.taskFocusOn && this.successfulMutations > 0) await this.closeProvenTasks(this.harnessRed.get("build") !== true);
		const reqs = this.requirementsOfRun()!;
		const notMet = reqs.items.filter((r) => !isSettled(reqs.status[r.id]?.status));
		if (!notMet.length) return undefined;
		// Only the project's tests can show these, and they pass: what is left is whether the code has them, which the model
		// can tell by reading its own code. Its next word on that is taken.
		const unread = notMet.filter((r) => r.id !== "done");
		const onlyWord = this.successfulMutations > 0 && unread.length > 0 && unread.every((r) => isWordOnly(reqs.status[r.id]?.reason));
		const lines = notMet.map((r) => {
			const st = reqs.status[r.id];
			return `- ${r.id} "${r.text.replace(/\s+/g, " ").slice(0, 160)}${r.text.length > 160 ? "…" : ""}" — ${st?.status === "unmet" ? "NOT MET" : "not shown"}: ${st?.reason ?? "no task covers it with a check"}`;
		});
		// What only the plan expected is no proof that work is missing: the note says what does not fit, and no more.
		const guessed = notMet.filter((r) => r.id !== "done" && reqs.status[r.id]?.status !== "unmet" && reqs.status[r.id]?.reason.includes(PLAN_GUESS));
		const onlyGuesses = guessed.length > 0 && guessed.length === unread.length;
		// A reply that settled a requirement is progress, not another try to stop.
		if (this.notMetAtStop !== undefined && notMet.length < this.notMetAtStop) this.window.refusals = 0;
		this.notMetAtStop = notMet.length;
		if (this.window.refusals < this.limits.maxRefusals) {
			this.window.refusals++;
			await this.emit({
				type: "steer.note",
				rule: "finish.requirements-unmet",
				text: onlyWord ? `The project's tests pass. No check looks at these requirements on their own:\n${unread.map((r) => `- ${r.id} "${r.text.replace(/\s+/g, " ")}"${reqs.status[r.id]!.reason.slice(COMPARE_FIRST.length).startsWith("; ") ? ` (${reqs.status[r.id]!.reason.slice(COMPARE_FIRST.length + 2)})` : ""}`).join("\n")}` : onlyGuesses ? `You said the work is done, but what the program printed is not what your plan expected:\n${guessed.map((r) => `- ${r.id} "${r.text.replace(/\s+/g, " ").slice(0, 160)}${r.text.length > 160 ? "…" : ""}" — ${reqs.status[r.id]!.reason}`).join("\n")}\nEither one may be wrong. Compare what was printed with the request. If the code is right, reply in one line that names the requirement (such as "${guessed[0]!.id} is right: …").` : `The work is not done. These requirements are not shown met by their checks:\n${lines.join("\n")}\nFor each one: do the work it asks for${this.planStands() ? "" : "; where no check covers it, add one with task_replace — the task that delivers it lists the requirement id in covers and a run or test check in checks (a build check alone does not show a behavior)"}. The harness runs run checks itself after your latest change.${guessed.length ? " What only your plan expected may be wrong itself: compare what the program printed with the request, and if the code is right, say so in one line that names the requirement (such as \"r1 is right: …\")." : ""}`,
			});
			await this.emit({ type: "stop.refused", openTaskIds: [] });
			return "refused";
		}
		const ids = notMet.map((r) => r.id).join(", ");
		const proceed = await this.askToContinue(`requirements not met: ${ids}`, onlyGuesses ? `The agent says it is done. The program does not print what the agent's own plan expected, and the agent has not said which of the two is right: ${guessed.map((r) => `${r.id} (${reqs.status[r.id]!.reason})`).join("; ")}.` : `The agent keeps trying to finish, but ${notMet.length} requirement(s) are not shown met: ${notMet.map((r) => `${r.id} (${reqs.status[r.id]?.reason ?? "no check"})`).join("; ")}.`, "Keep working on them?", ["Continue"], false);
		if (proceed) {
			this.window.refusals = 0;
			return "refused";
		}
		return "paused";
	}

	/** Plan steps that would modify a file the request protects, stated once per step as a fact. */
	private async noteRequirementConflicts(): Promise<void> {
		const files = this.protectedFiles();
		if (!files.length) return;
		const reqs = this.requirementsOfRun()!;
		const lines: string[] = [];
		for (const id of tasksOfRun(this.state.ledger, this.deps.runId)) {
			const task = this.state.ledger.tasks[id];
			if (!task || task.origin === "divergence" || task.status === "stale" || task.status === "done") continue;
			for (const st of task.steps) {
				if (stepSettled(st)) continue;
				const f = stepConflict(st.text, files);
				const key = `${st.text}\u0000${f?.path}`;
				if (!f || this.reqConflictsNoted.has(key)) continue;
				this.reqConflictsNoted.add(key);
				const req = reqs.items.find((r) => r.protects.some((p) => p.path === f.path));
				lines.push(`The plan step "${st.text.slice(0, 140)}" changes ${f.path}, but the request says: "${req?.text.slice(0, 200) ?? `${f.name} stays unchanged`}". Leave ${f.path} as it is: put the new behavior in new code${this.planStands() ? "" : ", and correct that step with task_replace"}.`);
			}
		}
		if (lines.length) await this.noteAll([{ rule: "requirements.conflict", text: lines.join("\n") }]);
	}

	/** Steps of this run in plan order (live tasks only). */
	private planSteps(): Array<{ taskId: string; step: Task["steps"][number] }> {
		const out: Array<{ taskId: string; step: Task["steps"][number] }> = [];
		for (const id of tasksOfRun(this.state.ledger, this.deps.runId)) {
			const t = this.state.ledger.tasks[id];
			if (!t || t.origin === "divergence" || t.status === "stale") continue;
			for (const st of t.steps) out.push({ taskId: id, step: st });
		}
		return out;
	}

	/** The step checks implementation: a step earlier in the plan writes source code. A build before that
	 *  code exists certifies nothing about it. */
	private checksImplementation(taskId: string, stepId: string): boolean {
		for (const { taskId: t, step } of this.planSteps()) {
			if (t === taskId && step.id === stepId) return false;
			if (step.signal && WRITE_ISH.has(step.signal.tool) && isSourceEditPath(step.signal.path ?? "")) return true;
		}
		return false;
	}

	/** The check commands a step's evidence must cover: those its text names, else its signal's command. */
	private stepChecks(step: Task["steps"][number]): string[] {
		const named = namedChecks(step.text);
		if (named.length) return named;
		const p = step.signal?.path;
		return p && isVerificationCommand(p) ? [p] : [];
	}

	/** Evidence for a check step: the call proved a pass (a masked exit needs output that shows the pass), every
	 *  check the step names passed after the latest source edit, and — when the step checks implementation —
	 *  source code was written before it. Measured v18-r3: "Run mvn -q compile and mvn test; ensure …
	 *  unchanged" closed on a masked `mvn -q compile | tail; echo` 55 events before the first write. */
	private checkStepProven(task: Task, step: Task["steps"][number], call: ToolCall): boolean {
		const msg = this.state.messages.find((m): m is Extract<import("./projections").Message, { kind: "tool" }> => m.kind === "tool" && m.callId === call.callId);
		const command = String((call.input as { command?: unknown } | undefined)?.command ?? "");
		if (!msg || !isVerificationCommand(command)) return true;
		const { runs, writes } = verificationTimeline(this.state, toolInputsByCallId(this.state));
		const since = this.runStartSeqOfRun();
		const self = runs.find((r) => r.seq === msg.seq);
		if (!self || !provesPass(self)) return false;
		const edits = writes.filter((w) => w.seq > since && w.seq < msg.seq && isSourceEditPath(w.path));
		if (this.checksImplementation(task.id, step.id) && !edits.some((w) => w.seq > (task.createdSeq ?? since))) return false;
		const named = this.stepChecks(step);
		if (!named.length) return true;
		const lastEdit = Math.max(-1, ...edits.map((w) => w.seq));
		return checksStatus(named, runs.filter((r) => r.seq > since && r.seq <= msg.seq), lastEdit).status === "met";
	}

	/** Takes a finished task up again, when the board has room for it. A task whose predecessor was set aside, and is open
	 *  again, cannot go before it: it stays closed, and its requirement is judged on the current code all the same
	 *  (nemotron adv-focus-r36: with every test green, "task t3 waits for t2 to be done" ended the run). */
	private async reopenTask(id: string, reason?: string): Promise<boolean> {
		if (!checkTransition(this.state.ledger, id, "in_progress").ok) return false;
		await this.emit({ type: "task.updated", id, to: "in_progress", ...(reason ? { reason } : {}) });
		return true;
	}

	/** A source edit after a check step closed makes its evidence stale: reopen it, naming the edit. A later
	 *  passing check closes it again. Only steps that check implementation (a reconnaissance build before the
	 *  plan's writes is history, not a claim about the new code). */
	private async reopenChecksAfterEdit(call: ToolCall, ok: boolean): Promise<void> {
		if (!ok) return;
		const root = this.deps.workspaceRoot;
		const edited = [
			...(isWriteToolCall(call.name, call.input) ? pathsOfInput(call.input) : []),
			...observedWritesOf(this.state, call.callId),
		].map((p) => normWorkspacePath(p, root)).filter(isSourceEditPath);
		if (!edited.length) return;
		const file = edited[0]!.split("/").pop()!;
		const reason = `reopened: ${file} was edited after this check passed`;
		for (const { taskId, step } of this.planSteps()) {
			const live = this.state.ledger.tasks[taskId];
			if (!live || live.status === "blocked") continue;
			if (live.steps.find((s) => s.id === step.id)?.status !== "done") continue;
			if (!step.signal || (step.signal.tool !== "run_command" && step.signal.tool !== "start_process")) continue;
			if (!this.stepChecks(step).length && !isVerificationCommand(step.signal.path ?? "")) continue;
			if (!this.checksImplementation(taskId, step.id)) continue;
			if (live.status === "done" && !(await this.reopenTask(taskId))) continue;
			if (checkStepUpdate(this.state.ledger, taskId, step.id, "in_progress", [], this.state.outcomes, reason).ok) {
				await this.emit({ type: "step.updated", taskId, stepId: step.id, to: "in_progress", callIds: [], reason });
			}
		}
	}


	/** Where the work stands, in user language: plan steps done, files changed, the latest check. */
	private progressSummary(): string {
		const parts: string[] = [];
		const tasks = tasksOfRun(this.state.ledger, this.deps.runId).map((id) => this.state.ledger.tasks[id]).filter((t): t is Task => !!t && t.origin !== "divergence" && t.status !== "stale");
		const steps = tasks.flatMap((t) => t.steps);
		if (steps.length) {
			const open = steps.filter((st) => !stepSettled(st) && st.status !== "blocked");
			const clip = (text: string) => (text.length > 80 ? `${text.slice(0, 77)}…` : text);
			parts.push(`Progress: ${steps.length - open.length} of ${steps.length} plan steps done${open.length ? ` — still open: ${open.slice(0, 3).map((st) => `"${clip(st.text)}"`).join(", ")}${open.length > 3 ? ` and ${open.length - 3} more` : ""}` : ""}.`);
		}
		const { runs, writes } = verificationTimeline(this.state, toolInputsByCallId(this.state));
		const files = new Set(writes.map((w) => w.path));
		if (files.size) parts.push(`${files.size} file${files.size === 1 ? "" : "s"} changed.`);
		// The project's own test run says where the work stands; a scratch compile after it does not (solar
		// adv-v11: "javac … /tmp/Dbg.java passed" was reported while `mvn test` was failing).
		const last = runs.filter((r) => compilesTestSources(r.command) === true).at(-1) ?? runs.at(-1);
		if (last) {
			const after = !writes.some((w) => w.seq > last.seq);
			parts.push(`Last check \`${last.command.slice(0, 60)}\` ${last.masked ? "had its exit code masked" : last.ok ? "passed" : "failed"}${after ? " after the latest change" : ", before later changes"}.`);
		} else if (files.size) parts.push("Nothing has been built or tested yet.");
		const best = this.state.progress?.runId === this.deps.runId ? this.state.progress.lastImproved : undefined;
		if (best) parts.push(`Best check result so far: ${describeRank(best.rank)}; ${Math.round((this.state.counters.inputTokens - this.state.progress!.sinceTokens) / 1000)}k input tokens since the last improvement or your last reply.`);
		return parts.join(" ");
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

	/** The turn count when every requirement was first seen met on the current code. */
	private metSinceTurn: number | undefined;
	/** The board is settled and the run ends with the model's next reply. */
	private finishing = false;
	private rewordSummary = false;
	/** The summary was asked for a second time. */
	private wordAsked = false;

	/** Tests the closing summary names that the run wrote and took out again: the user would look for them in vain. */
	private testsClaimed(): string[] {
		const last = [...this.state.messages].reverse().find((m) => m.kind === "assistant");
		if (last?.kind !== "assistant" || last.toolCalls.length || !this.deps.workspaceRoot) return [];
		const said = last.text.split(/\n|(?<=[.!?])\s+/).filter((s) => !/\b(?:remov|renam|replac|delet|took out|taken out|dropp|no longer|instead of)/i.test(s)).flatMap((s) => [...s.matchAll(/`([^`\n]+)`|"([^"\n]+)"/g)].map((m) => (m[1] ?? m[2])!.replace(/\(\)$/, "").split(/[.#]|::/).pop()!));
		if (!said.length) return [];
		const now = new Set(this.testNamesNow());
		const wrote = new Set(this.state.messages.flatMap((m) => (m.kind === "assistant" ? m.toolCalls : [])).flatMap((c) => {
			const i = c.input as { path?: unknown; content?: unknown; new_text?: unknown; edits?: unknown } | undefined;
			const names = typeof i?.path === "string" && WRITE_ISH.has(c.name) ? languageOf(i.path)?.tests?.names : undefined;
			const texts = [i?.content, i?.new_text, ...(Array.isArray(i?.edits) ? i.edits.map((e) => (e as { new_text?: unknown } | null)?.new_text) : [])];
			return names ? texts.flatMap((t) => (typeof t === "string" ? names(t) : [])) : [];
		}));
		return [...new Set(said.filter((n) => wrote.has(n) && !now.has(n)))];
	}

	/** Whether the model's last turn says anything to the user. */
	private lastWord(): boolean {
		const last = [...this.state.messages].reverse().find((m) => m.kind === "assistant");
		return last?.kind === "assistant" && !!last.text.trim();
	}

	/** The command that runs the project's tests: from its build files, else the one the request names. */
	private projectTests(): string | undefined {
		const root = this.deps.workspaceRoot;
		return this.deps.projectTestCommand?.() ?? (root ? detectProjectTestCommand(root) : undefined) ?? this.requirementsOfRun()?.items.flatMap((r) => r.checks).find((c) => runsTests(c));
	}

	private allMet(): boolean {
		return this.requirementChecksOn && this.successfulMutations > 0 && allRequirementsMet(this.state, toolInputsByCallId(this.state));
	}

	/** Ends the plan of a run whose requirements are all met: the project's tests must be green on this code, then the tasks
	 *  still open close as no longer needed. The plan's steps are how the work was going to be done; the requirements are the
	 *  work. False when the tests fail (they are then the next thing to fix). */
	private async finishMet(): Promise<boolean> {
		const ctx = this.checkContext();
		const tested = ctx.runs.some((r) => r.seq > ctx.lastEditSeq && runsTests(r.command) && provesPass(r));
		const command = tested ? undefined : this.projectTests();
		if (command && this.deps.verifier) {
			const probe = { id: "harness-final", title: "Project tests", acceptance: { kind: "command", command }, dependsOn: [], status: "in_progress", steps: [], evidence: [] } as unknown as Task;
			const verdict = await this.deps.verifier.check(probe);
			await this.emit({ type: "steer.note", rule: "acceptance.harness-final", text: `Before the stop, the harness ran the project's tests \`${command}\`: ${verdict.ok ? "PASSED." : `FAILED —\n${this.cleaned(command, verdict.detail)}\nThe requirements' own checks pass, so repair what these tests name.`}` });
			if (!verdict.ok) return false;
		}
		this.finishing = true;
		for (const id of openTasks(this.state.ledger, this.deps.runId)) {
			const task = this.state.ledger.tasks[id];
			if (!task || task.origin === "divergence") continue;
			// Work that was asked for and is shown reads as done, whatever steps the plan had for it.
			const proven = task.status === "in_progress" && task.covers?.length ? `proven: ${task.covers.join(", ")} shown met on the current code` : undefined;
			if (checkTransition(this.state.ledger, id, "done", proven).ok) await this.emit({ type: "task.updated", id, to: "done", reason: proven ?? "every requirement it covers is shown met" });
			else await this.emit({ type: "task.updated", id, to: "stale", reason: "no longer needed: every requirement is shown met by its check" });
		}
		return true;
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
		// Every requirement met: one turn to summarize or add what no check looks at, then the run ends with the next reply.
		if (this.allMet()) {
			if (this.metSinceTurn === undefined) this.metSinceTurn = this.state.counters.turns;
			// The closing turn was spent on a call instead of a reply, or on nothing: the summary is asked for once more, then
			// the run ends all the same.
			else if (this.finishing) {
				if (this.rewordSummary) this.rewordSummary = false;
				else if (this.wordAsked || this.lastWord()) return this.enter("Verify");
				else {
					this.wordAsked = true;
					this.stripOnce = true;
					await this.noteAll([{ rule: "finish.requirements-met", text: "The work is done and no tool is offered any more. The user has no summary yet: reply with one, in text." }]);
				}
			} else if (this.state.counters.turns > this.metSinceTurn && (await this.finishMet())) {
				this.stripOnce = true;
				await this.noteAll([{ rule: "finish.requirements-met", text: "Every requirement is shown met and nothing has changed since, so the run ends with this reply: a short summary, in text, of what was built and how it was checked." }]);
			}
		} else {
			this.metSinceTurn = undefined;
			this.finishing = false;
		}
		if (this.isWritable()) {
			const { writes, commands, turns } = this.state.counters;
			if (writes + commands !== this.progressMark.done) {
				this.progressMark = { done: writes + commands, turn: turns, seq: this.state.lastSeq };
				this.progressNoted = false;
			}
			const idle = turns - this.progressMark.turn;
			if (idle >= NO_PROGRESS_PAUSE_TURNS) {
				const reason = `no progress: ${idle} turns without an edit or state-changing command`;
				await this.emit({ type: "steer.note", rule: "progress.stalled", text: `${reason}. The run is paused — resume with the next step, or state what is blocking the edit.` });
				if (!(await this.askToContinue(reason, `The agent has gone ${idle} turns without changing a file or running a command that changes anything.`, "Keep going?"))) return;
				this.progressMark = { done: writes + commands, turn: turns, seq: this.state.lastSeq };
				this.progressNoted = false;
			}
			// A status-round turn answers the harness's question with tools removed; a "write now" nudge contradicts it.
			if (idle >= NO_PROGRESS_NOTE_TURNS && !this.progressNoted && !this.statusAwaiting) {
				this.progressNoted = true;
				// "Waiting for its first write" only while nothing was written (r13: said after the T3 write, of three failed edits).
				const implementationStart = this.refreshImplementationStartWatch() && this.successfulMutations === 0;
				// Edits that were refused are attempts, not idling (nemotron adv-v10-plan-r22: "4 turns … without an edit" after
				// four refused edits; the note then told the model to "make the edit now").
				const refusedEdits = this.state.messages.filter((m) => m.kind === "tool" && !m.ok && m.seq > this.progressMark.seq && WRITE_ISH.has(m.name)).length;
				if (refusedEdits) {
					await this.noteAll([{ rule: "progress.idle", text: `No file has changed: your last ${refusedEdits} edit${refusedEdits === 1 ? " was" : "s were"} refused. Read the refusal and the Next line at the end of this request: they say what to change instead of sending the same edit again.` }]);
				} else await this.noteAll([{ rule: "progress.idle", text: implementationStart
					? `Nothing has been written yet, and the implementation plan is waiting for its first write. Do not restart design or broad reconnaissance. Write the smallest compiling increment now — a skeleton/new file or one localized edit — or say exactly what blocks it.`
					: `Nothing has changed since your last edit, and the task needs a change. Reads and searches are reconnaissance, not progress. Make the edit now, or say what is blocking it.` }]);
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
			if (!this.deps.onSteerAsk) {
				await this.askToContinue(before.verdict.question, before.verdict.question, "", ["Continue"], false);
				return;
			}
			if (!(await this.deps.onSteerAsk(before.verdict.question))) return this.pause(before.verdict.question);
		}
		if (this.window.turns >= this.limits.maxTurns) {
			if (!this.deps.onTurnLimit) {
				await this.askToContinue("max_turns", `This run reached its limit of ${this.limits.maxTurns} turns.`, `Continue for another ${this.turnWindow} turns?`, ["Continue"], false);
				return;
			}
			if (!(await this.deps.onTurnLimit(this.window.turns, this.limits.maxTurns))) return this.pause("max_turns");
			this.limits.maxTurns += this.turnWindow;
		}
		if (this.forcePauseReason) {
			const reason = this.forcePauseReason;
			this.forcePauseReason = undefined;
			await this.emit({ type: "steer.note", rule: "force.loop-pause", text: reason });
			if (!(await this.askToContinue(reason, `The agent was stopped because it kept repeating itself (${reason}).`, "Keep going?"))) return;
		}
		const ceiling = this.inputCeiling();
		if (ceiling !== undefined && this.runSpend() >= ceiling) {
			// Hard budget for this model — the run is paused, not failed: a user
			// resume starts a fresh loop instance with a fresh allowance (begin()
			// re-baselines runSpendStart).
			const k = Math.round(this.runSpend() / 1000);
			const cached = Math.round((this.state.counters.cachedTokens - this.runCachedStart) / 1000);
			const how = cached > 0 ? ` (${cached}k of them reused from the provider's cache)` : "";
			await this.emit({
				type: "steer.note",
				rule: "budget.ceiling",
				text: `This run has used ${k}k input tokens${how}, the budget for this model. It is paused, not complete: resume to grant another ${Math.round(ceiling / 1000)}k.`,
			});
			if (!(await this.askToContinue(`budget: ${k}k input tokens`, `This run has used ${k}k input tokens${how}, the budget set for this model.`, `Continue with another ${Math.round(ceiling / 1000)}k?`))) return;
			// Granted: the allowance restarts from here, exactly as a resume would.
			this.runSpendStart = this.state.counters.inputTokens;
			this.runCachedStart = this.state.counters.cachedTokens;
			this.budgetWarned = false;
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
		// After an edit whose old_text was not found, the next move shows the lines numbered: that turn edits by line number,
		// so a misremembered old_text cannot be sent again (nemotron adv-v10-plan-r18 T9-T13: five failed matches of one line).
		const recovery = this.isWritable() ? editRecovery(this.state, toolInputsByCallId(this.state)) : undefined;
		// The tool list is the front of every request, and a changed list leaves the provider nothing to reuse, twice: when a tool
		// goes and when it comes back (nemotron adv-focus-r32: 12 of 47 turns, 24% cached). So both edit tools and commands stay on
		// offer: Next names the edit tool to use, and a program run sent again on the same code is answered with its result.
		const selected = editLocked
			// Language-intel lookups stay: they answer the API question the edit needs and never count
			// toward the read budget (audit R3-4: after the lock, qwen's XmlOptions lookup was refused).
			? this.offered.filter((t) => WRITE_ISH.has(t.name) || TASK_TOOL_SET.has(t.name) || t.name === LOG_SLICE || LANGUAGE_INTEL_TOOLS.has(t.name))
			// The reply that ends the run is for the user: with a tool at hand it was a call, and the user got no summary.
			: this.finishing ? []
			: stripped
			// A repeated text-matching edit keeps replace_lines: editing by line number is the different approach,
			// and the next move names it (nemotron adv-v10-plan-r18 T14: Next said replace_lines, the turn had no edit tool).
			? this.offered.filter((t) => (recovery?.tool === "edit_file" && t.name === "edit_file") || READ_ONLY_TOOL_NAMES.has(t.name) || (this.harnessRed.get("build") === true && !this.stripOnce && WRITE_ISH.has(t.name) && t.name !== this.state.stripTool) || (t.name === "replace_lines" && TEXT_MATCH_EDITS.has(this.state.stripTool ?? "")))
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
		let unhidden = hidden.size ? selected.filter((t) => !hidden.has(t.name)) : selected;
		// Facts-first: while the plan is owed, the plan is the only call on offer, and it is required. The facts are
		// in the request, so a read can only repeat them (nemotron adv-v10-plan-r6: two turns of reads the harness
		// answered from the facts, then the plan at T4). Bounded: after PLAN_FORCED_TURNS turns without an accepted
		// plan the other tools come back, so a model that cannot form the call is not stuck.
		const planTool = this.offered.find((t) => t.name === TASK_TOOL_NAMES.replace);
		const planForced = !stripped && !!planTool && this.behavior.control?.planning.factsFirst === "on" && this.planFirstOwedInLog() && this.planForcedTurns < PLAN_FORCED_TURNS;
		if (planForced) this.planForcedTurns++;
		// The plan as plain text: no tool is offered, and the harness makes the call from the text (planning/planText.ts).
		const planAsText = planForced && !!this.requirementsOfRun()?.keyed && this.behavior.planForm !== "json";
		if (!planForced && this.planStands()) {
			// The harness brings the tasks up and closes each on its checks, steps and all (settleTask), so the board needs
			// nothing from the model. While the step tools were on offer it spent whole turns ticking steps: 5 of 40 in
			// adv-focus-r33, 4 of 47 in r32, about 107,000 tokens each. A cause outside the project goes through ask_user.
			unhidden = unhidden.filter(t => !TASK_TOOL_SET.has(t.name));
		}
		const tools = planAsText ? [] : planForced ? [this.requirementsOfRun()?.keyed ? firstPlanTool(planTool!, !!this.programRunCommand()) : planTool!] : [...unhidden];
		const controls = this.requestControls(planForced);
		this.turnOutputCap = controls.wire.maxOutputTokens;
		this.stripOnce = false;
		// ask_user is always available, even on stripped turns — a model ordered
		// to write up may instead need the user, and that is a legitimate escape.
		this.turnTools = new Set([...tools.map((t) => t.name), ...(planAsText ? [planTool!.name] : []), ASK_USER]);
		// Only deliberate narrowing counts — not a search backend being down (web_search hidden for that reason).
		this.turnNarrowed = stripped || editLocked || implementationStartLocked || planForced || hiddenKey !== "";
		// Recap triggers are consumed here and handed to the strategy, which decides whether they apply (the stateless lifecycle recaps; server-side lifecycles compact remotely).
		const recap = { lastInputTokens: this.lastInputTokens, taskDone: this.taskRecapPending, forced: this.forceRecap };
		this.taskRecapPending = false;
		this.forceRecap = false;
		const getState = () => this.state;
		// A single response can loop for the entire output budget before the
		// across-turn guard sees it. Cancel only this request, leaving resume usable.
		const stream = new AbortController();
		const repeats = repeatedOutput();
		const ctx: StrategyCtx = {
			get state() {
				return getState();
			},
			offered: this.offered,
			tools,
			...(hidden.size ? { hiddenTools: [...hidden] } : {}),
			...(stripped ? { stripped: true } : {}),
			...(implementationStartLocked ? { implementationStartLocked: true } : {}),
			...(controls.wire.toolChoice || controls.wire.reasoningEffort || controls.wire.maxOutputTokens ? { controls: controls.logged } : {}),
			system: this.system,
			turn,
			runId: this.deps.runId,
			...(this.deps.sessionId ? { sessionId: this.deps.sessionId } : {}),
			emit: (body) => this.emit(body),
			signal: AbortSignal.any([this.abort.signal, stream.signal]),
			onReasoningDelta: this.deps.onReasoningDelta,
			onTextDelta: this.isWritable() ? delta => {
				if (stream.signal.aborted) return;
				if (repeats(delta)) return stream.abort();
				this.deps.onTextDelta?.(delta);
			} : this.deps.onTextDelta,
			behavior: this.behavior,
			model: this.deps.model,
			recap,
			complete: (request) => this.deps.model.complete({ ...request, ...controls.wire }),
		};
		const next = planForced ? undefined : plainNext(this.state, toolInputsByCallId(this.state), this.deps.runId);
		const sinceThen = sinceSaid(this.state, toolInputsByCallId(this.state));
		const request = await this.strategy.call(ctx).catch(error => {
			if (!stream.signal.aborted || this.abort.signal.aborted) throw error;
			return undefined;
		});
		if (!request || stream.signal.aborted) {
			await this.emit({ type: "steer.note", rule: "provider.repeated-output", text: "Stopped repeated text within one reply. No tool from that reply ran. Make the next call directly." });
			// One such reply costs a turn, not the run: ask once more, for a call this time, and pause when it happens again. The
			// same request again gave the same reply (nemotron excel-focus-r6 T22: it had named the right fix two turns before).
			if (this.repeatedInReply++) return this.pause("repeated text within one reply");
			return this.enter("ModelCall");
		}
		this.repeatedInReply = 0;
		if (next) {
			const before = this.state.said?.key === nextKey(next) ? this.state.said : undefined;
			await this.emit({ type: "next.said", key: nextKey(next), times: (before?.times ?? 0) + 1, idle: before && !sinceThen.edited ? before.idle + 1 : 0 });
		}
		// A behaviour may recover calls the provider left in the text channel (solar's native
		// syntax). Recovered calls are real calls from here on: logged, paired, executed.
		const recovered = this.behavior.textToolCalls?.recover(request.response.text, tools);
		const assembled = recovered?.calls.length
			? { ...request.response, text: recovered.text, toolCalls: [...request.response.toolCalls, ...recovered.calls.map((c, i) => ({ callId: `txt${turn}_${i}`, name: c.name, input: c.input }))] }
			: planAsText && !request.response.toolCalls.length ? this.planFromText(request.response, turn) : request.response;
		await this.notePoints();
		const identified = identifyCalls(assembled, this.state.outcomes, this.state.lastSeq + 1);
		// One path form from the moment a call enters the harness: workspace-relative. The projection rebuilds call
		// inputs from this event, so a raw absolute path here pinned the same file twice in Working files and served
		// the original 31-line copy as "current" (nemotron adv-v9-r1 seq 208). providerItems stay verbatim for replay.
		const root = this.deps.workspaceRoot;
		const response = { ...identified, toolCalls: identified.toolCalls.map((c) => { const own = this.inItsForm(c); return root ? this.withPath({ ...own, input: normalizeCallInputPaths(own.input, root) }) : own; }) };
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
			...(response.upstream ? { upstream: response.upstream } : {}),
			...(response.providerItems ? { providerItems: response.providerItems } : {}),
		});
		await this.noteCrossFileCitation(response.text);
		await this.noteFabricatedCalls(response.text, response.toolCalls);
		const wireEvent = modelWireEvent(request.response, turn, "main");
		if (wireEvent) await this.emit(wireEvent);
		// The response is logged; the request lifecycle commits whatever it now knows (e.g. a server copy is synced).
		await this.strategy.committed?.(ctx, { ...request, response });
		this.window.turns++;
		await this.checkBudgetWarning();
		// Some reasoning-heavy providers spend the entire max-output budget before
		// emitting anything visible. Without naming that shape, the harness treats
		// it as an empty finish attempt and the model repeats the same expensive turn.
		const outputReserve = this.turnOutputCap ?? this.behavior.context.outputReserveTokens;
		const silentAtCap = usage?.outputTokens !== undefined && usage.outputTokens >= outputReserve && response.text.trim().length === 0 && response.toolCalls.length === 0;
		if (silentAtCap && this.outputTruncations < 2) {
			this.outputTruncations++;
			const implementationStart = this.refreshImplementationStartWatch();
			await this.emit({
				type: "steer.note",
				rule: "provider.output-truncated",
				text: this.truncationNote(outputReserve, implementationStart),
			});
			this.enter("ModelCall");
			return;
		}
		if (!silentAtCap) this.outputTruncations = 0;
		// A plan in text that is not on its way to the board: say what to put right, and ask again.
		if (planAsText && !response.toolCalls.length) {
			await this.emit({ type: "steer.note", rule: "plan.returned", text: this.planTextProblems ?? "" });
			this.planTextProblems = undefined;
			this.lastAnswer = "";
			return this.enter("ModelCall");
		}
		if (await this.checkReplyRepetition(response)) return;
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
		const announced = response.toolCalls.length || unexecuted || !this.isWritable() || this.finishing || this.allMet() ? undefined : announcedCall(response.text);
		if (!announced) this.announcedStrikes = 0;
		else if (this.announcedStrikes < ANNOUNCED_RETRIES) {
			this.announcedStrikes++;
			this.lastAnswer = "";
			await this.emit({ type: "steer.note", rule: "call.not-made", text: `Your last reply ends with "${announced.length > 160 ? `${announced.slice(0, 157)}…` : announced}" and holds no tool call, so nothing was done and no file changed. Send that call now, without describing it first.` });
			return this.enter("ModelCall");
		}
		this.pendingCalls = response.toolCalls;
		this.enter(response.toolCalls.length ? "ToolBatch" : "StopCheck");
	}

	/** This run's input spend so far — the session counter is cumulative across runs. */
	private runSpend(): number {
		return this.state.counters.inputTokens - this.runSpendStart;
	}

	/** The most input this run may send before it asks: what the model's settings or the caller of a sub-run say, the lower of
	 *  the two. Every token sent counts, reused from the provider's cache or not, so that it is the number the user sees. */
	private inputCeiling(): number | undefined {
		const all = [this.behavior.inputTokenCeiling, this.limits.maxInputTokens].filter((n): n is number => n !== undefined);
		return all.length ? Math.min(...all) : undefined;
	}

	private async checkBudgetWarning(): Promise<void> {
		const used = this.runSpend();
		const limit = this.inputCeiling();
		if (this.budgetWarned || limit === undefined || used < limit * 0.8) return;
		this.budgetWarned = true;
		await this.emit({ type: "budget.warning", kind: "input_tokens", used, limit });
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
				const known = this.settledQuestion(questions);
				if (known) {
					await this.finish(call, true, known);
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
				const why = this.finishing ? `"${call.name}" did not run: the work is done, and what is left is the summary for the user, in text.`
					: alternates.length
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
			this.boardOnlyTurns = 0;
			this.boardChurnNoted = false;
			if (await this.askToContinue("board.churn", `The agent spent its last ${BOARD_ONLY_STOP_TURNS} turns only rearranging its plan, without changing any code.`, "Keep going?")) {
				this.stopReason = undefined;
				return this.enter("ModelCall");
			}
			return;
		}
		this.pendingCalls = [];
		if (stopped) return this.pause(stopped);
		// Ask only once other work has evidence. A resume rebuilds this loop,
		// so deduplicate against the durable question, not an in-memory flag.
		if (!this.userAsked && this.requirementChecksOn) {
			const reqs = this.requirementsOfRun();
			const remaining = reqs?.items.filter(r => r.id !== "done" && !isSettled(reqs.status[r.id]?.status)) ?? [];
			const gap = remaining[0];
			const onlyGaps = !!gap && remaining.every(r => /^(Missing evidence for conditional exit|Missing independent evidence)/.test(reqs?.status[r.id]?.reason ?? ""));
			// Where tests are part of the request, a test can show the branch: Next asks for it, and the user is asked only
			// when that brought nothing.
			const testable = onlyGaps && !!reqs?.items.some(r => asksForTests(r.text)) && remaining.every(r => /a test written in this run/.test(reqs?.status[r.id]?.reason ?? ""));
			if (onlyGaps) this.gapTurns++;
			if (gap && onlyGaps && (!testable || this.gapTurns > EXIT_TEST_TURNS)) {
				const question = reqs!.status[gap.id]!.reason.startsWith("Missing independent evidence")
					? `${gap.id}: Which existing test or independent fixture verifies “${gap.text.slice(0, 160)}”?`
					: `${gap.id}: ${reqs!.status[gap.id]!.reason.split(".")[0]}. Which existing project input exercises that branch, and what command should verify it?`;
				if (!(await this.deps.log.read()).some(e => e.runId === this.deps.runId && e.type === "user.question" && e.questions.some(q => q.question === question))) {
					await this.emit({ type: "user.question", questions: [{ question }] });
					this.userAsked = true;
					this.askedQuestion = question;
				}
			}
		}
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
				const detail = result.ok ? "" : limitOutput(result.output.trim());
				await this.emit({ type: "test.rechecked", command, failedSeq: due.failedSeq, writeSeq: due.writeSeq, ok: result.ok, detail });
			}
		}
		this.enter("ModelCall");
	}

	private stopReason: string | undefined;
	/** One-turn tool strip from a beforeModel denial — forces a write-up turn instead of pausing the run. */
	private stripOnce = false;
	/** Status round at the stop: asks the model for its own status of the open tasks (JSON), applied through the ledger. */
	private statusAsks = 0;
	private statusAwaiting = false;
	private statusRefusals: string[] = [];
	/** The last status reply had refusals, so the next round is worth asking for. */
	private statusNeedsRetry = false;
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

	private readonly answeredHere = new Set<string>();

	/** A question that only asks which test file to write, when the tests of the program have one place to go: answered
	 *  here, once. The run is not paused for it (nemotron adv-focus-r4 T41: every requirement but the tests was met, and
	 *  the run stopped to ask "ExcelReaderTest.java or a new ThreadEstimatorTest.java?"). */
	private settledQuestion(questions: ReadonlyArray<{ question: string; options?: readonly string[] }>): string | undefined {
		const root = this.deps.workspaceRoot;
		const only = questions.length === 1 ? questions[0]! : undefined;
		if (!root || !only?.options || only.options.length < 2) return undefined;
		const files = workspaceFiles(root);
		const target = testFileFor(entryFile(root, files), files);
		if (!target || this.answeredHere.has(target)) return undefined;
		const name = target.split("/").pop()!;
		const named = only.options.map((o) => /\b\w+\.\w+\b/.exec(o)?.[0]);
		if (named.some((n) => !n || !isTestSourcePath(target.replace(name, n))) || named.filter((n) => n === name).length !== 1) return undefined;
		this.answeredHere.add(target);
		return `No need to ask: the tests of ${target.split("/").pop()!.replace(/(?:Test|IT)?\.\w+$/, "")} go in ${target}. ${files.includes(target) ? "Add them there" : "Create that file"} now, and leave the other test files as they are.`;
	}

	/** Unattended question answering: an injected dep answers the question and
	 *  the run continues on the same user.input event resume uses; absent or
	 *  exhausted falls back to the normal pause. Returns true when answered. */
	private async tryAnswerQuestion(question: string): Promise<boolean> {
		if (!this.deps.answerQuestion || this.autoAnswers >= 3) return false;
		const answer = await this.deps.answerQuestion(question).catch(() => undefined);
		if (typeof answer !== "string" || !answer.trim()) return false;
		this.autoAnswers++;
		await this.emit({ type: "user.input", text: answer, prompt: answer, auto: true });
		this.enter("ModelCall");
		return true;
	}

	/** Per-call gates: loop control, then steering. Returns what the batch should do with the call. */

	/** The harness's own last acceptance result for this command: reusable when it passed earlier in this run and nothing that could change files ran after it. Only the harness's checks count; the model's commands are never inspected. */
	/** The latest passing harness check of this run that covers a task's acceptance and came after the
	 *  last change. A pass covers a task when it exercises the same command (commandServesAcceptance). */
	private earlierPassFor(task: Task, ignoreWrites = false): { seq: number; command: string } | undefined {
		if (task.acceptance.kind !== "command") return undefined;
		const since = Math.max(this.lastMutationSeq, this.runStartSeq);
		const wanted = task.acceptance.command;
		// The last test run decides: the latest run that serves this acceptance must have passed.
		const last = this.state.verdicts.filter((v) => v.seq > this.runStartSeq && (v.command === wanted || commandServesAcceptance(wanted, v.command))).at(-1);
		if (!last?.ok) return undefined;
		// Writes after that run don't cancel it, but they block the silent close: the model is asked for status first.
		if (!ignoreWrites && last.seq <= since) return undefined;
		return { seq: last.seq, command: last.command };
	}

	/** The run has a passing check since its last change, and every open command-acceptance task is covered
	 *  by it: the work is verified, so a replacement plan would only re-create it. */
	/** A replacement adds nothing when every task's acceptance already passed since the last change and every
	 *  step it names is a step the run has already got. Such a plan can only re-create proven work. */
	private replanAddsNothing(tasks: ReadonlyArray<{ acceptance: { kind: string; command?: string }; steps: ReadonlyArray<{ text: string }> }>): boolean {
		const since = Math.max(this.lastMutationSeq, this.runStartSeq);
		const norm = (x: string) => x.trim().replace(/\s+/g, " ").toLowerCase();
		const known = new Set(tasksOfRun(this.state.ledger, this.deps.runId).flatMap((id) => (this.state.ledger.tasks[id]?.steps ?? []).map((s) => norm(s.text))));
		return tasks.length > 0 && tasks.every((t) => {
			const proven = t.acceptance.kind === "command" && this.state.verdicts.some((v) => v.ok && v.seq > since && v.command === t.acceptance.command);
			return proven && t.steps.every((s) => known.has(norm(s.text)));
		});
	}

	private verifiedSinceLastChange(): boolean {
		const since = Math.max(this.lastMutationSeq, this.runStartSeq);
		if (!this.state.verdicts.some((v) => v.ok && v.seq > since)) return false;
		const open = tasksOfRun(this.state.ledger, this.deps.runId).flatMap((id) => {
			const task = this.state.ledger.tasks[id];
			return task && task.origin !== "divergence" && (task.status === "pending" || task.status === "in_progress") && task.acceptance.kind === "command" ? [task] : [];
		});
		return open.every((task) => this.earlierPassFor(task) !== undefined);
	}

	/** A passing acceptance check is the evidence for the task's open verification steps: `run_command` signals,
	 *  whatever command the planner attached ("ensure the tests pass"). Steps that name a file keep their own
	 *  proof — a green compile never closes a step whose file was never written. */
	private async closeVerificationStepsCoveredByPass(taskId: string): Promise<void> {
		const task = this.state.ledger.tasks[taskId];
		if (!task || task.acceptance.kind !== "command" || !this.earlierPassFor(task)) return;
		for (const st of task.steps.filter((s) => !stepSettled(s) && s.status !== "blocked" && s.signal?.tool === "run_command")) {
			if (st.status === "pending") await this.emit({ type: "step.updated", taskId, stepId: st.id, to: "in_progress", callIds: [] });
			await this.emit({ type: "step.updated", taskId, stepId: st.id, to: "done", callIds: [] });
		}
	}

	/** Run tasks still pending or in progress (divergence records are harness bookkeeping, not gate work). */
	private openRunTasks(): Task[] {
		return tasksOfRun(this.state.ledger, this.deps.runId).flatMap((id) => {
			const task = this.state.ledger.tasks[id];
			return task && task.origin !== "divergence" && (task.status === "pending" || task.status === "in_progress") ? [task] : [];
		});
	}

	/** One reconciliation round at a stop with open work: the harness lays out, per open step, its evidence,
	 *  and asks the model which steps are done. Agreement closes the step; a disagreement is decided by the
	 *  model's claim (the run is bounded to this one round, so there is no back-and-forth). */
	private statusRequestText(): string {
		const steps = this.openRunTasks().flatMap((task) => {
			const pass = this.earlierPassFor(task);
			const harness = task.acceptance.kind !== "command"
				? "this task has no acceptance command"
				: pass ? `\`${pass.command}\` passed after your last change` : "no passing run of the acceptance command since your last change";
			return task.steps.filter((st) => !stepSettled(st) && st.status !== "blocked").map((st) => ({
				task: task.id, step: st.id, text: st.text, harness,
				...(st.signal ? { waitingFor: `a ${st.signal.tool}${st.signal.path ? ` of ${st.signal.path}` : ""} — none matched yet` } : {}),
			}));
		});
		const refused = this.statusRefusals.length ? `Not applied last time:\n${this.statusRefusals.join("\n")}\n\n` : "";
		this.statusRefusals = [];
		return `${refused}The run is stopping with these steps still open. For each one, here is the harness's evidence: ${JSON.stringify(steps)}.\nReply with ONLY a JSON object, no other text: {"steps":[{"task":"<task id>","step":"<step id>","done":true|false,"reason":"<short reason>"}]}. List every open step. Mark "done": true only when its work is finished; otherwise false. Do not run any tests to answer this.`;
	}

	/** Applies the model's per-step answer. A "done" step closes on the model's claim, recorded with the
	 *  harness's evidence next to it; the round is not repeated for steps that were answered. A malformed reply
	 *  gets one more round (bounded by STATUS_ASKS_PER_RUN). */
	private async applyStatusReply(text: string): Promise<void> {
		const start = text.indexOf("{");
		const end = text.lastIndexOf("}");
		let parsed: { steps?: Array<{ task?: unknown; step?: unknown; done?: unknown; reason?: unknown }> } | undefined;
		try {
			parsed = start >= 0 && end > start ? (JSON.parse(text.slice(start, end + 1)) as typeof parsed) : undefined;
		} catch {
			parsed = undefined;
		}
		this.statusNeedsRetry = false;
		if (!parsed || !Array.isArray(parsed.steps)) {
			this.statusRefusals.push("Your reply was not valid JSON in the required shape, so none of its answers were applied. Answer again in exactly the format below.");
			this.statusNeedsRetry = true;
			return;
		}
		// Two passes: a step of a task that is still waiting on a dependency can only close after the board
		// advances past it. Pass one applies what can move now; the board advances; pass two applies the rest.
		const applyOne = async (item: { task?: unknown; step?: unknown; done?: unknown; reason?: unknown }): Promise<boolean> => {
			const taskId = String(item.task ?? "");
			const stepId = String(item.step ?? "");
			const task = this.state.ledger.tasks[taskId];
			const step = task?.steps.find((s) => s.id === stepId);
			if (!task || !step || task.origin === "divergence" || stepSettled(step) || item.done !== true) return true;
			if (task.status === "pending") return false;
			const covered = this.earlierPassFor(task) !== undefined;
			const reason = String(item.reason ?? "").slice(0, 160);
			if (step.status === "pending") {
				if (!checkStepUpdate(this.state.ledger, taskId, stepId, "in_progress", [], this.state.outcomes).ok) return true;
				await this.emit({ type: "step.updated", taskId, stepId, to: "in_progress", callIds: [] });
			}
			await this.emit({
				type: "step.updated", taskId, stepId, to: "done", callIds: [],
				reason: `reconciled: ${covered ? "harness evidence matches the claim" : "model's claim, no passing run since its last change"}${reason ? ` — ${reason}` : ""}`,
			});
			return true;
		};
		const waiting = [];
		for (const item of parsed.steps) if (!(await applyOne(item))) waiting.push(item);
		if (waiting.length) {
			await this.closeBoard();
			for (const item of waiting) await applyOne(item);
		}
	}

	/** A task whose acceptance a passing check already covered, with no change since, is verified without
	 *  running it again. Without this, a task planned after a green build could never close: its steps
	 *  need the verified flag before they can close bare (csv-solar-v21: t9/t10 stranded). */
	private async verifyFromEarlierProof(): Promise<void> {
		for (const id of tasksOfRun(this.state.ledger, this.deps.runId)) {
			const task = this.state.ledger.tasks[id];
			if (!task || task.origin === "divergence" || task.acceptance.kind !== "command") continue;
			if (task.status === "stale" || task.status === "done" || task.status === "blocked" || this.state.ledger.verified.includes(id)) continue;
			const pass = this.earlierPassFor(task);
			if (!pass) continue;
			await this.emit({ type: "verifier.result", taskId: id, ok: true, detail: `${pass.command} passed at seq ${pass.seq} and nothing has changed since — not re-run.`, command: task.acceptance.command });
		}
	}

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
			if (typeof cmd !== "string" || !isCheckCommand(cmd, this.deps.workspaceRoot) || verificationExitCanBeMasked(cmd)) return [];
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
		// The window opens where this run began, not where it was last resumed: a resume (the user's
		// "Continue", a crash recovery) is the same run, and its earlier writes and reads are still its work
		// (solar adv-v11 replay: after a resume every earlier write stopped counting, and the steps stranded).
		const since = READ_ISH.has(signal.tool) ? this.runStartSeqOfRun()
			: WRITE_ISH.has(signal.tool) ? Math.max(task.createdSeq ?? 0, this.runStartSeqOfRun()) : task.startedSeq;
		if (since === undefined) return undefined;
		// Pathless run_command signals are excluded here too (same vacuity as the
		// reactive scan): they hit every shell call, so no closure evidence.
		const pathlessShell = (signal.tool === "run_command" || signal.tool === "start_process") && !signal.path;
		const settled = settledCalls(this.state, since);
		// A write the model took back proves nothing.
		const takenBack = (c: ToolCall, seq: number) => WRITE_ISH.has(c.name) && settled.some((u) => u.seq > seq && u.call.name === UNDO_EDIT && pathsOfInput(u.call.input)[0] === pathsOfInput(c.input)[0]);
		const candidates = pathlessShell ? [] : settled.filter((s) => !takenBack(s.call, s.seq)).map((s) => s.call).filter((c) => this.matchesStepProof(task, step, c));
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
			// A write step cites its latest uncited write: the one the passing build proved (r7 fixes: citing the first
			// write named an edit that did not compile).
			const unused = candidates.filter((c) => !usedElsewhere.has(c.callId));
			const fresh = (WRITE_ISH.has(signal.tool) ? unused.at(-1) : unused[0])?.callId;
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
				return typeof cmd === "string" && isCheckCommand(cmd, this.deps.workspaceRoot);
			});
			return failedAfter ? undefined : passing.call.callId;
		}
		return candidates[0]?.callId;
	}

	/** The file's text before this run changed it: the facts copy, else the run's first whole read of it. */
	private originalText(rel: string): string | undefined {
		for (const m of this.state.messages) {
			if (m.kind === "user" && m.factsFiles) {
				const f = m.factsFiles.find((x) => x.path === rel);
				const lines = f && fullFileBlocks(f.block).get(rel);
				if (lines) return lines.join("\n");
			}
			if (m.kind === "tool" && m.ok && /^(read_file|read_files|open_file)$/.test(m.name)) {
				const lines = [...fullFileBlocks(m.output).entries()].find(([p]) => normWorkspacePath(p, this.deps.workspaceRoot) === rel)?.[1];
				if (lines) return lines.join("\n");
			}
			if (m.kind === "tool" && m.ok && WRITE_ISH.has(m.name)) {
				// Written before any copy was seen: the run created or replaced it, so nothing in it predates the run.
				const inputs = toolInputsByCallId(this.state);
				if (pathsOfInput(inputs.get(m.callId)).some((p) => normWorkspacePath(p, this.deps.workspaceRoot) === rel)) return undefined;
			}
		}
		return undefined;
	}

	/** Placeholders and working-out comments this run put into a file (tools/leftovers.ts), read from disk now. */
	private leftoversOf(rel: string): Leftover[] {
		const root = this.deps.workspaceRoot;
		if (!root) return [];
		const text = readWorkspaceText(root, rel);
		return text === undefined ? [] : leftoversIn(rel, text, this.originalText(rel));
	}

	private readonly leftoverSignatures = new Map<string, string>();
	/** After a write, name the placeholders and working-out it left in the file; once per distinct set. */
	private async noteLeftovers(call: ToolCall): Promise<void> {
		for (const p of pathsOfInput(call.input).map((q) => normWorkspacePath(q, this.deps.workspaceRoot))) {
			const found = this.leftoversOf(p);
			if (!found.length) continue;
			// Keyed by the flagged lines' text, not their numbers: an edit above them moves the numbers, and the same
			// comment was reported again on every write (nemotron adv-r17: one "for now" comment, five notes).
			const signature = found.map((f) => f.text.trim()).sort().join("\n");
			if (this.leftoverSignatures.get(p) === signature) continue;
			this.leftoverSignatures.set(p, signature);
			await this.noteAll([{ rule: "implementation.leftovers", text: leftoversNote(p, found) }]);
		}
	}

	private matchesStepProof(task: Task, step: Task["steps"][number], call: ToolCall): boolean {
		if (!step.signal) return false;
		// A write that left placeholders or working-out in the step's file has not done the step yet.
		if (WRITE_ISH.has(step.signal.tool) && step.signal.path && this.leftoversOf(normWorkspacePath(step.signal.path, this.deps.workspaceRoot)).length) return false;
		// Preserving existing behavior is an outcome, not an edit. A plan may
		// name the right file but assign it a write signal instead of a test.
		if (WRITE_ISH.has(step.signal.tool) && /^\s*(?:preserve|verify|confirm)\b.*\b(?:behaviou?r|output|compatibility)\b/i.test(step.text)) {
			const cmd = (call.input as { command?: string } | undefined)?.command;
			if (!SHELL_TOOL_NAMES.has(call.name) || typeof cmd !== "string" || !runsTests(cmd) || !isCheckCommand(cmd, this.deps.workspaceRoot) || verificationExitCanBeMasked(cmd) || acceptanceProblem(cmd)) return false;
			const history = settledCalls(this.state, task.createdSeq ?? this.runStartSeq);
			const write = history.filter(({ call: c }) => isImplementationMutationCall(c) && plausibleSignalHits(step.signal!, step.text, c)).at(-1);
			return !!write && history.some((s) => s.call.callId === call.callId && s.seq > write.seq);
		}
		if (plausibleSignalHits(step.signal, step.text, call)) {
			if ((step.signal.tool === "run_command" || step.signal.tool === "start_process") && SHELL_TOOL_NAMES.has(call.name)) return this.checkStepProven(task, step, call);
			return true;
		}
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
	/** `path@seq` of reads already answered with the third-read note, so it is said once per version of the file. */
	private thirdReadNoted = new Set<string>();

	/** A successful write or edit to `path` after `seq`, read from the log's tool inputs. */
	/** Last observed hash per tracked workspace path; null = observed absent. In-memory and seeded at
	 *  the first observation of each loop instance (resume included), so it never reports a baseline
	 *  as a change. Durable facts are the `workspace.changed` events it emits. */
	private observedHashes = new Map<string, string | null>();
	/** The text last observed for each tracked file (within the content cap), so a change carries its line counts. */
	private observedText = new Map<string, string>();
	private unappliedNoted = new Set<string>();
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
		// Files the request protects are always watched: a script that rewrites one must be seen.
		for (const f of this.protectedFiles()) seen.set(normWorkspacePath(f.path, root), Number.MAX_SAFE_INTEGER);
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

	private async observeAfterCall(call: ToolCall, ok = false, output = ""): Promise<void> {
		const observer = this.deps.workspaceObserver;
		if (!observer) return;
		if (OBSERVE_SKIP.test(call.name)) return;
		const own = pathsOfInput(call.input).map((p) => normWorkspacePath(p, this.deps.workspaceRoot));
		const readOnly = callIsReadOnly(call.name, call.input);
		if (readOnly) {
			if (!own.length || !this.observedSeeded) return;
			const obs = await observer.observe(own, this.observeContentCap()).catch(() => []);
			for (const o of obs) {
				const key = normWorkspacePath(o.path, this.deps.workspaceRoot);
				this.observedHashes.set(key, o.exists ? o.hash ?? null : null);
				if (o.exists && typeof o.content === "string") this.observedText.set(key, o.content);
				else this.observedText.delete(key);
			}
			return;
		}
		const cmd = (call.input as { command?: unknown } | undefined)?.command;
		const named = SHELL_TOOL_NAMES.has(call.name) && typeof cmd === "string" ? shellWriteTargets(cmd).map((p) => normWorkspacePath(p, this.deps.workspaceRoot)) : [];
		// A file tool whose result carries no whole copy of a path it wrote (append, insert, a large file's
		// region echo): the observer just read the new text, so log it — the Working-files pin refreshes from
		// it instead of being dropped while the model still needs the file.
		const inputText = call.name === "write_file" ? (call.input as { content?: unknown })?.content
			: call.name === "file_editor" && (call.input as { command?: unknown })?.command === "create" ? (call.input as { file_text?: unknown })?.file_text : undefined;
		// The call's text is the file's only when the file now reads exactly that: read it back and compare. A write
		// changed on the way (working-out comments left out, a tool's normalization) is logged with what landed —
		// nemotron adv-v10-plan-r16 seq 52 wrote 296 lines, the request's only copy was the model's 311-line call, and
		// every compile-error line number pointed elsewhere.
		let inputCopy = typeof inputText === "string";
		if (inputCopy && ok && own.length) {
			const same = (a: string, b: string) => a.replace(/\r\n/g, "\n").replace(/\n$/, "") === b.replace(/\r\n/g, "\n").replace(/\n$/, "");
			const back = await observer.observe(own, this.observeContentCap()).catch(() => [] as import("./policies/workspace").FileObservation[]);
			if (back.some((o) => o.exists && typeof o.content === "string" && !same(o.content, inputText as string))) inputCopy = false;
		}
		const echoed = ok && !inputCopy ? new Set([...fullFileBlocks(output).keys()].map((p) => normWorkspacePath(p, this.deps.workspaceRoot))) : undefined;
		const copyless = new Set(echoed ? own.filter((p) => !echoed.has(p)) : []);
		await this.observeWorkspace(call.callId, new Set(own.filter((p) => !copyless.has(p))), new Set([...named, ...copyless]), copyless, FILE_TOOLS.test(call.name) && typeof (call.input as { script?: unknown } | undefined)?.script !== "string");
	}

	/** Compare tracked files (and, after a call, newly dirty ones) with the last observation and log the
	 *  differences as one `workspace.changed` event. `silent` paths update the baseline without an entry. */
	private async observeWorkspace(callId: string | undefined, silent: ReadonlySet<string> = new Set(), named: ReadonlySet<string> = new Set(), ownTool: ReadonlySet<string> = new Set(), onlyOwn = false): Promise<void> {
		const observer = this.deps.workspaceObserver;
		if (!observer) return;
		const root = this.deps.workspaceRoot;
		const paths = new Set(this.trackedPaths());
		for (const p of silent) paths.add(p);
		for (const p of named) paths.add(p);
		const discovering = callId !== undefined && !!observer.dirty;
		const dirty = discovering || !this.observedSeeded ? await observer.dirty?.().catch(() => [] as string[]) ?? [] : [];
		const fresh = dirty.map((p) => normWorkspacePath(p, root)).filter((p) => !this.dirtyBaseline.has(p) && !paths.has(p) && (!NOT_WATCHED.test(p) || /(?:^|\/)src\/(?:.*\/)?(?:target|build|dist|out|bin|obj|coverage)\//.test(p)));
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
			const beforeText = this.observedText.get(p);
			if (o.exists && typeof o.content === "string") this.observedText.set(p, o.content);
			else this.observedText.delete(p);
			if (!this.observedSeeded || silent.has(p)) continue;
			// First sight of a path: a baseline, unless discovery found it newly dirty after this call.
			const discovered = fresh.includes(p);
			if (before === undefined && !(callId !== undefined && (discovered || named.has(p)) && now !== null)) continue;
			if (before === now) continue;
			const kind = now === null ? "deleted" : before === null || (before === undefined && observer.isNew?.(o.path) !== false) ? "created" : "modified";
			// Discovered files carry no content: they are news, not something the model was working from.
			// Line counts against the last observed text; a created file counts all its lines, a deleted one all it had.
			const stats = kind === "created" && typeof o.content === "string" ? lineStats("", o.content)
				: kind === "deleted" && beforeText !== undefined ? lineStats(beforeText, "")
				: kind === "modified" && beforeText !== undefined && typeof o.content === "string" ? lineStats(beforeText, o.content)
				: undefined;
			changes.push({ path: p, kind, ...(now ? { hash: now } : {}), ...(o.content !== undefined && kind !== "deleted" && !discovered ? { content: o.content } : {}), ...(o.unsaved ? { unsaved: true } : {}), ...(stats ?? {}), ...(ownTool.has(p) ? { ownTool: true } : {}) });
			if (fresh.includes(p)) this.dirtyBaseline.add(p);
		}
		this.observedSeeded = true;
		// A file tool writes the paths it was given and nothing else: what changed beside them is someone else's doing (nemotron
		// tiers-r5-gradle-durations: the user's click on "Upgrade Gradle" was logged as part of the model's edit).
		const mine = callId === undefined ? [] : changes.filter((c) => !onlyOwn || named.has(c.path));
		const others = changes.filter((c) => !mine.includes(c));
		if (mine.length) await this.emit({ type: "workspace.changed", callId: callId!, changes: mine });
		if (others.length) {
			const was = this.versionsAtStart ?? [];
			await this.emit({ type: "workspace.changed", changes: others });
			for (const v of this.versions()) {
				const old = this.versionsSeen.get(v.file) ?? was.find((w) => w.file === v.file)?.version;
				if (!old || old === v.version || !others.some((c) => c.path === v.file)) continue;
				this.versionsAtStart = [...was.filter((w) => w.file !== v.file), v];
				this.userChanged.set(v.tool, `The project's ${v.tool} version was changed from ${old} to ${v.version} during this run, outside it (${v.file}).`);
				await this.emit({ type: "steer.note", rule: "workspace.version-change", text: `The project's ${v.tool} version was changed from ${old} to ${v.version} (${v.file} line ${v.line}) by the user or their editor, not by this run. It is their choice and it stays.${v.installed.includes(v.version) ? "" : ` ${v.tool} ${v.version} is not on this machine yet, so the next build downloads it first.`}` });
			}
		}
		for (const v of changes.length ? this.versions() : []) this.versionsSeen.set(v.file, v.version);
	}
	private readonly versionsSeen = new Map<string, string>();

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
			if (!/^(write_file|edit_file|undo_edit|file_editor|append_file|insert_lines|replace_lines|apply_patch)$/.test(m.name)) return false;
			const input = (inputs.get(m.callId) ?? {}) as { path?: unknown };
			return typeof input.path === "string" && normWorkspacePath(input.path, this.deps.workspaceRoot) === path;
		});
	}

	/** The newest failing command's first line that names this file, or a plain statement that none exists. */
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
			if (m.kind === "tool" && !m.ok && /^(run_command|start_process)$/.test(m.name)) failing = failingProjectFile(m.output);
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

	/** The third read of a file that has not changed since the model last read it twice is answered once with that
	 *  fact and the current error with the lines around it (v18: 96 range reads of ExcelReader.java, each of an
	 *  unchanged file, while one test kept failing). Later reads of the same version are served normally. */
	private thirdReadAnswer(call: ToolCall): string | undefined {
		if (!/^(read_file|open_file)$/.test(call.name) && !(call.name === "file_editor" && String((call.input as { command?: unknown })?.command ?? "") === "view")) return undefined;
		const paths = pathsOfInput(call.input).map((p) => normWorkspacePath(p, this.deps.workspaceRoot));
		if (paths.length !== 1) return undefined;
		const p = paths[0]!;
		const inputs = toolInputsByCallId(this.state);
		const reads = this.state.messages.filter((m): m is Extract<typeof m, { kind: "tool" }> =>
			m.kind === "tool" && m.ok && /^(read_file|read_files|open_file|file_editor)$/.test(m.name) && !isWriteToolCall(m.name, inputs.get(m.callId))
			&& pathsOfInput(inputs.get(m.callId)).some((q) => normWorkspacePath(q, this.deps.workspaceRoot) === p)
			&& !this.writtenSince(p, m.seq));
		if (reads.length < 2) return undefined;
		const key = `${p}@${reads[0]!.seq}`;
		if (this.thirdReadNoted.has(key)) return undefined;
		this.thirdReadNoted.add(key);
		return `${WORKING_COPY_PREFIX}You have read ${p} ${reads.length + 1} times and it has not changed since. Rereading will not show anything new.\n${this.currentErrorWithContext()}`;
	}

	/** The latest check's first error, with the lines around it read from disk now. */
	private currentErrorWithContext(): string {
		const inputs = toolInputsByCallId(this.state);
		const model = [...this.state.messages].reverse().find((m): m is Extract<typeof m, { kind: "tool" }> => {
			if (m.kind !== "tool" || !/^(run_command|start_process)$/.test(m.name)) return false;
			const cmd = (inputs.get(m.callId) as { command?: unknown } | undefined)?.command;
			return typeof cmd === "string" && isVerificationCommand(cmd);
		});
		// The harness's own post-edit build counts too (nemotron adv-v10-plan-r11: "No build or test has run yet" right
		// after the harness build failed at line 70).
		const harness = this.state.harnessBuilds?.at(-1);
		const last = harness && (!model || harness.seq > model.seq) ? { seq: harness.seq, ok: harness.ok, output: harness.output ?? "" } : model;
		if (!last) return "No build or test has run yet: make your edit, then run the check.";
		if (last.ok) {
			// A passing build is not the latest fact when the harness ran the request's example after it (r15 T13: "The
			// latest check passed … finish if the task is done" while the example printed "Skipping row … '512KB'").
			const ex = this.state.requirements?.example;
			if (ex && !ex.ok && ex.seq > last.seq) {
				const first = ex.output.split("\n").map((l) => l.trim()).find((l) => l && !/StatusLogger|SLF4J|log4j|^WARNING:/i.test(l));
				const site = ex.site ? renderSite(ex.site) : "";
				return `The build passed, but the request's example then failed${first ? `: ${first.slice(0, 240)}` : ""}.${site}\nFix the code that leads there with an edit.`;
			}
			// "Passed" only when nothing is left: r15 T13 said "finish if the task is done" with 5 requirements NOT MET.
			const reqs = this.state.requirements;
			const unmet = reqs ? reqs.items.filter((r) => !isSettled(reqs.status[r.id]?.status)) : [];
			if (unmet.length) {
				return `The build passed, but ${unmet.length} requirement${unmet.length === 1 ? " is" : "s are"} not shown met yet:\n${unmet.slice(0, 6).map((r) => `- ${r.id} [${reqs!.status[r.id]?.status ?? "open"}] ${r.text.length > 100 ? `${r.text.slice(0, 99)}…` : r.text} — ${(reqs!.status[r.id]?.reason ?? "").slice(0, 160)}`).join("\n")}\nMake the change the first one needs.`;
			}
			return "Every check passed and every requirement is met. Finish if the task is done.";
		}
		const first = failureDigest(last.output, 1).lines[0];
		if (!first) return `The latest check failed (seq ${last.seq}) with no error line I can locate.`;
		const where = this.errorLocation(first);
		if (!where) return `The current error (latest check, seq ${last.seq}):\n${first}`;
		const text = this.deps.workspaceRoot ? readWorkspaceText(this.deps.workspaceRoot, where.path) : undefined;
		if (text === undefined) return `The current error (latest check, seq ${last.seq}):\n${first}`;
		const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
		const from = Math.max(1, where.line - 8);
		const to = Math.min(lines.length, where.line + 8);
		const body = lines.slice(from - 1, to).map((l, i) => `${from + i === where.line ? ">" : " "}${from + i}| ${l}`).join("\n");
		const fix = this.state.compileHints?.[last.seq]?.find((h) => h.line === where.line)?.fix;
		return `The current error (latest check, seq ${last.seq}):\n${first}\n\n${where.path} lines ${from}-${to} (the error line is marked >):\n${body}\n\n${fix ? `What it means: ${fix}\n` : ""}Fix this error with an edit, then run the check again.`;
	}

	/** File and line an error line names: a compiler `path:[l,c]`, or a test `Class.method:line`. */
	private errorLocation(line: string): { path: string; line: number } | undefined {
		const compile = /([\w./-]+\.(?:java|kt)):\[(\d+),\d+\]/.exec(line);
		if (compile) {
			const rel = compile[1]!.replace(/^.*?(?=(?:src|test)\/)/, "");
			return { path: rel, line: Number(compile[2]) };
		}
		const test = /\b([A-Z]\w*)\.\w+:(\d+)\b/.exec(line);
		if (test && this.deps.workspaceRoot) {
			const file = testFiles(this.deps.workspaceRoot).find((f) => f.split("/").pop() === `${test[1]}${path.extname(f)}`);
			if (file) return { path: file, line: Number(test[2]) };
		}
		return undefined;
	}

	/** A whole read of files the run's facts hold whole and unchanged is answered from that copy, once per file: the
	 *  text is already in the request, so executing the read only puts it in twice (nemotron adv-v10-plan-r4: turn 1
	 *  read four files the facts carried whole). A second read of the same file runs: a read is a request for the text,
	 *  and a model that asks twice is not served by a pointer (v17). Range reads always run. */
	/** The facts show these files whole and numbered: replace_lines may use those numbers while the file is unchanged
	 *  (nemotron adv-v10-plan-r21 T4: replace_lines 1-31 of the 31-line file the facts held, and T2's read answered from
	 *  them, was refused with "you have not been shown" it). */
	private noteFactsShown(files: ReadonlyArray<{ path: string; block: string }>): void {
		const root = this.deps.workspaceRoot;
		if (!root) return;
		for (const f of files) {
			const n = Number(/\(lines 1-(\d+) of \1\)/.exec(f.block.split("\n")[0] ?? "")?.[1] ?? 0);
			if (n) noteShownLines(root, f.path, 1, n);
		}
	}

	private factsReadAnswer(call: ToolCall): string | undefined {
		const input = (call.input ?? {}) as { path?: unknown; files?: unknown; command?: unknown };
		const isRead = /^(read_file|read_files|open_file)$/.test(call.name) || (call.name === "file_editor" && String(input.command ?? "") === "view");
		if (!isRead) return undefined;
		const facts = [...this.state.messages].reverse().find((m): m is Extract<typeof m, { kind: "user" }> => m.kind === "user" && !!m.factsFiles?.length);
		if (!facts) return undefined;
		const entries = Array.isArray(input.files) ? (input.files as Record<string, unknown>[]) : [input as Record<string, unknown>];
		if (entries.some((e) => e?.view_range !== undefined)) return undefined;
		const paths = entries.map((e) => normWorkspacePath(String(e?.path ?? ""), this.deps.workspaceRoot)).filter((p) => p.length > 0);
		if (!paths.length || paths.length !== entries.length) return undefined;
		const held = paths.map((p) => facts.factsFiles!.find((f) => (f.path === p || p.endsWith(`/${f.path}`)) && !factsHeldBack(this.state, f)));
		const wholeLines = (f: { block: string } | undefined) => Number(/\(lines 1-(\d+) of \1\)/.exec(f?.block.split("\n")[0] ?? "")?.[1] ?? 0);
		if (held.some((f) => !f || !wholeLines(f) || this.writtenSince(f.path, facts.seq))) return undefined;
		// A range read that spans the whole file is a whole read (nemotron adv-v10-plan-r5 asked for exactly 1-31 of a
		// 31-line file the facts held); a part of the file is a different question and runs.
		const covers = entries.every((e, i) => {
			const start = e?.start_line === undefined ? 1 : Number(e.start_line);
			const end = e?.end_line === undefined ? Infinity : Number(e.end_line);
			return start <= 1 && end >= wholeLines(held[i]);
		});
		if (!covers) return undefined;
		const inputs = toolInputsByCallId(this.state);
		const answeredBefore = this.state.messages.some((m) => m.kind === "tool" && m.output.startsWith(FACTS_READ_PREFIX)
			&& pathsOfInput(inputs.get(m.callId)).some((q) => paths.includes(normWorkspacePath(q, this.deps.workspaceRoot))));
		if (answeredBefore) return undefined;
		this.noteFactsShown(held as Array<{ path: string; block: string }>);
		const lines = held.map((f) => `${f!.path} (${/\(lines 1-(\d+) of/.exec(f!.block)?.[1]} lines)`).join(", ");
		return `${FACTS_READ_PREFIX}${lines} — shown whole in the Project facts messages above, and unchanged since the harness read it. That copy is the file's current text, with its line numbers; work from it. (Reading it again returns the same text.)`;
	}

	/** A whole read of a file whose current text is the run's own write_file call, still in the request with its
	 *  arguments (the last FULL_TURNS model turns), is answered with where that copy is, once per written version.
	 *  nemotron adv-v10-plan-r8 T4: reading the 304 lines it had just written put a second whole copy in the request
	 *  (60k → 74k chars). A range read runs: the model wants line numbers. */
	private writeCopyReadAnswer(call: ToolCall): string | undefined {
		const root = this.deps.workspaceRoot;
		const input = (call.input ?? {}) as { path?: unknown; files?: unknown; start_line?: unknown; end_line?: unknown; view_range?: unknown };
		if (!root || !/^(read_file|open_file)$/.test(call.name) || typeof input.path !== "string" || input.view_range !== undefined) return undefined;
		const rel = normWorkspacePath(input.path, root);
		const disk = readWorkspaceText(root, rel);
		if (disk === undefined) return undefined;
		const total = disk.split("\n").length - (disk.endsWith("\n") ? 1 : 0);
		const start = input.start_line === undefined ? 1 : Number(input.start_line);
		const end = input.end_line === undefined ? Infinity : Number(input.end_line);
		if (start > 1 || end < total) return undefined;
		const msgs = this.state.messages;
		for (let i = msgs.length - 1; i >= 0; i--) {
			const m = msgs[i]!;
			if (m.kind !== "assistant") continue;
			const write = m.toolCalls.find((c) => c.name === "write_file" && typeof (c.input as { path?: unknown })?.path === "string" && normWorkspacePath(String((c.input as { path: string }).path), root) === rel);
			if (!write) continue;
			const result = msgs.find((r): r is Extract<typeof r, { kind: "tool" }> => r.kind === "tool" && r.callId === write.callId);
			// Lines the harness left out are left out of the call as the request shows it, too: the text that landed is its text.
			const landed = this.state.fileChanges?.find((x) => x.callId === write.callId);
			const content = landed?.changes.find((c) => normWorkspacePath(c.path, root) === rel)?.content ?? (write.input as { content?: unknown }).content;
			if (!result?.ok || typeof content !== "string" || content !== disk || this.writtenSince(rel, Math.max(result.seq, landed?.seq ?? -1))) return undefined;
			const turnsAfter = msgs.slice(i + 1).filter((x) => x.kind === "assistant").length;
			if (turnsAfter >= FULL_TURNS) return undefined;
			const answered = msgs.some((x) => x.kind === "tool" && x.seq > result.seq && x.output.startsWith(`${WRITE_COPY_PREFIX}${rel} `));
			if (answered) return undefined;
			return `${WRITE_COPY_PREFIX}${rel} (${total} lines) — your write_file call at seq ${result.seq} holds its current text, unchanged since. Work from it. To see some lines with their numbers, read that range (start_line/end_line).`;
		}
		return undefined;
	}

	/** The same for a long file whose whole current text stands in an earlier result (a read, or the echo of an edit): it is
	 *  told once where that copy is. A short file is simply shown again: that costs less than a turn. */
	private heldCopyReadAnswer(call: ToolCall): string | undefined {
		const root = this.deps.workspaceRoot;
		const input = (call.input ?? {}) as Record<string, unknown>;
		if (!root || !/^(read_file|open_file)$/.test(call.name) || typeof input.path !== "string" || ["start_line", "end_line", "view_range"].some((k) => input[k] !== undefined)) return undefined;
		const rel = normWorkspacePath(input.path, root);
		const total = readWorkspaceText(root, rel)?.replace(/\n$/, "").split("\n").length ?? 0;
		if (total < 150) return undefined;
		const inputs = toolInputsByCallId(this.state);
		const recent = this.state.messages.filter((m) => m.kind === "assistant").at(-FULL_TURNS)?.seq ?? 0;
		const results = this.state.messages.filter((m): m is Extract<typeof m, { kind: "tool" }> => m.kind === "tool" && m.ok && m.seq > recent && pathsOfInput(inputs.get(m.callId)).some((p) => normWorkspacePath(p, root) === rel));
		const copy = results.filter((m) => m.output.includes(`(lines 1-${total} of ${total})`)).at(-1);
		if (!copy || this.writtenSince(rel, copy.seq) || results.some((m) => m.seq > copy.seq && m.output.startsWith(`${HELD_COPY_PREFIX}${rel} `))) return undefined;
		return `${HELD_COPY_PREFIX}${rel} (${total} lines) — the ${copy.name} result at seq ${copy.seq} shows its whole current text, with line numbers; nothing changed it since.`;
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
		// A read is a request for the text and gets it (v17: "unchanged… ask for the full text" answers sent the model
		// round 23 reads of one file). Repeated reads of an unchanged file are bounded by thirdReadAnswer instead.
		const ranges = entries.map((f) => {
			const r = f as { start_line?: unknown; end_line?: unknown };
			return typeof r.start_line === "number" || typeof r.end_line === "number" ? { start: Number(r.start_line ?? 1), end: r.end_line === undefined ? undefined : Number(r.end_line) } : undefined;
		});
		if (ranges.every((r) => r !== undefined) && paths.length === ranges.length) {
			const parts = paths.map((p, i) => rangeWorkingCopy(p, this.workingPinned.get(p) ?? [], ranges[i]!.start, ranges[i]!.end));
			for (const p of paths) this.pinnedServed.set(p, this.state.lastSeq);
			return `${WORKING_COPY_PREFIX}${parts.join("\n\n")}`;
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
		return `${PINNED_READ_PREFIX}${paths.join(", ")} is too long to repeat whole; its full text is in "Working files" at the start of this conversation (lines are current). Read a line range (start_line/end_line) to get those lines here.`;
	}

	private async gate(call: ToolCall): Promise<"done" | "stop" | "parallel" | "execute"> {
		// Working-files short-circuit (active only when the behavior pins): a read
		// of a file whose content is pinned and current is answered by the pin —
		// no execution, no refusal accounting, no repeat bookkeeping; steering
		// sees a satisfied read, not a reconstruction attempt.
		const pinnedRead = this.thirdReadAnswer(call) ?? this.factsReadAnswer(call) ?? this.writeCopyReadAnswer(call) ?? this.heldCopyReadAnswer(call) ?? this.pinnedReadAnswer(call);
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
			this.notRunCalls.add(call.callId);
			// Stopping the repeat says nothing about the command: a test that passed is not a failed one.
			const passed = this.isVerificationCall(call) && this.lastResultByCall.get(verdict.fingerprint)?.ok === true;
			await this.finish(call, passed, `Stopped: repeated tool calls (${verdict.reason}). ${this.heldResultNote(verdict.fingerprint, call)}${passed ? "" : "Change approach."}`.trimEnd());
			return "stop";
		}
		// The call runs, repeat or not: running a tool costs little, and a turn spent on an answer that nothing ran costs a lot.
		// What the repeat means is said beside it, and `finish` says when the result is the one it gave before.
		if (verdict.level !== "none") {
			await this.noteAll([{ rule: "loop.warn", text: `You are repeating ${call.name} (${verdict.reason}). ${prescriptionFor(verdict.reason, call.name, verdict.exact !== false)}` }]);
		}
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
		const beforeTool = await this.steering.run("beforeTool", { call, ledger: this.state.ledger, outcomes: this.state.outcomes, observedHash: (p: string) => this.observedHashes.get(normWorkspacePath(p, this.deps.workspaceRoot)), attachments: [...this.attachedPaths], callShapes: this.state.callShapes, observedWriteCalls: observedWriteCallIds(this.state), turn: this.state.counters.turns, available: this.offeredNames(), task: this.runTask(), builtByHarness: this.builtSinceEdit() });
		await this.noteAll(beforeTool.notes);
		if (beforeTool.notes.some((n) => n.rule === "implementation.verify-starvation")) this.starvedNotes++;
		if (beforeTool.verdict.kind !== "allow") {
			const why = beforeTool.verdict.kind === "deny" ? beforeTool.verdict.reason : `needs approval: ${beforeTool.verdict.question}`;
			await this.finish(call, false, `Refused by ${beforeTool.verdict.rule}: ${why}`);
			return "done";
		}
		// Every tier: a write carrying the harness's own history placeholder would replace real code with it.
		if (WRITE_ISH.has(call.name) && writeCarriesElisionMarker(call.input)) {
			await this.finish(call, false, `Refused by write.history-placeholder: this write contains "[${ELIDED_ARG_MARKER}: …]", a placeholder the harness puts in replayed history in place of long text — it is not file content. Nothing was written. Write the actual code; the file's current content is in Working files (or read_file it).`);
			return "done";
		}
		// Read before the write, since it asks what the file held until now; said after it (noteForbidden).
		if (this.forcingMode === "enforce" && this.deps.workspaceRoot && WRITE_ISH.has(call.name) && this.ruleMode("force.no-revert") !== "off") {
			const back = reintroducedForbidden(this.deps.workspaceRoot, this.runTask(), call.input);
			if (back) this.forbiddenBack.set(call.callId, back);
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
		// Taking a tool away is refusing the next call before it is made.
		if (capped === "strip" || (mode === "limited" && capped === "pause")) capped = "block";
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
		let history = this.state.history.filter((r) => !r.refused);
		// A task closed since is progress: the tests run for the next one are no repeat of those before (walk, java-warehouse:
		// six tasks closed one after another, and the sixth run of `mvn test` paused the run).
		const closed = this.lastTaskClosed();
		if (closed >= 0 && this.isVerificationCall(call)) {
			const before = new Set(this.state.messages.flatMap((m) => (m.kind === "tool" && m.seq < closed ? [m.callId] : [])));
			history = history.filter((r) => !before.has(r.callId));
		}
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
		if (ruleOffInArm(this.behavior.experimentArm, id)) return "off";
		return this.behavior.ruleSet?.modes.get(id) ?? (DEFAULT_OFF_RULES.has(id) ? "off" : "enforce");
	}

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

	/** Same command, same outcome, same first signal: the key the repeat ladder counts. */
	private verifyRepeatKey(command: string, ok: boolean, output: string): string {
		return `${command.replace(/^cd \S+ && /, "").replace(/\s+/g, " ").trim()}|${ok}|${firstSignalOf(output).slice(0, 200)}`;
	}

	private isVerificationCall(call: ToolCall): boolean {
		if (!SHELL_TOOL_NAMES.has(call.name)) return false;
		const cmd = (call.input as { command?: unknown } | undefined)?.command;
		return typeof cmd === "string" && analyzeShell(cmd, this.deps.workspaceRoot).roles.some((r) => r.role === "verify");
	}

	/** The program's runs by what they start and with what, so the same run is known under another echo or `2>&1`. */
	private programRuns = new Map<string, { ok: boolean; output: string; seq: number }>();

	/** A command that starts the project's program, without what does not change its output: a trailing `2>&1` and a last echo of
	 *  the exit code. Undefined for anything else: a server, a script or a test may well differ from run to run. */
	private programRunKey(call: ToolCall): string | undefined {
		if (!SHELL_TOOL_NAMES.has(call.name)) return undefined;
		const command = String((call.input as { command?: unknown } | undefined)?.command ?? "").trim();
		if (!this.requirementChecksOn || !programStartedBy(command)) return undefined;
		const echoes = /;\s*echo\s+"?[^";|&]*\$\??[^";|&]*"?\s*$/.test(command);
		// Without the echo the exit code is the command's own: the two answers read differently.
		return `${echoes ? "echo:" : ""}${command.replace(/;\s*echo\s+[^;|&]*$/, "").replace(/\s+2>&1\s*$/, "").replace(/\s+/g, " ").trim()}`;
	}

	/** The harness has built the code as it is now, or builds it itself after the edits of this turn. */
	private builtSinceEdit(): boolean {
		if (this.deps.postEditCheck && this.pendingBuildFiles.size && !this.buildUnavailable) return true;
		const build = this.state.harnessBuilds?.at(-1);
		return !!build && !verificationTimeline(this.state, toolInputsByCallId(this.state)).writes.some((w) => w.seq > build.seq && changesRun(w.path));
	}

	/** Whether any file changed after `seq`: a write of the run, or a change it observed. */
	private changedSince(seq: number): boolean {
		return verificationTimeline(this.state, toolInputsByCallId(this.state)).writes.some((w) => w.seq > seq) || (this.state.fileChanges ?? []).some((c) => c.seq > seq);
	}

	/** Calls answered without running (held result, loop stop): finish() must not store their text as a result. */
	private notRunCalls = new Set<string>();

	/** What the model is shown of a command's output where a note carries it. */
	private cleaned(command: string, output: string): string {
		return limitOutput(cleanCommandOutput(command, output.trim(), knownFiles(this.state, toolInputsByCallId(this.state))), HELD_LIMIT_CHARS);
	}

	private heldResultOutput(held: { ok: boolean; output: string }, call: ToolCall, prefix = HELD_PREFIX): string {
		// "It passed" is a build's or a test's word: a program that exits 0 may have printed the wrong thing (nemotron
		// adv-focus-r37: "it passed" over the output whose check had just failed).
		const command = String((call.input as { command?: unknown } | undefined)?.command ?? "");
		const how = SHELL_TOOL_NAMES.has(call.name) && !isCheckCommand(command, this.deps.workspaceRoot)
			? held.ok ? "it ran and exited 0, which says nothing about whether its output is right" : "it ended with an error"
			: verificationOutcomeHidden(held.output) || verificationExitCanBeMasked(command, held.output) ? "it did not show whether the build or the tests pass" : held.ok ? "it passed" : "it failed";
		// A short result goes back whole: it is cheap, and a digest can drop the one line that names the cause
		// (adv-nemotron-v2 T35: "Caused by: NoClassDefFoundError: org/apache/poi/..." was cut, leaving only
		// "Unable to initialize main class", and the model was told to change a command it could not diagnose).
		const original = held.output.trim();
		let body = original;
		// A result that quotes a file (an edit's "current content … <<< … >>>") is not build output: its message comes
		// before the quote and is kept whole. Digesting it picked `System.err.println(…)` lines out of the quoted file in
		// place of the line the message named (nemotron adv-v10-plan-r18 T12-T13: "line 109, exactly as written:" then four
		// unrelated lines).
		const quoted = original.indexOf("\n<<<\n");
		if (original.length > HELD_WHOLE_CHARS && quoted > 0) body = `${original.slice(0, quoted).trimEnd()}\n(That result went on to quote the file's current text, unchanged since.)`;
		else if (original.length > HELD_LIMIT_CHARS) {
			const digest = failureDigest(original, 6).lines.map((l) => l.trim()).filter(Boolean);
			const causes = original.split("\n").map((l) => l.trim()).filter((l) => CAUSE_LINE.test(l)).slice(0, 4);
			const lines = [...new Set([...digest, ...causes])];
			body = lines.length > 0 ? lines.join("\n") : limitOutput(original, HELD_LIMIT_CHARS);
		}
		return `${prefix} (${how}).${how === "it passed" ? " It will pass again until something changes." : " Change the code or the command before running it again."}\n${body}`;
	}

	/** The result of the last executed call with this fingerprint, as the note the model reads instead of a bare block. */
	private heldResultNote(fingerprint: string | undefined, call: ToolCall): string {
		const held = fingerprint ? this.lastResultByCall.get(fingerprint) : undefined;
		if (!held) return "";
		return `${this.heldResultOutput(held, call)}\n`;
	}

	/** What a command gave the last time, when nothing changed since and it gave the same again. */
	private sameAsBefore(call: ToolCall, ok: boolean, output: string): boolean {
		if (!SHELL_TOOL_NAMES.has(call.name) || this.notRunCalls.has(call.callId) || !output.trim()) return false;
		const key = this.programRunKey(call);
		const before = (key ? this.programRuns.get(key) : undefined) ?? this.lastResultByCall.get(callFingerprint(call.name, call.input));
		return !!before && before.ok === ok && !this.changedSince(before.seq) && withoutTimes(before.output) === withoutTimes(output.slice(0, RESULT_KEEP_CHARS));
	}

	/** Calls being written that put back what the request rules out, until their result is in. */
	private readonly forbiddenBack = new Map<string, NonNullable<ReturnType<typeof reintroducedForbidden>>>();
	private readonly forbiddenNoted = new Map<string, number>();

	/** The write went in, and it holds something the request rules out: said beside it, and the requirement stays open until
	 *  the code does without it. The second time the harness looks up how it is done otherwise. */
	private async noteForbidden(call: ToolCall, ok: boolean): Promise<void> {
		const back = this.forbiddenBack.get(call.callId);
		this.forbiddenBack.delete(call.callId);
		if (!back || !ok) return;
		const times = (this.forbiddenNoted.get(back.requirement) ?? 0) + 1;
		this.forbiddenNoted.set(back.requirement, times);
		await this.noteAll([{ rule: "force.no-revert", text: `The edit is written. It uses \`${back.name}\`, and the request says "${back.requirement}": that requirement stays open while the code uses it, also when the build passes.` }]);
		if (times === 2) await this.researchRequirementConcept(back.requirement, back.construct, `${times} writes: requirement: ${back.requirement}`);
	}

	private async finish(call: ToolCall, ok: boolean, output: string, usage?: Usage): Promise<void> {
		// Text hygiene at the single ingestion point: ANSI noise, progress redraws,
		// control characters and binary floods never reach the ledger — in a
		// stateless-replay architecture every byte is re-paid on every later turn.
		// Harness-authored messages pass through unchanged (already clean).
		output = normalizeOutput(output, { frequentLines: SHELL_TOOL_NAMES.has(call.name) }).text;
		const ran = { ok, output };
		const repeated = this.sameAsBefore(call, ok, output);
		if (this.forcingMode !== "off" || call.name === TASK_TOOL_NAMES.replace) ({ ok, output } = this.forceVerification(call, ok, output));
		if (repeated) output = this.heldResultOutput({ ok, output }, call, SAME_PREFIX);
		const known = SHELL_TOOL_NAMES.has(call.name) ? this.knownTests(String((call.input as { command?: unknown } | undefined)?.command ?? ""), ran.output, ran.ok) : undefined;
		if (known) output = `${known}\n${output}`;
		if (ok && call.name === "get_diagnostics") output = this.diagnosticsAgainstBuild(output);
		if (ok && WRITE_ISH.has(call.name)) {
			this.greenSinceLastWrite = false;
			this.lastWriteSource = pathsOfInput(call.input).some((p) => SOURCE_STEP_PATH.test(p));
			// Source files this run wrote: a passing build does not finish a write step while one of them still holds
			// a placeholder or working-out comment (nemotron r34: ReportGenerator's `// TODO` read empty; the step closed).
			for (const p of pathsOfInput(call.input)) if (SOURCE_STEP_PATH.test(p)) this.writtenSourcePaths.add(normWorkspacePath(p, this.deps.workspaceRoot));
		} else if (ok && SHELL_TOOL_NAMES.has(call.name)) {
			const cmd = String(((call.input ?? {}) as { command?: unknown }).command ?? "");
			if (isCheckCommand(cmd, this.deps.workspaceRoot) && !verificationExitCanBeMasked(cmd)) this.greenSinceLastWrite = true;
		}
		// Also when other edits of the call applied (nemotron adv-v10-plan-r23 T3–T4: edit 1 sent line 229 unchanged twice
		// while edit 2 applied, and the call counted as a success).
		if (WRITE_ISH.has(call.name) && /leaves the file exactly as it is|^Nothing changed: |are identical, so this edit changes nothing/.test(output)) {
			const input = (call.input ?? {}) as { path?: unknown; start_line?: unknown; end_line?: unknown };
			const same = (Array.isArray((input as { edits?: unknown }).edits) ? ((input as { edits: Array<{ old_text?: unknown; new_text?: unknown }> }).edits) : []).filter((e) => typeof e?.old_text === "string" && e.old_text === e.new_text).map((e) => e.old_text as string);
			const fix = typeof input.path === "string" ? noOpEditFix(this.state, toolInputsByCallId(this.state), input.path, Number(input.start_line) || undefined, Number(input.end_line) || undefined, same, this.deps.runId) : undefined;
			if (fix) output = `${output}\n${fix}`;
		}
		const envelope = normalizeToolResult({ toolExecutionId: call.callId, toolName: call.name, input: call.input, output, ok });
		// A refused call never executed — enforcement IS its resolution, so it must
		// not enter failure-resolution accounting as work waiting to be fixed. The
		// marker is derived at the single ingestion point from the harness-authored
		// prefixes rather than at each refusal call site.
		const refused = !ok && /^(Refused by|Blocked:)/.test(output);
		if (SHELL_TOOL_NAMES.has(call.name) && typeof (call.input as { command?: unknown } | undefined)?.command === "string") {
			// What each segment of the command is for, kept with the call so runs can be analysed by purpose.
			const command = String((call.input as { command: string }).command);
			const plan = analyzeShell(command, this.deps.workspaceRoot);
			await this.emit({ type: "shell.plan", callId: call.callId, command, roles: plan.roles.map((r) => ({ text: r.text, role: r.role, writes: r.writes, scratch: r.scratch })) });
		}
		const base = this.editBases.get(call.callId);
		this.editBases.delete(call.callId);
		const editBase = base && "hash" in base && this.recordedVersions.has(base.hash) ? { path: base.path, hash: base.hash } : base;
		await this.emit({ type: "tool.finished", ...(editBase ? { editBase } : {}), callId: call.callId, name: call.name, ok, output, ...(usage ? { usage } : {}), envelope, evidenceRef: envelope.evidenceRef, ...(refused ? { refused } : {}) });
		// The next move shows a failed edit's target lines numbered (failedEditMove): replace_lines must accept them.
		const editRegion = this.deps.workspaceRoot ? failedEditRegion(call.name, call.input, output) : undefined;
		if (editRegion) noteShownLines(this.deps.workspaceRoot!, editRegion.path, editRegion.from, editRegion.from + editRegion.lines.length - 1);
		// A call answered from the held result, or stopped by loop control, did not run: storing its text as the
		// call's result would wrap the previous answer again on every repeat (v2 T36: two nested "Not re-run" lines).
		const notRun = this.notRunCalls.delete(call.callId);
		if (!refused && !notRun) {
			// `| tail` ends with 0 whatever came before it.
			const undone = SHELL_TOOL_NAMES.has(call.name) && this.isVerificationCall(call) ? fetchFailure(output) : undefined;
			if (undone) this.toolDown = new ToolUnavailable(undone, String((call.input as { command?: unknown } | undefined)?.command ?? ""));
			const program = this.programRunKey(call);
			if (program) this.programRuns.set(program, { ok: ran.ok, output: ran.output.slice(0, RESULT_KEEP_CHARS), seq: this.state.lastSeq });
			// Not run at all, so the same command may run again.
			if (undone) this.lastResultByCall.delete(callFingerprint(call.name, call.input));
			else this.lastResultByCall.set(callFingerprint(call.name, call.input), { ok: ran.ok, output: ran.output.slice(0, RESULT_KEEP_CHARS), seq: this.state.lastSeq });
			await this.observeAfterCall(call, ok, output);
			if (SHELL_TOOL_NAMES.has(call.name) && this.isVerificationCall(call)) await this.recordProgress(call, ok, output);
			await this.reopenChecksAfterEdit(call, ok);
			await this.refreshRequirements();
			if (ok && SHELL_TOOL_NAMES.has(call.name) && this.isVerificationCall(call)) {
				await this.runRequestExample(call);
				if (this.requirementChecksOn) await this.runRequirementRunChecks();
			}
		}
		if (ok && call.name === "read_file") await this.pathFactsFromRead(call, output);
		if (ok && (call.name === "list_files" || call.name === "search_files")) await this.namedFileFacts(output);
		if (ok && WRITE_ISH.has(call.name) && !(call.name === "file_editor" && (call.input as { command?: string } | undefined)?.command === "view")) {
			await this.noteLeftovers(call);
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
			await this.noteRequirementConflicts();
		}
		this.planDocFromCall(call, ok, output);
		const after = await this.steering.run("afterTool", { call, ok, output, ledger: this.state.ledger, observedWrites: observedWritesOf(this.state, call.callId), observedHash: (p: string) => this.observedHashes.get(normWorkspacePath(p, this.deps.workspaceRoot)), turn: this.state.counters.turns, firstUserInput: this.runTask(), available: this.offeredNames(), unappliedDeclaration: (sym: string) => this.unappliedDeclaration(sym) });
		await this.noteAll(after.notes);
		await this.noteForbidden(call, ok);
		// "Build green, requirement still unmet" twice: the model does not know the approach — research it.
		// Before anything was written the requirement is unmet because the work has not begun.
		if (this.successfulMutations > 0 && after.notes.some((n) => n.rule === "implementation.done-criteria") && ++this.doneCriteriaNotes === 2) {
			const criterion = extractForbiddenIds(this.runTask())[0];
			if (criterion) await this.researchRequirementConcept(criterion.phrase.trim(), `new ${criterion.id.replace(/\(\)$/, "")}(`, `done-criteria unmet after 2 green builds: ${criterion.phrase.trim()}`);
		}
		if (this.forceNotes.length) {
			const notes = this.forceNotes;
			this.forceNotes = [];
			await this.noteAll(notes);
		}
		await this.noteSymbolFacts(call, ok, output);
		await this.noteRunClasspath(call, ok, output);
		await this.noteNeverThrown(call, ok, output);
		await this.noteExistingContracts(call, ok);
		await this.noteStructure(call, ok);
		await this.noteUnitConflicts(call, ok);
		await this.noteAssertionSources(call, output);
		await this.noteCompileHints(call, ok, output);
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
			if (isCheckCommand(cmd, this.deps.workspaceRoot) && !verificationExitCanBeMasked(cmd)) await this.harnessAcceptanceCheck(cmd);
		} else if (this.starvedNotes >= 2) {
			this.starvedNotes = 0;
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
	private static readonly DIVERGENCE_WRITES = new Set(["write_file", "edit_file", "undo_edit", "file_editor", "append_file", "insert_lines", "replace_lines", "apply_patch", "rename_symbol", "run_command", "start_process"]);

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
		// The harness picks the task, so what the model does belongs to it: a look at the program's output was "Unplanned
		// work" four times in adv-focus-r10, a task of its own on the board each time.
		if (this.taskFocusOn && focusOf(this.state.ledger, this.state.requirements, this.deps.runId)) return;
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
		if (soft && !this.planStands()) {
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
		// With one task at a time, only that one opens: r10 had t2 to t7 in progress together, all on one file.
		const only = this.taskFocusOn ? focusOf(this.state.ledger, this.state.requirements, this.deps.runId)?.active.id : undefined;
		const runTasks = () => (only ? [only] : tasksOfRun(this.state.ledger, this.deps.runId));
		// Steps only move on tasks that are actually running — a dep-blocked
		// task can't start, so its steps can't either (keeps startedSeq honest).
		const running = async (id: string): Promise<boolean> => {
			const task = this.state.ledger.tasks[id];
			if (!task || task.status === "done" || task.status === "blocked") return false;
			if (task.status === "in_progress") return true;
			// Set aside: it starts again only when its turn comes (settleTask).
			if (task.parked) return false;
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
				// No cascade: a call is evidence only for the step whose signal it matches. Signal-free steps before it
				// carry no criterion of their own, so they close on the model's claim (task_step_update, task_update
				// done, or the stop-time round), never on another step's call.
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
				const since = Math.max(task.createdSeq ?? 0, this.runStartSeqOfRun());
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
				if (!(await this.requirementsAllowClose(task))) continue;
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
	/** The last result per call fingerprint, as the call gave it: what a repeat is compared with. */
	private readonly lastResultByCall = new Map<string, { ok: boolean; output: string; seq: number }>();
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
				if (cmd && isCheckCommand(cmd, this.deps.workspaceRoot) && !verificationOutcomeHidden(e.output) && e.seq > failedVerificationSeq) failedVerificationSeq = e.seq;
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
	/** A write step is written, not done, until a build passes after it: the step closes on that build. A pathless
	 *  write signal waits when the latest write was source code (nemotron adv-v10-plan-r7: "Rewrite
	 *  ThreadEstimator.java…" had a pathless write_file signal, and closed on a write that did not compile). */
	private awaitingGreen(step: Task["steps"][number]): boolean {
		const signal = step.signal;
		if (signal && WRITE_ISH.has(signal.tool)) {
			// Placeholders or working-out left in the step's file (or in any source file the run wrote, for a pathless
			// signal) hold the step whatever the build says: a passing build is not a finished step while `// TODO` is there.
			const held = signal.path ? [normWorkspacePath(signal.path, this.deps.workspaceRoot)] : [...this.writtenSourcePaths];
			if (held.some((p) => this.leftoversOf(p).length)) return true;
		}
		if (this.forcingMode !== "enforce" || this.greenSinceLastWrite) return false;
		if (!signal || !WRITE_ISH.has(signal.tool)) return false;
		return signal.path ? SOURCE_STEP_PATH.test(signal.path) : this.lastWriteSource;
	}
	/** Source paths (workspace-relative) this run has written, for the leftovers hold on pathless write steps. */
	private writtenSourcePaths = new Set<string>();
	/** Whether the latest successful write touched a source file (see awaitingGreen). */
	private lastWriteSource = false;
	/** The board's next open step — the reason every forced intervention names. */
	private firstOpenStep(): string | undefined {
		// One task is up: the first open step of the board may belong to a later one.
		const up = this.focus()?.active;
		return up ? up.steps.find((s) => s.status !== "done" && s.status !== "failed")?.text : this.openStepTexts()[0];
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
		if (!command || !isCheckCommand(command, this.deps.workspaceRoot)) return;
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
				if (this.state.ledger.tasks[id]?.status === "done" && !(await this.reopenTask(id))) break;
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
		if (!command || !isCheckCommand(command, this.deps.workspaceRoot) || verificationOutcomeHidden(output)) return;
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
		// Only a name missing on a library type (or a type nobody declares) is a documentation question; a wrong
		// member on String or an undeclared local is not "off the classpath" (solar adv-v11 T36).
		if (researchAvailable && count === afterFailures && !ep.rules.has("research.suggest") && /cannot find symbol|package \S+ does not exist|cannot be resolved|Cannot find (name|module)|has no exported member/.test(output) && hasUnknownApiError(output, workspaceDeclarations(this.deps.workspaceRoot))) {
			const symbol = extractUnresolvedSymbols(output)[0]?.symbol;
			const canSearch = this.turnTools.has("web_search") && !this.searchUnavailable();
			await this.noteAll([{ rule: "research.suggest", text: `The same unresolved-symbol error has repeated ${count} times${symbol ? ` (${symbol})` : ""}: that name is not on the project's classpath as written. Check the real signatures in the Facts section${canSearch ? `, and if you need the library's documentation for the right class or method, look it up with web_search (for example "<library> <class> <method> javadoc")` : ""}. Use an API that exists, not a guess.` }]);
			return;
		}
		// Harness-side web research, once per signature and capped per run (both read from the log). Language-
		// rule and assertion failures are not knowledge gaps the web can fill (audit F2) — they skip this rung.
		if (researchAvailable && count === afterFailures && !ep.researched && !webResearchUseless(output, workspaceDeclarations(this.deps.workspaceRoot)) && ep.runResearch < perRun) {
			this.researchedSignatures.add(signature);
			if (await this.libraryFirst(`${extractUnresolvedSymbols(output).map((s) => (s.symbol ?? "").split(".").pop()).join(" ")}\n${this.runTask()}`)) return;
			this.researchRuns = ep.runResearch + 1;
			const sites = extractUnresolvedSymbols(output);
			const commandCore = command.replace(/^\s*cd\s+\S+\s*&&\s*/, "").split("|")[0].trim();
			const subject = sites[0]?.symbol
				?? (/[a-z][\w]*(\.[A-Za-z][\w]*){2,}/.exec(output)?.[0])
				?? (/[A-Z][\w]+(\.[A-Z][\w]+)+/.exec(output)?.[0])
				?? commandCore.split(/\s+/).slice(0, 3).join(" ");
			const errorLines = output.split("\n").filter((l) => /error|cannot|symbol|failed/i.test(l)).slice(0, 5).join("\n");
			const goal = (this.state.messages.find((m): m is Extract<import("./projections").Message, { kind: "user" }> => m.kind === "user" && m.seq > this.runStartSeq)?.text ?? "").slice(0, 300);
			const language = languageNamedIn(`${command}\n${output}`);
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
			} else if (e.type === "user.question" && e.about !== "continue" && start !== undefined && e.seq >= start) {
				// A continue question (budget, turn limit) is about spending, not about this failure.
				asked = true;
			} else if (e.type === "tool.finished") {
				const call = calls.get(e.callId);
				if (!call) continue;
				if (e.ok && WRITE_ISH.has(call.name)) for (const p of writeTargetPaths(call.input)) written.add(this.deps.workspaceRoot ? normWorkspacePath(p, this.deps.workspaceRoot) : p);
				if (!SHELL_TOOL_NAMES.has(call.name)) continue;
				const cmd = String((call.input as { command?: unknown } | undefined)?.command ?? "");
				if (!cmd || !isCheckCommand(cmd, this.deps.workspaceRoot) || verificationFamily(cmd) !== family) continue;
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
		if (!this.researchedSignatures.has(signature) && (await this.libraryFirst(`${requirement}\n${this.runTask()}`))) { this.researchedSignatures.add(signature); return; }
		const research = this.deps.research;
		const perRun = this.behavior.control?.guidance.researchPerRun ?? 3;
		if (!research || perRun <= 0 || this.researchRuns >= perRun || this.researchedSignatures.has(signature)) return;
		this.researchedSignatures.add(signature);
		this.researchRuns++;
		const task = this.runTask();
		// The task usually names the intended approach ("Use Apache POI streaming/XSSF event reader APIs…").
		const approach = task.split(/(?<=[.!?])\s+/).find((s) => /\b(use|using|via|with)\b/i.test(s) && /[A-Z][\w]+|api|library|reader|stream/i.test(s)) ?? task.slice(0, 200);
		const language = languageNamedIn(`${task}\n${construct}`) ?? (this.deps.workspaceRoot ? languageOf(entryFile(this.deps.workspaceRoot, workspaceFiles(this.deps.workspaceRoot)) ?? "")?.id : undefined);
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
		if (result?.facts && !wrongDirection(task, result.facts))
			await this.noteAll([{ rule: "research.facts", text: `From a web search on doing this without \`${forbiddenId ? forbiddenName(forbiddenId, construct) : construct}\` (the task says: "${requirement}"). It may be about something else or another version, so take a name from it only when the project's library has it: ${result.facts}${result.citations.length ? ` Sources: ${result.citations.join(", ")}` : ""}` }]);
	}

	/** What the project's own libraries have for the text and no source uses yet, shown in place of a web search: it is the
	 *  installed version, with the library's own example. At most twice a run. */
	private async libraryFirst(text: string): Promise<boolean> {
		const root = this.deps.workspaceRoot;
		if (!root || !this.isWritable() || (this.noteRuleTotals.get("library.beside") ?? 0) >= 2) return false;
		const shown = this.state.messages.flatMap((m) => (m.kind === "system" && (m.rule === "library.guide" || m.rule === "library.beside") ? [m.text] : []));
		// Never the class the task wants gone.
		const done = new Set([...shown.flatMap(guideNames), ...extractForbiddenIds(this.runTask()).map((f) => f.id.replace(/\(\)$/, ""))]);
		for (const { language, sources } of this.languagesWith("guide")) {
			const guide = await language.guide!(root, text, sources, done, true).catch(() => undefined);
			if (guide?.names.length && !shown.includes(guide.text)) { await this.noteAll([{ rule: "library.beside", text: guide.text.replace(/^New to this project: /, "Not used by this project yet: ") }]); return true; }
		}
		return false;
	}

	/** Done-criteria notes seen this run ("build green, requirement still unmet"). */
	private doneCriteriaNotes = 0;
	/** Missing classes already explained by a run.classpath note this run. */
	private runClasspathNoted = new Set<string>();

	/** A `java -cp …` run that dies on a class from a declared dependency gets the fact and the corrected command:
	 *  which jar holds the class, and the model's own command with the dependency classpath added. Once per class. */
	private async noteRunClasspath(call: ToolCall, ok: boolean, output: string): Promise<void> {
		if (ok || !SHELL_TOOL_NAMES.has(call.name) || !this.deps.workspaceRoot) return;
		// The corrected command asks Maven for the classpath, so it is no use to a project another tool builds.
		if (!existsSync(path.join(this.deps.workspaceRoot, "pom.xml"))) return;
		const missing = missingClassOf(output);
		if (!missing || this.runClasspathNoted.has(missing)) return;
		const command = String(((call.input ?? {}) as { command?: unknown }).command ?? "");
		const corrected = withDependencyClasspath(command, path.delimiter);
		if (!corrected) return;
		const index = await classpathIndex(this.deps.workspaceRoot).catch(() => undefined);
		const jar = index?.classes.get(missing);
		// Only a verified fact: the class must come from the project's resolved dependency classpath.
		if (!jar) return;
		this.runClasspathNoted.add(missing);
		await this.noteAll([
			{
				rule: "run.classpath",
				text: `The program did not start: ${missing} comes from the dependency ${path.basename(jar)}, which is not on your -cp. Maven keeps dependencies in the local repository, not in target/classes. Run it with the dependency classpath added (your command, unchanged otherwise):\n${corrected}`,
			},
		]);
	}

	/** Workspace text of a file before a write, keyed by call, so the structure check can compare. */
	private structureBefore = new Map<string, { rel: string; text: string | undefined }>();
	private structureNotes = 0;

	private snapshotForStructure(call: ToolCall): void {
		if (!this.deps.workspaceRoot || !WRITE_ISH.has(call.name)) return;
		this.originalsSince ??= this.state.lastSeq;
		const input = call.input as { path?: unknown } | undefined;
		if (typeof input?.path !== "string") return;
		const rel = normWorkspacePath(input.path, this.deps.workspaceRoot);
		const text = readWorkspaceText(this.deps.workspaceRoot, rel);
		this.structureBefore.set(call.callId, { rel, text });
		if (text === undefined && !this.originals.has(rel)) this.absentBefore.add(rel);
		if (text !== undefined && !this.originals.has(rel) && !this.createdByRun().has(rel)) this.originals.set(rel, text);
	}

	/** Which tests a file held before the run's first write to it, kept in the log: whose test fails is known from it. */
	private async noteTestsBefore(call: ToolCall): Promise<void> {
		const before = this.structureBefore.get(call.callId);
		const reqs = this.requirementsOfRun();
		const names = before && languageOf(before.rel)?.tests?.names;
		if (!before || !names || !reqs || reqs.testsBefore?.[before.rel] || !isTestSourcePath(before.rel)) return;
		const made = before.text === undefined || this.createdByRun().has(before.rel);
		// Changed by a command of the run already: what it held before that is not known.
		if (!made && verificationTimeline(this.state, toolInputsByCallId(this.state)).writes.some((w) => normWorkspacePath(w.path, this.deps.workspaceRoot) === before.rel)) return;
		await this.emit({ type: "tests.before", path: before.rel, names: made ? [] : names(before.text!) });
	}

	/** What no test's name speaks of any more, per requirement, since an edit took tests out. */
	private readonly untested = new Map<string, { words: string[]; gone: string[] }>();

	/** A quiet run prints nothing when it passes, and the model went looking for the number (nemotron excel-focus-r5 T56-T74). */
	private testCount(): string {
		const n = this.deps.workspaceRoot ? this.testNamesNow().length : 0;
		return n ? ` (${n} test${n === 1 ? "" : "s"} in the project's files)` : "";
	}

	/** The run of all the project's tests that passed on the code as it is now. */
	private greenTests(): CheckRun | undefined {
		const ctx = this.checkContext();
		const told = ctx.runs.filter((r) => runsTests(r.command) && testFilter(r.command) === undefined && r.seq > ctx.lastEditSeq && !r.masked && (provesPass(r) || provesFail(r)));
		return told.length && provesPass(told.at(-1)!) ? told.at(-1) : undefined;
	}

	/** Said in front of a test run that did not tell: its filter matched nothing, or its shell line hides the exit. */
	private knownTests(command: string, output: string, ok: boolean): string | undefined {
		if (!runsTests(command) || testFilter(command) !== undefined) return undefined;
		// Quiet and green: how many ran is in no line of it.
		if (ok && provesPass({ seq: this.state.lastSeq, command, ok, output, masked: verificationExitCanBeMasked(command, output) }) && !/\b\d+\s+(?:tests?|pass\w*)\b|\b(?:tests?|pass\w*)[ :]+\d|Tests run/i.test(output)) { const n = this.testCount(); return n ? `Every test passes${n}; this command prints no count.` : undefined; }
		if ((!verificationOutcomeHidden(output) && !verificationExitCanBeMasked(command, output)) || failedTests(output).length) return undefined;
		const green = this.greenTests();
		return green && `The tests pass on this code: \`${shortCommand(green.command)}\` passed (seq ${green.seq}) and nothing has changed since${this.testCount()}. This command's own output does not show it.`;
	}

	/** The names of the tests the project has now. */
	private testNamesNow(): string[] {
		const root = this.deps.workspaceRoot!;
		return workspaceFiles(root).filter((f) => isTestSourcePath(f) && languageOf(f)?.tests).flatMap((f) => languageOf(f)!.tests!.names(readWorkspaceText(root, f) ?? ""));
	}

	/** An edit took out the last test about a part of the request: said as it is, the edit stays. The model had replaced both
	 *  formula tests, red for ten turns, with tests of plain values, and the request's formula part was untested from then on
	 *  without a word (nemotron excel-focus-r4 T67). */
	private async noteTestsRemoved(rel: string, before: string, after: string): Promise<void> {
		const names = isTestSourcePath(rel) ? languageOf(rel)?.tests?.names : undefined;
		if (!names) return;
		const kept = new Set(names(after));
		const gone = names(before).filter((n) => !kept.has(n));
		if (!gone.length) return;
		const left = this.testNamesNow();
		const lost = (this.requirementsOfRun()?.items ?? []).filter((r) => r.id !== "done").flatMap((r) => { const words = wordsLost(r.text, gone, left); return words.length ? [{ r, words, tests: gone.filter((n) => wordsLost(r.text, [n], left).length) }] : []; });
		if (!lost.length) return;
		for (const l of lost) this.untested.set(l.r.id, { words: l.words, gone: l.tests });
		const tests = [...new Set(lost.flatMap((l) => l.tests))];
		const red = new Set(failedTests(this.checkContext().runs.filter((r) => runsTests(r.command) && provesFail(r)).at(-1)?.output ?? "").map((f) => f.name));
		const plain = (n: string) => n.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
		const redNow = new Set([...red].map(plain));
		const wereRed = tests.filter((n) => redNow.has(plain(n)));
		await this.emit({
			type: "steer.note",
			rule: "tests.removed",
			text: `Your edit to ${rel} took out ${tests.map((t) => `\`${t}\``).join(", ")}${wereRed.length ? ` (${wereRed.length === tests.length ? "" : `${wereRed.map((t) => `\`${t}\``).join(", ")} `}red in the last test run)` : ""}. No test is left whose name speaks of ${lost.map((l) => `${l.words.map((w) => `\`${w}\``).join(", ")}, which ${l.r.id} asks for: "${docUpTo(l.r.text, 400)}"`).join("; and none of ")} The edit stands. Unless another test shows that part under another name, nothing does now.`,
		});
	}

	/** An edit that changes a file's bracket balance, drops a declaration or an import, or leaves a
	 *  string/comment open gets a note naming the change, before the model's next turn. Notes only. */
	private async noteStructure(call: ToolCall, ok: boolean): Promise<void> {
		const before = this.structureBefore.get(call.callId);
		this.structureBefore.delete(call.callId);
		if (!ok || !before || !this.deps.workspaceRoot) return;
		const after = readWorkspaceText(this.deps.workspaceRoot, before.rel);
		if (after === undefined || after === before.text) return;
		await this.noteTestsRemoved(before.rel, before.text ?? "", after);
		// Syntax is a fact about the file as it now stands, so it is checked whole and on every write:
		// an edit that leaves brackets unmatched is named with its line, even when the file was already off.
		const syntax = fileSyntaxIssues(before.rel, after);
		// The cap bounds notes about an edit's shape, never the build check: adv-solar-v1 hit it at T13 and the
		// next 25 writes over 72 turns were never built or logged.
		// A syntax error does not skip the build: javac's errors, with their hints and numbered lines, become the next
		// move. Skipping it left r14 T4-T10 with "not built yet" as the next move while the file stayed broken.
		const built = !!this.deps.postEditCheck && compiledByProject(this.deps.workspaceRoot, before.rel);
		if (built) this.pendingBuildFiles.add(before.rel);
		// A method that keeps its name and changes shape, while existing tests call it with the old shape: name
		// the decision once, before the next write. Every later rewrite then answers the same decision.
		if (/\.java$/i.test(before.rel) && !isTestSourcePath(before.rel)) await this.noteSignatureConflicts(before.rel, before.text ?? "", after);
		// A syntax error is the file's current state, like a failing build: never capped. Where the harness builds the
		// file, the build reports it (with the corrected line where certain), so the note would only say it twice.
		if (syntax.length && !built) {
			await this.emit({
				type: "steer.note",
				rule: "implementation.syntax",
				text: `Your edit to ${before.rel} left a syntax error: ${syntax.join("; ")}. Fix that before anything else; the build will fail until it is repaired.`,
			});
		}
		// Structural drift is reported against the file's previous state. When the syntax note already names
		// the bracket imbalance, the bracket-count clause would repeat it, so only the other clauses stay.
		const structural = structureIssues(before.rel, before.text, after).filter((i) => !syntax.length || !/differ by/.test(i));
		if (structural.length && this.structureNotes < 8) {
			this.structureNotes++;
			await this.emit({
				type: "steer.note",
				rule: "implementation.structure",
				text: `Your edit to ${before.rel} changed its structure: ${structural.join("; ")}. Check that this is what you meant; the build will confirm it.`,
			});
		}
		// The build is not run per file (queued above): the model often edits several files in one batch, and a compile
		// between two of them reports the half-finished state as failures. flushPostEditBuild runs it once per batch.
	}

	private signatureNoted = new Set<string>();
	private signatureNotes = 0;
	/** Per file, the shape each method was last seen with in this run. */
	private signaturesSeen = new Map<string, Map<string, string[]>>();

	/** Signature changes that existing tests pin get one decision note per method per run (capped). */
	/** Files this run created: their own text is not the shape any existing test was written against. */
	private createdInRun = new Set<string>();
	private async noteSignatureConflicts(file: string, before: string, after: string): Promise<void> {
		if (!this.deps.workspaceRoot) return;
		if (!before.trim()) this.createdInRun.add(file);
		if (this.createdInRun.has(file)) return;
		let known = this.signaturesSeen.get(file);
		if (!known) {
			// First sight of the file: its pre-write text is the shape the existing tests were written against. A file the
			// run created has no such text, so nothing in it is pinned (review of r39: the model's own first test file
			// became "existing tests" whose expectations it had to keep).
			known = new Map<string, string[]>();
			if (before.trim()) rememberSignatures(known, before);
			this.signaturesSeen.set(file, known);
		}
		const changes = signatureChanges(known, after);
		rememberSignatures(known, after);
		if (this.signatureNotes >= 4) return;
		for (const change of changes) {
			// Keyed by the new shape too: a second switch of the same method is a second open decision (adv-solar-v4 T19, T33).
			const key = `${file}#${change.name}#${change.after}`;
			if (this.signatureNoted.has(key)) continue;
			this.signatureNoted.add(key);
			const owner = sourceName(file)!;
			const was = paramCount(change.before);
			const now = paramCount(change.after);
			const calls = testCallsOf(this.deps.workspaceRoot, change.name, 4, owner, was !== now ? now : undefined);
			if (!calls.length) continue;
			this.signatureNotes++;
			await this.emit({
				type: "steer.note",
				rule: "implementation.signature-conflict",
				text: signatureConflictText(file, { ...change, calls }),
			});
			if (this.signatureNotes >= 4) return;
		}
	}

	/** A/B arm "minimal": the text of every file the run changed at its last passing build, and how many builds have
	 *  failed since. Two failing builds in a row with no pass between them restore that text: the model's latest edits
	 *  are not folded into a broken state (nemotron adv-r17 review: a rewrite of the working parser broke the build). */
	private readonly rollbackPaths = new Set<string>();
	private rollbackGreen = new Map<string, string>();
	private redBuilds = 0;

	private redErrors?: number;

	/**
	 * Repeated replies and oversized replies (nemotron adv-pkg-r41: the same "the errors are at lines 103, 106, 107" reply in
	 * turns 324–339, and one 126k-character reply with no call). Text is compared by its words, so the wording can change
	 * and still count. Returns true when the run paused.
	 */
	private async checkReplyRepetition(response: { text: string; toolCalls: readonly unknown[] }): Promise<boolean> {
		const text = response.text.trim();
		// Any reply, with or without a call: the output tokens are spent either way (nemotron adv-pkg-r42 seq 241: 99k
		// characters with a run_command call went unnoted).
		if (text.length > OVERSIZED_REPLY_CHARS) {
			await this.emit({
				type: "steer.note",
				rule: "provider.oversized-reply",
				text: `Your last reply was ${text.length.toLocaleString("en-US")} characters${response.toolCalls.length ? "" : " with no tool call"}. The build output and the Next line already hold the facts: make the call that Next names.`,
			});
		}
		if (text.length < REPEAT_MIN_CHARS) return false;
		const words = new Set(text.toLowerCase().match(/[a-z_]{3,}/g) ?? []);
		const similar = (a: Set<string>, b: Set<string>) => {
			let both = 0;
			for (const w of a) if (b.has(w)) both++;
			const union = a.size + b.size - both;
			return union > 0 && both / union >= REPEAT_SIMILARITY;
		};
		// Alike answers that each closed a task are answers to different questions (walk, java-warehouse).
		const closed = this.lastTaskClosed();
		if (closed > this.repliesSince) {
			this.repliesSince = closed;
			this.replyWords = [];
			this.repeatedReplies = 0;
		}
		const alike = this.replyWords.filter((prev) => similar(prev, words)).length;
		this.replyWords = [...this.replyWords, words].slice(-3);
		if (alike < 2) {
			this.repeatedReplies = 0;
			return false;
		}
		this.repeatedReplies++;
		if (this.repeatedReplies === 2) {
			await this.emit({
				type: "steer.note",
				rule: "loop.repeated-reply",
				text: "Your last replies say the same thing. Stop restating the errors: the build output and the Next line already hold them. Make the edit or the check that Next names.",
			});
		}
		if (this.repeatedReplies >= 4) {
			await this.pause("repeated replies: no new call in several turns");
			return true;
		}
		return false;
	}

	private async rollbackAfterBuild(files: readonly string[], verdict: { ok: boolean; output: string }, fixes: ReadonlyArray<{ path: string; line: number; error: string; fix: string; source?: string }> = []): Promise<void> {
		const root = this.deps.workspaceRoot;
		if (!root) return;
		for (const f of files) this.rollbackPaths.add(f);
		if (verdict.ok) {
			this.redBuilds = 0;
			this.redErrors = undefined;
			this.rollbackGreen = new Map([...this.rollbackPaths].flatMap((p) => {
				const t = readWorkspaceText(root, p);
				return t === undefined ? [] : [[p, t] as const];
			}));
			return;
		}
		this.redBuilds++;
		// A repair that leaves fewer errors than the build before it is progress, not a second failure: it keeps the change
		// being repaired (nemotron adv-v10-plan-r28 T32: 4 errors on one regex line became 2, the rollback undid the whole
		// readXlsx edit with them, and T34 re-sent it with the same 2 errors).
		const errorCount = buildErrors(verdict.output).length;
		const repairing = this.redErrors !== undefined && errorCount > 0 && errorCount < this.redErrors;
		this.redErrors = errorCount || undefined;
		if (repairing) this.redBuilds = 1;
		if (this.redBuilds < 2 || this.rollbackGreen.size === 0) return;
		const restored: string[] = [];
		for (const [p, text] of this.rollbackGreen) {
			if (readWorkspaceText(root, p) === text) continue;
			writeFileSync(path.join(root, p), text);
			restored.push(p);
		}
		this.redBuilds = 0;
		this.redErrors = undefined;
		if (!restored.length) return;
		// The restore is a file change like any other: logged with the text (Working files re-pins it, earlier reads go
		// stale), marked as the harness's own so it is not reported as an outside edit.
		const observer = this.deps.workspaceObserver;
		const seen = observer ? await observer.observe(restored, this.observeContentCap()).catch(() => [] as import("./policies/workspace").FileObservation[]) : [];
		const priorText = new Map(restored.map((p) => [p, this.observedText.get(p)] as const));
		for (const o of seen) {
			const key = normWorkspacePath(o.path, root);
			this.observedHashes.set(key, o.exists ? o.hash ?? null : null);
			if (o.exists && typeof o.content === "string") this.observedText.set(key, o.content);
			else this.observedText.delete(key);
		}
		await this.emit({ type: "workspace.changed", by: "harness", changes: restored.map((p) => ({ path: p, kind: "modified" as const, ...(seen.find((o) => normWorkspacePath(o.path, root) === p)?.hash ? { hash: seen.find((o) => normWorkspacePath(o.path, root) === p)!.hash! } : {}), content: this.rollbackGreen.get(p)!, ...(priorText.get(p) !== undefined ? lineStats(priorText.get(p)!, this.rollbackGreen.get(p)!) : {}) })) });
		// The build runs again on the restored text, so the request states its real result, not the failure it replaced.
		let again: { ok: boolean; output: string; command?: string } | undefined;
		const started = Date.now();
		try {
			again = await this.deps.postEditCheck?.();
		} catch {
			again = undefined;
		}
		if (again) {
			this.harnessRed.set("build", !again.ok);
			await this.emit({ type: "harness.check", check: "build", files: restored, ...(again.command ? { command: again.command } : {}), ok: again.ok, durationMs: Date.now() - started, ...(!again.ok ? { output: limitOutput(again.output) } : {}) });
		}
		const now = again ? (again.ok ? " The build was run again on it and passes." : " The build was run again on it and still fails; its errors are in the next move.") : "";
		await this.emit({
			type: "steer.note",
			rule: "implementation.rollback",
			text: `The build failed on two edits in a row, so ${restored.join(", ")} ${restored.length === 1 ? "is" : "are"} back to the text they had when the build last passed; the failing edits are not in ${restored.length === 1 ? "that file" : "those files"} now.${now} Make the next change against that text, as a smaller step.${rolledBackFailure(verdict.output, fixes)}`,
		});
	}

	/** One task at a time (planning/taskFocus.ts): the harness closes the active task when its requirements are shown
	 *  met, and sets a task aside when it stops moving on code that builds. The files are the model's: they stay as it
	 *  left them. */
	private get taskFocusOn(): boolean {
		return this.requirementChecksOn && this.behavior.control?.planning?.factsFirst === "on" && this.behavior.boardControl !== "none";
	}

	/** Each file's text before the run first wrote it. */
	private readonly originals = new Map<string, string>();
	/** From here on `originals` is known; a file the run changed earlier (before a resume) is not in it as it was. */
	private originalsSince: number | undefined;
	private comparedAt = -1;
	/** Lines of the old code the model was told have no counterpart, and how often. */
	private readonly goneTold = new Map<string, number>();

	/** The project's own tests on the code before the run and now, once per change, when the tests are green and code that was
	 *  there has been changed: what they do not assert is shown where it differs, for the model to hold against the request. */
	private async compareRework(): Promise<void> {
		const root = this.deps.workspaceRoot;
		const { lastEditSeq } = this.checkContext();
		const reqs = this.requirementsOfRun();
		const command = this.projectTests();
		if (!root || !this.deps.verifier || !command || !reqs || this.comparedAt === lastEditSeq || !this.greenTests()) return;
		if (!this.allMet() && !reqs.items.some((r) => reqs.status[r.id]?.reason.startsWith(COMPARE_FIRST))) return;
		this.comparedAt = lastEditSeq;
		const start = this.runStartSeqOfRun();
		const writes = verificationTimeline(this.state, toolInputsByCallId(this.state)).writes.filter((w) => w.seq > start);
		const made = this.createdByRun();
		const paths = [...new Set(writes.map((w) => normWorkspacePath(w.path, root)))];
		// Changed by a command, or before this session took the run up: what it was is not known.
		if (paths.some((p) => !made.has(p) && (!this.originals.has(p) || writes.some((w) => w.seq < (this.originalsSince ?? 0) && normWorkspacePath(w.path, root) === p)))) return;
		const isTest = (p: string) => isTestSourcePath(p) || !!languageOf(p)?.tests?.names(readWorkspaceText(root, p) ?? "").length;
		if (!paths.some((p) => !made.has(p) && !!languageOf(p) && !isTest(p))) return;
		// What the old code did and no line of the new one does. Shown twice at most: the second time the model has chosen.
		const texts = (ps: readonly string[]) => ps.flatMap((p) => (!languageOf(p) || isTest(p) ? [] : [readWorkspaceText(root, p) ?? ""]));
		const reworked = paths.flatMap((p) => (made.has(p) || !languageOf(p) || isTest(p) ? [] : [{ path: p, before: this.originals.get(p)! }]));
		const gone = droppedNote(reworked, texts([...new Set([...paths, ...workspaceFiles(root)])]), new Set([...this.goneTold].flatMap(([k, n]) => (n > 1 ? [k] : []))));
		for (const k of gone?.keys ?? []) this.goneTold.set(k, (this.goneTold.get(k) ?? 0) + 1);
		const lost = gone ? { lost: gone.text } : {};
		const tests = workspaceFiles(root).filter((p) => !made.has(p) && !!languageOf(p)?.tests?.watch && isTest(p)).flatMap((p) => { const text = this.originals.get(p) ?? readWorkspaceText(root, p); return text === undefined ? [] : [{ path: p, text }]; });
		if (!tests.length) { if (gone) await this.emit({ type: "behavior.compared", text: "", ...lost }); return; }
		const task = { id: "harness-compare", title: "Before and after", dependsOn: [], status: "in_progress", steps: [], evidence: [] } as unknown as Task;
		try {
			const text = await compareBehaviour(root, { changed: paths.map((p) => ({ path: p, before: this.originals.get(p) })), tests }, command, async (c) => {
				const v = await this.deps.verifier!.check({ ...task, acceptance: { kind: "command", command: c } });
				return { ok: v.ok, output: v.detail, refused: /^Acceptance command was not approved\.?$/.test(v.detail.trim()) };
			});
			if (text || gone) await this.emit({ type: "behavior.compared", text: text ?? "", ...lost });
		} catch (e) {
			if (e instanceof ToolUnavailable) throw e;
		}
	}

	private taskMark: { id: string; best: TaskProgress; turn: number; rounds: number; builtAt?: number; wasRed?: boolean; graced?: boolean } | undefined;

	private focus() {
		return this.taskFocusOn && this.isWritable() ? focusOf(this.state.ledger, this.requirementsOfRun(), this.deps.runId) : undefined;
	}

	/** After every tool batch. `built`: the files whose change was just built. */
	private async settleTask(built: readonly string[]): Promise<void> {
		if (!this.taskFocusOn || this.finishing) return;
		const green = this.harnessRed.get("build") !== true;
		const up = built.length ? undefined : this.focus()?.active;
		const said = this.state.messages.filter((m) => m.kind === "assistant").at(-1);
		// Said before the next task was opened, it answers for that one.
		const open = Object.entries(this.requirementsOfRun()?.status ?? {}).flatMap(([id, s]) => (isSettled(s.status) ? [] : [id]));
		if (built.length || (!up && open.length && said?.kind === "assistant" && saysInPlace(said.text, open)) || (up && said?.kind === "assistant" && (saysInPlace(said.text, up.covers ?? []) || up.covers?.some((r) => this.requirementsOfRun()?.status[r]?.reason.startsWith(COMPARE_FIRST))))) await this.refreshRequirements();
		await this.retestRed(green);
		await this.testGreenBuild(green);
		await this.closeProvenTasks(green);
		if (green) await this.compareRework();
		if (!green && (await this.stopOnStuckBuild())) return;
		await this.probeRedTests();
		await this.setAsideWhenStuck(built.length > 0, green);
	}

	private stuckBuildAsked = -1;
	private approachTurn = -1;

	/** The build stays broken: the file it fails in is asked for in another way, a few times, before the user is asked. False
	 *  when every way was tried, or the errors stand in files the run did not write. */
	private async changeApproach(): Promise<boolean> {
		const build = this.state.harnessBuilds?.at(-1);
		if (!build || build.ok || !this.deps.workspaceRoot) return false;
		// Several rules can find the same turn stuck: it gets one new way.
		if (this.approachTurn === this.state.counters.turns) return true;
		const kept = new Set(this.protectedFiles().map((f) => normWorkspacePath(f.path, this.deps.workspaceRoot!)));
		const file = buildErrors(build.output).map((e) => e.path).find((p) => this.writtenSourcePaths.has(p) && !kept.has(p));
		const given = approachesGiven(this.state);
		const inputs = toolInputsByCallId(this.state);
		const wrote = this.state.messages.filter((m) => m.kind === "tool" && m.ok && isWriteToolCall(m.name, inputs.get(m.callId)) && pathsOfInput(inputs.get(m.callId)).some((p) => normWorkspacePath(p, this.deps.workspaceRoot!) === file)).at(-1);
		const how = file === undefined ? undefined : nextApproach(given.map((g) => g.how), wrote?.kind === "tool" && wrote.name === "write_file");
		if (file === undefined || !how) return false;
		// Asked twice, and the file was not written again after the last time: a third time says nothing new.
		const last = given.at(-1);
		if (given.length > 1 && last && !verificationTimeline(this.state, inputs).writes.some((w) => w.seq > last.seq && normWorkspacePath(w.path, this.deps.workspaceRoot!) === last.file)) return false;
		await this.emit({ type: "steer.note", rule: APPROACH_RULE, text: approachNote(file, how) });
		this.approachTurn = this.state.counters.turns;
		return true;
	}

	/** One build error that turn after turn does not move ends in a question, not in the rest of the budget: a broken build
	 *  stops every task, so there is nothing else to go on with (nemotron adv-focus-r28: 29 turns, about 600,000 tokens). */
	private async stopOnStuckBuild(): Promise<boolean> {
		const stuck = stuckBuild(this.state, toolInputsByCallId(this.state), this.stuckBuildAsked);
		if (!stuck || stuck.turns < STUCK_BUILD_TURNS || stuck.attempts < STUCK_BUILD_ATTEMPTS) return false;
		this.stuckBuildAsked = this.state.lastSeq;
		if (await this.changeApproach()) return false;
		const { error } = stuck;
		const where = `${error.path.split("/").pop()} line ${error.line}, ${error.message}${error.detail.symbol ? ` (${error.detail.symbol})` : ""}`;
		const reason = `stuck on one build error for ${stuck.turns} turns: ${where}`;
		await this.emit({ type: "steer.note", rule: "task.stuck", text: `${reason}. The build is broken, so no other task can start. The run is paused.` });
		return !(await this.askToContinue(reason, `The agent has tried ${stuck.attempts} times to fix one build error: ${where}.`, "Keep going?"));
	}

	/** Closes the active task as soon as the checks show what it owns, then the next, as far as the evidence goes. A
	 *  task that owns no requirement (shared groundwork) closes once its code is written and the build passes. */
	private async closeProvenTasks(green: boolean): Promise<void> {
		if (!green) return;
		for (let guard = 0; guard < 20; guard++) {
			const focus = this.focus();
			if (!focus) return;
			const { active, owned } = focus;
			const reqs = this.requirementsOfRun()!;
			let why: string | undefined;
			if (owned.length) {
				// A task that has just come up may have checks no build ran on this code.
				await this.runRequirementRunChecks([active]);
				await this.runTestsFor(active, owned);
				if (this.successfulMutations > 0 && this.coveredRequirementsNotMet(active).length === 0) why = `${owned.join(", ")} ${owned.length === 1 ? "is" : "are"} shown met by the harness's checks on the current code`;
			} else if (!active.covers?.includes("done") && (this.groundworkWritten(active) || (await this.groundworkTested(active)))) {
				why = `its code is written and the ${this.testedAtEdit === this.checkContext().lastEditSeq ? "project's tests pass" : "build passes"}; the tasks after it show it works`;
			} else if (active.covers?.length && active.covers.every((r) => isSettled(reqs.status[r]?.status))) {
				why = "everything it covers is shown met";
			}
			if (!why || (await this.sharedOwed(active))) return;
			if (active.status !== "in_progress" && checkTransition(this.state.ledger, active.id, "in_progress").ok) await this.emit({ type: "task.updated", id: active.id, to: "in_progress" });
			await this.emit({ type: "task.updated", id: active.id, to: "done", reason: `${PROVEN} ${why}` });
			await this.advanceBoard();
		}
	}

	/** Turns in which only an exit code no project input produces was left to show. */
	private gapTurns = 0;

	/** The edit the harness last ran the project's tests for. */
	private testedAtEdit = -1;

	/** Tests that were red are run again by the harness after every edit the build accepts, until they pass. Without that an edit
	 *  left them behind: Next went on to other work, and the model spent turns on running them itself (nemotron
	 *  excel-focus-r4 T19-T32). */
	private async retestRed(green: boolean): Promise<void> {
		const ctx = this.checkContext();
		if (!green || !this.deps.verifier || ctx.lastEditSeq < 0 || this.testedAtEdit === ctx.lastEditSeq) return;
		const told = ctx.runs.filter((r) => runsTests(r.command) && !r.masked && (provesPass(r) || provesFail(r)));
		// Tested since that edit already.
		if (!told.length || told.some((r) => r.seq > ctx.lastEditSeq)) return;
		// A run of one test answers for that test only: the last run of all of them says what else is red.
		const last = told.at(-1)!;
		const whole = told.filter((r) => testFilter(r.command) === undefined).at(-1);
		if (provesPass(last) && (!whole || provesPass(whole))) return;
		const task = this.focus()?.active ?? activeTask(this.state.ledger, this.deps.runId);
		const command = this.projectTests() ?? whole?.command;
		if (task && command) await this.runTests(task, command);
	}

	/** How long the harness's last run of the project's tests took. */
	private testsTook = 0;

	/** The tests the project had, on every change that builds, whatever the plan says about tests: behaviour that broke is
	 *  cheapest to see on the edit that broke it. They had waited for a plan step or for the tests still to be written: one
	 *  rewrite built at T3 and its nine red tests were first seen at T20, another built at T18 and was tested at T24, and a
	 *  third, whose plan named a test, was tested at T4 (excel-qwen-kimi-r1, excel-solar-r8). */
	private async testGreenBuild(green: boolean): Promise<void> {
		const root = this.deps.workspaceRoot;
		const ctx = this.checkContext();
		const command = this.projectTests();
		const task = this.focus()?.active;
		// Tests that were red before any change are the work itself, or not the model's: nothing is held against them.
		const baseline = this.baselinePassedCommand();
		if (!green || !root || !this.deps.verifier || !command || !task || ctx.lastEditSeq < 0 || this.testedAtEdit === ctx.lastEditSeq || !baseline || !runsTests(baseline)) return;
		const { writes } = verificationTimeline(this.state, toolInputsByCallId(this.state));
		const code = writes.filter((w) => w.seq > this.runStartSeqOfRun() && isSourceEditPath(w.path)).map((w) => normWorkspacePath(w.path, root));
		const made = this.createdByRun();
		// New files nobody uses yet cannot break what is there.
		if (!code.some((p) => !made.has(p))) return;
		if (ctx.runs.some((r) => r.seq > ctx.lastEditSeq && runsTests(r.command) && !r.masked && testFilter(r.command) === undefined && (provesPass(r) || provesFail(r)))) return;
		// A slow suite waits until the code of the task is written.
		if (this.testsTook > SLOW_TESTS_MS && !this.groundworkWritten(task, false)) return;
		await this.runTests(task, command);
	}

	private async runTests(task: Task, command: string): Promise<boolean> {
		this.testedAtEdit = this.checkContext().lastEditSeq;
		const from = Date.now();
		const verdict = await this.deps.verifier!.check({ ...task, acceptance: { kind: "command", command } });
		this.testsTook = Date.now() - from;
		await this.emit({ type: "verifier.result", taskId: task.id, ok: verdict.ok, detail: verdict.ok ? `the harness ran \`${command}\`: all tests pass${this.testCount()}` : verdict.detail, command });
		if (!verdict.ok) await this.probeTests(task, verdict.detail, command);
		await this.refreshRequirements();
		return verdict.ok;
	}

	/** When only the tests can still show what the active task owns, the harness runs them, once per change: the model
	 *  need not spend a turn asking for a run it always has to make (csv-nemotron-r41: ten turns on `mvn test passes`). */
	private async runTestsFor(task: Task, owned: readonly string[]): Promise<void> {
		const ctx = this.checkContext();
		if (!this.deps.verifier || this.successfulMutations === 0 || ctx.lastEditSeq < 0 || this.testedAtEdit === ctx.lastEditSeq) return;
		const tasks = this.liveRunTasks();
		const open = this.requirementsOfRun()!.items
			.filter((r) => owned.includes(r.id))
			.map((r) => judgeRequirement(r, tasks, ctx))
			.filter((v) => !isSettled(v.status))
			.map((v) => v.checks.filter((c) => c.verdict.status !== "met").map((c) => c.check));
		// The plan's guess is out of the way once the model stands by its code: the tests are the evidence then.
		const guessLeft = (c: CompletionCheck) => { const i = task.checks?.indexOf(c) ?? -1; const r = i < 0 ? undefined : ctx.runResult(task.id, i); return !!r?.guess && c.kind === "run" && !!ctx.saidRight?.(r.seq, task.id, c); };
		const byTests = (c: CompletionCheck) => (isSuiteCheck(c) ? !ctx.testsAsked || !!ctx.writtenTests?.length : c.kind === "test" ? ctx.readFile(c.file) !== undefined || !!ctx.writtenTests?.length : c.kind === "build" ? runsTests(c.command) : guessLeft(c));
		if (!open.length || !open.every((cs) => cs.length > 0 && cs.every(byTests))) return;
		// A run that did not say whether they pass (cut off, filtered away) leaves the question open.
		if (ctx.runs.some((r) => r.seq > ctx.lastEditSeq && runsTests(r.command) && (provesPass(r) || provesFail(r)))) return;
		const named = open.flat().find((c) => c.kind === "build");
		const command = (named?.kind === "build" ? named.command : undefined) ?? this.projectTests();
		if (!command) return;
		await this.runTests(task, command);
	}

	/** The files its steps name were written since the plan, or, when they name none, some source since it began. */
	private groundworkWritten(task: Task, green = true): boolean {
		const { writes, runs } = verificationTimeline(this.state, toolInputsByCallId(this.state));
		const mine = writes.filter((w) => w.seq > (task.createdSeq ?? 0) && isSourceEditPath(w.path));
		const lastGreen = Math.max(-1, ...runs.filter((r) => r.ok && !r.masked).map((r) => r.seq), ...this.state.verdicts.filter((v) => v.ok && runsTests(v.command)).map((v) => v.seq));
		if (!mine.length || (green && mine.at(-1)!.seq > lastGreen)) return false;
		const base = (p: string) => p.split("/").pop()!;
		const named = [...new Set(task.steps.flatMap((s) => [s.signal?.path ?? "", ...s.text.split(/[\s`"'(),]+/)]).filter((w) => languageOf(w)?.inspect).map(base))];
		if (named.length) return named.every((n) => mine.some((w) => base(w.path) === n));
		return mine.some((w) => w.seq > (task.startedSeq ?? 0));
	}

	/** Where nothing is built (plain JavaScript, Python) the project's tests are the check of code that is written: the harness
	 *  runs them, once per change. It said "run the build" there, and the model ran the tests for it (tiers-r6 node-pages T4). */
	private async groundworkTested(task: Task): Promise<boolean> {
		const root = this.deps.workspaceRoot;
		const ctx = this.checkContext();
		const last = verificationTimeline(this.state, toolInputsByCallId(this.state)).writes.filter((w) => isSourceEditPath(w.path)).at(-1);
		if (!root || !this.deps.verifier || !last || this.testedAtEdit === ctx.lastEditSeq || (!!this.deps.postEditCheck && compiledByProject(root, normWorkspacePath(last.path, root))) || !this.groundworkWritten(task, false)) return false;
		if (ctx.runs.some((r) => r.seq > ctx.lastEditSeq && runsTests(r.command) && provesFail(r))) return false;
		const command = this.projectTests();
		if (!command) return false;
		return this.runTests(task, command);
	}

	/** What the active task has to show for its rounds. Edits alone are not progress; a requirement met for the first
	 *  time, a check that passes, a new file, fewer errors, fewer failing tests or fewer missing lines are. */
	private taskProgress(active: Task, owned: readonly string[]): TaskProgress {
		const reqs = this.requirementsOfRun();
		const { runs, writes } = verificationTimeline(this.state, toolInputsByCallId(this.state));
		const mine = Object.entries(reqs?.checks ?? {}).filter(([k]) => k.split("#")[0] === active.id);
		const keys = new Set(mine.map(([key]) => key));
		const passed = new Set((reqs?.checkHistory ?? []).filter((h) => h.ok && h.key && keys.has(h.key)).map((h) => h.key));
		const down: Record<string, number> = {};
		for (const [key, r] of mine) down[`check ${key}`] = r.ok ? 0 : 1 + [...lackedIn(r.detail.split("\n")[0]!).matchAll(/"(?:[^"\\]|\\.)*"/g)].length;
		const last = runs.filter((r) => !r.masked).at(-1);
		const rank = last ? rankCheck(last.ok, last.output) : undefined;
		return {
			up: {
				met: Object.keys(reqs?.metAt ?? {}).length,
				owned: owned.filter((r) => reqs?.metAt?.[r] !== undefined).length,
				passed: passed.size,
				...(rank ? { [runsTests(last!.command) ? "tests" : "build"]: rank[0] * 1000 + rank[1] } : {}),
				files: new Set(writes.filter((w) => w.seq > (active.createdSeq ?? 0)).map((w) => w.path)).size,
			},
			down,
		};
	}

	/** A task that has not moved for several rounds is set aside while other work is open, so one problem cannot use the
	 *  whole budget (nemotron adv-v10-plan-r29 T8-T25, r32 T17-T32). Only on code that builds: a broken build stops every
	 *  task alike, so it is mended first. The files used to go back to the last good text here. Over the 10 recorded times
	 *  that was done for a broken build, 9 had three errors or fewer and 59% of the lines thrown away were sent again word
	 *  for word (adv-focus-r19: the same 78-line file three times, 830,000 tokens). */
	private async setAsideWhenStuck(builtNow: boolean, green: boolean): Promise<void> {
		const focus = this.focus();
		if (!focus || this.successfulMutations === 0) return;
		const { active, owned } = focus;
		if (active.status === "pending") {
			if (!checkTransition(this.state.ledger, active.id, "in_progress").ok) return;
			await this.emit({ type: "task.updated", id: active.id, to: "in_progress" });
		}
		const turn = this.state.counters.turns;
		// r23: repeated shell probes of temporary inputs could never satisfy
		// the missing branch. Keep the obligation, work on another task first.
		const statuses = this.requirementsOfRun()?.status;
		const gaps = owned.map(id => statuses?.[id]).filter(v => !isSettled(v?.status));
		if (green && gaps.length && gaps.every(v => /^(Missing evidence for conditional exit|Missing independent evidence)/.test(v?.reason ?? ""))) {
			const next = otherWork(this.state.ledger, active.id, this.deps.runId);
			if (next && !next.parked && checkTransition(this.state.ledger, active.id, "pending").ok) {
				await this.emit({ type: "task.updated", id: active.id, to: "pending", reason: `${SET_ASIDE} ${gaps[0]!.reason} Shell runs on temporary inputs and echoed statuses cannot prove it. Continue other work.` });
				this.taskMark = undefined;
				await this.advanceBoard();
				// The program may already do what the next tasks ask for.
				await this.closeProvenTasks(green);
				return;
			}
		}
		const now = this.taskProgress(active, owned);
		if (this.taskMark?.id !== active.id) {
			this.taskMark = { id: active.id, best: now, turn, rounds: 0 };
			return;
		}
		const { best, moved } = foldProgress(this.taskMark.best, now);
		this.taskMark.best = best;
		if (moved) {
			this.taskMark.turn = turn;
			this.taskMark.rounds = 0;
			return;
		}
		if (builtNow) {
			this.taskMark.rounds++;
			this.taskMark.builtAt = turn;
		}
		if (!green) this.taskMark.wasRed = true;
		else if (this.taskMark.wasRed) {
			// The build has just been mended, and the task's checks ran on it for the first time in a while: once per task it
			// gets a few turns to act on them.
			this.taskMark.wasRed = false;
			if (!this.taskMark.graced) {
				this.taskMark.graced = true;
				this.taskMark.rounds = Math.min(this.taskMark.rounds, STUCK_ROUNDS - MENDED_ROUNDS);
				this.taskMark.turn = Math.max(this.taskMark.turn, turn - STUCK_TURNS + 2 * MENDED_ROUNDS);
			}
		}
		const { rounds } = this.taskMark;
		const idle = turn - this.taskMark.turn;
		// An edit that has just gone in gets a look at its build before the turns count against it (adv-focus-r2: ten turns of
		// refused edits, one that landed, and it was undone in the same turn over three leftover lines).
		if (rounds < STUCK_ROUNDS && (idle < STUCK_TURNS || turn - (this.taskMark.builtAt ?? -9) < 3)) return;
		const other = (active.parkedTimes ?? 0) < MAX_SET_ASIDE ? otherWork(this.state.ledger, active.id, this.deps.runId) : undefined;
		// Green, and only a test is missing: every task that has come up waits for the same edit, so there is nothing to go to.
		const testOnly = green && owned.some((r) => !isSettled(statuses?.[r]?.status)) && owned.every((r) => isSettled(statuses?.[r]?.status) || TEST_MISSING.test(statuses?.[r]?.reason ?? "")) && testsGreenNow(this.state, toolInputsByCallId(this.state));
		const next = testOnly && other?.startedSeq !== undefined ? undefined : other;
		const stuckOn = this.stuckOn(active, owned);
		// The next task fails for the same reason: moving on would only name it again under another title (nemotron
		// adv-focus-r30: one line of option handling, three tasks). The run stays on it for as long as it would with no other work.
		const cause = next && green ? knownCause(this.state, toolInputsByCallId(this.state), (k) => k.split("#")[0] === active.id) : undefined;
		const fails = (id: string) => !!cause && (cause.keys.some((k) => k.split("#")[0] === id) || (!!cause.order && !!this.state.ledger.tasks[id]?.checks?.some((c) => c.kind === "run" && optionsAfterInputs(c.command))));
		if (next && fails(active.id) && fails(next.id) && rounds < STUCK_ROUNDS * GIVE_UP_FACTOR && idle < STUCK_TURNS * GIVE_UP_FACTOR) return;
		if (!next || !green) {
			if (!green && (await this.changeApproach())) {
				// A new way gets fewer rounds than the first one had. The best result so far stays, or mending the build would count as progress.
				this.taskMark = { ...this.taskMark, turn: turn - STUCK_TURNS + 2 * MENDED_ROUNDS + 2, rounds: STUCK_ROUNDS - MENDED_ROUNDS - 1 };
				return;
			}
			// Other ways were tried already: that was the longer wait.
			if ((green || !approachesGiven(this.state).length) && rounds < STUCK_ROUNDS * GIVE_UP_FACTOR && idle < STUCK_TURNS * GIVE_UP_FACTOR) return;
			this.taskMark = undefined;
			const reason = `no progress on "${active.title}" in ${rounds} rounds of edits and ${idle} turns`;
			await this.emit({ type: "steer.note", rule: "task.stuck", text: `${reason}, ${green ? "and no other task can go on from here" : "and the build is broken, so no other task can start"}. The run is paused.` });
			await this.askToContinue(reason, `The agent is stuck on "${active.title}": ${stuckOn}`, "Keep going?");
			return;
		}
		// Both sides of the swap are durable: the reason is what the model reads now, and what it is reminded of on return.
		if (!checkTransition(this.state.ledger, active.id, "pending").ok) return;
		await this.emit({ type: "task.updated", id: active.id, to: "pending", reason: `${SET_ASIDE} ${rounds} rounds of edits and ${idle} turns did not move it. ${stuckOn}` });
		if (next.parked && checkTransition(this.state.ledger, next.id, "in_progress").ok) await this.emit({ type: "task.updated", id: next.id, to: "in_progress" });
		this.taskMark = undefined;
		await this.advanceBoard();
	}

	/** The failure a stuck task stands on, in one line. */
	private stuckOn(active: Task, owned: readonly string[]): string {
		const { runs } = verificationTimeline(this.state, toolInputsByCallId(this.state));
		const last = runs.filter((r) => !r.masked).at(-1);
		const err = last && !last.ok ? buildErrors(last.output)[0] : undefined;
		if (err) return `${BUILD_FAILED_WAS} ${err.path.split("/").pop()} line ${err.line}, ${err.message}.`;
		// Red tests are what holds it, not the test that is still to be written (nemotron excel-focus-r5 T21-T46).
		const ctx = this.checkContext();
		const tested = ctx.runs.filter((r) => r.seq > ctx.lastEditSeq && runsTests(r.command) && !r.masked).at(-1);
		const red = tested && provesFail(tested) ? failedTests(tested.output) : [];
		if (red.length) return `${red.length === 1 ? "This test still fails" : `${red.length} tests still fail`}: ${red.slice(0, 4).map((f) => f.name).join(", ")}${red.length > 4 ? ", …" : ""}.`;
		const reqs = this.requirementsOfRun();
		const failing = Object.entries(reqs?.checks ?? {}).find(([k, r]) => k.split("#")[0] === active.id && !r.ok)?.[1];
		if (failing) return `Its check still fails: ${failing.detail.split("\n")[0]!.slice(0, 200)}.`;
		const open = owned.find((r) => !isSettled(reqs?.status[r]?.status));
		return open ? `${open} is not shown met: ${(reqs?.status[open]?.reason ?? "no passing check").slice(0, 200)}.` : "Its steps are still open.";
	}

	private readonly absentBefore = new Set<string>();
	private createdByRun(): Set<string> {
		const inputs = toolInputsByCallId(this.state);
		const out = new Set<string>(this.absentBefore);
		for (const m of this.state.messages) {
			const p = m.kind === "tool" && m.ok && WRITE_ISH.has(m.name) && m.output.startsWith("Created ") ? (inputs.get(m.callId) as { path?: unknown } | undefined)?.path : undefined;
			if (typeof p === "string") out.add(normWorkspacePath(p, this.deps.workspaceRoot));
		}
		return out;
	}

	/** The harness's own file changes, logged like any other so Working files shows the new text and earlier reads go stale. */
	private async logOwnChange(restored: ReadonlyArray<readonly [string, string | undefined, string]>, removed: readonly string[]): Promise<void> {
		const root = this.deps.workspaceRoot;
		// A fix made on top of the model's edit goes with that edit when the model takes it back.
		if (root) for (const [p, before, after] of restored) if (before !== undefined) editHistory(root).harnessWrote(p, before, after);
		const seen = await this.deps.workspaceObserver?.observe([...restored.map(([p]) => p), ...removed], this.observeContentCap()).catch(() => [] as import("./policies/workspace").FileObservation[]) ?? [];
		const hashes = new Map<string, string>();
		for (const o of seen) {
			const key = normWorkspacePath(o.path, root);
			this.observedHashes.set(key, o.exists ? o.hash ?? null : null);
			if (o.exists && o.hash) hashes.set(key, o.hash);
			if (o.exists && typeof o.content === "string") this.observedText.set(key, o.content);
			else this.observedText.delete(key);
		}
		await this.emit({
			type: "workspace.changed",
			by: "harness",
			changes: [
				...restored.map(([p, prior, text]) => ({ path: p, kind: "modified" as const, ...(hashes.has(p) ? { hash: hashes.get(p)! } : {}), content: text, ...(prior !== undefined ? lineStats(prior, text) : {}) })),
				...removed.map((p) => ({ path: p, kind: "deleted" as const })),
			],
		});
		// The request shows this text whole from here on, so replace_lines takes its numbers.
		if (root) for (const [p, , text] of restored) noteShownLines(root, p, 1, text.split("\n").length);
	}

	/** Java files changed in the current tool batch, awaiting the one combined build. */
	private pendingBuildFiles = new Set<string>();
	/** Files built before their batch ended. */
	private builtEarly = new Set<string>();

	/** Runs the project's compile check once over everything the batch changed. Silent when it passes, so
	 *  a green build costs no model tokens; a failure becomes one steer note naming the first errors. */
	private async flushPostEditBuild(): Promise<void> {
		const built = [...new Set([...this.builtEarly, ...this.pendingBuildFiles])];
		this.builtEarly = new Set();
		this.noteTakenOut(built);
		const rest = await this.finishHalfFix();
		await this.buildPending();
		await rest?.();
		await this.addMissingImports();
		await this.applyCertainFix();
		for (const p of built) { const now = this.deps.workspaceRoot ? readWorkspaceText(this.deps.workspaceRoot, p) : undefined; if (now === undefined) this.settledText.delete(p); else this.settledText.set(p, now); }
		await this.settleTask(built);
		await this.findCallersLeft();
		await this.lookUpFailures();
		await this.settleLibraries();
		await this.showGuide();
		await this.checkPlannedNames();
	}

	/** Every source file of one language, as it is now. */
	private sourcesOf(language: Language): Array<{ path: string; text: string }> {
		const root = this.deps.workspaceRoot!;
		return workspaceFiles(root).filter((f) => languageOf(f) === language).flatMap((path) => { const text = readWorkspaceText(root, path); return text === undefined ? [] : [{ path, text }]; });
	}

	/** Who uses the functions the request names: what a change of them has to take along. */
	private usersOfNamed(request: string): string | undefined {
		const root = this.deps.workspaceRoot;
		if (!root || !request.includes("`")) return undefined;
		const found = [...new Set(workspaceFiles(root).flatMap((f) => languageOf(f) ?? []))].flatMap((l) => (l.declares ? usersOf(request, this.sourcesOf(l), l.declares) : []));
		return found.length ? sayUsers(found) : undefined;
	}

	/** Lines that still use a function, method or type the way it was before this run's edits. Said when they change, and
	 *  again as none once they are gone. */
	private readonly returnsTold = new Map<string, number>();
	private changedSources(): Array<{ path: string; before: string; after: string }> {
		const root = this.deps.workspaceRoot;
		return root ? [...this.originals].map(([path, before]) => ({ path, before, after: readWorkspaceText(root, path) ?? "" })).filter((f) => f.after !== f.before && languageOf(f.path)?.declares) : [];
	}

	/** The build's hints, held against what this run changed on purpose. */
	private knowingChanges(hints: BuildHint[], read: (p: string) => string | undefined): BuildHint[] {
		const edited = this.changedSources();
		const items = this.requirementsOfRun()?.items ?? [];
		const shapes = items.flatMap((r) => statedShapes(r.text));
		const due = items.flatMap((r) => this.shapesMissing(r.text));
		const asked = (name: string, owner?: string) => shapes.some((x) => x.name === name && !x.type && (!x.owner || !owner || x.owner === owner));
		let out = hints;
		const languages = [...edited.map((f) => f.path), ...(due.length ? hints.map((h) => h.path) : [])].flatMap((f) => { const l = languageOf(f); return l?.declares ? [l] : []; });
		for (const l of new Set(languages)) {
			const mine = edited.filter((f) => languageOf(f.path) === l);
			out = withMeant(out, mine, callersLeft(mine, () => this.sourcesOf(l), l.declares!), read, l.declares!, asked, due);
		}
		return out;
	}

	private async findCallersLeft(): Promise<void> {
		const root = this.deps.workspaceRoot;
		if (!root || !this.originals.size || !this.requirementsOfRun()) return;
		const edited = this.changedSources();
		const all = [...new Set(edited.map((f) => languageOf(f.path)!))].flatMap((l) => callersLeft(edited.filter((f) => languageOf(f.path) === l), () => this.sourcesOf(l), l.declares!));
		// A line may be right as it is when only the returned type changed, and the text does not show which: said twice, no more.
		const changes = all.map((c) => (c.what !== "returns" ? c : { ...c, calls: c.calls.filter((p) => { const k = `${c.was}|${p.path}|${p.text}`; const n = (this.returnsTold.get(k) ?? 0) + 1; this.returnsTold.set(k, n); return n <= 2; }) })).filter((c) => c.calls.length);
		if (JSON.stringify(changes) !== JSON.stringify(this.requirementsOfRun()!.callers ?? [])) await this.emit({ type: "callers.left", changes });
	}

	private readonly failures: Array<{ command: string; output: string }> = [];
	private looked = { at: -1, done: new Set<string>() };

	private noteFailure(e: SessionEvent): void {
		if (e.type === "tool.finished") {
			if (e.ok || e.refused) return;
			const command = (toolInputsByCallId(this.state).get(e.callId) as { command?: unknown } | null | undefined)?.command;
			if (typeof command === "string") this.failures.push({ command, output: e.output });
		} else if (e.type === "harness.check") { if (e.ok === false && e.output) this.failures.push({ command: e.command ?? "", output: e.output }); }
		else if (e.type === "verifier.result") { if (!e.ok) this.failures.push({ command: e.command ?? "", output: e.detail }); }
		else if (e.type === "check.result" && !e.ok && !e.guess) this.failures.push({ command: e.command, output: e.detail });
	}

	/** Looks up what the batch's failed commands ask for: two things per failure, four per batch, each once per change. The
	 *  commands only read, so they need no approval (languages/engine/looks.ts). */
	private async lookUpFailures(): Promise<void> {
		const failed = this.failures.splice(0);
		const root = this.deps.workspaceRoot;
		if (!root || this.behavior.looks === "off" || !failed.length) return;
		if (this.looked.at !== this.successfulMutations) this.looked = { at: this.successfulMutations, done: new Set() };
		const said = new Set<string>();
		for (const f of failed.reverse()) {
			if (said.size >= 4) return;
			for (const l of await lookedUp(root, f.output, this.looked.done)) {
				if (said.has(l.text)) continue;
				said.add(l.text);
				await this.emit({ type: "look.result", after: f.command, command: l.command, text: redactForModel(l.text, this.deps.secretValues?.() ?? []) });
			}
		}
	}

	/** Each changed file as it stood when the harness was last done with it: what the model's next edit starts from. */
	private readonly settledText = new Map<string, string>();
	private readonly takenOut = new Map<string, SourcePast["types"][number]>();
	/** Each file the run changed, as it was when the project last built. */
	private readonly greenText = new Map<string, string>();
	/** Imports the harness tried that name another class than the code uses. */
	private readonly refusedImports = new Set<string>();

	/** The types an edit took out of a file: a build that misses one is told where it went, not given a namesake
	 *  (nemotron adv-focus-r43 T14-T20: the program's own class was gone, and a library's was imported in its place, twice). */
	private noteTakenOut(files: readonly string[]): void {
		const root = this.deps.workspaceRoot;
		if (!root) return;
		for (const p of files) {
			const types = languageOf(p)?.types;
			const was = types && (this.settledText.get(p) ?? this.originalText(p));
			if (!types || was === undefined) continue;
			const now = new Set(types(readWorkspaceText(root, p) ?? "").map((t) => t.name));
			for (const { name, source, nested } of types(was)) if (!now.has(name)) this.takenOut.set(name, { name, path: p, source, nested });
			for (const n of now) this.takenOut.delete(n);
		}
	}

	private get sourcePast(): SourcePast {
		return { types: [...this.takenOut.values()], refused: [...this.refusedImports], green: (p) => this.greenText.get(p) ?? this.originalText(p), before: (p) => this.settledText.get(p) ?? this.originalText(p) };
	}

	/** Imports the build asks for, where the hint names the one class it can be: the harness adds them and builds again, at
	 *  once. adv-focus-r3 spent four turns, 30,000 tokens each, on `List`, `ArrayList`, `PrintStream`, `XSSFWorkbook`. */
	private async addMissingImports(): Promise<void> {
		const root = this.deps.workspaceRoot;
		if (!root || !this.requirementChecksOn || !this.deps.postEditCheck) return;
		const added = new Map<string, string[]>();
		// One build names a few classes; the next ones show once those are in.
		for (let round = 0; round < 4; round++) {
			const build = this.state.harnessBuilds?.at(-1);
			if (!build || build.ok) break;
			const wanted = new Map<string, Set<string>>();
			for (const h of this.state.compileHints?.[build.seq] ?? []) for (const line of importsOf(h.fix)) if (!this.refusedImports.has(line)) wanted.set(h.path, (wanted.get(h.path) ?? new Set()).add(line));
			let changed = false;
			const prior = new Map<string, string>();
			for (const [file, lines] of wanted) {
				const before = readWorkspaceText(root, file);
				let text = before;
				for (const line of lines) text = text === undefined ? undefined : languageOf(file)?.addImport?.(text, line) ?? text;
				if (before === undefined || text === undefined || text === before) continue;
				writeFileSync(path.join(root, file), text);
				await this.logOwnChange([[file, before, text]], []);
				if (lines.size === 1) prior.set(file, before);
				added.set(file, [...(added.get(file) ?? []), ...lines]);
				this.pendingBuildFiles.add(file);
				changed = true;
			}
			if (!changed) break;
			await this.buildPending();
			// A class of the right name and the wrong library: the build says so, and it goes again.
			const after = this.state.harnessBuilds?.at(-1);
			let undone = false;
			for (const [file, lines] of added) for (const line of lines) {
				const text = readWorkspaceText(root, file);
				if (!after || after.ok || text === undefined || !languageOf(file)?.build?.foreignImport?.(after.output, line)) continue;
				this.refusedImports.add(line);
				const without = (wanted.get(file)?.has(line) ? prior.get(file) : undefined) ?? text.split("\n").filter((l) => l.trim() !== line).join("\n");
				writeFileSync(path.join(root, file), without);
				await this.logOwnChange([[file, text, without]], []);
				added.set(file, added.get(file)!.filter((l) => l !== line));
				this.pendingBuildFiles.add(file);
				undone = true;
			}
			for (const [file, lines] of [...added]) if (!lines.length) added.delete(file);
			if (undone) await this.buildPending();
		}
		if (added.size) await this.emit({ type: "steer.note", rule: "implementation.fixed", text: [...added].map(([f, ls]) => `The harness added the missing imports to ${f}: ${ls.map((l) => `\`${l}\``).join(", ")}. The lines below them moved down.`).join("\n") });
	}

	/** The model made one part of a fix the harness had compiled as a whole: the harness makes the other part before the
	 *  build. Gives back what to do after it: say so, or take its own part out again when the build fails with it. */
	private async finishHalfFix(): Promise<(() => Promise<void>) | undefined> {
		const root = this.deps.workspaceRoot;
		const build = this.state.harnessBuilds?.at(-1);
		if (!root || !this.requirementChecksOn || !this.deps.postEditCheck || !build || build.ok || !this.pendingBuildFiles.size) return undefined;
		const kept = new Set(this.protectedFiles().map((f) => normWorkspacePath(f.path, root)));
		for (const hint of this.state.compileHints?.[build.seq] ?? []) {
			if (!hint.parts || hint.parts.some((p) => kept.has(p.path) || !this.writtenSourcePaths.has(p.path))) continue;
			const rest = restOfFix(hint.parts, (p) => readWorkspaceText(root, p));
			if (!rest) continue;
			const before = new Map([...new Set(rest.map((r) => r.path))].map((p) => [p, readWorkspaceText(root, p)!] as const));
			const after = new Map([...before].map(([p, text]) => {
				const lines = text.split("\n");
				// From the bottom up, so a deleted line does not move the next one.
				for (const r of rest.filter((x) => x.path === p).sort((a, b) => b.line - a.line)) lines.splice(r.line - 1, 1, ...(r.now ? [/^\s*/.exec(r.was)![0] + r.now.trim()] : []));
				return [p, lines.join("\n")] as const;
			}));
			const write = async (texts: ReadonlyMap<string, string>, prior: ReadonlyMap<string, string>) => {
				for (const [p, text] of texts) { writeFileSync(path.join(root, p), text); this.pendingBuildFiles.add(p); }
				await this.logOwnChange([...texts].map(([p, text]) => [p, prior.get(p)!, text]), []);
			};
			await write(after, before);
			return async () => {
				const now = this.state.harnessBuilds?.at(-1);
				// Taken out again only when the build fails for it: an error on a line it changed, or about the name it is about.
				// Any other error was there without it (nemotron adv-focus-r43 T14: undone over a class another edit had lost).
				const names = hint.parts!.map((p) => new Set(`${p.was} ${p.now}`.match(/[A-Za-z_]\w*/g) ?? [])).reduce((a, b) => new Set([...a].filter((n) => /^[a-z]/.test(n) && b.has(n))));
				const about = (e: BuildError) => rest.some((r) => r.path === e.path && r.line === e.line) || [...names].some((n) => e.detail.symbol?.split(" ").pop() === n || e.message.startsWith(`variable ${n} `));
				const errors = now && !now.ok && now.seq > build.seq ? buildErrors(now.output) : undefined;
				if (errors && (!errors.length || errors.some(about))) {
					await write(before, after);
					await this.buildPending();
					return;
				}
				await this.emit({ type: "steer.note", rule: "implementation.fixed", text: `Your edit made one part of the fix for \`${hint.error}\`; the harness made the other part: ${rest.map((r) => `${r.path} line ${r.line} ${r.now ? `is now \`${r.now.trim().slice(0, 160)}\`` : `(\`${r.was.trim().slice(0, 160)}\`) was deleted`}`).join(", ")}. One part alone compiles and does something else.` });
			};
		}
		return undefined;
	}

	private certainFixes = 0;

	/** A build error whose fix is certain: the harness makes the edit itself, at once, and the next ones that show up behind
	 *  it. It used to spell the edit out and wait for the model to send it, two builds or three turns (nemotron adv-focus-r1
	 *  spent 36 turns on one stray line; r9 five refused edits on one pair of quotes). Kept only when the build has fewer
	 *  errors for it, and never tried twice on the same line. */
	private async applyCertainFix(): Promise<void> {
		for (let n = 0; n < 8 && (await this.applyOneCertainFix()); n++);
	}

	private readonly fixesTried = new Set<string>();
	/** A fix that worked is made again whenever the model writes the same slip once more (nemotron adv-focus-r44: the
	 *  harness corrected `boolean finished = p.waitFor()` at T14 and left the model to it at T19). */
	private fixStood(sig: string): void {
		this.fixesTried.delete(sig);
	}

	private async applyOneCertainFix(): Promise<boolean> {
		const root = this.deps.workspaceRoot;
		if (!root || !this.requirementChecksOn || !this.deps.postEditCheck || this.certainFixes >= 24) return false;
		const build = this.state.harnessBuilds?.at(-1);
		const hints = build && !build.ok ? this.state.compileHints?.[build.seq] ?? [] : [];
		const kept = new Set(this.protectedFiles().map((f) => normWorkspacePath(f.path, root)));
		const hint = hints.find((h) => !h.behind && certainEdit(h.fix) && !kept.has(h.path));
		if (!hint) return this.applyRepair(hints);
		const sig = `${hint.path}:${hint.error}:${hint.source ?? ""}`;
		if (this.fixesTried.has(sig)) return this.applyRepair(hints);
		this.fixesTried.add(sig);
		const before = readWorkspaceText(root, hint.path);
		const edit = certainEdit(hint.fix)!;
		const lines = before?.split("\n");
		const now = lines?.[hint.line - 1]?.trim();
		// Back to the names the model has just moved away from: that is its decision, not a slip (nemotron adv-focus-r43 T22).
		const names = (l: string) => (l.match(/[A-Za-z_]\w*/g) ?? []).join(" ");
		const target = lines?.[edit.start - 1]?.trim();
		if (target !== undefined && edit.text && names(edit.text) !== names(target) && !lines!.some((l) => l.trim() === edit.text.trim()) && this.settledText.get(hint.path)?.split("\n").some((l) => l.trim() === edit.text.trim())) return this.applyRepair(hints);
		// The hint is about the line as the build saw it.
		if (!before || !lines || !now || (hint.source && !now.startsWith(hint.source.replace(/…$/, "")))) return false;
		const indent = /^\s*/.exec(lines[edit.start - 1] ?? "")![0];
		const next = [...lines.slice(0, edit.start - 1), ...(edit.text === "" ? [] : [indent + edit.text.trim()]), ...lines.slice(edit.end)].join("\n");
		if (next === before) return false;
		const gone = `line${edit.end > edit.start ? `s ${edit.start}-${edit.end} were` : ` ${edit.start} was`} deleted (\`${lines[edit.start - 1]!.trim().slice(0, 120)}\`)`;
		const stood = await this.keepIfBetter(hint, hint.path, before, next, edit.text === "" ? gone : `line ${edit.start} is now \`${edit.text.trim().slice(0, 160)}\``, edit.text === "" ? undefined : { from: edit.start, to: edit.start });
		if (stood) this.fixStood(sig);
		return stood;
	}

	/** A repair the language works out itself, where no single line says it: a catch nothing needs, `private` on a method
	 *  another class calls. Only in files this run wrote and may change; elsewhere the hint says it and the model decides.
	 *  Two of adv-focus-r19's three stuck tasks stood on one such error each. */
	private async applyRepair(hints: readonly BuildHint[]): Promise<boolean> {
		const root = this.deps.workspaceRoot;
		if (!root) return false;
		const kept = new Set(this.protectedFiles().map((f) => normWorkspacePath(f.path, root)));
		const mine = [...this.writtenSourcePaths].filter((p) => !kept.has(p));
		for (const hint of hints) {
			if (hint.behind) continue;
			const sig = `repair ${hint.path}:${hint.error}:${hint.source ?? ""}`;
			if (this.fixesTried.has(sig)) continue;
			const repair = languageOf(hint.path)?.build?.repair?.(hint, (p) => readWorkspaceText(root, p), mine);
			const before = repair && readWorkspaceText(root, repair.path);
			if (!repair || before === undefined || before === repair.text) continue;
			this.fixesTried.add(sig);
			if (await this.keepIfBetter(hint, repair.path, before, repair.text, repair.said)) { this.fixStood(sig); return true; }
		}
		return false;
	}

	/** Writes the harness's own fix and builds. The text it replaced goes back unless the build is better for it. */
	private async keepIfBetter(hint: BuildHint, file: string, before: string, next: string, said: string, at?: { from: number; to: number }): Promise<boolean> {
		const root = this.deps.workspaceRoot!;
		const was = this.state.harnessBuilds?.at(-1)?.output ?? "";
		const write = async (text: string, prior: string) => {
			writeFileSync(path.join(root, file), text);
			await this.logOwnChange([[file, prior, text]], []);
		};
		this.certainFixes++;
		await write(next, before);
		this.pendingBuildFiles.add(file);
		await this.buildPending();
		const after = this.state.harnessBuilds?.at(-1);
		if (after && !after.ok && languageOf(file)?.build?.better?.(was, after.output, hint, at && { path: file, ...at }) === false) {
			await write(before, next);
			this.pendingBuildFiles.add(file);
			await this.buildPending();
			return false;
		}
		// Said once it stands, so the model is never told of a fix that was taken back.
		await this.emit({ type: "steer.note", rule: "implementation.fixed", text: `The harness made this fix itself: in ${file}, ${said}. The build was run again on it.` });
		return true;
	}

	private async buildPending(): Promise<void> {
		const files = [...this.pendingBuildFiles];
		this.pendingBuildFiles = new Set();
		if (!files.length || !this.deps.postEditCheck) return;
		// Every outcome is logged (observability only), so a run shows the check ran even when it stayed silent.
		const started = Date.now();
		let verdict: { ok: boolean; output: string; command?: string; purged?: number } | undefined;
		let error: string | undefined;
		try {
			verdict = await this.deps.postEditCheck();
		} catch (err) {
			if (err instanceof ToolUnavailable) {
				for (const f of files) this.pendingBuildFiles.add(f);
				await this.emit({ type: "harness.check", check: "build", files, ...(err.command ? { command: err.command } : {}), skipped: err.message, durationMs: Date.now() - started });
				throw err;
			}
			error = err instanceof Error ? err.message : String(err);
		}
		this.buildUnavailable = !verdict;
		if (verdict) this.harnessRed.set("build", !verdict.ok);
		if (verdict?.ok && this.deps.workspaceRoot) noteWantedLines(this.deps.workspaceRoot, new Map());
		await this.emit({
			type: "harness.check",
			check: "build",
			files,
			...(verdict?.command ? { command: verdict.command } : {}),
			...(verdict ? { ok: verdict.ok } : { skipped: error ? `check failed to run: ${error.slice(0, 200)}` : "no build command" }),
			...(verdict?.purged ? { purged: verdict.purged } : {}),
			durationMs: Date.now() - started,
			...(verdict && !verdict.ok ? { output: limitOutput(verdict.output) } : {}),
		});
		// The build's own seq: the findings logged next have moved the log on by the time its hints are (every hint of four
		// live runs was filed under the findings, and Next said "No hint for this error" beside it).
		const buildSeq = this.state.lastSeq;
		await this.inspectWritten(files);
		// Every build is the rollback's record of the last green text; a red one may restore it (after its note, below).
		if (verdict?.ok && this.rollbackOn) await this.rollbackAfterBuild(files, verdict);
		// A passing build closes the write steps that were waiting on it.
		if (verdict?.ok) {
			for (const p of new Set([...files, ...this.settledText.keys()])) { const now = this.deps.workspaceRoot ? readWorkspaceText(this.deps.workspaceRoot, p) : undefined; if (now !== undefined) this.greenText.set(p, now); }
			await this.advanceBoard();
			// The harness's own build passed: it runs the request's example and every task's run checks now, so their
			// results are facts in the next request, not "not run by the harness" (r13: the model rebuilt and re-ran
			// the example itself after the harness's build passed).
			await this.runRequestExample();
			if (this.requirementChecksOn) await this.runRequirementRunChecks();
		}
		// Not capped: a failing build is the current state of the project, one note per failing batch.
		if (verdict?.ok) {
			this.errorSig = undefined;
			this.errorStreak = 0;
		}
		if (!verdict || verdict.ok) return;
		this.armEditLock(verdict.output);
		const parsed = buildErrors(verdict.output);
		// Each error once, by file and line (Maven repeats them in its summary with the full workspace path).
		const errors = parsed.length
			? sameLineErrors(parsed)
			: [this.cleaned(verdict.command ?? "", verdict.output)];
		const fixes = await this.emitCompileHints(buildSeq, verdict.output);
		const hint = fixes.length ? undefined : classifyCompileErrors(verdict.output).find((e) => e.hint)?.hint;
		const errorCount = parsed.length;
		// The fixes are stated once, in Next at the end of the request (nemotron adv-v10-plan-r22: this note's "What it
		// means" and Next both listed line 219, worded differently, and the model's replies repeated both).
		const rest = fixes.length
			? `\nNext, at the end of this request, gives the fix for ${errorCount > 1 ? "each" : "it"}.`
			: `${hint ? `\nWhat it means: ${hint}` : ""}\n${errorCount > 1 ? `Fix all ${errorCount} errors in one edit call (edit_file takes several edits; replace_lines takes a line range; each the smallest change), then the build will be rerun.` : "Fix that error with the smallest change, then the build will be rerun."}${missingImportHint(verdict.output)}`;
		// The same first error after failed builds with edits between (nemotron adv-pkg-r41: "bytes and reponame are not in
		// scope" over 10+ turns, each reply and edit different). Noted at 4, the run paused at 6.
		const first = parsed[0];
		// The symbol is part of the error: "cannot find symbol" for `bytes` and for `size` are different errors.
		const sig = first ? `${first.path.split("/").pop()}: ${first.message.replace(/\d+/g, "")}${first.detail.symbol ? ` (${first.detail.symbol.replace(/\d+/g, "")})` : ""}` : undefined;
		// A build after the harness's own fix is not another try of the model's.
		const replies = this.state.messages.filter((m) => m.kind === "assistant").at(-1)?.seq ?? -1;
		const again = replies === this.errorReply;
		this.errorReply = replies;
		this.errorStreak = sig && sig === this.errorSig ? this.errorStreak + (again ? 0 : 1) : sig ? 1 : 0;
		this.errorSig = sig;
		if (sig && this.errorStreak === 4 && !again) {
			await this.emit({
				type: "steer.note",
				rule: "implementation.stuck-error",
				text: `The same build error has come back after ${this.errorStreak} builds, with edits between them: ${sig}. Small edits have not reached it.`,
			});
		}
		// With more of the plan open it gets two more builds: of the three recorded runs that saw one error six times, two
		// then went green (adv-focus-r4, adv-pkg-r41).
		const stuckTask = this.focus()?.active;
		const canGoOn = !!stuckTask && (stuckTask.parkedTimes ?? 0) < MAX_SET_ASIDE && !!otherWork(this.state.ledger, stuckTask.id, this.deps.runId);
		if (sig && this.errorStreak >= (canGoOn ? 8 : 6)) {
			if (await this.changeApproach()) this.errorStreak = 0;
			else return void (await this.pause(`stuck: the same build error after ${this.errorStreak} builds (${sig})`));
		}
		await this.emit({
			type: "steer.note",
			rule: "implementation.build",
			text: `The build failed after this round of edits (${files.join(", ")}):\n${errors.join("\n")}${rest}`,
		});
		if (this.rollbackOn) await this.rollbackAfterBuild(files, verdict, fixes);
	}

	/** Every source file the run wrote whose language can read it, after its build: a finding in one file can come from an edit to another. */
	private async inspectWritten(files: readonly string[]): Promise<void> {
		if (!this.deps.inspectSources || !files.some((f) => languageOf(f)?.inspect)) return;
		const root = this.deps.workspaceRoot;
		const all = [...new Set([...files, ...this.writtenSourcePaths].map((f) => (root ? normWorkspacePath(f, root) : f)).filter((f) => languageOf(f)?.inspect))];
		const started = Date.now();
		const findings = await this.deps.inspectSources(all).catch(() => undefined);
		if (findings) await this.emit({ type: "java.findings", files: all, findings, durationMs: Date.now() - started });
	}

	/** build.rollback: after two failed post-edit builds in a row, the files go back to their text at the last green build
	 *  (l0/l1, and the A/B minimal arm). nemotron adv-v10-plan-r18: the build was green with the top-3 right at T4, then
	 *  red from T5 to the end with the file further from green each turn. */
	/** Rollback to the last passing build is OFF (2026-12-26, nemotron r34). A rollback that fires when a change
	 *  spans two files restores both files while the build still needs the second one; the model then rebuilds
	 *  the same change in a loop (r34 turns 31-37). The code stays so it can return under a stated condition
	 *  (same errors after 3 edits, never mid-change across files). Flip ROLLBACK_ENABLED to bring it back. */
	private get rollbackOn(): boolean {
		return ROLLBACK_ENABLED && (this.behavior.experimentArm === "minimal" || this.behavior.control?.steering.forcing === "enforce");
	}

	private conflictsNoted = new Set<string>();
	private assertionsQuoted = new Set<string>();

	/** A test run that reports failing assertions gets those assertions quoted from the test source: the report
	 *  names the line and prints the message, never what the line checks. Read from the output, not the exit
	 *  code — `mvn test > log; grep …` exits 0 with the failures in hand. Only for a command that ran the tests
	 *  now: an old log's line numbers may no longer match the edited file. Each statement is quoted once. */
	/** Plain-words fixes for a failed build's compile errors, read from the source as it is now (languages/java/compileHints.ts),
	 *  logged as compile.hints for the failing build so the next move and the repeated-read answer can state them.
	 *  nemotron adv-v10-plan-r11: `} else ".xlsx".equals(extension) {` was reported as `';' expected`, and the model
	 *  read the line three times without an edit. */
	private async emitCompileHints(forSeq: number, output: string): Promise<Array<{ path: string; line: number; error: string; fix: string; source?: string }>> {
		const root = this.deps.workspaceRoot;
		if (!root || !buildErrors(output).length) return [];
		const read = (p: string) => readWorkspaceText(root, p);
		const hints = await buildHintsIn(root, output, read, 6, workspaceFiles(root), this.protectedFiles().map((f) => normWorkspacePath(f.path, root)), this.sourcePast);
		// A call no text rule explained, whose receiver the compiler API resolved (a chained or static call, a project
		// type): the type's real methods. An error that already has a hint keeps it.
		for (const f of freshJavaFindings(this.state, toolInputsByCallId(this.state))) {
			const about = f.kind === "no-method" && f.members?.length ? /cannot find symbol/ : f.kind === "no-impl" ? /is abstract; cannot be instantiated|does not override abstract method/ : f.kind === "no-override" ? /does not override or implement/ : undefined;
			if (!about) continue;
			const e = buildErrors(output).find((x) => x.line === f.line && x.path === f.path && about.test(x.message));
			if (!e) continue;
			// A sentence about the compiler's message in general gives way to what was read from this code.
			const general = hints.findIndex((h) => h.general && h.path === f.path && h.line === f.line && h.error === e.message);
			if (general >= 0) hints.splice(general, 1);
			if (hints.length >= 6 || hints.some((h) => h.path === f.path && (h.line === f.line || h.also?.includes(f.line)))) continue;
			const source = read(f.path)?.split(/\r?\n/)[f.line - 1]?.trim().slice(0, 160);
			hints.push({ path: f.path, line: f.line, error: e.message, fix: renderFinding(f), ...(source ? { source } : {}) });
		}
		const known = this.knowingChanges(hints.splice(0), read);
		const settled = await settledHints(root, output, known, read, workspaceFiles(root), this.protectedFiles().map((f) => normWorkspacePath(f.path, root)), this.sourcePast);
		for (const h of settled.hints) hints.push(withBasis(h));
		for (const h of hints) delete h.general;
		// The numbered lines those errors touch, and the leftover lines the board waits on in the same files.
		const extra: Record<string, number[]> = {};
		for (const e of buildErrors(output)) if (!extra[e.path]) extra[e.path] = this.leftoversOf(e.path).map((l) => l.line);
		// The line a fix goes on may stand far from the one the error names (solar excel-solar-r7: fields on lines 88-90, errors
		// on 108-110), and it is where an edit that fits several places belongs.
		const wanted = new Map<string, WantedLine[]>();
		const want = (p: string, line: number, fix: boolean) => {
			const text = read(p)?.split(/\r?\n/)[line - 1];
			if (text?.trim()) wanted.set(p, [...(wanted.get(p) ?? []), { line, text, fix }]);
		};
		for (const h of hints) {
			for (const m of h.fix.matchAll(/\bline (\d+) (?:becomes|to `)|\bdelete line (\d+)/gi)) {
				const line = Number(m[1] ?? m[2]);
				want(h.path, line, true);
				extra[h.path] = [...(extra[h.path] ?? []), line];
			}
			for (const p of h.parts ?? []) want(p.path, p.line, true);
		}
		for (const e of buildErrors(output)) want(e.path, e.line, false);
		noteWantedLines(root, wanted);
		const excerpts = buildExcerpts(output, read, extra);
		// The next move shows these lines numbered "for replace_lines", so replace_lines must take their numbers.
		for (const x of excerpts) noteShownLines(root, x.path, x.from, x.from + x.lines.length - 1);
		if (hints.length || excerpts.length) await this.emit({ type: "compile.hints", forSeq, hints, ...(settled.together ? { together: settled.together } : {}), ...(excerpts.length ? { excerpts } : {}) });
		return hints;
	}

	/** compile.hints for a failed build the model ran. */
	private async noteCompileHints(call: ToolCall, ok: boolean, output: string): Promise<void> {
		if (ok || !SHELL_TOOL_NAMES.has(call.name)) return;
		const command = String((call.input as { command?: unknown } | undefined)?.command ?? "");
		if (!command || !isVerificationCommand(command)) return;
		const msg = [...this.state.messages].reverse().find((m) => m.kind === "tool" && m.callId === call.callId);
		if (msg?.seq !== undefined) await this.emitCompileHints(msg.seq, output);
	}

	private async noteAssertionSources(call: ToolCall, output: string): Promise<void> {
		if (!SHELL_TOOL_NAMES.has(call.name) || !this.deps.workspaceRoot) return;
		const command = String((call.input as { command?: unknown } | undefined)?.command ?? "");
		if (!command || !isCheckCommand(command, this.deps.workspaceRoot) || /^(Refused by|Blocked:|Refused:)/.test(output)) return;
		const sites = failingAssertionSites(output, this.deps.workspaceRoot).filter((s) => !this.assertionsQuoted.has(`${s.path}:${s.line}:${s.source}`));
		if (!sites.length) return;
		for (const s of sites) this.assertionsQuoted.add(`${s.path}:${s.line}:${s.source}`);
		await this.noteAll([{
			rule: "implementation.assertion-source",
			text: `What the failing tests check, quoted from the test source (the report shows only the message):\n${sites.map((s) => `- ${s.test} — ${s.path}:${s.line}\n    ${s.source}`).join("\n")}`,
		}]);
	}

	/** After a write to a test file, a unit the run's tests expect at two precisions gets named once per unit:
	 *  no single formatting rule satisfies both, so the conflict is the fact, not the next formatter guess. */
	private async noteUnitConflicts(call: ToolCall, ok: boolean): Promise<void> {
		if (!ok || !this.deps.workspaceRoot || !WRITE_ISH.has(call.name)) return;
		const input = call.input as { path?: unknown } | undefined;
		if (typeof input?.path !== "string" || !isTestSourcePath(normWorkspacePath(input.path, this.deps.workspaceRoot))) return;
		// A conflict is noted again when a line it has not named yet joins it: a second wrong expectation in the
		// same unit is a new fact, not a repeat (KB expectations at line 43 and line 109 were one note before).
		// Lines are keyed by their text, not their number: an edit above shifts every line, and the same
		// expectation re-noted at its new number is a repeat (solar adv-v11: one conflict noted five times).
		const fresh = unitPrecisionConflicts(this.deps.workspaceRoot).filter((c) => c.variants.some((v) => !this.conflictsNoted.has(`${c.unit}|${v.path}|${v.text}`)));
		const quantity = unitQuantityConflicts(this.deps.workspaceRoot).filter((q) => !this.conflictsNoted.has(`bytes:${q.bytes}`));
		if (!fresh.length && !quantity.length) return;
		for (const c of fresh) for (const v of c.variants) this.conflictsNoted.add(`${c.unit}|${v.path}|${v.text}`);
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
		// A test file this run created is the model's own draft: it pins nothing (csv-nemotron-r41 was told that its own
		// helper's `getMethod("main", …)` line was an existing expectation to keep).
		const mine = new Set(this.state.messages.flatMap((m) => (m.kind === "tool" && m.name === "write_file" ? (/^Created (\S+)/.exec(m.output)?.[1] ?? []) : [])).map((p) => normWorkspacePath(p, this.deps.workspaceRoot!)));
		// Nor do the lines it added to a test file that was there.
		const before = new Map<string, Set<string>>();
		const added = (f: { path: string; text: string }) => {
			const was = this.originalText(f.path);
			if (was === undefined) return false;
			if (!before.has(f.path)) before.set(f.path, new Set(was.split("\n").map((l) => l.trim())));
			const line = f.text.replace(/…$/, "").trim();
			return ![...before.get(f.path)!].some((l) => l.startsWith(line));
		};
		const found = existingTestContracts(this.deps.workspaceRoot, fresh, 8, written || undefined).filter((f) => normWorkspacePath(f.path, this.deps.workspaceRoot!) !== written && !mine.has(normWorkspacePath(f.path, this.deps.workspaceRoot!)) && !added(f)).slice(0, 4);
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
		if (!command || !isCheckCommand(command, this.deps.workspaceRoot)) return;
		const facts = (await buildFacts(this.deps.workspaceRoot ?? "", output)).filter((f) => !this.neverThrownNoted.has(f));
		if (!facts.length) return;
		for (const f of facts) this.neverThrownNoted.add(f);
		this.neverThrownNotes++;
		await this.emit({
			type: "steer.note",
			rule: "implementation.never-thrown",
			text: `Facts from the workspace for the failing catch: ${facts.join(" ")} Change the catch or the callee's declaration so they agree; the build will not accept a catch for an exception nothing throws.`,
		});
	}

	/** Where a symbol is declared only in the run's own edits that never landed: the newest failed text edit whose
	 *  arguments declare it (class/record/interface/enum, or a method), while the file it targeted does not. */
	private unappliedDeclaration(sym: string): { path: string; seq: number } | undefined {
		if (!/^[A-Za-z_$][\w$]*$/.test(sym)) return undefined;
		const decl = new RegExp(`\\b(?:class|record|interface|enum)\\s+${sym}\\b|[\\w>\\]]\\s+${sym}\\s*\\([^;{}]*\\)\\s*(?:throws\\s+[\\w.,\\s]+)?\\{`);
		const inputs = toolInputsByCallId(this.state);
		for (let i = this.state.messages.length - 1; i >= 0; i--) {
			const m = this.state.messages[i]!;
			if (m.kind !== "tool" || m.ok || !/^(?:edit_file|file_editor|str_replace_editor|apply_patch|search_replace)$/.test(m.name)) continue;
			const input = inputs.get(m.callId);
			const file = pathsOfInput(input)[0];
			if (!file || !decl.test(JSON.stringify(input ?? {}).replace(/\\n/g, "\n"))) continue;
			const rel = normWorkspacePath(file, this.deps.workspaceRoot);
			const now = this.deps.workspaceRoot ? readWorkspaceFile(this.deps.workspaceRoot, rel) : undefined;
			if (now !== undefined && decl.test(now)) return undefined;
			return { path: rel, seq: m.seq };
		}
		return undefined;
	}

	private async noteSymbolFacts(call: ToolCall, ok: boolean, output: string): Promise<void> {
		if (ok || !SHELL_TOOL_NAMES.has(call.name)) return;
		const command = String((call.input as { command?: unknown } | undefined)?.command ?? "");
		// Masking only makes a PASS untrusted — a masked command that failed
		// still provably failed, and solar pipes every compile through
		// tail/grep/head (run ee9051a5: 9/9 masked → zero probes fired).
		if (!command || !isCheckCommand(command, this.deps.workspaceRoot)) return;
		let sites = extractUnresolvedSymbols(output);
		if (!sites.length) return;
		// A symbol the model declared only in an edit that failed is the model's own code, not a library gap: the
		// classpath lists other classes of that name (nemotron adv-v9: Row/readRows lived in 5 failed edits of
		// ExcelReader, and the facts offered POI's and Swing's Row).
		const own: string[] = [];
		sites = sites.filter((site) => {
			const sym = site.symbol;
			if (!sym) return true;
			if (this.unappliedNoted.has(sym)) return false;
			const where = this.unappliedDeclaration(sym);
			if (!where) return true;
			this.unappliedNoted.add(sym);
			const kept = this.protectedFiles().some((f) => f.path === where.path);
			own.push(`\`${sym}\` is declared only in your edit of ${where.path} at seq ${where.seq}, which was not applied: ${where.path} has no ${sym}. ${kept ? `The request says ${where.path} stays unchanged, so declare ${sym} in a new file, or stop using it.` : `Make that change land first (a smaller edit, or one by line numbers), or stop using ${sym}.`}`);
			return false;
		});
		if (own.length) await this.emit({ type: "steer.note", rule: "implementation.unapplied-declaration", text: own.join("\n") });
		const probe = this.deps.symbolProbe;
		if (!probe || this.symbolFactsNotes >= 6 || !sites.length) return;
		// Classpath facts answer only an API gap. When every classified error is the model's own code or a language
		// slip (a constructor call missing `new` reads as "cannot find symbol: class usermodel"), package listings point
		// the repair at imports (nemotron adv-v7-r1).
		const classified = classifyCompileErrors(output, workspaceDeclarations(this.deps.workspaceRoot));
		if (classified.length && !classified.some((e) => e.kind === "unknown-api" || e.kind === "standard-api")) return;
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
					// Requirement-keyed completion (PLAN-026): the plan says which requirement each task delivers and how
					// that is shown, because the run completes on those checks, not on a green board.
					const keyedText = this.requirementChecksOn && this.requirementsOfRun()
						? " Each task lists in covers the requirement ids it delivers (r1, r2… under Requirements in Current state; every requirement covered), and in checks how that is shown: for a behavior, a run check (a command and the output it must show, e.g. run the program on an input with a bad row, expect the file name and the bad value) or a test check (the test file and test name); a build check only for the build requirements. The run completes when every requirement's checks pass after your last change — not when the board is green."
						: "";
					await this.emit({
						type: "steer.note",
						rule: "informed.replan",
						text: text + keyedText,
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
		// Held back while a requirement is open, and not marked as said: once they are all met it still goes out (nemotron
		// tiers-r6 gradle-durations: the steps were done a turn before the tests ran, and the note never came).
		if (!this.isPlanMode() && this.requirementChecksOn && this.requirementsOfRun()?.keyed && !this.allMet()) return;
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
	/** Facts-first: this run asked for the plan as its first call (plan.first) and no task_replace has succeeded since. */
	private planFirstOwedInLog(): boolean {
		let owed = false;
		for (const m of this.state.messages) {
			if ((m.seq ?? 0) < this.runStartSeqOfRun()) continue;
			if (m.kind === "system" && m.rule === "plan.first") owed = true;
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
	private async retireSketchOnImplementation(_call: ToolCall): Promise<void> {
		if (!this.isWritable() || this.runIntent !== "implementation" || this.sketchReplanOwed) return;
		const ids = tasksOfRun(this.state.ledger, this.deps.runId);
		const live = ids.filter((id) => {
			const t = this.state.ledger.tasks[id];
			return !!t && t.status !== "done" && t.status !== "stale" && t.origin !== "divergence";
		});
		// A task tied to a requirement is never investigation: it closes when its requirement's check passes, or a
		// task_replace replaces it (nemotron adv-v10-plan-r5: the harness added reqr2–reqr6, then retired them as
		// investigation on the first write, and the board stopped covering r2–r6).
		const sketch = live.filter((id) => id.startsWith("inv") && !this.state.ledger.tasks[id]?.covers?.length);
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
		const leftover = live.filter((id) => !predictsWorkTask(id) && !this.state.ledger.tasks[id]?.covers?.length);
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
	private starvedNotes = 0;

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
			return typeof cmd === "string" && isCheckCommand(cmd, this.deps.workspaceRoot) && !verificationExitCanBeMasked(cmd) ? [cmd] : [];
		});
		const verdicts = this.state.verdicts.filter((v) => v.ok && v.seq > since).map((v) => v.command);
		return [...commands, ...verdicts];
	}

	/** Stop-time fallback (see stopCheck). "pass": no check or it passed; "refused": the stop is refused with
	 *  the output; "paused": the refusal budget is spent and the run pauses on the failure. */
	private async stopFallbackCheck(): Promise<"pass" | "refused" | "paused"> {
		if (!this.deps.verifier || !this.isWritable() || this.successfulMutations === 0) return "pass";
		const hasCommand = tasksOfRun(this.state.ledger, this.deps.runId).some((id) => {
			const task = this.state.ledger.tasks[id];
			return !!task && task.origin !== "divergence" && task.acceptance.kind === "command";
		});
		if (hasCommand) return "pass";
		const command = this.projectTests();
		if (!command) return "pass";
		const probe = { id: "harness-final", title: "Project tests", acceptance: { kind: "command", command }, dependsOn: [], status: "in_progress", steps: [], evidence: [] } as unknown as Task;
		const verdict = await this.deps.verifier.check(probe);
		if (verdict.ok) {
			await this.emit({ type: "steer.note", rule: "acceptance.harness-final", text: `Before the stop, the harness ran the project's tests \`${command}\`: PASSED.` });
			return "pass";
		}
		const shown = this.cleaned(command, verdict.detail);
		await this.emit({ type: "steer.note", rule: "acceptance.harness-final", text: `Before the stop, the harness ran the project's tests \`${command}\`: FAILED —\n${shown}\nThe run is not finished. Repair from this output.` });
		if (this.window.refusals >= this.limits.maxRefusals) return "paused";
		this.window.refusals++;
		await this.emit({ type: "stop.refused", openTaskIds: [] });
		return "refused";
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
			this.starvedNotes = 0;
			const verdict = await this.deps.verifier.check(task);
			await this.emit({ type: "verifier.result", taskId: id, ok: verdict.ok, detail: verdict.detail, command });
			if (!verdict.ok) {
				// The check's own result, right above, holds the whole output.
				const silent = /^failed: [^\n]*\n?\s*$/.test(verdict.detail) ? " (no output: a guard in the command — e.g. a ! grep — failed)" : "; its output is in the check result above";
				notes.push({ rule: "acceptance.harness-check", text: `The harness ran ${id}'s acceptance check \`${command}\`: FAILED${silent}.\nRepair from this output.` });
				continue;
			}
			// The passing check is the evidence for the task's open steps (the last green run decides): close
			// them now, rather than leaving the task open until the stop (advanced csv, qwen 2026-12-21: s7 stayed
			// open after the green mvn test, and the run spent its remaining turns re-running the program).
			if (!checkTransition(this.state.ledger, id, "done").ok) await this.closeVerificationStepsCoveredByPass(id);
			// A passing build closes nothing that covers a behavior requirement its checks have not shown (PLAN-026).
			if (checkTransition(this.state.ledger, id, "done").ok && !(await this.requirementsAllowClose(task))) {
				const notShown = this.coveredRequirementsNotMet(task);
				notes.push({ rule: "acceptance.harness-check", text: `The harness ran ${id}'s acceptance check \`${command}\`: PASSED, but ${id} stays open — its checks do not show ${notShown.map((r) => `${r.id} (${r.reason})`).join("; ")}.` });
				continue;
			}
			if (checkTransition(this.state.ledger, id, "done").ok) {
				await this.emit({ type: "task.updated", id, to: "done", reason: "harness: acceptance check passed" });
				closed = true;
				notes.push({ rule: "acceptance.harness-check", text: `The harness ran ${id}'s acceptance check \`${command}\`: PASSED, and closed ${id}.` });
			} else {
				const open = (this.state.ledger.tasks[id]?.steps ?? []).filter((st) => !stepSettled(st)).map((st) => `${st.id} "${st.text}"`);
				if (this.stopNoteSink) {
					// At a stop the status round lists the open steps with their evidence; the verdict alone goes out now.
					notes.push({ rule: "acceptance.harness-check", text: `The harness ran ${id}'s acceptance check \`${command}\`: PASSED. Edits to already-passing code are not needed.` });
					this.stopNoteSink.push({ rule: "acceptance.harness-check", text: `Still open in ${id} after its passing check: ${open.join("; ")} — do that work next.` });
				} else notes.push({ rule: "acceptance.harness-check", text: `The harness ran ${id}'s acceptance check \`${command}\`: PASSED. Still open in ${id}: ${open.join("; ")} — do that work next; edits to already-passing code are not needed.` });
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
				await this.reopenTask(id, "acceptance regressed: writes after the passing verification broke it");
			}
			reopened = true;
			await this.emit({
				type: "steer.note",
				rule: "finish.acceptance-regressed",
				text: `${id} "${task.title}" passed its acceptance earlier, but files changed after that check and it now FAILS (its output is in the check result above) — repair the regression and do not break verified work again: before finishing, re-run the acceptance and confirm it stays green.`,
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
			await this.askToContinue(
				`integration gap: new production code unreachable from existing code: ${orphans.join(", ")}`,
				`The run created new code that nothing in the existing codebase uses yet: ${orphans.join(", ")}.`,
				"Should it be wired into the existing code, or is it meant to stand alone?",
				["Wire it into the existing code", "It is meant to stand alone"],
				false,
			);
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
				await this.reopenTask(id, "full suite fails though the test-filtered acceptance passed");
			}
			await this.emit({
				type: "steer.note",
				rule: "finish.full-suite",
				text: `${id} "${task.title}" passed its filtered acceptance, but the project's full suite \`${broadened}\` FAILS (its output is in the check result above) — repair it; finishing requires the full suite green.`,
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
			// Set aside: it comes back in its turn, not because the model tried to stop (nemotron adv-focus-r25 T43-T46: the
			// stop took t3 up again beside t4, and Next lost t4's failing check).
			if (task.parked) continue;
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
			// A verified task's steps are covered by its pass only where the pass saw their work: a signaled
			// step closes on a successful write to its file made before the pass; a signal-free step closes bare.
			// A passing acceptance is proof only for the steps whose own signal is that command. Other steps close on
			// their own evidence (their write or read), or on the model's answer at the stop-time round.
			if (this.state.ledger.verified.includes(id)) await this.closeVerificationStepsCoveredByPass(id);
			const openSteps = (this.state.ledger.tasks[id]?.steps ?? []).filter((s) => !stepSettled(s) && s.status !== "blocked");
			// Signals for tools this run can't call (mode-stripped or adopted from
			// a different tool set) can't deadlock the board — acceptance covers them.
			const stranded = openSteps.filter((s) => s.signal && this.signalable(s.signal.tool));
			if (stranded.length) {
				// A write-mode run with no successful write or command has not done its work: the stranded
				// steps stay open so the stop pauses the run, instead of blocking them and closing it green.
				if (this.noWriteEvidence()) continue;
				// Every requirement is shown met: the steps the plan had for them ask for nothing more.
				if (this.allMet()) continue;
				const missing = stranded.map((s) => `"${task.title}" — step "${s.text}" (expected ${s.signal!.tool}${s.signal!.path ? ` ${s.signal!.path}` : ""})`).join("; ");
				const unmatched = { rule: "finish.evidence-unmatched", text: `Finish is not allowed yet: ${missing}. Perform the missing work or verification.${this.planStands() ? "" : " If the target or signal is wrong, correct the board (task_replace, or fail the step with a replacement). Manually marking a step done uses the same evidence check."}` };
				if (this.stopNoteSink) this.stopNoteSink.push(unmatched);
				else await this.emit({ type: "steer.note", ...unmatched });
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
					text: `Finish is not allowed yet: "${task.title}" has no passing acceptance evidence${failDetail ? ` — latest failure: ${this.cleaned(this.state.ledger.tasks[id]?.acceptance.kind === "command" ? (this.state.ledger.tasks[id]!.acceptance as { command: string }).command : "", failDetail)}` : ""}. Repair the smallest failing behavior, rerun ${acceptanceCommand ? `\`${acceptanceCommand}\`` : "the acceptance check"} failure-closed, and only then finish.`,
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
					// No bare closeout of signal-free steps: a passing verdict says the code builds, not that a
					// signal-free step's work was done (solar v7 closed a review step this way with no tool call).
					// They stay open for the stop-time round, where the model answers per step and the harness
					// records its evidence beside the claim. Signaled steps without proof also stay open.
				}
			}
			if (checkTransition(this.state.ledger, id, "done").ok && (await this.requirementsAllowClose(this.state.ledger.tasks[id]!))) await this.emit({ type: "task.updated", id, to: "done" });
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
		// Only what was said and what commands gave: the harness's own records (file copies, statuses) are not content. r38
		// asked for 1-100 and got 50,000 characters of them.
		const parts = events.flatMap((e) => {
			const text = sliceText(e, (input.to as number) - (input.from as number) < 3);
			return text ? [{ seq: e.seq, what: e.type === "tool.finished" ? e.name : e.type, text }] : [];
		});
		if (!parts.length) return { ok: true, output: "No tool output in that range." };
		const text = parts.length === 1 ? parts[0]!.text : parts.map((x) => `[${x.seq} ${x.what}]\n${x.text}`).join("\n");
		if (text.length <= LOG_SLICE_CAP) return { ok: true, output: text };
		// Reserve space for the recovery marker inside the reporting limit.
		const kept = LOG_SLICE_CAP - 100;
		const head = Math.floor(kept / 6);
		return { ok: true, output: `${text.slice(0, head)}\n…[${text.length - kept} chars of this range omitted — narrow the range for them]…\n${text.slice(-(kept - head))}` };
	}

	/** The call's input with working-out comments taken out of the text it writes (`stripWorkingOut`): write_file
	 *  content, edit_file/file_editor new text, replace_lines and insert text. The log keeps the model's call as sent;
	 *  the file, its echo and every later copy of it do not carry the deliberation. Lines the file had before the run
	 *  and the text an edit replaces are kept. */
	private withoutWorkingOut(call: ToolCall): { input: unknown; removed: number; sample: string[] } {
		const none = { input: call.input, removed: 0, sample: [] as string[] };
		if (!WRITE_ISH.has(call.name) || !call.input || typeof call.input !== "object") return none;
		const input = call.input as Record<string, unknown>;
		const p = typeof input.path === "string" ? normWorkspacePath(input.path, this.deps.workspaceRoot) : undefined;
		if (!p) return none;
		const r = stripWorkingOutInput(input, p, this.originalText(p));
		return r.removed ? r : none;
	}

	private diskText(rel: string): string | undefined {
		if (!this.deps.workspaceRoot) return undefined;
		try {
			return readFileSync(path.join(this.deps.workspaceRoot, rel), "utf8");
		} catch {
			return undefined;
		}
	}

	/** An edit call written another way than its tool asks is logged and run in the tool's own form (`inToolForm`): under the tool
	 *  its arguments are for, with that tool's names, the file it means, and its text without what stood around it. */
	private inItsForm(call: ToolCall): ToolCall {
		const root = this.deps.workspaceRoot;
		let files: string[] | undefined;
		const form = inToolForm(call.name, call.input, root ? { root, get files() { return (files ??= workspaceFiles(root)); }, read: (f) => this.diskText(f), exists: existsSync } : undefined);
		if (!form || !this.tools.some((t) => t.name === form.name)) return call;
		if (form.notes.length) this.formNotes.set(call.callId, form.notes.join(" "));
		return { ...call, name: form.name, input: form.input };
	}

	/** An edit without a path gets the one file that holds the text it replaces, before the call is logged, so everything
	 *  that reads the log sees the file. What was found is told in the call's result (`runExternal`). */
	private withPath(call: ToolCall): ToolCall {
		const root = this.deps.workspaceRoot;
		if (!root || call.name !== "edit_file" || (call.input as { path?: unknown } | null)?.path) return call;
		const guess = guessPath(call.name, call.input, workspaceFiles(root), (f) => this.diskText(f));
		if (!guess) return call;
		this.pathGuesses.set(call.callId, guess.note);
		return guess.path ? { ...call, input: { ...(call.input as object), path: guess.path } } : call;
	}

	/** The write_file input with the Java package line restored when the text has none (`restorePackageLine`). */
	private withPackageLine(input: unknown): { input: unknown; restored?: string } {
		if (!input || typeof input !== "object") return { input };
		const rec = input as Record<string, unknown>;
		const p = typeof rec.path === "string" ? normWorkspacePath(rec.path, this.deps.workspaceRoot) : undefined;
		if (!p || typeof rec.content !== "string") return { input };
		// The file as it is on disk before this write when the run has no copy of it (a file it never read): its own
		// package line decides, and only a file that does not exist yet takes its package from the path.
		const original = this.originalText(p) ?? this.diskText(p);
		const r = restorePackageLine(rec.content, p, original);
		return r.restored ? { input: { ...rec, content: r.content }, restored: r.restored } : { input };
	}

	private readonly pathGuesses = new Map<string, string>();

	private readonly formNotes = new Map<string, string>();

	private async runExternal(call: ToolCall): Promise<ToolResult> {
		const form = this.formNotes.get(call.callId);
		if (!form) return this.runGuessed(call);
		this.formNotes.delete(call.callId);
		const result = await this.runGuessed(call);
		// After the first line of an applied edit, which is read back as "Edited <file>: …"; at the end of a refused one.
		return { ...result, output: result.ok ? result.output.replace(/\n|$/, () => `\n${form}\n`) : `${result.output}\n${form}` };
	}

	private async runGuessed(call: ToolCall): Promise<ToolResult> {
		const guess = this.pathGuesses.get(call.callId);
		if (!guess) return this.runTool(call);
		this.pathGuesses.delete(call.callId);
		if (!(call.input as { path?: unknown }).path) return { ok: false, output: `Nothing was written: the call named no file. ${guess}` };
		const result = await this.runTool(call);
		// After the first line: that one is read back as "Edited <file>: …".
		return result.ok ? { ...result, output: result.output.replace(/\n|$/, () => `\n${guess}\n`) } : result;
	}

	private async runTool(call: ToolCall): Promise<ToolResult> {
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
		await this.noteTestsBefore(call);
		const lost = this.testsLost(call);
		if (lost) {
			const result = await this.deps.tools.execute(call.name, this.withPackageLine(this.withoutWorkingOut(call).input).input, call.callId, { signal: this.abort.signal }).catch((err: unknown) => ({ ok: false, output: `tool error: ${err instanceof Error ? err.message : String(err)}` }));
			return result.ok ? { ...result, output: `${result.output}\n${lost}` } : result;
		}
		const started = this.withRunCommand(call);
		if (started) {
			const result = await this.deps.tools.execute(call.name, started.input, call.callId, { signal: this.abort.signal }).catch((err: unknown) => ({ ok: false, output: `tool error: ${err instanceof Error ? err.message : String(err)}` }));
			return { ...result, output: `${result.output}\n[harness: \`${started.bare}\` cannot find the program's classes on its own, so it was built and run with its classpath.]` };
		}
		const cleaned = this.withoutWorkingOut(call);
		// A whole-file write that drops the Java package line gets the file's own (or its path's) back: a project fact the
		// model need not know (nemotron adv-tdd-r37 seq 34). The log keeps the call as sent.
		const pkg = call.name === "write_file" ? this.withPackageLine(cleaned.input) : { input: cleaned.input };
		try {
			const execute = () => this.deps.tools.execute(call.name, pkg.input, call.callId, { signal: this.abort.signal });
			const result = call.name === "edit_file" || call.name === "replace_lines"
				? await editCapture.run({
					secrets: this.deps.secretValues,
					record: base => this.editBases.set(call.callId, base),
				}, execute)
				: await execute();
			if (pkg.restored && result.ok) return { ...result, output: `${result.output}\n[harness: the package line \`package ${pkg.restored};\` was missing from what was written and has been put back, as the file's package.]` };
			return cleaned.removed && result.ok
				? { ...result, output: `${result.output}\n[harness: ${cleaned.removed} line${cleaned.removed === 1 ? "" : "s"} of working-out comments were left out of what was written (${cleaned.sample.map((l) => `\`${l.length > 60 ? `${l.slice(0, 57)}…` : l}\``).join(", ")}${cleaned.removed > cleaned.sample.length ? ", …" : ""}). Think in your reply, not in the file.]` }
				: result;
		} catch (err) {
			// A failing tool is a result the model can react to, not a failed run.
			return { ok: false, output: `tool error: ${err instanceof Error ? err.message : String(err)}` };
		}
	}

	/** A write_file over a test file the project had, without some of its tests: what is said beside it, with the two ways on (nemotron adv-focus-r8 T34: 432 lines became 159, and the tests that were there before were gone). */
	private testsLost(call: ToolCall): string | undefined {
		if (call.name !== "write_file") return undefined;
		const input = call.input as { path?: unknown; content?: unknown } | undefined;
		if (typeof input?.path !== "string" || typeof input.content !== "string" || !this.deps.workspaceRoot) return undefined;
		const rel = normWorkspacePath(input.path, this.deps.workspaceRoot);
		const names = languageOf(rel)?.tests?.names;
		const before = this.originals.get(rel);
		if (!names || before === undefined || !isTestSourcePath(rel)) return undefined;
		const kept = new Set(names(input.content));
		const gone = names(before).filter((n) => !kept.has(n));
		if (!gone.length) return undefined;
		const files = this.projectFiles();
		const own = testFileFor(this.mainClassFile(), files);
		return `[harness: ${rel} had ${names(before).length} tests before this task, and the file as you wrote it leaves out ${gone.length} of them (${gone.slice(0, 4).join(", ")}${gone.length > 4 ? ", …" : ""}). Put them back, or take this write back with ${UNDO_EDIT} (path "${rel}") and ${own && own !== rel ? `write only the new tests, in ${files.includes(own) ? "" : "a new file "}${own}` : "add the new tests with replace_lines, before its last `}`"}.]`;
	}

	/** The model's command with the program started the way that finds its classes: messages name the program without its
	 *  classpath, to be short, and the model runs what it reads (nemotron adv-focus-r7: five turns on "Could not find or
	 *  load main class"). */
	private withRunCommand(call: ToolCall): { input: Record<string, unknown>; bare: string } | undefined {
		const input = call.input as Record<string, unknown> | undefined;
		if (!SHELL_TOOL_NAMES.has(call.name) || typeof input?.command !== "string") return undefined;
		const run = this.programRunCommand();
		const bare = run ? shortCommand(run, Infinity) : undefined;
		if (!run || !bare || bare === run) return undefined;
		const at = new RegExp(`(^|&&|\\|\\||;)(\\s*)${bare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s|$|;)`, "g");
		const command = input.command.replace(at, (_m, sep: string, gap: string) => `${sep}${gap}${run}`);
		return command === input.command ? undefined : { input: { ...input, command }, bare };
	}

	/** Plan text plus workspace file paths the model has actually touched. Class-style
	 *  step prose ("in ExcelReader") may resolve against evidence, but never against
	 *  invented paths — the file must have appeared in real tool use or plan text. */
	private stepInferenceContext(planText: string, files?: readonly string[]): string {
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
		// The workspace's own source files, so a step naming a class ("Extend ThreadEstimator main") resolves to its
		// file. A facts-first plan has no earlier calls to take paths from (nemotron adv-v10-plan-r9: no step of the
		// plan got a signal, a passing build of the 460-line write closed nothing, and the next move kept naming it).
		// Production files only: a test step says where tests go by its own words, never by a test file that exists.
		const ordered = (files ?? []).filter((f) => SOURCE_STEP_PATH.test(f) && !paths.has(f) && !isTestSourcePath(f)).slice(0, 200);
		return `${planText}\n${[...paths].slice(-80).join("\n")}${ordered.length ? `\n${ordered.join("\n")}` : ""}`;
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
						...(input.covers?.length ? { covers: input.covers } : {}),
						...(input.checks?.length ? { checks: input.checks } : {}),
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
					// Verified and unchanged: the work is proven, so a new plan would only re-create it
					// (csv-solar-v21: three replans after a passing build, ~500k tokens with no change).
					// A repeat of the open plan, verified and unchanged, re-creates work already proven. A replacement
					// with different tasks or steps is a real replan and goes through.
					if (this.planStands()) return { ok: false, output: "The plan stands: the harness made one task per requirement, with its checks, and brings each up when the one before it works. Nothing on the board was changed. Go on with the task that is up; ask_user if the request itself is unclear." };
					const planned = withRunCommands(call.input, this.programRunCommand());
					const replacement = parseTaskReplaceInput(planned).tasks;
					const returned = this.firstPlanProblems(planned, replacement);
					if (returned.length) return rejected(planReturned(returned));
					if (this.replanAddsNothing(replacement)) {
						const open = tasksOfRun(this.state.ledger, this.deps.runId).flatMap((id) => {
							const task = this.state.ledger.tasks[id];
							return task && task.origin !== "divergence" ? task.steps.filter((s) => !stepSettled(s)).map((s) => `${task.id}/${s.id} "${s.text}"`) : [];
						});
						const listed = open.length ? ` Steps still open: ${open.join("; ")}.${this.offered.some((t) => t.name === TASK_TOOL_NAMES.stepUpdate) && !this.planStands() ? " Mark each done with task_step_update if its work is finished, or do that work." : ""}` : "";
						return rejected(`Refused: this replacement adds no work, its acceptance already passed with nothing changed since.${listed}`);
					}
					const tasks = replacement;
					// Verification integrity: a replacement may not carry trivially-passing or
					// impossible acceptance commands — rewriting the board is not a way out of verification.
					for (const t of tasks) {
						if (t.acceptance.kind === "command") {
							const problem = acceptanceProblem(t.acceptance.command);
							const repaired = problem ? repairAcceptanceCommand(t.acceptance.command) : undefined;
							// With requirements to judge by, the task closes on its checks: the plan is taken without this command
							// (adv-focus-r1 T23, csv-focus-r1 T5: a whole plan refused over a `;`).
							if (problem && !repaired && this.requirementChecksOn && t.covers?.length) {
								await this.emit({ type: "steer.note", rule: "acceptance.normalized", text: `Task ${t.id}'s acceptance command was left out: ${problem.split(" — ")[0]}. The task closes when the requirements it covers are shown met.` });
								t.acceptance = { kind: "none" };
								continue;
							}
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
						if (idx < 0) {
							// Tasks that wait for each other: the plan is right but for one link, so the harness takes it out. The task
							// that waits for the fewest goes first, tests after code (nemotron adv-focus-r8, solar r6: the plan was
							// refused, and r8's second one was a single task for six requirements).
							const waits = (t: (typeof pending)[number]) => t.dependsOn.filter((d) => !emitted.has(d)).length + (t.steps.some((st) => isTestWritingStep(st.text)) || /\btests?\b/i.test(t.title) ? 100 : 0);
							const next = pending.reduce((a, b) => (waits(b) < waits(a) ? b : a));
							const cut = next.dependsOn.filter((d) => !emitted.has(d));
							next.dependsOn = next.dependsOn.filter((d) => emitted.has(d));
							await this.emit({ type: "steer.note", rule: "plan.cycle", text: `${next.id} and ${cut.join(", ")} waited for each other, so none could start. The harness made ${next.id} go first.` });
							continue;
						}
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
					const replacementContext = this.stepInferenceContext(ordered.flatMap((t) => [t.title, ...t.steps.map((s) => s.text)]).join("\n"), replaceFiles);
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
							...(input.covers?.length ? { covers: input.covers } : {}),
							...(input.checks?.length ? { checks: input.checks } : {}),
							...(input.needs ? { needs: input.needs } : {}),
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
					// Plan validation (PLAN-026 phase 3): a plan that leaves a requirement without a check is refused here,
					// before the board changes, naming each gap. Two refused plans, then the user is asked; after that
					// question a plan with gaps is accepted with the gaps stated (the stop gate still holds).
					// What fails on the current code before the plan changes: a replan does not change the code, so those
					// failures stand (nemotron adv-v10-plan-r30 T27: the replan staled the tasks whose tech_debt.xlsx check had
					// failed, every requirement read "open", and Next fell back to the new plan's first step).
					const failingBefore = this.failingChecksOnCurrentCode();
					const planCheck = await this.validatePlanChecks(built);
					built.splice(0, built.length, ...planCheck.tasks, ...planCheck.add);
					for (const id of drop) await this.emit({ type: "task.updated", id, to: "stale" });
					for (const task of built) await this.emit({ type: "task.created", task });
					const carried = failingBefore.length ? this.failingCarriedNote(failingBefore, built) : "";
					if (planCheck.accepted || carried) await this.noteAll([{ rule: "plan.checks", text: [planCheck.accepted ?? "", carried].filter(Boolean).join("\n") }]);
					await this.notePlannedLibraries();
					await this.notePlannedNames(call.input);
					// The new plan's checks run on the code as it is now, so the next request shows what fails.
					if (failingBefore.length) await this.runRequirementRunChecks("active");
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
			if (err instanceof ToolUnavailable) throw err;
			// A plan that fails on a check's shape gets the shape shown, not just named (nemotron adv-v9-r1: the next plan
			// after such an error dropped every check).
			if (err instanceof SchemaError) return rejected(`invalid input: ${err.message}${/\.checks\[/.test(err.message) && this.requirementChecksOn ? `\n${await this.checkExampleText()}` : ""}`);
			// A ledger rule the proposal broke is the model's error to correct, not a
			// run failure: escaping here would leave the tool call without its result.
			if (err instanceof LedgerError) return rejected(err.message);
			throw err;
		}
	}

	/** The model marked a task done and its acceptance check passed. Each open step closes on its own evidence:
	 *  a run_command step on this pass (or the latest passing run of it), another signaled step on a call that
	 *  matches its signal, and a signal-free step on the model's claim (it asked for the whole task), recorded as
	 *  reconciled. A signaled step with no matching call stays open; the caller names it. */
	private async closeStepsOnAcceptance(taskId: string, command: string): Promise<void> {
		const task = this.state.ledger.tasks[taskId];
		if (!task) return;
		const open = task.steps.filter((st) => !stepSettled(st) && st.status !== "blocked");
		if (!open.length) return;
		const passingRun = settledCalls(this.state, task.startedSeq ?? 0).filter(({ call }) => {
			if (!SHELL_TOOL_NAMES.has(call.name)) return false;
			const cmd = (call.input as { command?: unknown } | undefined)?.command;
			return typeof cmd === "string" && isCheckCommand(cmd, this.deps.workspaceRoot) && commandServesAcceptance(cmd, command);
		}).at(-1)?.call.callId;
		const closed: string[] = [];
		for (const st of open) {
			let callIds: string[] | undefined;
			let reason: string | undefined;
			if (st.signal?.tool === "run_command") callIds = passingRun ? [passingRun] : [];
			else if (st.signal) {
				const proof = this.windowProof(taskId, st, true);
				if (!proof) continue;
				callIds = [proof];
			} else {
				callIds = [];
				reason = `reconciled: closed with the task by the model — acceptance \`${command}\` passed`;
			}
			if (st.status === "pending") {
				if (!checkStepUpdate(this.state.ledger, taskId, st.id, "in_progress", [], this.state.outcomes).ok) continue;
				await this.emit({ type: "step.updated", taskId, stepId: st.id, to: "in_progress", callIds: [] });
			}
			if (!checkStepUpdate(this.state.ledger, taskId, st.id, "done", callIds, this.state.outcomes, reason).ok) continue;
			await this.emit({ type: "step.updated", taskId, stepId: st.id, to: "done", callIds, ...(reason ? { reason } : {}) });
			closed.push(st.id);
		}
		if (closed.length) await this.emit({ type: "steer.note", rule: "step.closed-on-acceptance", text: `Steps ${closed.join(", ")} of ${taskId} are closed: the acceptance check \`${command}\` passed, and each closed step's own evidence (or, for a step with no target, your close of the task) stands behind it.` });
	}

	private async updateTask(input: { id: string; status: Task["status"]; reason?: string }): Promise<ToolResult> {
		const rejected = (message: string): ToolResult => ({ ok: false, output: message });
		input.id = resolveTaskId(this.state.ledger, input.id);
		const reasonField = input.reason === undefined ? {} : { reason: input.reason };
		// "Done" in the same reply as the edit is judged on that edit, so it is built first (which may close the task).
		if (input.status === "done" && this.state.ledger.tasks[input.id]) await this.buildBeforeBatchEnd();
		if (this.state.ledger.tasks[input.id]?.status === input.status) return { ok: true, output: `Task ${input.id} is already ${input.status}.` };
		// Full-continuous (boardControl: "none"): no board invariants — apply directly.
		if (this.behavior.boardControl === "none") {
			await this.emit({ type: "task.updated", id: input.id, to: input.status, ...reasonField });
			return { ok: true, output: `Task ${input.id} is now ${input.status}.` };
		}
		const check = checkTransition(this.state.ledger, input.id, input.status);
		const target = this.state.ledger.tasks[input.id];
		if (input.status === "done" && target && !(await this.requirementsAllowClose(target))) {
			const notShown = this.coveredRequirementsNotMet(target);
			const owed = notShown.length ? undefined : this.requirementsOfRun()?.design;
			if (owed) return rejected(`Task ${input.id} works, but the tasks after it build on \`${owed.signature}\` from your plan: ${sharedMissing(owed)}.`);
			return rejected(`Task ${input.id} cannot be done yet: its checks do not show ${notShown.map((r) => `${r.id} (${r.reason})`).join("; ")}. Do that work${this.planStands() ? "." : ", or correct the task's checks with task_replace."}`);
		}
		const blockedRefusal = input.status === "blocked" && target ? this.unfinishedNotBlocked(target, input.reason) : undefined;
		if (blockedRefusal) return rejected(blockedRefusal);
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
		if (!recheck.ok) {
			const left = (this.state.ledger.tasks[input.id]?.steps ?? []).filter((st) => !stepSettled(st) && st.status !== "blocked");
			const named = left.map((st) => `${st.id} "${st.text}"${st.signal ? ` (needs ${st.signal.tool}${st.signal.path ? ` ${st.signal.path}` : ""})` : ""}`).join("; ");
			return rejected(left.length ? `The acceptance check passed, but these steps have no evidence of their own yet: ${named}. Do that work, or correct the plan if the step is wrong.` : recheck.message);
		}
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
		const WRITE_STEP_TOOLS = new Set(["write_file", "edit_file", "file_editor", "append_file", "insert_lines", "replace_lines", "apply_patch", "run_command"]);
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

	/** Set during a stop while the board settles; see stopCheck. */
	private stopNoteSink: Array<{ rule: string; text: string }> | undefined;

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
		// The model stops, or replies to the closing turn, with every requirement met: the run is complete, whatever steps its
		// plan still lists.
		if (this.finishing || (this.allMet() && (await this.finishMet()))) return this.enter("Verify");
		// Stop-time fallback: a run that wrote code with no command acceptance on its board still gets one
		// harness verdict — the project's own test command. A fail sends its output back to the model.
		const fallback = await this.stopFallbackCheck();
		if (fallback === "refused") return this.enter("ModelCall");
		if (fallback === "paused") return this.pause("project tests fail at stop");
		// Eager acceptance: the model says the work is done, so the harness runs each open command
		// acceptance once now (cached by reusableProof when nothing changed). A pass closes the task;
		// a fail puts the output in front of the model and the stop is refused below. Measured
		// csv-solar-v19: 38 turns of re-running tests after a green the harness never verified.
		// Open-work notes raised while the board settles are held: when the status round fires it is the one
		// message about open work (v9 replay: the same 600-char step went out three times in one stop).
		this.stopNoteSink = [];
		await this.harnessAcceptanceCheck();
		await this.verifyFromEarlierProof();
		if (this.statusAwaiting) {
			this.statusAwaiting = false;
			await this.applyStatusReply(this.lastAnswer);
		}
		await this.closeBoard();
		const held = this.stopNoteSink;
		this.stopNoteSink = undefined;
		// The harness keeps the board and judges each requirement itself, so the model is not asked for the tasks' status in
		// JSON: it is told what is not shown yet, once, in the request's words (eval:walk: seven replies on a finished program).
		// The same before the first write: asking for the status took the write tools away for a turn whose Next said "write the
		// code now", and seven right files were refused (eval:walk, gradle-planner with recorded replies).
		if (this.taskFocusOn && this.requirementsOfRun()?.keyed && this.isWritable() && this.openRunTasks().length > 0) {
			const gate = await this.requirementsStop();
			if (gate === "refused") return this.enter("ModelCall");
			if (gate === "paused") return;
			if (this.successfulMutations > 0 && !(await this.finishMet())) return this.enter("ModelCall");
		}
		if (this.isWritable() && this.statusAsks < STATUS_ASKS_PER_RUN && (this.statusAsks === 0 || this.statusNeedsRetry) && this.window.refusals < this.limits.maxRefusals && this.openRunTasks().length > 0) {
			this.statusAsks++;
			this.statusAwaiting = true;
			await this.emit({ type: "steer.note", rule: "board.status", text: this.statusRequestText() });
			this.stripOnce = true;
			return this.enter("ModelCall");
		}
		if (held.length) await this.noteAll(held);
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
		// Facts-first runs have no sketch: the plan was asked for as the first call (plan.first), and changes made
		// without one are the same untracked work.
		const sketchOwed = this.planOwedInLog();
		if (open.length === 0 && this.isWritable() && (sketchOwed || (this.successfulMutations > 0 && this.planFirstOwedInLog()))) {
			if (this.window.refusals < this.limits.maxRefusals) {
				this.window.refusals++;
				const why = sketchOwed ? "you started implementing, so the investigation sketch was retired, and the implementation plan was never written" : "you changed files, and the plan asked for as your first call was never written";
				await this.emit({ type: "steer.note", rule: "finish.plan-owed", text: `The run isn't finished: ${why} — nothing tracks or verifies the changes. Write the plan now in one task_replace (tasks with the write/edit steps for the files you changed and an acceptance command that runs the tests), then finish the work it describes.` });
				await this.emit({ type: "stop.refused", openTaskIds: [] });
				return this.enter("ModelCall");
			}
			return this.pause("plan owed: implementation started but no implementation plan tracks or verifies it");
		}
		if (open.length === 0) {
			const gate = await this.requirementsStop();
			if (gate === "refused") return this.enter("ModelCall");
			if (gate === "paused") return;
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
			const titles = open.map((id) => `"${ledger.tasks[id]?.title ?? id}"`).join(", ");
			const question = `The agent keeps trying to finish but these tasks are still open: ${names}. Continue working? Choosing no pauses the run for your direction — unfinished work will not be reported as complete.`;
			const proceed = this.deps.onSteerAsk ? await this.deps.onSteerAsk(question) : false;
			const askOpen = async (reason: string) => {
				if (this.deps.onSteerAsk) return this.pause(reason);
				await this.askToContinue(reason, `The agent keeps trying to finish, but this work is still open: ${titles}.`, "Keep working on it?", ["Continue"], false);
			};
			if (proceed) {
				// Fresh refusal window — the user chose to let it keep working.
				this.window.refusals = 0;
			} else {
				if (this.noWriteEvidence()) {
					await this.emit({ type: "steer.note", rule: "finish.no-evidence", text: `The run ended with open work and no successful write or command: ${names}. It is paused, not complete — resume to do the work.` });
					return askOpen("no write evidence: open work ended with no successful write or command");
				}
				await this.emit({ type: "steer.note", rule: "finish.open-paused", text: `The run is paused, not complete: ${names} remain open. Resume to repair the evidence or correct the plan; ending here must never be scored as completion.` });
				return askOpen(`open work requires user direction: ${names}`);
			}
		}
		this.window.refusals++;
		await this.emit({ type: "stop.refused", openTaskIds: openTasks(this.state.ledger, this.deps.runId) });
		this.enter("ModelCall");
	}

	private async verify(): Promise<void> {
		// The work is shown and the user has no word of it: one more turn for the summary.
		const gone = this.wordAsked || !this.allMet() ? [] : this.testsClaimed();
		if (!this.wordAsked && (!this.lastWord() || gone.length) && this.allMet()) {
			this.finishing = true;
			this.metSinceTurn ??= this.state.counters.turns;
			if (gone.length) {
				this.wordAsked = true;
				this.stripOnce = true;
				await this.noteAll([{ rule: "finish.requirements-met", text: `Your summary names ${gone.map((n) => `\`${n}\``).join(", ")}, and no file of the project has ${gone.length === 1 ? "that test" : "those tests"} any more. The user reads the summary as what is there: give it once more with the tests that exist, and say what is left without one.` }]);
				this.rewordSummary = true;
			}
			return this.enter("ModelCall");
		}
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
			return t?.status === "done" && t.acceptance.kind !== "none" && !ledger.verified.includes(id) && !t.evidence.some((e) => e.startsWith(PROVEN));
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

export function webResearchUseless(output: string, decl?: WorkspaceDeclarations): boolean {
	// Compile errors that are all about the project's own code, a platform type or the language itself have no
	// web answer; the compiler already gave it.
	// A test run that died is explained where it is reported (testRunDied); the web answered it with a Spring Boot bug.
	if (testRunDied(output)) return true;
	const classified = classifyCompileErrors(output, decl);
	if (classified.length && !classified.some((e) => e.kind === "unknown-api")) return true;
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

/** What the rolled-back edits got wrong, so the change can be made again without it: each failing line as the model
 *  wrote it and its fix. Line numbers belong to the text that failed, which is no longer in the file, so none are given,
 *  nor the workspace path Maven prints (nemotron adv-v10-plan-r28 T33: the note said `/private/var/…/Parser.java:[205,75]
 *  illegal escape character`, line 205 of the restored file was the printf, the corrected line was in no request after
 *  the rollback, and T34 re-sent the change with the same regex). */
export function rolledBackFailure(output: string, fixes: ReadonlyArray<{ path: string; line: number; error: string; fix: string; source?: string }>): string {
	const seen = new Set<string>();
	const items = fixes.filter((f) => f.source?.trim() && !seen.has(f.source.trim()) && !!seen.add(f.source.trim())).slice(0, 3);
	const unnumbered = (fix: string) => fix
		.replace(/\s*\((?:replace_lines|lines?) [^)]*\)/g, "")
		.replace(/\b([Ll])ines? \d+(?:-\d+)?\b/g, (_m, l: string) => (l === "L" ? "That line" : "that line"));
	if (items.length) return ` What failed in those edits, to get right when you make the change again:${items.map((f) => `\n- \`${f.source!.trim()}\` (${f.error}): ${unnumbered(f.fix).slice(0, 600)}`).join("")}`;
	const e = buildErrors(output)[0];
	return e ? ` Their first error: ${e.message}${e.detail.symbol ? ` (symbol: ${e.detail.symbol})` : ""} in ${e.path.split("/").pop()}, on a line of the text that failed.` : "";
}

/** The build note's error list: one line per file, line and message, with the columns when javac reported it more than
 *  once there (r28: "Parser.java line 205: illegal escape character" four times, once per escape). */
export function sameLineErrors(errors: ReadonlyArray<BuildError>): string[] {
	const groups = new Map<string, { text: string; columns: number[] }>();
	for (const e of errors) {
		const text = `${e.path.split("/").pop()} line ${e.line}: ${e.message}${e.detail.symbol ? ` (symbol: ${e.detail.symbol})` : ""}`;
		const g = groups.get(text) ?? { text, columns: [] };
		g.columns.push(e.column);
		groups.set(text, g);
	}
	return [...groups.values()].map((g) => (g.columns.length > 1 ? `${g.text} (${g.columns.length} times, columns ${g.columns.join(", ")})` : g.text));
}

/** A reason cut to `max` chars at a whole quoted entry, never inside one (r25: "`java com.t. It printed:"). */
function wholeEntries(reason: string, max: number): string {
	if (reason.length <= max) return reason;
	const cut = reason.slice(0, max);
	const at = Math.max(cut.lastIndexOf('", '), cut.lastIndexOf('"; '));
	const kept = at > 0 ? cut.slice(0, at + 1) : cut.replace(/\s+\S*$/, "");
	const more = (reason.slice(kept.length).match(/"(?:[^"\\]|\\.)*"/g) ?? []).length;
	return `${kept}${more ? `, and ${more} more` : " …"}`;
}
