/**
 * Live evaluation engine — the machinery behind `npm run eval`. Vitest-free:
 * gates are data, reports are markdown, so the same engine serves the CLI
 * runner and any future harness. See eval/cli.ts.
 */

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionEvent } from "../src/harness/core/contracts";
import { FileEventLog } from "../src/harness/core/eventLog";
import { runHarness, toViewEvents } from "../src/harness/core/runner";
import { analyze, type Analysis } from "../src/harness/report/runAnalysis";
import type { RunViewEvent } from "../src/agent/types";
import { createModelAdapter } from "../src/harness/adapters";
import { resolveBehaviorProfile } from "../src/harness/behaviors";
import Database from "better-sqlite3";
import { listModelProfiles } from "../src/context/knowledge/modelProfiles";
import { CommandVerifier } from "../src/harness/defaults/verifier";
import { createHarnessToolPort } from "../src/harness/tools/toolPort";
import { shellExec } from "../src/harness/tools/exec";
import { createGitCheckpointProvider } from "../src/harness/tools/gitCheckpoint";
import { createFsReferenceProbe } from "../src/harness/tools/referenceProbe";
import { createFsWorkspaceObserver } from "../src/harness/tools/workspaceObserver";
import { createFileTools } from "../src/tools/fileTools";
import { javaSyntax } from "../src/languages/java/javaSyntax";
import { READ_ONLY_HIDDEN } from "../src/agent/toolSet";
import { buildSystemPrompt } from "../src/agent/systemPrompt";
import type { ToolSchemaSpec } from "../src/harness/report/schemaVariation";

// ---------- env ----------

export function loadEvalEnv(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const file of [".env.eval", ".env"]) {
		try {
			for (const line of readFileSync(path.join(process.cwd(), file), "utf8").split("\n")) {
				const m = /^\s*(KRONYX_EVAL_\w+)\s*=\s*(.*)\s*$/.exec(line);
				if (m) out[m[1]!] = m[2]!.replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim();
			}
		} catch {
			/* file absent */
		}
		if (out.KRONYX_EVAL_API_KEY) break;
	}
	return out;
}

/** All uncommented KRONYX_EVAL_MODEL lines, in file order — multi-model evals
 *  run every scenario against each. Single-model files behave exactly as before. */
export function loadEvalModels(): string[] {
	for (const file of [".env.eval", ".env"]) {
		try {
			const models = readFileSync(path.join(process.cwd(), file), "utf8").split("\n")
				.map((l) => /^\s*KRONYX_EVAL_MODEL\s*=\s*(.*?)\s*$/.exec(l)?.[1]?.replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim())
				.filter((m): m is string => !!m);
			if (models.length) return models;
		} catch { /* file absent */ }
	}
	return [];
}

export const ENV = loadEvalEnv();
export const LIVE = !!ENV.KRONYX_EVAL_API_KEY;
/** PLAN-024 6.1 A/B switch: git-checkpoint loop recovery (snapshot on green
 *  verification, rollback on consecutively-worsening failures). Off by default
 *  so baseline runs stay comparable; eval workspaces are throwaway copies, so
 *  the provider's commits/hard-resets are safe here. */
export const CHECKPOINT = ENV.KRONYX_EVAL_CHECKPOINT === "1" || ENV.KRONYX_EVAL_CHECKPOINT === "true";
// Normalize common aliases — the matrix keys are exact ("openrouter", not
// "open-router"), and a miss silently degrades to default shapes (no responses,
// no reasoning extras), which is exactly the confusing failure to avoid.
const PROVIDER_ALIASES: Record<string, string> = { "open-router": "openrouter", "vercel": "vercel-ai-gateway", "vvercel-ai-gateway": "vercel-ai-gateway" };
export const PROVIDER = PROVIDER_ALIASES[ENV.KRONYX_EVAL_PROVIDER ?? ""] ?? ENV.KRONYX_EVAL_PROVIDER ?? "openai";
export const BASE_URL = ENV.KRONYX_EVAL_BASE_URL ?? "https://api.openai.com";
const evalModels = loadEvalModels();
export const MODELS = evalModels.length ? evalModels : [ENV.KRONYX_EVAL_MODEL ?? "gpt-5-nano"];
export const MODEL = MODELS[0]!;

export const RESULTS_DIR = path.join(process.cwd(), "eval", "results", new Date().toISOString().replace(/[:.]/g, "-"));

// ---------- model catalog ----------

