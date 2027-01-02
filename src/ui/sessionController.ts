import { randomUUID } from "node:crypto";
import { promises as fs, readFileSync } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { AgentMode, ProviderSettings, RunnerAttachment, RunnerHost } from "../agent/types";
import type { EngineKind } from "../agent/engine";
import type { AutonomyTier } from "../harness/control/types";
import { chooseTransport, type TransportKind } from "../harness/adapters";
import { assembleHarnessRun, composeHarnessUserContext } from "../harness/assemble";
import { assembleToolSet } from "../agent/toolSet";
import { WRITE_MODES } from "../agent/types";
import { isConversationalTask } from "../agent/taskGuard";
import { acceptsImages } from "../agent/vision";
import { evaluate, parsePermissionsText, ruleFor, type PermissionLayers, type PermissionRules } from "../agent/permissions";
import { readGlobalModePermissions, readGlobalPermissions } from "../permStore";
import type { PriorTranscript } from "../agent/recall";
import type { AgentMessage } from "@cline/shared";
import { checksOnFinish, runChecks } from "../checks";
import { limitOutput } from "../context/ingest/commandOutput";
import { E2bSandbox, sandboxBackend, sandboxEnabled } from "./e2b";
import { appendFact, createIdeRecallScorer, embedTexts, embeddingModel, indexFile, loadMemoryContext, logEpisode } from "./memory";
import { buildRunIndex, indexRunDigests, searchRunDigests } from "./runMemory";
import { createFileTools } from "../tools/fileTools";
import { parserOf } from "../languages";
import { FileEventLog } from "../harness/core/eventLog";
import { StallWatch } from "../harness/core/stall";
import { shellExec } from "../harness/tools/exec";
import type { TestResults } from "../languages/testSummary";
import { createFsReferenceProbe } from "../harness/tools/referenceProbe";
import { createIdeSymbolProbe } from "./symbolProbe";
import { createIdeWorkspaceObserver } from "./ideWorkspaceObserver";
import { createRegistryGet } from "../tools/packageRegistry";
import { createWebResearchProvider } from "../harness/core/policies/research";
import { findSpecTestFiles } from "../harness/tools/specFiles";
import { runHarness } from "../harness/core/runner";
import { ideBuildProvenance } from "./buildProvenance";
import { buildHarnessReport } from "../harness/report/report";
import type { HarnessLoop } from "../harness/core/loop";
import { createFetchTools } from "../tools/fetchTools";
import { createMcpTools, type McpServerConfig } from "../tools/mcpTools";
import { createProcessTools, type ProcTools } from "../tools/procTools";
import { createLocalBrowserTools, type LocalBrowserTools } from "../tools/localBrowserTools";
import { userConfig } from "../userConfig";
import { insertMemoryEvent, listRecentRuns, openStore, upsertHarnessReport } from "../store";
import { ingestRunFeedback, ingestRunProfile, listModelProfiles } from "../context/knowledge/modelProfiles";
import { computeBehaviorSignals } from "../harness/report/behaviorSignals";
import { schemaFingerprints, schemaVariations } from "../harness/report/schemaVariation";
import { SqliteKnowledgeStore } from "../context/knowledge/sqliteKnowledgeStore";
import { ideRuleSetSource } from "./ruleSync";
import { apiKey, webAppUrl } from "../auth";
import { SqliteExecutionStateStore } from "../context/state/sqliteExecutionStateStore";
import { createIdeTools } from "./ideTools";
import { createTypeApiTool } from "../tools/typeApiTool";
import { autoApproveWrites, currentSelection, estimateCostUsd, implementPrompt, modelContextWindow, modelPricing, networkAllowHosts, pickModel, planDir, type ProfileCatalog, profiles, promptForApiKey, providerErrorMessage, readProviderSettings, resolveProvider } from "../config";
import { log } from "../log";
import type { ApiCallRow } from "../store";
import * as git from "../git";
import { netFileChanges } from "../diff/hunks";
import type { RunComments } from "./comments";
import type { DiffReview } from "./diffReview";
import type { AttachmentPreview, ModelOption, RunViewProvider, WebviewMessage } from "./runViewProvider";

const MENTION_TOTAL_CAP = 50 * 1024;

/** The eval-job's answer to a question pause — unattended windows have nobody
 *  to ask, so the loop proceeds on best judgment (in-loop answerQuestion dep). */
const EVAL_JOB_ANSWER =
	"No user is available — this is an automated eval run. Proceed with your best judgment using the workspace evidence; do not ask again unless genuinely blocked.";

/** Writes a run that failed during assembly to the session log: a harness.error and a failed run.status. */
async function recordAssemblyFailure(file: string, runId: string, reason: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const log = await FileEventLog.open(file);
	await log.append({ type: "harness.error", runId, site: "assembly", message: reason });
	await log.append({ type: "run.status", runId, status: "failed", reason });
}

export interface GitSettings {
	autoBranch: boolean;
	branchPrefix: string;
	commitOnFinish: boolean;
}

export function gitSettings(): GitSettings {
	const config = vscode.workspace.getConfiguration("kronyx");
	return {
		autoBranch: config.get<boolean>("git.autoBranch", false),
		branchPrefix: config.get<string>("git.branchPrefix", "kronyx/"),
		commitOnFinish: config.get<boolean>("git.commitOnFinish", false),
	};
}

/** Global phase-1 lock: only one run may be active across all surfaces. */
export class RunLock {
	private owner: string | undefined;

	tryAcquire(name: string): boolean {
		if (this.owner) return false;
		this.owner = name;
		return true;
	}

	release(name: string): void {
		if (this.owner === name) this.owner = undefined;
	}

	get current(): string | undefined {
		return this.owner;
	}
}

export interface RunRecord {
	task: string;
	session: string;
	status: string;
	durationMs: number;
	at: number;
	tokensIn?: number;
	tokensOut?: number;
	cacheRead?: number;
	cacheWrite?: number;
	runId?: string;
}

/** Per-workspace tab strip state; `engines`/`autonomies` remember each session's execution engine and autonomy override. */
interface TabState {
	last?: string;
	tabs?: string[];
	engines?: Record<string, EngineKind>;
	autonomies?: Record<string, AutonomyTier | "auto">;
}

export interface SessionDeps {
	independent?: (root: string, runId: string) => import("../harness/verification/independent").IndependentHost | undefined;
	context: vscode.ExtensionContext;
	output: vscode.OutputChannel;
	runLock: RunLock;
	modeRef: { current: AgentMode };
	viewState: { models: ModelOption[]; groups?: ProfileCatalog[]; signedIn?: boolean; userEmail?: string };
	/** Re-push the composer pick (read from config) and catalogs to every surface. */
	pushViewState: () => void;
	surfaces: Set<RunViewProvider>;
	diffReview: DiffReview;
	comments: RunComments;
	recordRun: (entry: RunRecord) => void;
	isSidebar?: (controller: SessionController) => boolean;
	recordUsage: (entry: { session: string; task: string; tokensIn: number; tokensOut: number; cacheRead?: number; cacheWrite?: number; at: number }) => void;
	/** Insert one per-request usage row into the api_calls ledger; returns the row id (or -1). */
	recordApiCall?: (call: ApiCallRow) => number;
	persistEvent: (session: string, event: Parameters<RunViewProvider["post"]>[0], runId?: string) => void;
	loadEvents: (session: string) => Promise<Parameters<RunViewProvider["post"]>[0][]>;
	saveTranscript?: (session: string, messages: readonly AgentMessage[]) => void;
	loadTranscripts?: (session: string) => Promise<PriorTranscript[]>;
	clearEvents: (session: string) => void;
	/** Persisted local sessions (for the sidebar tab strip), most recent first. */
	listSessions?: () => Promise<{ name: string; title: string }[]>;
	/** Per-workspace tab-strip state: last active session + open tab names. */
	tabState?: { get(): TabState; set(v: TabState): void };
	setStatus: (state: "idle" | "running" | "failed") => void;
	syncSettings?: () => Promise<void>;
	refreshModels: () => Promise<void>;
}

/** Level-0 developer context: what the user is looking at right now — injected into the system prompt. */
function devContext(root: string): string {
	const lines: string[] = ["IDE state (from VS Code):"];
	const ed = vscode.window.activeTextEditor;
	if (ed?.document.uri.scheme === "file") {
		const rel = path.relative(root, ed.document.uri.fsPath).split(path.sep).join("/");
		const sel = ed.selection;
		const selText = sel.isEmpty ? "" : `, selected lines ${sel.start.line + 1}-${sel.end.line + 1}`;
		lines.push(`- Active file: ${rel}${selText}${ed.document.isDirty ? " (unsaved changes)" : ""}`);
	}
	const tabs = [
		...new Set(
			vscode.window.tabGroups.all
				.flatMap((g) => g.tabs)
				.map((t) => (t.input instanceof vscode.TabInputText ? t.input.uri : undefined))
				.filter((u): u is vscode.Uri => !!u && u.scheme === "file")
				.map((u) => path.relative(root, u.fsPath).split(path.sep).join("/"))
				.filter((r) => !r.startsWith("..")),
		),
	];
	if (tabs.length) lines.push(`- Open tabs: ${tabs.slice(0, 12).join(", ")}`);
	const dirty = vscode.workspace.textDocuments
		.filter((d) => d.isDirty && d.uri.scheme === "file")
		.map((d) => path.relative(root, d.uri.fsPath).split(path.sep).join("/"));
	if (dirty.length) lines.push(`- Unsaved files: ${dirty.slice(0, 10).join(", ")}`);
	lines.push(
		"- IDE tools available: get_diagnostics, get_file_structure, search_symbols, get_symbol_context, " +
			"get_call_hierarchy, get_completions, get_signature_help, get_type_hierarchy, get_repair_context, " +
			"list_code_actions/apply_code_action, rename_symbol, format_document, post_edit_diagnostics — prefer them " +
			"over search_files/grep for symbol lookups, API signatures, callers, renames, quick fixes, and checking errors. " +
			"get_repair_context gives hover+signature+completions+diagnostics+quick fixes at one position in a single call — " +
			"use it first when fixing a compiler error. Check get_completions/get_signature_help before inventing an external API shape.",
	);
	return lines.join("\n");
}

/** Workspace diagnostic counts (error/warning) — run baseline vs post-run comparison. */
function diagCounts(): { errors: number; warnings: number } {
	let errors = 0;
	let warnings = 0;
	for (const [, diags] of vscode.languages.getDiagnostics()) {
		for (const d of diags) {
			if (d.severity === vscode.DiagnosticSeverity.Error) errors++;
			else if (d.severity === vscode.DiagnosticSeverity.Warning) warnings++;
		}
	}
	return { errors, warnings };
}

