/**
 * Shared agent-facing types (vscode-free). These types describe the run-view
 * stream and host composition seams used by the harness production path. The
 * legacy AgentRunner remains test-only and re-exports this module.
 */

import type { FileChangeKind } from "../tools/fileTools";
import type { RunErrorKind } from "./errorKind";
import type { ApprovalsProvider, EventsProvider, FilesProvider, MemoryProvider, RecallProvider, ResumeProvider, ToolsProvider, TranscriptsProvider } from "./seams";
import type { CheckpointProvider } from "../harness/core/policies/checkpoint";
import type { ReferenceProbe } from "../harness/core/policies/references";
import type { AutonomySource, AutonomyTier } from "../harness/control/types";

export interface ProviderSettings {
	providerId: string;
	baseUrl: string;
	modelId: string;
	apiKey: string;
	maxIterations: number;
	profile?: string;
	/** Behavior profile id (rule-set document). Explicit: wins over the model match and must exist in the active set. */
	behaviorProfile?: string;
	/** Provider-profile wire-shape override; absent/auto resolves through the API-shape matrix. */
	apiShape?: "cline" | "responses" | "conversations" | "chat" | "auto";
	contextWindow?: number;
	maxTokens?: number;
	/** In-flight tool ceiling for parallel batches (default 6). */
	maxParallelTools?: number;
	/** Eval observability: capture exact provider request/response bodies in the durable log. */
	wireCapture?: boolean;
	/** Eval override of the behavior profile's context scope ("task": one task per request). Applied while
	 *  the profile resolves, so the context policy is built with it; never published to the rule set. */
	contextScope?: "task";
	/** How many files one reply is asked for (evals); absent: the model's measured level (behaviors/modelLevels.ts). */
	replyFiles?: number;
	/** Where test results are read from: "text" (what the runner prints, default) or "reports" (its own report). */
	testResults?: import("../languages/testSummary").TestResults;
	/** A/B experiment arm ("minimal"): the rules named in harness/core/arms.ts are off for this run. */
	arm?: "minimal";
	/** Canonical autonomy override (PLAN-025). Explicit run/job/provider-profile
	 *  values use this field; absent = measured/model-class/global resolution. */
	autonomy?: AutonomyTier;
	/** Internal resolution provenance for `autonomy` (job/run/model-profile). */
	autonomySource?: AutonomySource;
	/** Backward-compatible planning/steering alias (PLAN-025 prototype). Canonical
	 *  resolution maps scaffolded→L1, continuous→L2, full-continuous→L3. */
	executionMode?: "scaffolded" | "continuous" | "full-continuous";
}

/** What a finished run hands to the next task: summary + the files it touched. */
export interface RunDigest {
	task: string;
	status: string;
	summary: string;
	filesChanged: string[];
	at: number;
	/** HEAD sha at the end of this run — used to verify the work is still in the tree after a restore. */
	endSha?: string;
}

export type AgentMode = "code" | "smart" | "ask" | "plan" | "bypass";

/** A user-attached file carried into the run; image/* bytes reach the model as image parts. */
export interface RunnerAttachment {
	filename: string;
	mediaType: string;
	data?: Uint8Array;
}