const catalogCache = new Map<string, Promise<Map<string, { contextWindow?: number; maxTokens?: number }>>>();

/** One catalog entry: mirror of the ModelOption fields config.ts's
 *  toModelOption extracts (context_window/context_length/top_provider fallbacks),
 *  kept local because config.ts is vscode-coupled. */
const catalogWindow = (m: Record<string, unknown>): number | undefined => {
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v !== "" ? Number(v) : undefined);
	const top = m.top_provider as Record<string, unknown> | undefined;
	return num(m.context_window) ?? num(m.context_length) ?? num(top?.context_length);
};

/** Fetch {baseUrl}/models once per process and resolve a model's context
 *  window — eval job windows carry no user profile, so the settings/catalog
 *  seam inside the extension sees nothing; the driver must look it up itself.
 *  Failure logs loudly and returns undefined (the 32k fallback stays, and the
 *  run's context.window-fallback event will say so). */
export async function catalogContextWindow(baseUrl: string, apiKey: string | undefined, modelId: string): Promise<number | undefined> {
	try {
		let catalog = catalogCache.get(baseUrl);
		if (!catalog) {
			catalog = (async () => {
				const res = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, {
					headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
				});
				if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
				const body = (await res.json()) as { data?: Record<string, unknown>[] };
				const map = new Map<string, { contextWindow?: number; maxTokens?: number }>();
				for (const m of body.data ?? []) {
					if (typeof m.id !== "string") continue;
					const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
					const top = m.top_provider as Record<string, unknown> | undefined;
					map.set(m.id, { contextWindow: catalogWindow(m), maxTokens: num(m.max_tokens) ?? num(m.max_completion_tokens) ?? num(top?.max_completion_tokens) });
				}
				return map;
			})();
			catalogCache.set(baseUrl, catalog);
		}
		const entry = (await catalog).get(modelId);
		if (entry?.contextWindow === undefined)
			console.error(`[eval] WARNING: catalog has no context window for ${modelId} — the run budgets on the 32k fallback`);
		return entry?.contextWindow;
	} catch (err) {
		catalogCache.delete(baseUrl);
		console.error(`[eval] WARNING: model catalog fetch failed (${err instanceof Error ? err.message : String(err)}) — the run budgets on the 32k fallback`);
		return undefined;
	}
}
if (LIVE) mkdirSync(RESULTS_DIR, { recursive: true });

// ---------- fixture workspace ----------

export function fixtureWorkspace(extra?: (root: string) => void): string {
	const root = mkdtempSync(path.join(os.tmpdir(), "kronyx-eval-"));
	writeFileSync(
		path.join(root, "calculator.js"),
		`// Tiny calculator module.\n
function add(a, b) {
	return a + b;
}

function subtract(a, b) {
	return a - b;
}

module.exports = { add, subtract };
`,
	);
	writeFileSync(
		path.join(root, "calculator.test.js"),
		`const { test } = require("node:test");
const assert = require("node:assert");
const { add, subtract } = require("./calculator");

test("add adds", () => {
	assert.strictEqual(add(2, 3), 5);
});

test("subtract subtracts", () => {
	assert.strictEqual(subtract(5, 3), 2);
});
`,
	);
	writeFileSync(
		path.join(root, "package.json"),
		JSON.stringify({ name: "calc-fixture", version: "1.0.0", scripts: { test: "node --test" } }, null, 2) + "\n",
	);
	writeFileSync(path.join(root, "README.md"), "# Calc fixture\n\nA tiny calculator with add/subtract, tested with node --test.\n");
	extra?.(root);
	return root;
}

/** A throwaway copy of a real workspace. Every eval run edits its own copy —
 *  never the user's repo. Dependency, VCS and build output is not copied. */
export function workspaceCopy(src: string): string {
	const root = mkdtempSync(path.join(os.tmpdir(), "kronyx-eval-ws-"));
	const skip = new Set(["node_modules", ".git", "dist", "build", "out", "target", ".devhost", ".kronyx"]);
	fs.cpSync(src, root, { recursive: true, filter: (p) => !skip.has(path.basename(p)) || p === src });
	return root;
}

/**
 * A temp copy of a real repository at a git ref. The repository itself is never
 * read beyond `git archive`, so a broken working tree in the user's project
 * cannot leak into an eval baseline, and no run ever writes to it.
 */