/** Owns one session surface (sidebar view or editor tab): runner, messages, git hooks. */
/** kronyx.harness.pauseBetweenTurnsMs: a pause before each model turn so the chat can paint each step. 0 = off. */
function pauseBetweenTurnsMs(): number {
	const v = vscode.workspace.getConfiguration("kronyx").get<number>("harness.pauseBetweenTurnsMs", 0);
	return Number.isFinite(v) && v > 0 ? Math.min(v, 30_000) : 0;
}

export class SessionController {
	/** OpenAI-compatible engine for this session; recreated when the session changes (it owns a per-session transcript). */
	private engineHost: RunnerHost | undefined;
	private engineKind: EngineKind = "auto";
	private autonomyKind: AutonomyTier | "auto" = "auto";
	/** Engine of the run in flight (or last run); stamped on api_calls rows for comparison. */
	private runEngine: EngineKind = "auto";
	private runTransport: TransportKind = "auto";
	/** Resolved wire of the adapter actually in flight — the chip can ask for conversations while the provider only supports chat. */
	private runWire: string | undefined;
	/** Usage-row tag: harness runs are tagged by the resolved wire so fallback transports don't misreport. */
	private engineTag(): string {
		return this.runEngine === "harness" ? `harness:${this.runWire ?? this.runTransport}` : this.runEngine;
	}
	/** Aborts the harness run in flight (Stop). Set only while a harness run is active. */
	private harnessAbort: AbortController | undefined;
	/** True for the duration of runEvalJob: the window is unattended, so
	 *  question pauses are answered in-loop (answerQuestion), the turn limit is
	 *  a hard cap, and steering asks never wait on a human. */
	private evalJobActive = false;
	/** Per-run recapEnabled override while an eval job is active. */
	private evalRecapEnabled: boolean | undefined;
	/** Per-run inputTokenCeiling override while an eval job is active. */
	private evalInputTokenCeiling: number | undefined;
	/** Files asked for in one reply, while an eval job sets it. */
	private evalReplyFiles: number | undefined;
	/** Per-run context-scope override while an eval job is active. */
	private evalContextScope: "task" | undefined;
	/** Per-run A/B experiment arm while an eval job is active. */
	private evalArm: "minimal" | undefined;
	/** Per-run choice of where test results are read from while an eval job is active; it wins over the setting. */
	private evalTestResults: TestResults | undefined;
	private testResults(): TestResults {
		return this.evalTestResults ?? (vscode.workspace.getConfiguration("kronyx").get<string>("harness.testResults") === "reports" ? "reports" : "text");
	}
	/** Per-run provider wire capture override while an eval job is active. */
	private evalWireCapture = false;
	/** The Kronyx account key for the rule-set sync while an eval job runs (.env.eval KRONYX_RULES_TOKEN, passed in the job file). */
	private evalRuleToken: string | undefined;
	/** True when the last harness run paused (Continue resumes it from its log). */
	private harnessPaused = false;
	/** The harness loop of the run in flight, for compact-now. */
	private activeHarnessLoop: HarnessLoop | undefined;
	/** Silent-hang watchdog of the run in flight (PLAN-022 1.2). */
	private stallWatch: StallWatch | undefined;
	private workspaceObserver: (import("../harness/core/policies/workspace").WorkspaceObserver & { dispose(): void }) | undefined;
	private lastTransport: TransportKind = "auto";
	/** MCP connections are per-session: config change rebuilds on next runner. */
	private mcp: { key: string; tools: import("@cline/shared").AgentTool<any, string>[] } | undefined;
	/** Per-root background process registry — disposed at each run's end. */
	private procs: ProcTools | undefined;
	/** Host-side headless browser for local verification — disposed per run. */
	private browserTools: LocalBrowserTools | undefined;
	/** Values resolved from SecretStorage — scrubbed from tool output before the model sees it. */
	private knownSecrets = new Set<string>();