export type RunViewEvent =
	| { type: "run-started"; task: string; modelId?: string; modelProfile?: string; contextWindow?: number }
	| { type: "assistant-text"; iteration: number; text: string }
	| { type: "reasoning"; iteration: number; text: string; redacted?: boolean }
	| { type: "tool-started"; id: string; name: string; input: unknown; iteration?: number }
	| { type: "tool-finished"; id: string; name?: string; ok: boolean; output: string; durationMs: number; iteration?: number; refused?: boolean }
	| {
			type: "file-changed";
			path: string;
			kind: FileChangeKind | "deleted";
			added?: number;
			removed?: number;
			diff?: string;
			/** Who changed it when not a file tool: a shell command the run ran, or the harness itself (a rollback). */
			by?: "shell" | "harness";
		}
	| { type: "assistant-delta"; text: string }
	/** A turn's streamed deltas produced no user-visible text (e.g. text-channel
	 *  tool-call syntax recovered into real calls) — drop any open streaming bubble. */
	| { type: "assistant-clear" }
	/** One model call, as sent: the system prompt, the messages and the offered tools. Transient (not persisted):
	 *  rebuilt on replay from the model.request event. The chat row's info button shows it. */
	| { type: "model-call"; turn: number; purpose?: string; system?: string; messages: unknown[]; tools?: string[] }
	/** The reply to a model-call: its text, the calls it made and its usage. Transient, paired by turn. */
	| { type: "model-reply"; turn: number; text: string; toolCalls: string[]; usage?: { inputTokens: number; outputTokens: number; cachedTokens: number }; response?: unknown }
	| { type: "reasoning-delta"; text: string }
	| { type: "tool-output-delta"; text: string }
	| { type: "info"; text: string; key?: string; meta?: Record<string, unknown> }
	| { type: "check"; command: string; ok: boolean; durationMs: number; output: string }
	/** Something the harness did on its own, shown beside the model's tool calls: read the project, built after an
	 *  edit, read the compile errors, ran the request's example or a task's check, judged a requirement, researched.
	 *  `ok` absent = no verdict; `detail` is the expandable body. */
	| { type: "harness-step"; kind: string; title: string; ok?: boolean; detail?: string; durationMs?: number }
	| { type: "plan-ready"; path: string }
	/** The whole plan, each time it changes (a new or replaced plan, the harness's repairs, a task gone stale): one
	 *  row per live task with its steps, the requirements it covers, its checks and what it waits on. */
	| { type: "plan-table"; version: number; tasks: PlanTableTask[]; superseded: number }
	| { type: "task-board"; tasks: Array<{ id: string; title: string; status: string; steps: Array<{ id: string; text: string; status: string }> }> }
	// Lightweight ledger names (always emitted, debug-independent) so the view can
	// resolve t1/s3 refs in narration to task titles without the full board.
	/** Where the run is in its plan, each time a task opens, closes or is set aside. */
	| { type: "plan-progress"; tasks: Array<{ id: string; title: string; status: "done" | "now" | "aside" | "later" }> }
	| { type: "task-named"; id: string; title?: string; steps?: { id: string; text: string }[] }
	| { type: "task-progress"; objective: string; completed: string[]; inProgress: string[]; next: string[]; blockers: string[] }
	| { type: "permission-request"; id: string; tool: string; path: string; command?: string; input?: unknown; diff?: string; callId?: string }
	| { type: "permission-response"; id: string; decision: "allow" | "always" | "deny" | "alwaysTool" | "alwaysRule" | "stopped" | "timeout" }
	| { type: "loop-detected"; tool: string; count: number }
	| { type: "mode-blocked"; mode: AgentMode }
	| {
			type: "usage";
			inputTokens: number;
			outputTokens: number;
			cacheReadTokens: number;
			cacheWriteTokens: number;
			reasoningTokens?: number;
			/** Provider-reported cumulative billed cost (not all providers report). */
			totalCost?: number;
			iteration?: number;
			contextMsgs?: number;
			/** Input size of the request this event covers — ≈ current context fill. */
			requestTokens?: number;
			contextWindow?: number;
			contextPct?: number;
			/** Effective context ceiling for this run's task profile (compaction triggers against this, not the model's max window). */
			contextBudget?: number;
		}
	| {
			type: "run-finished";
			status: string;
			text: string;
			iterations: number;
			/** What the run accomplished, from the harness's own state: the plan's tasks and the request's requirements. */
			outcome?: RunOutcomeSummary;
			/** Net change per file from the run's start to its end (not the last edit's diff), set by the host. */
			files?: Array<{ path: string; kind: "created" | "modified" | "deleted"; added: number; removed: number }>;
		}
	| { type: "run-failed"; error: string; errorKind?: RunErrorKind; retryable?: boolean }
	/** No activity for the stall threshold while running — transient, never persisted. */
	| { type: "run-stalled"; idleMs: number }
	/** The step cap was reached; the agent is kept so the user can continue or stop. */
	| { type: "run-paused"; iterations: number; limit: number; text: string }
	// Multi-agent orchestration events (emitted by the executor, not the runner).
	| { type: "fanout"; slices: { index: number; title: string; owns: string[] }[] }
	| { type: "fanin"; results: { index: number; title: string; status: "merged" | "resolved" | "failed"; detail?: string }[] }
	| { type: "fanin-conflict"; index: number; files: string[] }
	| { type: "slice-status"; index: number; title: string; status: "running" | "done" | "failed" | "stopped"; summary?: string };