export function gitSnapshot(repo: string, ref: string): string {
	const archive = spawnSync("git", ["-C", repo, "archive", ref], { maxBuffer: 1 << 30 });
	if (archive.status !== 0) throw new Error(`git archive ${ref} in ${repo} failed: ${archive.stderr?.toString().trim()}`);
	const root = mkdtempSync(path.join(os.tmpdir(), "kronyx-eval-proj-"));
	const untar = spawnSync("tar", ["-x", "-C", root], { input: archive.stdout });
	if (untar.status !== 0) throw new Error(`unpacking ${ref} failed: ${untar.stderr?.toString().trim()}`);
	return root;
}

/** The tool schemas the eval workspace offers — what schema-variation tracking checks calls against. */
export function evalToolSpecs(root: string): ToolSchemaSpec[] {
	return createFileTools({ root, onFileChanged: () => {} }).map((t) => ({ name: t.name, inputSchema: t.inputSchema }));
}

/**
 * Dead-process simulation for crash-resume scenarios: a crashed run never
 * writes its stop/pause tail, so the log ends at its last in-flight events
 * with status still `running`. Drops only the host-written tail (status and
 * snapshot events after the last `running`) and keeps the in-flight calls the
 * crashed run had already logged — recover() must close those. Returns the
 * surviving event count.
 */
export async function simulateCrash(logPath: string): Promise<number> {
	const lines = readFileSync(logPath, "utf8").split("\n").filter((l) => l.trim());
	const events = lines.map((l) => JSON.parse(l) as { type: string; status?: string });
	const lastRunning = events.map((e) => e.type === "run.status" && e.status === "running").lastIndexOf(true);
	const kept = lines.filter((_, i) => !(i > lastRunning && (events[i]!.type === "run.status" || events[i]!.type === "execution.state_snapshotted")));
	writeFileSync(logPath, kept.join("\n") + "\n");
	return kept.length;
}

// ---------- harness wiring (mirrors sessionController, minus vscode) ----------

export interface LiveRun {
	outcome: { status: string; reason?: string };
	events: SessionEvent[];
	/** Absolute event count in the underlying log — for shared-session
	 *  continuation slicing, since events itself is the per-run slice. */
	totalEvents: number;
	logPath: string;
	log: FileEventLog;
	root: string;
	wallMs: number;
	approvals: { name: string; input: unknown; decision: string }[];
}

/** Measured traits for the adaptation consumption path — mirrors the IDE host
 *  wiring so eval runs exercise exactly what production runs exercise. */
export function evalTraits(providerId: string, modelId: string): string[] {
	try {
		const db = new Database(path.resolve(process.cwd(), "eval/profiles.sqlite"), { readonly: true });
		try {
			return listModelProfiles(db).find((p) => p.providerId === providerId && p.modelId === modelId)?.traits ?? [];
		} finally {
			db.close();
		}
	} catch {
		return [];
	}
}

