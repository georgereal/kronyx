/**
 * eval:ide — runs eval scenarios through the SAME wiring the IDE runs.
 *
 * Why this exists: the original eval path (engine.ts runLive) assembled its
 * own model/behavior/prompt decisions, so evals measured a parallel universe
 * while users hit production-only bugs (unclamped output reserve, reduction
 * ladder differences). runLiveIDE consumes the shared assembleHarnessRun core
 * plus the shared composeHarnessUserContext, with the IDE's runHarness options
 * shape — the only intentional deviations are environmental seams, and each is
 * recorded:
 *
 *  - approvals: no human in the loop — writes auto-allow, but every decision
 *    is recorded in `approvals` so gates can verify what WOULD have asked;
 *  - memory/recall providers: absent (fixture workspaces have no history) —
 *    the composition helper still runs identically;
 *  - model traits come from the eval profile store (environment memory);
 *  - vscode-specific services (knowledge stores, digests) are absent.
 */

import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FileEventLog } from "../src/harness/core/eventLog";
import { runHarness } from "../src/harness/core/runner";
import type { RunViewEvent } from "../src/agent/types";
import { shellExec } from "../src/harness/tools/exec";
import { createGitCheckpointProvider } from "../src/harness/tools/gitCheckpoint";
import { createFsReferenceProbe } from "../src/harness/tools/referenceProbe";
import { createFileTools } from "../src/tools/fileTools";
import { javaSyntax } from "../src/languages/java/javaSyntax";
import { assembleToolSet } from "../src/agent/toolSet";
import { assembleHarnessRun, composeHarnessUserContext } from "../src/harness/assemble";
import { contextWindowIn } from "../src/context/knowledge/contextWindows";
import { refreshUserConfig } from "../src/userConfig";
import type { RunnerHost } from "../src/agent/types";
import { analyze, fixtureWorkspace, RESULTS_DIR, LIVE, MODEL, PROVIDER, BASE_URL, ENV, CHECKPOINT, evalTraits, type LiveRun } from "./engine";

export interface IdeRunOpts {
	model?: string;
	resultsDir?: string;
	root?: string;
	fixture?: (root: string) => void;
	log?: FileEventLog;
	logPath?: string;
	abortWhen?: (view: RunViewEvent) => boolean;
	eventsFromSeq?: number;
	history?: { task: string; status: string; at: number }[];
	resume?: boolean;
	maxTurns?: number;
	inputTokenCeiling?: number;
}