export interface RunnerHost {
	workspaceRoot: string;
	isDirty: (absPath: string) => boolean;
	relativePath: (absPath: string) => string;
	currentMode: () => AgentMode;
	emit: (event: RunViewEvent) => void;
	/** Directory for save_plan output; defaults to ".kronyx/plans" (relative to workspaceRoot for local tools, absolute for remote). */
	planDir?: string;
	/** Environment descriptor for the system prompt, e.g. "the user's VS Code workspace". */
	environment?: string;
	/** Local IDE host: enables the IDE tool policy (parallel reads in ask/plan, concurrency gate, update_progress). Off for the cloud worker. */
	ideTools?: boolean;
	/** Diagnostic sink; optional outside the extension. */
	log?: (tag: string, message: string) => void;
	/** Tool provider seam: the agent's full tool set. Default: local file + fetch tools. */
	tools?: ToolsProvider;
	/** web_search provider config for the default fetch tools (host supplies
	 *  userConfig locally, user settings on the worker). */
	webSearch?: import("../tools/fetchTools").WebSearchConfig;
	/** Known secret values, scrubbed from every tool result before the model sees it. */
	secretValues?: () => Iterable<string>;
	/** Approval seam: rule check + interactive confirm for writes. */
	approvals?: ApprovalsProvider;
	/** Memory seam: prompt context + durable fact persistence. */
	memory?: MemoryProvider;
	/** Recall seam: prior transcripts + semantic scorer for recall_context. */
	recall?: RecallProvider;
	/** Transcript seam: canonical transcript persistence after each run. */
	transcripts?: TranscriptsProvider;
	/** Files seam: pre-write snapshots + host-side command execution. */
	files?: FilesProvider;
	/** Events seam: durable KronyxEvent record sink (canonical run log). */
	events?: EventsProvider;
	/** Resume seam: seed messages from a prior run's durable log. */
	resume?: ResumeProvider;
	/** Checkpoint seam (PLAN-024 6.1): workspace snapshot/restore for bounded
	 *  loop recovery. Opt-in — only hosts whose workspace is safe to commit and
	 *  hard-reset (eval copies, throwaway checkouts) should supply one; the IDE
	 *  leaves it unset until the capability is measured. */
	checkpoint?: CheckpointProvider;
	/** Reference-probe seam: workspace symbol-reference lookup enabling the
	 *  harness's finish-time integration gate. Opt-in — absent leaves the gate
	 *  off for hosts that cannot scan the workspace. */
	referenceProbe?: ReferenceProbe;
	/** Opt-in language-server symbol-facts seam (IDE eval/IDE runs only —
	 *  the loop emits implementation.symbol-facts notes after failed
	 *  verification when present). */
	symbolProbe?: import("../harness/core/policies/symbols").SymbolProbe;
	/** Opt-in workspace observation: tracked files are hashed at call boundaries so any change (tool,
	 *  script, formatter, editor) is logged as a fact. Local hosts use createFsWorkspaceObserver;
	 *  sandboxed hosts createShellWorkspaceObserver. */
	workspaceObserver?: import("../harness/core/policies/workspace").WorkspaceObserver;
	/** Harness-side research provider for the positive-guidance ladder. Absent =
	 *  no research rung — the ladder tops out at local facts. */
	research?: import("../harness/core/policies/research").ResearchProvider;
}

/** Modes where a run that ends with zero tool calls gets one "proceed" nudge. */
export const WRITE_MODES: ReadonlySet<AgentMode> = new Set(["code", "smart", "bypass"]);

/** A run's end state for the result card: the live plan tasks and every requirement with its evidence-judged status. */
export interface RunOutcomeSummary {
	tasks: Array<{ id: string; title: string; status: string; by: "plan" | "harness" | "split" }>;
	requirements: Array<{ id: string; text: string; status: "open" | "met" | "unmet" | "unconfirmed"; reason?: string; /** Only the run's own tests show it, or a name it asks for was left out. */ ownWord?: boolean }>;
}

/** One task of a `plan-table` view event. */
export interface PlanTableTask {
	id: string;
	title: string;
	status: string;
	/** "plan" for the model's plan, "harness" for a task the harness added (a requirement, the example, no arguments),
	 *  "split" for one the harness split off a plan task that covered several requirements. */
	by: "plan" | "harness" | "split";
	covers: string[];
	dependsOn: string[];
	steps: Array<{ id: string; text: string; status: string }>;
	/** Each check in words; `acceptance` is the task's acceptance command, when it has one. */
	checks: string[];
	acceptance?: string;
}