export async function runLive(mode: "plan" | "code", task: string, scenario: string, opts: { model?: string; resultsDir?: string; root?: string; fixture?: (root: string) => void; history?: { task: string; status: string; at: number }[]; log?: FileEventLog; logPath?: string; abortWhen?: (view: RunViewEvent) => boolean; eventsFromSeq?: number; inputTokenCeiling?: number; compaction?: boolean } = {}): Promise<LiveRun> {
	const evalModel = opts.model ?? MODEL;
	const resultsDir = opts.resultsDir ?? RESULTS_DIR;
	const root = opts.root ?? fixtureWorkspace(opts.fixture);
	// The log must NOT live at a fixed path in the workspace: custom-root runs
	// share the workspace across models and across invocations, and a reused
	// log file silently merges one run's events into the next (doubled boards,
	// curve prefixes carrying over). A unique temp path per run keeps every
	// run's event stream exactly its own; the artifact copy below preserves it.
	// Exception: opts.log/opts.logPath — same-session continuation scenarios
	// deliberately append the next run to the interrupted run's ledger, the
	// production shape when a user sends another prompt in one session.
	const logDir = mkdtempSync(path.join(os.tmpdir(), "kronyx-eval-log-"));
	const logPath = opts.logPath ?? path.join(logDir, `eval-${scenario}.jsonl`);
	const log = opts.log ?? await FileEventLog.open(logPath);
	// Mid-run interruption: the abort controller trips when the predicate first
	// matches a streamed view event (e.g. the first successful file write) —
	// the eval-side mirror of a user hitting stop mid-work.
	const abort = new AbortController();
	let tripped = false;

	const model = createModelAdapter("auto", {
		providerId: PROVIDER,
		baseUrl: BASE_URL,
		apiKey: ENV.KRONYX_EVAL_API_KEY!,
		modelId: evalModel,
		store: false,
		conversations: false,
		contextWindow: undefined,
	});
	const window = await catalogContextWindow(BASE_URL, ENV.KRONYX_EVAL_API_KEY, evalModel);
	const resolvedBehavior = resolveBehaviorProfile({
		providerId: PROVIDER,
		modelId: evalModel,
		profile: "eval",
		contextWindow: window,
		contextWindowSource: window !== undefined ? "catalog" : undefined,
		maxOutputTokens: undefined,
		capabilities: model.capabilities,
	});
	const behavior = { ...resolvedBehavior,
		...(opts.inputTokenCeiling !== undefined ? { inputTokenCeiling: opts.inputTokenCeiling } : {}),
		...(opts.compaction === false ? { recapEnabled: false } : {}) };

	const hidden = new Set(mode === "plan" ? [...READ_ONLY_HIDDEN] : []);
	const tools = createFileTools({ root, onFileChanged: () => {}, javaSyntax });
	const run = shellExec(root);
	const approvals: { name: string; input: unknown; decision: string }[] = [];
	const toolPort = createHarnessToolPort({
		tools,
		hidden,
		// The fixture workspace is throwaway — everything is pre-approved, but
		// every check is recorded so the eval can verify the approval loop:
		// which tools would have asked, and whether reads stay approval-free.
		check: async (name, input) => {
			approvals.push({ name, input, decision: "allow" });
			return "allow";
		},
		confirm: async () => true,
	});
	const verifier = new CommandVerifier(run);
	const system = buildSystemPrompt(root, mode);

	const startedAt = Date.now();
	const outcome = await runHarness(
		{
			runId: `eval-${scenario}`,
			sessionId: `eval-${scenario}`,
			log,
			model,
			behavior,
			...(CHECKPOINT ? { checkpoint: createGitCheckpointProvider(run) } : {}),
			referenceProbe: createFsReferenceProbe(root),
			workspaceObserver: createFsWorkspaceObserver(root),
			tools: toolPort,
			verifier,
			system,
			writable: () => mode === "code",
			// Mirrors the production host: write-mode non-conversational tasks get
			// the zero-call nudge and the write-evidence finish challenge.
			nudgeWrites: mode === "code",
			modelTraits: evalTraits(PROVIDER, evalModel),
			emit: (view) => {
				if (!tripped && opts.abortWhen?.(view)) {
					tripped = true;
					abort.abort();
				}
			},
			signal: abort.signal,
			limits: { maxTurns: 60 },
			// Sequenced scenarios pass earlier steps as the cross-run memory index,
			// mirroring the IDE host's run-ledger wiring.
			...(opts.history?.length ? { history: async () => opts.history! } : {}),
		},
		task,
		task,
		{ plan: true },
	);
	// Shared-log continuations read the whole ledger; the per-run view is the
	// slice from this run's first event onward — what analysis and gates scope to.
	const all = await log.read();
	const events = opts.eventsFromSeq ? all.slice(opts.eventsFromSeq) : all;
	const totalEvents = all.length;
	// Preserve artifacts for inspection.
	if (LIVE) {
		const dest = path.join(resultsDir, scenario);
		mkdirSync(dest, { recursive: true });
		fs.cpSync(logPath, path.join(dest, "session.jsonl"));
		// Fixture workspaces get their files copied for inspection; real
		// workspaces (custom --root runs) skip the copy — exporting the repo
		// itself would be absurd. Plans are copied below either way.
		for (const f of opts.root ? [] : fs.readdirSync(root)) {
			if (f === ".kronyx") continue;
			const src = path.join(root, f);
			if (fs.statSync(src).isFile()) fs.cpSync(src, path.join(dest, f));
		}
		if (fs.existsSync(path.join(root, "plans"))) fs.cpSync(path.join(root, "plans"), path.join(dest, "plans"), { recursive: true });
		writeFileSync(path.join(dest, "meta.json"), JSON.stringify({ providerId: PROVIDER, modelId: evalModel, scenario, mode, checkpoint: CHECKPOINT }));
	}
	return { outcome, events, totalEvents, logPath, log, root, wallMs: Date.now() - startedAt, approvals };
}

// ---------- analysis ----------

export { analyze, type Analysis } from "../src/harness/report/runAnalysis";