	private async mcpTools(): Promise<import("@cline/shared").AgentTool<any, string>[]> {
		const servers = userConfig().mcpServers as McpServerConfig[] | undefined;
		if (!servers?.length) return [];
		const key = JSON.stringify(servers);
		if (this.mcp?.key !== key) {
			const secrets = this.deps.context.secrets;
			const resolveSecret = async (n: string) => {
				const v = await secrets.get(n);
				if (v) this.knownSecrets.add(v);
				return v;
			};
			this.mcp = {
				key,
				tools: (await createMcpTools({ servers, resolveSecret, log: (m) => log("mcp", m) })).tools,
			};
		}
		return this.mcp.tools;
	}
	private runnerRoot: string | undefined;
	private approveAll = false;
	private changedPaths = new Set<string>();
	/** Each file's text before the run first wrote it (null: it did not exist), for the result card's net diff.
	 *  Kept across a pause and its continuation, so a resumed run reports everything since the user's request. */
	private runBaseline = new Map<string, string | null>();
	private lastFinishPaused = false;
	private indexTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private diagBaseline: { errors: number; warnings: number } | undefined;
	private runStartedAt = 0;
	/** Id shared by this run's api_calls/runs/session_events rows — required by
	 *  the unsynced queries that batch-upload to the dashboard. */
	private runId = "";
	private replayed = false;
	private runTask = "";
	private lastUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalCost: 0 };
	private lastUsageAt = 0;
	private runProvider: { providerId: string; baseUrl: string; modelId: string; profile?: string; contextWindow?: number } | undefined;
	/** Durable status of the last completed runOnHarness (undefined until one finishes). */
	private lastRunStatus: string | undefined;
	private lastRunReason: string | undefined;
	/** Settings of the in-flight/last harness run — lets eval resumes continue
	 *  on the same provider without re-reading SecretStorage (eval jobs carry
	 *  their own credentials). */
	private lastProviderSettings: ProviderSettings | undefined;
	private transcripts: PriorTranscript[] = [];
	private permLayers: PermissionLayers = {
		global: { allow: [], ask: [], deny: [] },
		project: { allow: [], ask: [], deny: [] },
		local: { allow: [], ask: [], deny: [] },
		modes: {},
	};
	private sandbox: E2bSandbox | undefined;
	private sandboxSynced = false;
	private openTabs: string[] = [];

	private rememberTabs(): void {
		this.deps.tabState?.set({ ...this.deps.tabState.get(), last: this.name, tabs: [...this.openTabs] });
	}

	constructor(
		public name: string,
		private readonly surface: RunViewProvider,
		private readonly deps: SessionDeps,
	) {
		this.openTabs = [...new Set(deps.tabState?.get().tabs ?? [])];
		this.engineKind = deps.tabState?.get().engines?.[name] ?? "auto";
		this.autonomyKind = deps.tabState?.get().autonomies?.[name] ?? "auto";
		if (!this.openTabs.includes(this.name)) this.openTabs.push(this.name);
	}

	private static sessionCounter = 0;

	/** Start a fresh named session in the same window — like Copilot's "new chat". */
	async startNewSession(): Promise<void> {
		this.resetEngines();
		this.engineKind = "auto";
		this.approveAll = false;
		this.permittedTools.clear();
		// Lowest unused N across open tabs and stored sessions — the static
		// counter resets per window, which would otherwise collide with history.
		const taken = new Set(this.openTabs);
		for (const s of (await this.deps.listSessions?.()) ?? []) taken.add(s.name);
		let n = SessionController.sessionCounter + 1;
		while (taken.has(`Kronyx Local Session ${n}`)) n++;
		SessionController.sessionCounter = n;
		this.name = `Kronyx Local Session ${n}`;
		this.openTabs.push(this.name);
		this.deps.clearEvents(this.name);
		this.surface.post({ type: "reset" });
		this.deps.setStatus("idle");
		this.rememberTabs();
		void this.pushTabs();
	}

	/** Close a session tab — history stays in the store; the tab leaves the strip until reopened. */
	async closeSession(name: string): Promise<void> {
		if (name === this.name) {
			const rest = this.openTabs.filter((n) => n !== name);
			if (rest.length) await this.openSession(rest[rest.length - 1]);
			else await this.startNewSession();
		}
		this.openTabs = this.openTabs.filter((n) => n !== name);
		this.rememberTabs();
		void this.pushTabs();
	}

	/** Load a different persisted session into this surface (Agents view → open session). */
	async openSession(name: string): Promise<void> {
		if (this.name === name) return;
		this.stopEngines();
		this.approveAll = false;
		this.permittedTools.clear();
		this.name = name;
		this.engineKind = this.deps.tabState?.get().engines?.[name] ?? "auto";
		this.autonomyKind = this.deps.tabState?.get().autonomies?.[name] ?? "auto";
		this.surface.setState({ engine: this.engineKind, autonomy: this.autonomyKind });
		if (!this.openTabs.includes(name)) this.openTabs.push(name);
		this.replayed = true;
		this.surface.post({ type: "reset" });
		await this.replayStoredEvents();
		this.rememberTabs();
		void this.pushTabs();
	}

	/** Replay history without leaving a run visually active after an IDE restart. */
	private async replayStoredEvents(): Promise<number> {
		const evs = await this.deps.loadEvents(this.name);
		// Mark the replay burst — work cards mount synchronously inside it, or
		// the deferred live-mount would dump them all after the text.
		this.surface.post({ type: "replay-start" });
		let active = false;
		let task = "";
		for (const event of evs) {
			if (event.type === "run-started") {
				active = true;
				task = event.task;
			} else if (event.type === "run-finished" || event.type === "run-failed") {
				active = false;
			}
			this.surface.post(event);
		}
		if (task) this.runTask = task;
		// Do not close a run that is genuinely active in another surface of the
		// same extension host; after a VS Code restart the lock is empty.
		if (active && !this.isRunning && this.deps.runLock.current !== this.name) {
			this.runTask = task;
			const recovery = {
				type: "run-finished" as const,
				status: "stopped",
				text: "Run interrupted because VS Code was closed.",
				iterations: 0,
			};
			this.surface.post(recovery);
			this.deps.persistEvent(this.name, recovery, this.runId);
		}
		this.surface.post({ type: "replay-end" });
		this.deps.setStatus("idle");
		return evs.length;
	}

	/** Push the session tab-strip state (sidebar surfaces only). */
	private async pushTabs(): Promise<void> {
		if (!this.deps.isSidebar?.(this) || !this.deps.listSessions) return;
		const stored = await this.deps.listSessions();
		const titles = new Map(stored.map((s) => [s.name, s.title]));
		// Chips = open tabs only (persisted even before their first run). Other
		// stored sessions stay reachable through the dropdown, not as chips.
		if (!this.openTabs.includes(this.name)) this.openTabs.push(this.name);
		const tabs = [...new Set(this.openTabs)];
		// Sessions with stored events keep open order; brand-new tabs (no events
		// yet — a "temp" session) always pin to the far right.
		const ordered = [...tabs.filter((n) => titles.has(n)), ...tabs.filter((n) => !titles.has(n))];
		const sessions = ordered.slice(0, 12).map((n) => ({ name: n, title: titles.get(n) ?? n }));
		const moreSessions = stored.filter((s) => !this.openTabs.includes(s.name)).slice(0, 20);
		this.surface.setState({ sessions, moreSessions, activeSession: this.name });
	}

	get isRunning(): boolean {
		return !!this.harnessAbort;
	}

	private stopEngines(): void {
		this.harnessAbort?.abort();
	}

	/** Abort the in-flight run — the eval-job watchdog's escape hatch. */
	public stopRun(): void {
		this.stopEngines();
	}

	private resetEngines(): void {
		this.procs?.dispose();
		void this.browserTools?.dispose();
	}

	private setEngineKind(kind: EngineKind): void {
		if (this.engineKind === kind) return;
		this.engineKind = kind;
		const tabs = this.deps.tabState;
		tabs?.set({ ...tabs.get(), engines: { ...tabs.get().engines, [this.name]: kind } });
		this.surface.setState({ engine: kind });
	}

	private setAutonomyKind(tier: AutonomyTier | "auto"): void {
		if (this.autonomyKind === tier) return;
		this.autonomyKind = tier;
		const tabs = this.deps.tabState;
		tabs?.set({ ...tabs.get(), autonomies: { ...tabs.get().autonomies, [this.name]: tier } });
		this.surface.setState({ autonomy: tier });
	}

	async handle(message: WebviewMessage): Promise<void> {
		switch (message.type) {
			case "run":
				await this.startRun(message.task, message.mode, message.pick, message.engine, undefined, message.autonomy);
				break;
			case "resumeRun":
				await this.resumeRun();
				break;
			case "stop":
				this.stopEngines();
				for (const p of this.pendingPermissions.values()) p.resolve("deny");
				this.pendingPermissions.clear();
				break;
			case "compact":
				this.harnessCompact();
				break;
			case "clearContext":
				void this.harnessClear();
				break;
			case "permissionResponse": {
				const p = this.pendingPermissions.get(message.id);
				if (p) {
					this.pendingPermissions.delete(message.id);
					// save_plan's card shows an editable path — an edited value becomes
					// the tool input's path so the plan lands where the user put it.
					if (p.toolName === "save_plan" && typeof message.path === "string" && message.path.trim()) {
						(p.input as { path?: string }).path = message.path.trim().replace(/^\/+/, "");
					}
					p.resolve(message.decision);
				}
				break;
			}
			case "new":
				this.resetEngines();
				this.approveAll = false;
				this.permittedTools.clear();
				this.surface.post({ type: "reset" });
				this.deps.setStatus("idle");
				break;
			case "setApiKey":
				await promptForApiKey(this.deps.context.secrets);
				await this.deps.refreshModels();
				break;
			case "requestState":
				this.surface.setState({ engine: this.engineKind, autonomy: this.autonomyKind });
				if (!this.replayed) {
					this.replayed = true;
					const count = await this.replayStoredEvents();
					this.deps.output.appendLine(`[store] replayed "${this.name}" with ${count} event(s)`);
				}
				await this.deps.refreshModels();
				void this.pushTabs();
				break;
			case "setEngine":
				this.setEngineKind(message.engine);
				break;
			case "setAutonomy":
				this.setAutonomyKind(message.autonomy);
				break;
			case "setMode":
				this.deps.modeRef.current = message.mode;
				await this.deps.context.globalState.update("kronyx.mode", message.mode);
				this.surface.setState({ mode: message.mode });
				break;
			case "setModel":
				// A pick is always a model together with the provider it belongs to.
				if (!message.modelId || !message.profile) break;
				await pickModel(message.modelId, message.profile);
				this.deps.pushViewState();
				break;
			case "attach":
				await this.attach(message.kind);
				break;
			case "fileQuery":
				await this.fileQuery(message.id, String(message.query ?? ""));
				break;
			case "openFile":
				{
					// Absolute paths (plan dirs may live outside the root, e.g. a tmp dir) open as-is.
					const abs = path.isAbsolute(message.path) ? message.path : this.toAbs(message.path);
					if (abs) {
						await vscode.window
							.showTextDocument(vscode.Uri.file(abs))
							.then(undefined, () => vscode.window.showWarningMessage(`Kronyx: can't open ${message.path}`));
					}
				}
				break;
			case "implementPlan": {
				await this.implementPlan(message.path);
				break;
			}
			case "rateRun": {
				// User judgement on a finished run — the semantic capability signal.
				// Persisted as a run-rated event so replays restore the rated state,
				// posted back so the live webview updates, and folded into the model
				// profile keyed by the RUN's provider/model (stamped at finish time),
				// never whatever happens to be configured when the rating arrives.
				const rating = message.rating === "positive" || message.rating === "negative" ? message.rating : undefined;
				if (!rating || typeof message.runId !== "string" || !message.runId) break;
				const rated = {
					type: "run-rated" as const,
					runId: message.runId,
					rating,
					...(typeof message.comment === "string" && message.comment.trim() ? { comment: message.comment.trim().slice(0, 500) } : {}),
				};
				this.surface.post(rated);
				this.deps.persistEvent(this.name, rated, message.runId);
				try {
					const root = this.runnerRoot;
					if (root && typeof message.providerId === "string" && typeof message.modelId === "string") {
						const store = await openStore(root);
						if (store) ingestRunFeedback(store, message.providerId, message.modelId, rating);
					}
				} catch {
					/* feedback ingestion is observability — never fail over it */
				}
				break;
			}
			case "newSession":
				// Sidebar/right-window surfaces start a fresh named session; editor tabs spawn a new tab.
				if (this.deps.isSidebar?.(this)) {
					await this.startNewSession();
				} else {
					await vscode.commands.executeCommand("kronyx.newSession");
				}
				break;
			case "switchSession":
				await this.openSession(message.name);
				break;
			case "closeSession":
				await this.closeSession(message.name);
				break;
			case "runInTerminal": {
				const terminal = vscode.window.createTerminal({ name: "Kronyx" });
				terminal.show();
				terminal.sendText(String(message.command ?? ""), true);
				break;
			}
			case "openSettings":
				await vscode.commands.executeCommand("kronyx.openSettingsPage");
				break;
			case "signIn":
				await vscode.commands.executeCommand("kronyx.signIn");
				break;
			case "runCloud":
				if (message.task.trim()) void vscode.commands.executeCommand("kronyx.newCloudSession", message.task, message.mode);
				break;
			case "showHistory":
				await vscode.commands.executeCommand("kronyx.showHistory");
				break;
			case "review": {
				const abs = this.toAbs(message.path);
				if (abs) await this.deps.diffReview.openReview(abs, message.path);
				break;
			}
			case "acceptChange": {
				const abs = this.toAbs(message.path);
				if (abs) {
					this.deps.diffReview.accept(abs);
					void logEpisode(this.runnerRoot ?? "", { kind: "accept", path: message.path, task: this.runTask });
					this.surface.post({ type: "info", text: `Accepted changes in ${message.path}` });
				}
				break;
			}
			case "rejectChange": {
				const abs = this.toAbs(message.path);
				if (abs) {
					await this.deps.diffReview.reject(abs);
					void logEpisode(this.runnerRoot ?? "", { kind: "reject", path: message.path, task: this.runTask });
					this.surface.post({ type: "info", text: `Reverted ${message.path}` });
				}
				break;
			}
		}
	}

	private async getRunner(_kind: EngineKind): Promise<RunnerHost | undefined> {
		const folder = vscode.workspace.workspaceFolders?.[0];
		if (!folder) {
			void vscode.window.showErrorMessage("Kronyx: open a folder first.");
			return undefined;
		}
		const root = folder.uri.fsPath;
		if (!this.engineHost || this.runnerRoot !== root) {
			this.runnerRoot = root;
			this.permLayers = await this.loadPermissionLayers(root);
			this.procs = createProcessTools({ root });
			this.browserTools = createLocalBrowserTools({ root, allowHosts: networkAllowHosts });
			const host: RunnerHost = {
				ideTools: true,
				webSearch: userConfig().webSearch,
				secretValues: () => this.knownSecrets,
				workspaceRoot: root,
				referenceProbe: createFsReferenceProbe(root),
				relativePath: (abs) => path.relative(root, abs).split(path.sep).join("/"),
				isDirty: (abs) =>
					vscode.workspace.textDocuments.some((doc) => doc.isDirty && doc.uri.fsPath === abs),
				approvals: {
					confirm: (toolName, input, callId) => this.confirmWrite(root, toolName, input, callId),
					check: async (toolName, input) => evaluate(this.permLayers, toolName, input, this.deps.modeRef.current),
				},
				currentMode: () => this.deps.modeRef.current,
				planDir: planDir(),
				tools: async () => [
					...createFileTools({
						root,
						isDirty: (abs) => vscode.workspace.textDocuments.some((doc) => doc.isDirty && doc.uri.fsPath === abs),
						onFileChanged: (abs, kind, stats) =>
							this.onEvent({ type: "file-changed", path: path.relative(root, abs).split(path.sep).join("/"), kind, ...stats } as Parameters<RunViewProvider["post"]>[0]),
						onBeforeWrite: (abs, before) => this.noteBefore(abs, before),
						execCommand: (command) => this.execCommand(command),
						testResults: this.testResults(),
						planDir: planDir() ? () => planDir()! : undefined,
						syntax: parserOf,
						onMemoryFact: (fact) => appendFact(root, fact),
					}),
					...createIdeTools({
						root,
						onBeforeWrite: (abs, before) => this.noteBefore(abs, before),
						onFileChanged: (abs) =>
							this.onEvent({ type: "file-changed", path: path.relative(root, abs).split(path.sep).join("/"), kind: "modified" } as Parameters<RunViewProvider["post"]>[0]),
						report: (d) =>
							void openStore(root).then((st) =>
								insertMemoryEvent(st, { op: String(d.op ?? "ide_context"), detail: d, session: this.name }, root),
							),
					}),
					createTypeApiTool(root),
					...createFetchTools(userConfig().webSearch, { allowHosts: networkAllowHosts() }),
					...(this.procs?.tools ?? []),
					...(this.browserTools?.tools ?? []),
					...(await this.mcpTools()),
				],
				memory: {
					context: async (task, s) => [devContext(root), await loadMemoryContext(root, task, s)].filter(Boolean).join("\n\n"),
					onFact: (fact) => appendFact(root, fact),
				},
				log: (tag, message) => log(tag, message),
				files: {
					onBeforeWrite: (abs, before) => this.noteBefore(abs, before),
					execCommand: (command) => this.execCommand(command),
					listSkillFiles: async () => {
						const dir = path.join(root, ".kronyx", "skills");
						const out: { path: string; content: string }[] = [];
						for (const sub of await fs.readdir(dir).catch(() => [] as string[])) {
							const p = path.join(dir, sub, "SKILL.md");
							const content = await fs.readFile(p, "utf8").catch(() => null);
							if (content !== null) out.push({ path: `.kronyx/skills/${sub}/SKILL.md`, content });
						}
						return out;
					},
				},
				recall: {
					transcripts: () => this.transcripts,
					scorer: async (query, chunks) => {
						const s = await readProviderSettings(this.deps.context.secrets);
						return s ? createIdeRecallScorer(root, s.baseUrl, s.apiKey)(query, chunks) : undefined;
					},
				},
				transcripts: {
					save: (messages) => {
						this.transcripts = [...this.transcripts, { label: `run ${this.transcripts.length + 1}`, messages }].slice(-5);
						this.deps.saveTranscript?.(this.name, messages);
					},
				},
				emit: (event) => this.onEvent(event),
				events: { record: (e) => this.deps.persistEvent(this.name, e as Parameters<RunViewProvider["post"]>[0], this.runId) },
			};
			this.engineHost = host;
			void this.deps.loadTranscripts?.(this.name).then((t) => {
				this.transcripts = t;
			});
		}
		return this.engineHost;
	}

	/** Re-indexes a changed file after 500 ms of quiet, so rapid agent edits embed once. */
	private scheduleIndex(root: string, rel: string): void {
		const key = `${root}\0${rel}`;
		clearTimeout(this.indexTimers.get(key));
		this.indexTimers.set(
			key,
			setTimeout(() => {
				this.indexTimers.delete(key);
				void readProviderSettings(this.deps.context.secrets).then((s) => {
					if (s) void indexFile(root, rel, s.baseUrl, s.apiKey);
				});
			}, 500),
		);
	}

	private noteBefore(abs: string, before: string | null): void {
		if (!this.runBaseline.has(abs)) this.runBaseline.set(abs, before);
		this.deps.diffReview.record(abs, before);
	}

	private onEvent(event: Parameters<RunViewProvider["post"]>[0]): void {
		// Wall-clock stamp at emission: the live UI shows this exact time and the
		// persisted copy carries it into replays.
		(event as { ts?: number }).ts ??= Date.now();
		this.stallWatch?.touch();
		if (event.type === "run-started" && this.runProvider) {
			const { modelId, profile, providerId, contextWindow } = this.runProvider;
			event.modelId = modelId;
			event.modelProfile = profile || providerId;
			event.contextWindow = contextWindow;
		}
		// run-finished carries the run's identity so result cards are rateable
		// per run — the webview posts feedback back keyed by runId, and the
		// provider/model here is the run's own, not whatever is configured when
		// the user gets around to rating.
		if (event.type === "run-finished") {
			const stamp = event as { runId?: string; providerId?: string; modelId?: string };
			stamp.runId ??= this.runId;
			stamp.providerId ??= this.runProvider?.providerId;
			stamp.modelId ??= this.runProvider?.modelId;
			// The card's file counts are the net change since the run started, not the last edit's diff.
			if (this.runnerRoot && this.runBaseline.size) {
				const root = this.runnerRoot;
				(event as { files?: unknown }).files = netFileChanges(this.runBaseline, (abs) => {
					try { return readFileSync(abs, "utf8"); } catch { return null; }
				}).map((f) => ({ ...f, path: path.relative(root, f.path).split(path.sep).join("/") }));
			}
			this.lastFinishPaused = event.status === "paused";
		}
		this.surface.post(event);
		// Delta events are transient streaming frames — final messages persist separately.
		if (event.type !== "assistant-delta" && event.type !== "reasoning-delta" && event.type !== "assistant-clear" && event.type !== "model-call" && event.type !== "model-reply" && event.type !== "usage") {
			this.deps.persistEvent(this.name, event, this.runId);
		}
		this.deps.output.appendLine(`[${this.name}] [${event.type}] ${summarize(event)}`);
		if (event.type === "file-changed" && this.runnerRoot) {
			const abs = path.resolve(this.runnerRoot, event.path);
			this.changedPaths.add(abs);
			this.deps.comments.noteChangedFile(abs, event.kind, this.runTask);
			this.scheduleIndex(this.runnerRoot, event.path);
		}
		if (event.type === "usage") {
			const now = Date.now();
			// usage-updated is cumulative per run — the delta from the previous event
			// approximates the most recent provider request. Reset-safe: a counter
			// drop (agent handoff) counts the new value, not a clamped 0.
			const diff = (cur: number, prev: number) => (cur >= prev ? cur - prev : cur);
			const prev = this.lastUsage;
			const delta = {
				inputTokens: diff(event.inputTokens, prev.inputTokens),
				outputTokens: diff(event.outputTokens, prev.outputTokens),
				cacheReadTokens: diff(event.cacheReadTokens, prev.cacheReadTokens),
				cacheWriteTokens: diff(event.cacheWriteTokens, prev.cacheWriteTokens),
				reasoningTokens: diff(event.reasoningTokens ?? 0, prev.reasoningTokens),
			};
			const billedCost =
				(event.totalCost ?? 0) > 0 || prev.totalCost > 0 ? diff(event.totalCost ?? 0, prev.totalCost) : undefined;
			this.lastUsage = {
				inputTokens: event.inputTokens,
				outputTokens: event.outputTokens,
				cacheReadTokens: event.cacheReadTokens,
				cacheWriteTokens: event.cacheWriteTokens,
				reasoningTokens: event.reasoningTokens ?? 0,
				totalCost: event.totalCost ?? 0,
			};
			this.deps.recordUsage({
				session: this.name,
				task: this.runTask,
				tokensIn: event.inputTokens,
				tokensOut: event.outputTokens,
				cacheRead: event.cacheReadTokens,
				cacheWrite: event.cacheWriteTokens,
				at: now,
			});
			const p = this.runProvider;
			const pricing = p ? modelPricing(p.modelId, undefined) : undefined;
			this.deps.recordApiCall?.({
				session: this.name,
				task: this.runTask,
				at: now,
				status: "ok",
				provider: p?.providerId,
				baseUrl: p?.baseUrl,
				model: p?.modelId,
				profile: p?.profile,
				keyLabel: p?.profile ?? "default",
				engine: this.engineTag(),
				tokensIn: delta.inputTokens,
				tokensOut: delta.outputTokens,
				cacheRead: delta.cacheReadTokens,
				cacheWrite: delta.cacheWriteTokens,
				reasoningTokens: delta.reasoningTokens,
				billedCostUsd: billedCost,
				iteration: event.iteration,
				contextMsgs: event.contextMsgs,
				costUsd: estimateCostUsd(delta, pricing),
				durationMs: this.lastUsageAt ? now - this.lastUsageAt : now - this.runStartedAt,
				runId: this.runId,
			});
			this.lastUsageAt = now;
		}
		if (event.type === "run-started") {
			this.deps.comments.clear();
			this.deps.setStatus("running");
			this.runStartedAt = Date.now();
			this.runTask = event.task;
			this.lastUsageAt = 0;
			this.diagBaseline = diagCounts();
			void this.pushTabs();
		}
		if (event.type === "run-finished") {
			this.procs?.dispose();
			void this.browserTools?.dispose();
			this.deps.setStatus("idle");
			this.deps.recordRun({
				task: this.runTask,
				session: this.name,
				status: event.status,
				durationMs: Date.now() - this.runStartedAt,
				at: Date.now(),
				tokensIn: this.lastUsage.inputTokens,
				tokensOut: this.lastUsage.outputTokens,
				cacheRead: this.lastUsage.cacheReadTokens,
				cacheWrite: this.lastUsage.cacheWriteTokens,
				runId: this.runId,
			});
			if (this.diagBaseline && this.runnerRoot) {
				const after = diagCounts();
				const root = this.runnerRoot;
				void openStore(root).then((st) =>
					insertMemoryEvent(st, { op: "diagnostics", session: this.name, detail: { before: this.diagBaseline, after } }, root),
				);
			}
			void this.onFinished(event.status);
		}
		if (event.type === "run-failed") {
			this.procs?.dispose();
			void this.browserTools?.dispose();
			// The failing request never reports usage — still log it so the ledger
			// shows non-2xx calls like a provider dashboard would.
			if (this.lastUsageAt || this.runStartedAt) {
				const p = this.runProvider;
				this.deps.recordApiCall?.({
					session: this.name,
					task: this.runTask,
					at: Date.now(),
					status: "failed",
					provider: p?.providerId,
					baseUrl: p?.baseUrl,
					model: p?.modelId,
					profile: p?.profile,
					keyLabel: p?.profile ?? "default",
					engine: this.engineTag(),
					tokensIn: 0,
					tokensOut: 0,
					durationMs: Date.now() - (this.lastUsageAt || this.runStartedAt),
					runId: this.runId,
				});
			}
			this.deps.setStatus("failed");
			this.deps.recordRun({
				task: this.runTask,
				session: this.name,
				status: "failed",
				durationMs: Date.now() - this.runStartedAt,
				at: Date.now(),
				runId: this.runId,
			});
		}
	}

	/** `pick` is the composer chip's pair; the run uses exactly that pair, or none of them. */
	/** "Implement this plan" — from the plan-ready card or the editor CodeLens:
	 *  flips to code mode and runs the implement prompt. The plan content is
	 *  inlined as run context; the planner derives the board from it like any
	 *  other run — no special seeding path. */
	public async implementPlan(planPath: string): Promise<void> {
		this.deps.modeRef.current = "code";
		this.surface.setState({ mode: "code" });
		const rel = path.isAbsolute(planPath) ? path.relative(this.runnerRoot ?? "", planPath) : planPath;
		await this.startRun(implementPrompt(rel) + `\n\nThe plan document is at ${rel} — read it first; the plan defines the scope of this run.`, "code", undefined, this.engineKind);
	}

	private planAbs(rel: string): string {
		return path.isAbsolute(rel) ? rel : path.join(this.runnerRoot ?? "", rel);
	}

	private async startRun(task: string, mode?: AgentMode, pick?: { modelId: string; profile: string }, engine: EngineKind = this.engineKind, settingsOverride?: ProviderSettings, autonomy?: AutonomyTier | "auto"): Promise<void> {
		const freshRunner = false;
		const active = await this.getRunner(engine);
		if (!active) return;
		if (!this.deps.runLock.tryAcquire(this.name)) {
			this.surface.post({
				type: "run-failed",
				error: `A run is already active in "${this.deps.runLock.current}". Stop it or wait for it to finish.`,
			});
			return;
		}
		try {
			if (mode) this.deps.modeRef.current = mode;
			if (pick && (!pick.modelId || !pick.profile)) {
				this.surface.post({ type: "run-failed", error: "No model selected — pick a provider and model in the composer." });
				return;
			}
			const { settings, error } = settingsOverride ? { settings: settingsOverride, error: undefined } : await resolveProvider(this.deps.context.secrets, pick ?? currentSelection());
			if (!settings) {
				this.surface.post({ type: "run-failed", error: providerErrorMessage(error!) });
				return;
			}
			// Per-run composer autonomy (PLAN-025) is the highest-precedence override.
			// Eval-job overrides already carry their explicit tier — never clobber those.
			const runAutonomy = autonomy ?? this.autonomyKind;
			if (runAutonomy && runAutonomy !== "auto" && !settings.autonomy) {
				settings.autonomy = runAutonomy;
				settings.autonomySource = "run";
			}
			// Wire-shape resolution, strict: the session's gear pick wins; "auto" defers to
			// the profile's API-type override, then the matrix default. No fallbacks — an
			// unsupported explicit pick fails the run before it starts.
			const profileShape = profiles().find((p) => p.name === settings.profile)?.apiShape;
			const preference: TransportKind = engine === "auto" || engine === "harness" || !engine ? (profileShape && profileShape !== "auto" ? profileShape : "auto") : engine;
			const transport: TransportKind = preference;
			const choice = chooseTransport(settings.providerId, transport, settings.baseUrl);
			if (!choice.ok) {
				this.surface.post({ type: "run-failed", error: choice.message });
				return;
			}
			this.setEngineKind(engine);
			this.runEngine = engine;
			const shown = currentSelection();
			if (pick && (shown?.modelId !== pick.modelId || shown?.profile !== pick.profile)) {
				await pickModel(pick.modelId, pick.profile);
				this.deps.pushViewState();
			}
			this.runProvider = {
				providerId: settings.providerId,
				baseUrl: settings.baseUrl,
				modelId: settings.modelId,
				profile: settings.profile,
				contextWindow: settings.contextWindow,
			};
			this.deps.output.appendLine(
				`[${this.name}] Run with ${settings.providerId} ${settings.modelId} at ${settings.baseUrl} (mode: ${this.deps.modeRef.current})`,
			);
			this.changedPaths.clear();
			if (!this.lastFinishPaused) this.runBaseline.clear();
			this.runId = randomUUID();
			await this.beforeRun(task);
			const restored = freshRunner ? summarizePrior(await this.deps.loadEvents(this.name)) : "";
			const expanded = await expandMentions(
				restored ? `${task}\n\nContext from the previous session in this tab:\n${restored}` : task,
				this.runnerRoot ?? "",
			);
			// Images go to the selected model only: no substitute describer model.
			const attachments: RunnerAttachment[] = await collectImageMentions(task, this.runnerRoot ?? "");
			const meta = profiles().find((p) => p.name === settings.profile)?.models?.find((m) => m.id === settings.modelId);
			if (attachments.length && !acceptsImages(meta)) {
				this.surface.post({ type: "run-failed", error: `${settings.modelId} can't view images — pick a vision-capable model or remove the attached images.` });
				return;
			}
			this.lastTransport = choice.transport;
			await this.runOnHarness(expanded, settings, task, choice.transport, false, attachments);
		} finally {
			this.deps.runLock.release(this.name);
		}
	}

	/** Continue a run paused at the step cap on its own agent. Refuses if the composer pick changed since the run started. */
	private async resumeRun(): Promise<void> {
		if (!this.harnessPaused) {
			this.surface.post({ type: "run-failed", error: "Nothing to continue — start a new task." });
			return;
		}
		const { settings, error } = await resolveProvider(this.deps.context.secrets);
		const started = this.runProvider;
		if (!settings || (started && (settings.modelId !== started.modelId || settings.profile !== started.profile))) {
			this.surface.post({
				type: "run-failed",
				error: settings ? `The model changed while this run was paused — stop it and start again on ${settings.modelId}.` : providerErrorMessage(error!),
			});
			return;
		}
		if (!this.deps.runLock.tryAcquire(this.name)) {
			this.surface.post({
				type: "run-failed",
				error: `A run is already active in "${this.deps.runLock.current}". Stop it or wait for it to finish.`,
			});
			return;
		}
		try {
			await this.runOnHarness("", settings, "", this.lastTransport, true);
		} finally {
			this.deps.runLock.release(this.name);
		}
	}

	/**
	 * Eval-job entry point (PLAN-024 Phase 4): runs a task through the normal
	 * startRun → runOnHarness path — same tool assembly, steering, approvals
	 * pipeline and durable log a real session uses — with writes auto-approved
	 * (the job-file window is unattended). Resolves when the run finishes and
	 * returns the run's durable status plus its session log path. The model
	 * pick is applied for the run but the user's persisted selection is
	 * restored afterwards — it is global config, not per-window state.
	 */
	async runEvalJob(job: {
		task: string;
		mode?: AgentMode;
		modelId?: string;
		profile?: string;
		engine?: EngineKind;
		maxTurns?: number;
		/** Eval-credential override (PLAN-024 Phase 4): when present, skips
		 *  secret-storage resolution entirely — eval drivers supply the same
		 *  .env.eval credentials eval/ide.ts already uses, so a job can run in
		 *  any editor profile regardless of which secrets it holds. */
		provider?: { providerId?: string; baseUrl: string; apiKey: string; modelId: string; profile?: string; behaviorProfile?: string; contextWindow?: number; executionMode?: "scaffolded" | "continuous" | "full-continuous"; autonomy?: ProviderSettings["autonomy"] };
		/** Per-run behavior override — replaces the profile's inputTokenCeiling
		 *  for this job's run only (matrix sweeps). */
		inputTokenCeiling?: number;
		/** False disables model-generated recaps for this run (whole-run
		 *  no-compaction eval). */
		compaction?: boolean;
		/** Capture exact provider request/response bodies in the durable log. */
		wireCapture?: boolean;
		/** Context-scope override for this run ("task"). */
		contextScope?: "task";
		replyFiles?: number;
		/** A/B experiment arm for this run. */
		arm?: "minimal";
		testResults?: TestResults;
		/** The Kronyx account key the rule-set sync uses for this job (the eval driver's .env.eval value). */
		ruleToken?: string;
	}): Promise<{ runId: string; status?: string; reason?: string; sessionLog?: string }> {
		const prev = currentSelection();
		const prevApproveAll = this.approveAll;
		const pick = !job.provider && job.modelId && job.profile ? { modelId: job.modelId, profile: job.profile } : undefined;
		const settingsOverride: ProviderSettings | undefined = job.provider
			? {
					providerId: job.provider.providerId ?? job.provider.profile ?? "eval",
					baseUrl: job.provider.baseUrl,
					apiKey: job.provider.apiKey,
					modelId: job.provider.modelId,
					...(job.provider.contextWindow ? { contextWindow: job.provider.contextWindow } : {}),
					maxIterations: job.maxTurns ?? vscode.workspace.getConfiguration("kronyx").get<number>("agent.maxIterations", 300),
					...(job.provider.profile ? { profile: job.provider.profile } : {}),
					...(job.provider.executionMode ? { executionMode: job.provider.executionMode } : {}),
					...(job.provider.autonomy ? { autonomy: job.provider.autonomy, autonomySource: "job" as const } : {}),
					...(job.provider.behaviorProfile ? { behaviorProfile: job.provider.behaviorProfile } : {}),
				}
			: undefined;
		this.approveAll = true;
		this.evalJobActive = true;
		this.evalInputTokenCeiling = job.inputTokenCeiling;
		this.evalRecapEnabled = job.compaction === false ? false : undefined;
		this.evalWireCapture = job.wireCapture === true;
		this.evalRuleToken = job.ruleToken;
		this.evalContextScope = job.contextScope;
		this.evalReplyFiles = job.replyFiles;
		this.evalArm = job.arm;
		this.evalTestResults = job.testResults;
		this.lastRunStatus = undefined;
		this.lastRunReason = undefined;
		try {
			await this.startRun(job.task, job.mode ?? "code", pick, job.engine ?? "auto", settingsOverride);
		} finally {
			this.evalJobActive = false;
			this.evalInputTokenCeiling = undefined;
			this.evalRecapEnabled = undefined;
			this.evalWireCapture = false;
			this.evalRuleToken = undefined;
			this.evalContextScope = undefined;
			this.evalArm = undefined;
			this.evalTestResults = undefined;
			this.approveAll = prevApproveAll;
			if (pick && prev && (prev.modelId !== pick.modelId || prev.profile !== pick.profile)) {
				await pickModel(prev.modelId, prev.profile).catch(() => undefined);
			}
		}
		return { runId: this.runId, status: this.lastRunStatus, reason: this.lastRunReason, sessionLog: this.runnerRoot ? this.harnessFile() : undefined };
	}

	private async beforeRun(task: string): Promise<void> {
		const settings = gitSettings();
		if (!settings.autoBranch || !this.runnerRoot) return;
		const repo = git.getRepo(this.runnerRoot);
		if (!repo) return;
		try {
			const branch = `${settings.branchPrefix}${git.slugify(task)}`;
			await git.createBranch(repo, branch);
			this.surface.post({ type: "info", text: `Created branch ${branch}` });
		} catch (error) {
			this.surface.post({ type: "info", text: `Auto-branch skipped: ${errorMessage(error)}` });
		}
	}

	private async onFinished(status: string): Promise<void> {
		if (status !== "completed" || !this.runnerRoot) return;
		if (gitSettings().commitOnFinish) {
			const repo = git.getRepo(this.runnerRoot);
			if (repo && this.changedPaths.size > 0) {
				try {
					await git.commitPaths(repo, [...this.changedPaths], `kronyx: run on ${git.currentBranch(repo)}`);
					this.surface.post({ type: "info", text: `Committed ${this.changedPaths.size} changed file(s)` });
				} catch (error) {
					this.surface.post({ type: "info", text: `Commit skipped: ${errorMessage(error)}` });
				}
			}
		}
		if (checksOnFinish()) {
			for (const result of await runChecks(this.runnerRoot)) {
				this.surface.post({ type: "check", ...result });
			}
		}
	}

	private async execCommand(command: string): Promise<string | null> {
		if (!(sandboxEnabled() && this.runnerRoot)) return null;
		const backend = sandboxBackend();
		if (backend === "docker" || backend === "devcontainer") return this.execContainer(backend, command);
		if (backend !== "e2b") return null;
		if (!this.sandbox) this.sandbox = new E2bSandbox();
		await this.sandbox.ensure(this.deps.context.secrets);
		if (!this.sandboxSynced) {
			const synced = await this.sandbox.syncUp(this.runnerRoot);
			this.sandboxSynced = true;
			this.surface.post({ type: "info", text: `Sandbox: synced ${synced} file(s) to E2B` });
		}
		const result = await this.sandbox.run(command);
		const out = `${result.stdout}${result.stderr}`.trim();
		return `exit ${result.exitCode}\n${limitOutput(out)}`;
	}

	/** Docker/devcontainer backends: run the command in a container over the workspace. */
	private async execContainer(backend: string, command: string): Promise<string | null> {
		const root = this.runnerRoot;
		if (!root) return null;
		const config = vscode.workspace.getConfiguration("kronyx");
		const image = config.get<string>("sandbox.image", "kronyx/base:latest");
		const wrap =
			backend === "devcontainer"
				? `devcontainer exec --workspace-folder ${JSON.stringify(root)} sh -c ${JSON.stringify(command)}`
				: `docker run --rm -v ${JSON.stringify(root)}:/workspace -w /workspace ${image} sh -c ${JSON.stringify(command)}`;
		const { exec } = await import("node:child_process");
		return new Promise((resolve) => {
			exec(wrap, { timeout: 120_000 }, (error, stdout, stderr) => {
				const out = `${stdout}${stderr}`.trim();
				const head = `exit ${error ? 1 : 0}\n`;
				resolve(`${head}${limitOutput(out)}`);
			});
		});
	}

	private toAbs(rel: string): string | undefined {
		// Harness sessions never build an engine runner — fall back to the
		// workspace folder so file links still resolve.
		const root = this.runnerRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!root) return undefined;
		const abs = path.resolve(root, rel);
		return abs.startsWith(root + path.sep) || abs === root ? abs : undefined;
	}

	private pendingPermissions = new Map<
		string,
		{ toolName: string; input: unknown; resolve: (decision: "allow" | "always" | "deny" | "alwaysTool" | "alwaysRule") => void }
	>();
	private permittedTools = new Set<string>();

	/** Layered rule files: ~/.kronyx global, <root>/.kronyx project + local. */
	private async loadPermissionLayers(root: string): Promise<PermissionLayers> {
		const read = async (p: string): Promise<PermissionRules> =>
			parsePermissionsText(await fs.readFile(p, "utf8").catch(() => ""));
		return {
			global: await readGlobalPermissions(),
			project: await read(path.join(root, ".kronyx", "permissions.json")),
			local: await read(path.join(root, ".kronyx", "permissions.local.json")),
			modes: await readGlobalModePermissions(),
		};
	}

	/** Persist an "always allow this" decision as a narrow rule in the repo-local file. */
	private async appendLocalRule(root: string, rule: string): Promise<void> {
		const file = path.join(root, ".kronyx", "permissions.local.json");
		let doc: { permissions?: Record<string, unknown> } = {};
		try {
			doc = JSON.parse(await fs.readFile(file, "utf8")) as typeof doc;
		} catch {}
		doc.permissions ??= {};
		const allow = Array.isArray(doc.permissions.allow) ? (doc.permissions.allow as unknown[]) : [];
		if (!allow.includes(rule)) allow.push(rule);
		doc.permissions.allow = allow;
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, JSON.stringify(doc, null, 2) + "\n");
		// Keep the personal layer out of commits: .kronyx/.gitignore covers it.
		const gi = path.join(root, ".kronyx", ".gitignore");
		const giText = await fs.readFile(gi, "utf8").catch(() => "");
		if (!giText.includes("permissions.local.json")) {
			await fs.writeFile(gi, `${giText}${giText && !giText.endsWith("\n") ? "\n" : ""}permissions.local.json\n`);
		}
		this.permLayers.local = parsePermissionsText(JSON.stringify(doc));
	}

	/** Compute a preview diff for the permission card — real hunks for write_file, pseudo-diff from edits otherwise. */
	private async pendingDiff(root: string, file: string, toolName: string, input: unknown): Promise<string | undefined> {
		try {
			const inp = input as {
				content?: string;
				edits?: { old_text?: string; new_text?: string; old?: string; new?: string }[];
				lines?: string;
				position?: number;
				command?: string;
				file_text?: string;
				old_str?: string;
				new_str?: string;
				old_text?: string;
				new_text?: string;
			};
			const hunkDiff = async (after: string) => {
				const { computeHunks, formatHunks } = await import("../diff/hunks");
				let before = "";
				try {
					before = (await fs.readFile(path.join(root, file), "utf8")) ?? "";
				} catch {
					/* new file */
				}
				return formatHunks(computeHunks(before, after));
			};
			if (toolName === "write_file" && typeof inp?.content === "string") return hunkDiff(inp.content);
			if (toolName === "edit_file") {
				// Top-level single-edit dialects (old_str/new_str with no edits array)
				// normalize to one entry — otherwise the approval card renders blind.
				const edits = Array.isArray(inp?.edits) ? inp.edits : inp?.old_text ?? inp?.old_str ? [{ old_text: inp.old_text ?? inp.old_str, new_text: inp.new_text ?? inp.new_str }] : [];
				if (!edits.length) return undefined;
				return edits
					.flatMap((e) => [
						...String(e.old_text ?? e.old ?? "").split("\n").map((l) => `-${l}`),
						...String(e.new_text ?? e.new ?? "").split("\n").map((l) => `+${l}`),
					])
					.join("\n");
			}
			if (toolName === "file_editor") {
				const oldStr = inp?.old_str ?? inp?.old_text;
				const newStr = inp?.new_str ?? inp?.new_text;
				if (inp?.command === "create" && typeof inp.file_text === "string") return hunkDiff(inp.file_text);
				if (inp?.command === "str_replace" && (oldStr || newStr)) {
					return [
						...String(oldStr ?? "").split("\n").map((l) => `-${l}`),
						...String(newStr ?? "").split("\n").map((l) => `+${l}`),
					].join("\n");
				}
				if ((inp?.command === "insert" || inp?.command === "replace_function") && typeof newStr === "string") {
					return newStr.split("\n").map((l) => `+${l}`).join("\n");
				}
			}
			if ((toolName === "append_file" || toolName === "insert_lines") && typeof inp?.content === "string") {
				return inp.content.split("\n").map((l) => `+${l}`).join("\n");
			}
			if (toolName === "replace_lines" && typeof inp?.new_text === "string") {
				const range = inp as { start_line?: unknown; end_line?: unknown };
				return [`@@ lines ${String(range.start_line)}-${String(range.end_line)} @@`, ...inp.new_text.split("\n").map((l) => `+${l}`)].join("\n");
			}
		} catch {
			/* diff preview is best-effort */
		}
		return undefined;
	}

	/** One task on the harness loop (the composer's Harness engine). Local only. Acceptance commands need approval before they run. */
	private async runOnHarness(task: string, settings: ProviderSettings, displayTask: string, transport: TransportKind, resume = false, attachments: RunnerAttachment[] = [], resumeInput?: string): Promise<void> {
		const root = this.runnerRoot ?? "";
		const mode = this.deps.modeRef.current;
		// Stage markers: a pre-loop hang (local ONNX embed, tool assembly) left no
		// trace before — each pre-loop stage logs start/end+ms so the output log
		// names the wedge.
		const mark = async <T>(stage: string, fn: () => Promise<T> | T): Promise<T> => {
			const t = Date.now();
			this.deps.output.appendLine(`[${this.name}] ${stage}…`);
			const result = await fn();
			this.deps.output.appendLine(`[${this.name}] ${stage} done in ${Date.now() - t}ms`);
			return result;
		};
		// Tool set and policy pipeline as assembled by the host — hidden-tool and
		// behavior decisions now live in the shared assembly (src/harness/assemble.ts).
		const assembled = await mark("assembleToolSet", () =>
			this.engineHost ? assembleToolSet(this.engineHost, settings, task, () => this.harnessAbort?.abort(), { repeatGuard: false }) : Promise.resolve(undefined),
		);
		const log = await FileEventLog.open(this.harnessFile());
		// Index earlier runs' digests into run memory BEFORE the loop starts — the
		// model's recall_context scope 'runs' must not race a fire-and-forget index.
		// Best-effort AND time-boxed: the local embedder has no internal timeout and
		// an unbounded wait here is indistinguishable from a hung run.
		const priorEvents = await log.read();
		try {
			await mark(
				"indexRunDigests",
				() =>
					Promise.race([
						indexRunDigests(root, this.name, "", priorEvents, settings.baseUrl, settings.apiKey),
						new Promise<void>((resolve) => setTimeout(resolve, 30_000)),
					]),
			);
		} catch {
			/* indexing is best-effort */
		}
		// One assembly, everywhere: model/behavior/tool-port/prompt decisions are
		// shared with the cloud worker and evals — environment-specific pieces
		// (approval cards, recall providers, stores) stay seam-injected here.
		const openaiConfig = vscode.workspace.getConfiguration("kronyx");
		const pipeline = assembled?.pipeline;
		const run = shellExec(root, undefined, this.testResults());
		// Steering rule set: the shared SQLite cache, pulled through the web app endpoint the way UsageSync uploads.
		const ruleSets = ideRuleSetSource(await openStore(root).catch(() => undefined), async () => {
			const baseUrl = webAppUrl();
			// An eval job's own key wins; otherwise the signed-in user's key, as in production.
			const token = this.evalRuleToken ?? (await apiKey(this.deps.context));
			return baseUrl && token ? { baseUrl, token } : undefined;
		}, Date.now, (line) => this.deps.output.appendLine(`[${this.name}] ${line}`));
		let assembly;
		try {
			if (!assembled) throw new Error("tool assembly unavailable — engine host missing");
			const neSetting = vscode.workspace.getConfiguration("kronyx").get<string>("harness.negativeEvidence", "");
			const settingsWithFlags = {
				...settings,
				...(neSetting ? { negativeEvidence: neSetting } : {}),
				...(this.evalWireCapture ? { wireCapture: true } : {}),
				...(this.evalContextScope ? { contextScope: this.evalContextScope } : {}),
				...(this.evalReplyFiles !== undefined ? { replyFiles: this.evalReplyFiles } : {}),
				...(this.evalArm ? { arm: this.evalArm } : {}),
			};
			const buildProvenance = await ideBuildProvenance(this.deps.context);
			assembly = await mark("assembleHarnessRun", () => assembleHarnessRun({
				settings: settingsWithFlags,
				transport,
				root,
				mode,
				task,
				log,
				assembled,
				resume,
				provenance: buildProvenance,
				seams: {
					confirm: (name, input, callId) => this.confirmWrite(root, name, input, callId),
					check: async (name, input, callId) => {
						if (!pipeline) return evaluate(this.permLayers, name, input, mode) ?? "ask";
						const verdict = await pipeline.runPre({ name, input, callId });
						return verdict.kind === "allow" ? "allow" : verdict.kind === "deny" ? "deny" : "ask";
					},
					shellExec: (command) => run(command),
					contextWindowForModel: (modelId) => modelContextWindow(modelId),
					store: openaiConfig.get<boolean>("openai.store", true),
					conversations: openaiConfig.get<boolean>("openai.conversations", true),
					recallScorer: async (query, chunks) => {
						const s = await readProviderSettings(this.deps.context.secrets);
						return s ? createIdeRecallScorer(root, s.baseUrl, s.apiKey)(query, chunks) : undefined;
					},
					runSearch: async (query, filter) => {
						const s = await readProviderSettings(this.deps.context.secrets);
						return s ? searchRunDigests(root, s.baseUrl, s.apiKey, query, filter) : undefined;
					},
					environment: this.engineHost?.environment,
					ruleSets,
					traits: async () => {
						const st = await openStore(root).catch(() => undefined);
						return st ? listModelProfiles(st).find((p) => p.providerId === settings.providerId && p.modelId === settings.modelId)?.traits ?? [] : [];
					},
				},
			}));
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			// Durable record: an assembly failure (e.g. an unknown behavior profile) must show in the session log,
			// not only in the chat — otherwise the run leaves an empty log and the cause is lost.
			await recordAssemblyFailure(this.harnessFile(), this.runId, reason).catch(() => undefined);
			this.surface.post({ type: "run-failed", error: reason });
			return;
		}
		const { model, behavior: resolvedBehavior, toolPort, verifier, system } = assembly;
		const behavior = { ...resolvedBehavior,
			...(this.evalInputTokenCeiling !== undefined ? { inputTokenCeiling: this.evalInputTokenCeiling } : {}),
			...(this.evalRecapEnabled === false ? { recapEnabled: false } : {}) };
		this.runWire = model.capabilities?.wire;
		this.runEngine = "harness";
		this.runTransport = transport;
		this.lastProviderSettings = settings;
		const abort = new AbortController();
		this.harnessAbort = abort;
		// Memory injection on resumes too — but keep it small: rules + facts +
		// a compact run index (not semantic snippet dumps). The model drills into
		// prior runs with recall_context scope 'runs' when the index isn't enough.
		const baseMemory = (await this.engineHost?.memory?.context?.("", settings)) ?? "";
		const runIndex = buildRunIndex(priorEvents, this.name);
		const memory = [baseMemory, runIndex].filter(Boolean).join("\n\n");
		const harnessNotes: string[] = [];
		// AGENTS.md + memory composition is shared — evals must measure the same
		// user message production sends, not a parallel-universe prompt.
		const composed = await composeHarnessUserContext({ root, memory });
		harnessNotes.push(...composed.notes);
		const context = composed.context;
		const harnessStartedAt = Date.now();
		try {
			const nudgeWrites = WRITE_MODES.has(mode) && !isConversationalTask(task);
			// Every real task gets a board, in every mode — in plan/ask mode the
			// board IS the deliverable; signals for unavailable tools are stripped.
			const plan = !isConversationalTask(task);
			const images = attachments.flatMap((a) => (a.data?.byteLength && a.mediaType.startsWith("image/") ? [{ mediaType: a.mediaType, base64: Buffer.from(a.data).toString("base64") }] : []));
			const store = await openStore(root);
			const knowledgeStore = store ? new SqliteKnowledgeStore(store) : undefined;
			const executionStateStore = store ? new SqliteExecutionStateStore(store) : undefined;
			const knowledgeEmbedder = knowledgeStore
				? {
						model: embeddingModel() || "local",
						embed: (texts: string[], op: string) => embedTexts(settings.baseUrl, settings.apiKey, texts, op, root),
					}
				: undefined;
			const stall = new StallWatch({
				thresholdMs: vscode.workspace.getConfiguration("kronyx").get<number>("harness.stallSeconds", 180) * 1000,
				onStall: (idleMs) => {
					// A diagnostic, not a harness event: the kernel alone writes the run's durable log, and a stalled loop cannot.
					const event = { type: "run-stalled" as const, idleMs };
					this.surface.post(event);
					this.deps.persistEvent(this.name, event, this.runId);
					this.deps.output.appendLine(`[${this.name}] [run-stalled] no activity for ${Math.round(idleMs / 1000)}s (run ${this.runId})`);
				},
			});
			this.stallWatch = stall;
			stall.start();
			const specFiles = root ? await findSpecTestFiles(root) : undefined;
			// One watcher per run, disposed in finally: unsaved buffers and watcher-seen files become facts.
			const workspaceObserver = root ? createIdeWorkspaceObserver(root) : undefined;
			this.workspaceObserver = workspaceObserver;
			const outcome = await mark("runHarness", () => runHarness(
				{
					runId: this.runId,
					sessionId: this.name,
					// Cross-run memory index — the workspace's run ledger, minus this run.
					history: async () => listRecentRuns(store, root, 5, this.runId),
					...(knowledgeStore ? { knowledgeStore, knowledgeScope: { root, sessionId: this.name }, ...(knowledgeEmbedder ? { knowledgeEmbedder } : {}) } : {}),
					...(executionStateStore ? { executionStateStore } : {}),
					log,
					model,
					behavior,
					secretValues: () => this.knownSecrets,
					...(root ? { referenceProbe: createFsReferenceProbe(root), workspaceRoot: root, symbolProbe: createIdeSymbolProbe(root), ...(workspaceObserver ? { workspaceObserver } : {}), research: createWebResearchProvider({ allowHosts: networkAllowHosts() }), packageRegistry: createRegistryGet(networkAllowHosts()) } : {}),
					...(specFiles?.length ? { specFiles } : {}),
					// Opt-in pause between turns so each step can be read in the chat (off by default, eval jobs included when set).
					...(pauseBetweenTurnsMs() > 0 ? { pace: () => new Promise<void>((resolve) => setTimeout(resolve, pauseBetweenTurnsMs())) } : {}),
					tools: toolPort,
					independent: root ? this.deps.independent?.(root, this.runId) : undefined,
					verifier,
					...(assembly.postEditCheck ? { postEditCheck: assembly.postEditCheck } : {}),
					...(assembly.inspectSources ? { inspectSources: assembly.inspectSources } : {}),
					emit: (e) => this.onEvent(e),
					signal: abort.signal,
					system,
					nudgeWrites,
					writable: () => WRITE_MODES.has(this.deps.modeRef.current),
					// Measured capability traits drive kernel adaptations (graduated
					// scaffolding) — a model flagged board-mirrorer gets the anti-mirror
					// contract up front; unflagged models pay nothing.
					modelTraits: assembly.traits ?? [],
					limits: { maxTurns: settings.maxIterations },
					// Hit the turn cap → ask in chat instead of silently pausing.
					// "Always" answers auto-continue future windows for this run.
					onTurnLimit: (used, limit) =>
						this.evalJobActive
							? Promise.resolve(false)
							: this.confirmWrite(root, "continue_run", {
									command: `Run reached ${used} turns (limit ${limit}). Continue for another ${limit}?`,
								}),
					// Steering "ask" verdicts (e.g. plan fallback) go through the same in-chat card.
					// An eval job has nobody to answer — proceed with best judgment, the same
					// philosophy as the answerQuestion nudge: a paused cell measures nothing,
					// while the gates honestly score what a fallback/degraded run did.
					onSteerAsk: (question) => (this.evalJobActive ? Promise.resolve(true) : this.confirmWrite(root, "steer_ask", { command: question })),
					// User decision points (token budget, no progress, a stuck loop) use the same Continue card as the
					// turn limit. An eval job declines: its ceiling is the measurement, and the run pauses on the question.
					onContinue: (question) => (this.evalJobActive ? Promise.resolve(false) : this.confirmWrite(root, "continue_decision", { command: question }, undefined, { decision: true })),
					// Unattended window: the loop answers its own question pauses
					// (ask_user + question-ending turns) with a proceed-with-best-
					// judgment nudge instead of pausing forever.
					...(this.evalJobActive ? { answerQuestion: async () => EVAL_JOB_ANSWER } : {}),
					debug: vscode.workspace.getConfiguration("kronyx").get<boolean>("harness.debug", false),
					onLoop: (l) => (this.activeHarnessLoop = l),
				},
				task,
				displayTask,
				{ resume, resumeInput, context, images, plan, notes: harnessNotes },
			));
			this.harnessPaused = outcome.status === "paused";
			this.lastRunStatus = outcome.status;
			this.lastRunReason = outcome.reason;
			void this.queueHarnessReport();
			// Fold the run's behavioral signals into the persistent model profile
			// (PLAN-020). Zero-turn runs — never reached the model — carry no
			// behavioral signal and are skipped, same as in eval ingestion.
			try {
				if (store) {
					const events = await log.read();
					const specs = toolPort.specs();
					const signals = computeBehaviorSignals(events, outcome, Date.now() - harnessStartedAt, specs);
					if (signals.turns > 0) {
						ingestRunProfile(store, {
							providerId: settings.providerId, modelId: settings.modelId, source: "production",
							ts: new Date().toISOString(), signals, schemaFingerprints: schemaFingerprints(schemaVariations(events, specs)),
						});
					}
				}
			} catch {
				/* profile ingestion is observability — never fail the run over it */
			}
		} finally {
			this.workspaceObserver?.dispose();
			this.workspaceObserver = undefined;
			this.stallWatch?.stop();
			this.stallWatch = undefined;
			this.harnessAbort = undefined;
			this.activeHarnessLoop = undefined;
		}
	}

	/** Post-run: queue the harness report for this run — the sync worker uploads it to the dashboard in batches. */
	private async queueHarnessReport(): Promise<void> {
		try {
			const root = this.runnerRoot ?? "";
			const log = await FileEventLog.open(this.harnessFile());
			const events = await log.read();
			const report = buildHarnessReport(events, { runId: this.runId });
			upsertHarnessReport(await openStore(root), { runId: this.runId, session: this.name, report }, root);
			// Persist the run's digest (prompt + task outcomes + final report) into the
			// vector store so later runs recall it via recall_context scope 'runs'.
			const s = await readProviderSettings(this.deps.context.secrets);
			if (s) await indexRunDigests(root, this.name, this.runId, events, s.baseUrl, s.apiKey);
		} catch (err) {
			log("harness", `report queue failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/** Session log for the harness: one JSONL file per session. */
	private harnessFile(): string {
		return path.join(this.runnerRoot ?? "", ".kronyx", "harness", `${this.name.replace(/[^\w-]+/g, "-")}.jsonl`);
	}

	private harnessCompact(): void {
		if (!this.activeHarnessLoop?.requestCompact()) this.deps.output.appendLine("[ctx] nothing to compact: no running run, or Conversations compact on the server");
	}

	/** Clear context between runs: appends to the log, so the next run's replay starts empty. Ledger and log are kept. */
	private async harnessClear(): Promise<void> {
		if (this.activeHarnessLoop) {
			this.surface.post({ type: "info", text: "Clear context works between runs. Stop the run first." });
			return;
		}
		const log = await FileEventLog.open(this.harnessFile());
		await log.append({ type: "context.cleared", runId: this.runId });
		this.surface.post({ type: "info", text: "Context cleared. The next task starts fresh; the task board and log are kept." });
	}

	/** Best-guess plan dir for save_plan cards: the configured dir wins; else the
	 *  first conventional folder that already holds markdown (plans/, docs/plans/,
	 *  docs/, .kronyx/plans/); else "plans". */
	private async detectPlanDir(root: string): Promise<string> {
		const configured = planDir();
		if (configured && configured !== "plans") return configured;
		for (const rel of ["plans", "docs/plans", "docs", ".kronyx/plans"]) {
			try {
				const names = await fs.readdir(path.join(root, rel));
				if (names.some((n) => n.endsWith(".md"))) return rel;
			} catch {
				/* keep looking */
			}
		}
		return configured || "plans";
	}

	private async confirmWrite(root: string, toolName: string, input: unknown, callId?: string, opts?: { decision?: boolean }): Promise<boolean> {
		// Plan mode never auto-approves: the mode exists for human review, and a
		// silent write there is exactly the failure the mode prevents. Explicit
		// "always" decisions the user made this session still stand.
		// A user decision (spend more, keep going) is never covered by write auto-approval: only the user's own
		// "always" for this card counts.
		const autoOk = opts?.decision
			? this.permittedTools.has(toolName)
			: this.deps.modeRef.current === "plan" ? this.approveAll || this.permittedTools.has(toolName) : autoApproveWrites() || this.approveAll || this.permittedTools.has(toolName);
		if (autoOk) return true;
		let file =
			(input as { path?: string })?.path ??
			(input as { command?: string })?.command ??
			(input as { pattern?: string })?.pattern ??
			(toolName.startsWith("mcp_") ? JSON.stringify(input ?? {}).slice(0, 300) : undefined) ??
			"(unknown file)";
		// save_plan with only a slug resolves to <detected plan dir>/<slug>.md —
		// the card shows (and can edit) that resolved path.
		if (toolName === "save_plan" && !(input as { path?: string })?.path) {
			const slug = String((input as { slug?: string })?.slug || "plan").replace(/[^\w-]+/g, "-").slice(0, 60) || "plan";
			file = `${await this.detectPlanDir(root)}/${slug}.md`;
		}
		const id = `perm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const diff = await this.pendingDiff(root, file, toolName, input);
		const event = { type: "permission-request" as const, id, tool: toolName, path: file, diff, ...(callId ? { callId } : {}) };
		this.surface.post(event);
		this.deps.persistEvent(this.name, event, this.runId);
		void root;
		this.stallWatch?.hold();
		const decision = await new Promise<"allow" | "always" | "deny" | "alwaysTool" | "alwaysRule">((resolve) => {
			this.pendingPermissions.set(id, { toolName, input, resolve });
		}).finally(() => this.stallWatch?.release());
		const response = { type: "permission-response" as const, id, decision };
		this.surface.post(response);
		this.deps.persistEvent(this.name, response, this.runId);
		void logEpisode(root, { kind: "permission", path: file, task: this.runTask, tool: toolName, decision });
		if (decision === "always") this.approveAll = true;
		if (decision === "alwaysTool") this.permittedTools.add(toolName);
		if (decision === "alwaysRule") {
			const rule = ruleFor(toolName, input);
			await this.appendLocalRule(root, rule).catch((e) => {
				log("permissions", `failed to persist rule: ${e}`);
			});
			this.surface.post({ type: "info", text: `Rule saved: allow ${rule} (.kronyx/permissions.local.json)` });
		}
		return decision !== "deny";
	}

	/** @-completion: fuzzy-match workspace files for the composer typeahead.
	 *  Subsequence matching with gap penalty; basename hits rank first. */
	private async fileQuery(id: string, query: string): Promise<void> {
		const folder = vscode.workspace.workspaceFolders?.[0];
		if (!folder || !id) return;
		const files = await vscode.workspace.findFiles("**/*", "{**/node_modules/**,**/.git/**,**/dist/**,**/target/**,**/.devhost/**}", 2000).then((uris) => uris, () => [] as vscode.Uri[]);
		const q = query.toLowerCase();
		const score = (rel: string): number | null => {
			if (!q) return 100 + rel.length;
			const lower = rel.toLowerCase();
			const base = lower.split("/").pop() ?? lower;
			if (base.startsWith(q)) return base.length - q.length;
			let ti = 0;
			let cost = 0;
			let first = -1;
			for (const ch of q) {
				const idx = lower.indexOf(ch, ti);
				if (idx < 0) return null;
				if (first < 0) first = idx;
				cost += idx - ti;
				ti = idx + 1;
			}
			return 10 + cost + first + rel.length / 100;
		};
		const matches = files
			.map((uri) => {
				const rel = path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join("/");
				return { rel, s: score(rel) };
			})
			.filter((m): m is { rel: string; s: number } => m.s !== null)
			.sort((a, b) => a.s - b.s)
			.slice(0, 15)
			.map((m) => m.rel);
		this.surface.post({ type: "fileMatches", id, matches });
	}

	private async attach(kind: "file" | "directory" | "upload"): Promise<void> {
		const folder = vscode.workspace.workspaceFolders?.[0];
		if (kind === "file") {
			if (!folder) return;
			const files = await vscode.workspace.findFiles(
				"**/*",
				"{**/node_modules/**,**/.git/**,**/dist/**}",
				500,
			);
			const picked = await vscode.window.showQuickPick(
				files.map((uri) => ({
					label: path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join("/"),
					uri,
				})),
				{ title: "Attach file", matchOnDescription: true },
			);
			if (picked) await this.insertAttachmentPreview(picked.uri.fsPath, picked.label, "file");
			return;
		}
		const picked = await vscode.window.showOpenDialog({
			canSelectFiles: kind === "upload",
			canSelectFolders: kind === "directory",
			canSelectMany: false,
			defaultUri: folder?.uri,
			title: kind === "upload" ? "Upload file" : "Attach directory",
		});
		const target = picked?.[0];
		if (!target) return;
		const rel = folder ? path.relative(folder.uri.fsPath, target.fsPath) : "";
		const mention = rel && !rel.startsWith("..") ? rel.split(path.sep).join("/") : target.fsPath;
		await this.insertAttachmentPreview(
			target.fsPath,
			kind === "directory" ? `${mention}/` : mention,
			kind === "directory" ? "directory" : "file",
		);
	}

	private async insertAttachmentPreview(abs: string, mention: string, kind: AttachmentPreview["kind"]): Promise<void> {
		const attachment: AttachmentPreview = {
			path: mention,
			name: path.basename(abs) || mention,
			kind,
		};
		if (kind === "file") {
			const mime = imageMime(abs);
			if (mime) {
				try {
					const stat = await fs.stat(abs);
					if (stat.size <= 4 * 1024 * 1024) {
						attachment.mime = mime;
						attachment.dataUrl = `data:${mime};base64,${(await fs.readFile(abs)).toString("base64")}`;
					}
				} catch {
					// The mention remains usable even when a visual preview cannot be read.
				}
			}
		}
		this.surface.insertAttachment(attachment);
	}
}

/** `@path` mention tokens pointing at image files → runner attachments (≤4MB each). */
async function collectImageMentions(task: string, root: string): Promise<RunnerAttachment[]> {
	const out: RunnerAttachment[] = [];
	for (const token of new Set([...task.matchAll(/@(\S+)/g)].map((m) => m[1]))) {
		const abs = path.isAbsolute(token) ? token : path.resolve(root, token);
		const mime = imageMime(abs);
		if (!mime) continue;
		try {
			const stat = await fs.stat(abs);
			if (stat.size > 4 * 1024 * 1024) continue;
			out.push({ filename: path.basename(abs), mediaType: mime, data: await fs.readFile(abs) });
		} catch {
			// Unresolvable mention — left as text for expandMentions.
		}
	}
	return out;
}

function imageMime(file: string): string | undefined {
	switch (path.extname(file).toLowerCase()) {
		case ".png": return "image/png";
		case ".jpg":
		case ".jpeg": return "image/jpeg";
		case ".gif": return "image/gif";
		case ".webp": return "image/webp";
		case ".bmp": return "image/bmp";
		default: return undefined;
	}
}

/**
 * Expand `@path` mention tokens in the task into <context> blocks read from disk.
 * Unresolvable tokens are left as-is.
 */
async function expandMentions(task: string, root: string): Promise<string> {
	const tokens = [...task.matchAll(/@(\S+)/g)].map((m) => m[1]);
	if (tokens.length === 0) return task;
	const blocks: string[] = [];
	let budget = MENTION_TOTAL_CAP;
	for (const token of new Set(tokens)) {
		const abs = path.isAbsolute(token) ? token : path.resolve(root, token);
		const stat = await fs.stat(abs).catch(() => undefined);
		if (!stat) continue;
		if (stat.isDirectory()) {
			const entries = await fs.readdir(abs).catch(() => []);
			if (entries.length > 0) {
				blocks.push(`<context path="${token}">\n${entries.slice(0, 200).join("\n")}\n</context>`);
			}
			continue;
		}
		if (stat.size > budget || stat.size > MENTION_TOTAL_CAP) continue;
		const buffer = await fs.readFile(abs);
		if (buffer.includes(0)) continue;
		budget -= stat.size;
		blocks.push(`<context path="${token}">\n${buffer.toString("utf8")}\n</context>`);
	}
	// Authoritative framing, measured against small-model behavior: "use it as you
	// see fit" reads as optional, and the model re-fetches what it already holds
	// (nano: list_plans → read_file hallucinated paths with the full document in
	// its own prompt). Imperative completeness language preempts the procedure
	// loop — while still permitting re-reads when staleness is genuinely suspected.
	const header = "The user attached the complete current content of these files — they ARE the files referenced in the message below. Work from this content directly; re-read a file only if you suspect it changed since this message was written:";
	return blocks.length > 0 ? `${header}\n\n${blocks.join("\n\n")}\n\n${task}` : task;
}

/** Builds a short context block from a restored session's persisted events. */
function summarizePrior(events: Parameters<RunViewProvider["post"]>[0][]): string {
	const lastTask = [...events].reverse().find((e) => e.type === "run-started") as { task?: string } | undefined;
	const lastText = [...events].reverse().find((e) => e.type === "assistant-text") as { text?: string } | undefined;
	const files = events.filter((e) => e.type === "file-changed").map((e) => (e as { path: string }).path);
	if (!lastTask && !lastText && files.length === 0) return "";
	// run-started persists the expanded prompt, which may already contain an
	// injected context block — strip it so blocks don't nest across sends.
	const taskText = lastTask?.task?.split("\n\nContext from the previous session in this tab:")[0];
	const parts = [
		taskText ? `Task: ${taskText.slice(0, 300)}` : "",
		files.length ? `Files touched: ${[...new Set(files)].slice(0, 20).join(", ")}` : "",
		lastText?.text ? `Last summary: ${lastText.text.slice(-600)}` : "",
	].filter(Boolean);
	return parts.join("\n").slice(0, 1500);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function summarize(event: { type: string } & Record<string, unknown>): string {
	const { type: _type, ...rest } = event;
	const text = JSON.stringify(rest);
	return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}