export async function runLiveIDE(mode: "plan" | "code", task: string, scenario: string, opts: IdeRunOpts = {}): Promise<LiveRun> {
	const evalModel = opts.model ?? MODEL;
	const resultsDir = opts.resultsDir ?? RESULTS_DIR;
	const root = opts.root ?? fixtureWorkspace(opts.fixture);
	const logDir = mkdtempSync(path.join(os.tmpdir(), "kronyx-eval-ide-log-"));
	const logPath = opts.logPath ?? path.join(logDir, `eval-ide-${scenario}.jsonl`);
	const log = opts.log ?? (await FileEventLog.open(logPath));
	const abort = new AbortController();
	let tripped = false;

	// Minimal host mirroring the IDE's RunnerHost seam: same tool pipeline
	// (savePlan/writeMode guards — repeatGuard off, the kernel owns loop control).
	const host: RunnerHost = {
		workspaceRoot: root,
		referenceProbe: createFsReferenceProbe(root),
		isDirty: () => false,
		relativePath: (abs) => path.relative(root, abs),
		currentMode: () => mode,
		// No human in the loop: the approval guard auto-allows and records what
		// would have asked. Without a channel every code-mode write is denied
		// ("No approval channel is available") — the eval measured nothing else.
		approvals: {
			confirm: async (name, input) => {
				approvals.push({ name, input, decision: "allow" });
				return true;
			},
		},
		emit: () => {},
		ideTools: true,
		tools: async () => createFileTools({ root, onFileChanged: () => {}, javaSyntax }),
	};
	const settings = {
		providerId: PROVIDER,
		baseUrl: BASE_URL,
		apiKey: ENV.KRONYX_EVAL_API_KEY!,
		modelId: evalModel,
		profile: "eval",
	} as const;

	const assembled = await assembleToolSet(host, settings as never, task, () => {}, { repeatGuard: false });
	const run = shellExec(root);
	const approvals: { name: string; input: unknown; decision: string }[] = [];

	// The shared assembly — identical decisions to sessionController: output
	// clamp, system prompt, hidden tools, nudge/plan semantics, trait ingestion.
	// Load the user's profile catalog once, so the window lookup below sees what the IDE sees.
	const catalog = (await refreshUserConfig()).profiles?.flatMap((p) => p.models ?? []);
	const assembly = await assembleHarnessRun({
		settings: settings as never,
		transport: "auto",
		root,
		mode,
		task,
		log,
		assembled,
		resume: opts.resume,
		seams: {
			confirm: async (name, input) => {
				approvals.push({ name, input, decision: "allow" });
				return true;
			},
			check: async (name, input, callId) => {
				if (!assembled.pipeline) return "allow";
				const verdict = await assembled.pipeline.runPre({ name, input, callId });
				return verdict.kind === "allow" ? "allow" : verdict.kind === "deny" ? "deny" : "ask";
			},
			shellExec: (command) => run(command),
			store: false,
			conversations: false,
			environment: "the user's VS Code workspace",
			// Same window the IDE resolves (profile catalog, then configured models), so
			// the eval's budget matches the IDE's for the same model.
			contextWindowForModel: (modelId) => contextWindowIn(modelId, catalog),
			traits: async () => evalTraits(PROVIDER, evalModel),
		},
	});

	// The shared user-message composition — AGENTS.md injection identical to the IDE.
	const composed = await composeHarnessUserContext({ root });
	const harnessNotes: string[] = [...composed.notes];

	const startedAt = Date.now();
	const outcome = await runHarness(
		{
			runId: `eval-ide-${scenario}`,
			sessionId: `eval-ide-${scenario}`,
			...(opts.history?.length ? { history: async () => opts.history! } : {}),
			log,
			model: assembly.model,
			behavior: opts.inputTokenCeiling !== undefined ? { ...assembly.behavior, inputTokenCeiling: opts.inputTokenCeiling } : assembly.behavior,
			...(CHECKPOINT ? { checkpoint: createGitCheckpointProvider(run) } : {}),
			referenceProbe: createFsReferenceProbe(root),
			tools: assembly.toolPort,
			verifier: assembly.verifier,
			emit: (view) => {
				if (!tripped && opts.abortWhen?.(view)) {
					tripped = true;
					abort.abort();
				}
			},
			signal: abort.signal,
			system: assembly.system,
			nudgeWrites: assembly.nudgeWrites,
			writable: () => mode === "code",
			modelTraits: assembly.traits,
			limits: { maxTurns: opts.maxTurns ?? 60 },
		},
		task,
		task,
		{ resume: opts.resume, context: composed.context, plan: assembly.plan, notes: harnessNotes },
	);

	const all = await log.read();
	const events = opts.eventsFromSeq ? all.slice(opts.eventsFromSeq) : all;
	const totalEvents = all.length;
	if (LIVE) {
		const dest = path.join(resultsDir, scenario);
		mkdirSync(dest, { recursive: true });
		fs.cpSync(logPath, path.join(dest, "session.jsonl"));
		for (const f of opts.root ? [] : fs.readdirSync(root)) {
			if (f === ".kronyx") continue;
			const src = path.join(root, f);
			if (fs.statSync(src).isFile()) fs.cpSync(src, path.join(dest, f));
		}
		if (fs.existsSync(path.join(root, "plans"))) fs.cpSync(path.join(root, "plans"), path.join(dest, "plans"), { recursive: true });
		writeFileSync(path.join(dest, "meta.json"), JSON.stringify({ providerId: PROVIDER, modelId: evalModel, scenario, mode, wiring: "ide", checkpoint: CHECKPOINT }));
	}
	return { outcome, events, totalEvents, logPath, log, root, wallMs: Date.now() - startedAt, approvals };
}
