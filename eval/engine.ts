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
import { createFileTools } from "../src/tools/fileTools";
import { READ_ONLY_HIDDEN } from "../src/agent/toolSet";
import { buildSystemPrompt } from "../src/agent/systemPrompt";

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
if (LIVE) mkdirSync(RESULTS_DIR, { recursive: true });

// ---------- fixture workspace ----------

export function fixtureWorkspace(): string {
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
	return root;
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

export async function runLive(mode: "plan" | "code", task: string, scenario: string, opts: { model?: string; resultsDir?: string; root?: string; log?: FileEventLog; logPath?: string; abortWhen?: (view: RunViewEvent) => boolean; eventsFromSeq?: number } = {}): Promise<LiveRun> {
	const evalModel = opts.model ?? MODEL;
	const resultsDir = opts.resultsDir ?? RESULTS_DIR;
	const root = opts.root ?? fixtureWorkspace();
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
	});
	const behavior = resolveBehaviorProfile({
		providerId: PROVIDER,
		modelId: evalModel,
		profile: "eval",
		contextWindow: undefined,
		maxOutputTokens: undefined,
		capabilities: model.capabilities,
	});

	const hidden = new Set(mode === "plan" ? [...READ_ONLY_HIDDEN] : []);
	const tools = createFileTools({ root, onFileChanged: () => {} });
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
		writeFileSync(path.join(dest, "meta.json"), JSON.stringify({ providerId: PROVIDER, modelId: evalModel, scenario, mode }));
	}
	return { outcome, events, totalEvents, logPath, log, root, wallMs: Date.now() - startedAt, approvals };
}

// ---------- analysis ----------

export { analyze, type Analysis } from "../src/harness/report/runAnalysis";
