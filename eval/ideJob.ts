/**
 * eval:ide-job — drives an eval scenario through the REAL editor via the
 * job-file trigger (PLAN-024 Phase 4).
 *
 *   node scripts/eval-ide-job.mjs --scenario=<id> [--model=<id> --profile=<name>]
 *                                 [--engine=<kind>] [--mode=<mode>] [--timeout=<ms>]
 *                                 [--root=<workspace>] [--probe=<file>] [--ls-wait=<ms>]
 *
 * The driver prepares the scenario's disposable workspace (same prepare() /
 * fixtureWorkspace() the CLI eval uses — in-place scenarios are refused: an
 * eval job auto-approves writes, which must never touch the user's repo),
 * drops .kronyx/eval-job.json into it, launches the user's normal editor on
 * that folder, and polls <resultsDir>/eval-done.json. The extension claims
 * the job on activation, waits for language-server readiness, runs the task
 * through the literal SessionController path with auto-approved writes,
 * exports session.jsonl + report.json, writes eval-done.json, and closes
 * the window.
 *
 * Env:
 *   KRONYX_IDE_CLI        editor CLI to launch (default: first of
 *                         $KRONYX_IDE_CLI, `code`, `cursor`, `windsurf` that answers --version)
 *   KRONYX_IDE_CLI_ARGS   extra args appended to the launch (e.g.
 *                         "--extensionDevelopmentPath=$PWD --user-data-dir=… --extensions-dir=…")
 *   KRONYX_EVAL_EXTENSIONS  comma-separated extension ids to ensure are installed
 *                         into the --extensions-dir from KRONYX_IDE_CLI_ARGS
 *                         before launch (e.g. "redhat.java") — required for
 *                         language-server readiness on non-JS/TS scenarios
 *   KRONYX_EVAL_TIMEOUT_MS  done-file poll budget (default 60 min)
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fixtureWorkspace, RESULTS_DIR, loadEvalEnv, loadEvalModels, PROVIDER, BASE_URL, analyze, catalogContextWindow, type LiveRun } from "./engine";
import { SCENARIOS, type Scenario, type Gate } from "./scenarios";
import { FileEventLog } from "../src/harness/core/eventLog";
import type { SessionEvent } from "../src/harness/core/contracts";
import { buildTrace, renderTraceMarkdown, renderTraceSummary } from "../src/harness/report/trace";

interface Args {
	scenario?: string;
	model?: string;
	profile?: string;
	engine?: string;
	mode?: string;
	timeout: number;
	root?: string;
	probe?: string;
	lsWait: number;
	stallMs?: number;
	tokenCeiling?: number;
	noCompaction?: boolean;
	results?: string;
	extensions: string[];
}

function parseArgs(argv: string[]): Args {
	const args: Args = { timeout: Number(process.env.KRONYX_EVAL_TIMEOUT_MS ?? 60 * 60 * 1000), lsWait: 90_000, extensions: [] };
	for (const a of argv) {
		const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
		if (!m) continue;
		const [, k, v] = m;
		const val = v ?? "true";
		if (k === "scenario") args.scenario = val;
		else if (k === "model") args.model = val;
		else if (k === "profile") args.profile = val;
		else if (k === "engine") args.engine = val;
		else if (k === "mode") args.mode = val;
		else if (k === "timeout") args.timeout = Number(val);
		else if (k === "root") args.root = val;
		else if (k === "probe") args.probe = val;
		else if (k === "ls-wait") args.lsWait = Number(val);
		else if (k === "stall-ms") args.stallMs = Number(val);
		else if (k === "token-ceiling") args.tokenCeiling = Number(val);
		else if (k === "no-compaction") args.noCompaction = true;
		else if (k === "results") args.results = val;
		else if (k === "ext") args.extensions.push(...val.split(",").map((s) => s.trim()).filter(Boolean));
		else {
			console.error(`unknown arg: ${a}`);
			process.exit(2);
		}
	}
	return args;
}

/** First editor CLI that answers --version. The CLI process exits after
 *  delegating to the editor, so a spawned window cannot be killed through it —
 *  the job's closeWhenDone handles shutdown on success. */
function editorCli(): string {
	const env = process.env.KRONYX_IDE_CLI;
	const candidates = env ? [env] : ["code", "cursor", "windsurf"];
	for (const bin of candidates) {
		const r = spawnSync(bin, ["--version"], { stdio: "ignore" });
		if (!r.error && r.status === 0) return bin;
	}
	console.error(`no editor CLI found (tried ${candidates.join(", ")}) — set KRONYX_IDE_CLI`);
	process.exit(2);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs the scenario's gates against the finished workspace + exported session
 * log — the same inputs eval/cli.ts's runLive produces, reconstructed post-hoc.
 * "completed" only means the loop finished; the gates (incl. artifact oracles
 * like excelStreamingOracle) are what prove the artifact. Returns undefined
 * when no session export exists to analyze.
 */
async function evalGates(sc: Scenario, root: string, done: Record<string, unknown>, launchedAt: number): Promise<Gate[] | undefined> {
	const sessionCopy = typeof done.sessionCopy === "string" ? done.sessionCopy : undefined;
	if (!sessionCopy || !existsSync(sessionCopy)) return undefined;
	const events = readFileSync(sessionCopy, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SessionEvent);
	const outcome = { status: String(done.status ?? "failed"), ...(typeof done.reason === "string" ? { reason: done.reason } : {}) };
	const finishedAt = typeof done.finishedAt === "string" ? Date.parse(done.finishedAt) : Date.now();
	const wallMs = Math.max(0, finishedAt - launchedAt);
	const log = await FileEventLog.open(sessionCopy);
	const run: LiveRun = { outcome, events, totalEvents: events.length, logPath: sessionCopy, log, root, wallMs, approvals: [] };
	const a = analyze({ outcome, events, wallMs });
	const gates = sc.gates(run, a);
	writeFileSync(path.join(path.dirname(sessionCopy), "gates.json"), `${JSON.stringify(gates, null, 2)}\n`);
	const trace = buildTrace(events);
	writeFileSync(path.join(path.dirname(sessionCopy), "trace.md"), `${renderTraceMarkdown(trace)}\n`);
	writeFileSync(path.join(path.dirname(sessionCopy), "trace.json"), `${JSON.stringify(trace, null, 2)}\n`);
	console.log(renderTraceSummary(trace));
	return gates;
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	if (!args.scenario) {
		console.error("usage: eval-ide-job --scenario=<id> [--model --profile --engine --mode --timeout --root --probe --ls-wait --results]");
		process.exit(2);
	}
	const sc = SCENARIOS.find((s) => s.id === args.scenario);
	if (!sc) {
		console.error(`unknown scenario: ${args.scenario} (have: ${SCENARIOS.map((s) => s.id).join(", ")})`);
		process.exit(2);
	}
	if (sc.inPlace) {
		console.error(`scenario ${sc.id} runs in-place on the user's repo — refused for eval-job (writes are auto-approved)`);
		process.exit(2);
	}
	if (sc.steps?.length) {
		console.error(`scenario ${sc.id} is sequenced (${sc.steps.length} steps) — eval-job v1 runs single-task scenarios only`);
		process.exit(2);
	}

	// Same workspace preparation as eval/cli.ts: prepare() owns a disposable
	// root; otherwise a fresh fixture workspace.
	const root = args.root ?? sc.prepare?.() ?? fixtureWorkspace(sc.fixture);
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const resultsDir = args.results ?? path.join(RESULTS_DIR, "ide-job", stamp, sc.id);
	mkdirSync(resultsDir, { recursive: true });
	mkdirSync(path.join(root, ".kronyx"), { recursive: true });

	// Eval credentials from .env.eval (same source eval/ide.ts uses) let the job
	// run in ANY editor profile — provider secrets in SecretStorage are only a
	// fallback when no API key is configured. --model overrides the env model.
	const env = loadEvalEnv();
	const envModels = loadEvalModels();
	const modelId = args.model ?? envModels[0] ?? env.KRONYX_EVAL_MODEL;
	// The eval window carries no user profile, so the in-extension catalog seam
	// sees nothing — the driver resolves the window itself and hands it to the
	// job's provider override (settings.source = the window never falls back).
	const provider =
		env.KRONYX_EVAL_API_KEY && modelId
			? {
					providerId: PROVIDER,
					baseUrl: BASE_URL,
					apiKey: env.KRONYX_EVAL_API_KEY,
					modelId,
					profile: "eval",
					contextWindow: await catalogContextWindow(BASE_URL, env.KRONYX_EVAL_API_KEY, modelId),
				}
			: undefined;

	const job = {
		task: sc.task,
		...(modelId && !provider ? { modelId } : {}),
		...(!provider && args.profile ? { profile: args.profile } : {}),
		...(provider ? { provider } : {}),
		...(args.mode ?? sc.mode ? { mode: args.mode ?? sc.mode } : {}),
		...(args.engine ? { engine: args.engine } : {}),
		...(sc.maxTurns ? { maxTurns: sc.maxTurns } : {}),
		languageServerWaitMs: args.lsWait,
		...(args.probe ? { probePath: args.probe } : {}),
		...(args.stallMs ? { stallMs: args.stallMs } : {}),
		...(args.tokenCeiling ? { inputTokenCeiling: args.tokenCeiling } : {}),
		...(args.noCompaction ? { compaction: false } : {}),
		scenarioId: sc.id,
		resultsDir,
		closeWhenDone: true,
	};
	writeFileSync(path.join(root, ".kronyx", "eval-job.json"), JSON.stringify(job, null, 2));
	writeFileSync(path.join(resultsDir, "job.json"), JSON.stringify({ ...job, root }, null, 2));

	const cli = editorCli();
	// Extra CLI args for nonstandard launches — e.g.
	//   KRONYX_IDE_CLI_ARGS="--extensionDevelopmentPath=/path/to/kronyx"
	// to run the repo build inside the user's normal profile (secrets +
	// node_modules resolve) instead of a packaged vsix.
	const extraArgs = (process.env.KRONYX_IDE_CLI_ARGS ?? "").split(/\s+/).filter(Boolean);
	// Ensure required language extensions exist in the --extensions-dir — an
	// eval window on an isolated extensions dir has no Java/Python/etc. LS
	// otherwise, and languageServerReady can never go true. --ext=<id>
	// (repeatable) or KRONYX_EVAL_EXTENSIONS="id1,id2".
	const extIdx = extraArgs.findIndex((a) => a === "--extensions-dir" || a.startsWith("--extensions-dir="));
	const wantedExts = [...args.extensions, ...(process.env.KRONYX_EVAL_EXTENSIONS ?? "").split(",").map((s) => s.trim()).filter(Boolean)];
	if (wantedExts.length && extIdx >= 0) {
		const raw = extraArgs[extIdx].includes("=") ? extraArgs[extIdx].split("=").slice(1).join("=") : extraArgs[extIdx + 1];
		const extDir = path.resolve((raw ?? "").replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
		const installed = existsSync(extDir) ? readdirSync(extDir) : [];
		for (const id of wantedExts) {
			if (installed.some((d) => d === id || d.startsWith(`${id}-`))) continue;
			console.log(`[eval-job] installing extension ${id} into ${extDir}`);
			const r = spawnSync(cli, ["--extensions-dir", extDir, "--install-extension", id], { stdio: "inherit" });
			if (r.status !== 0) console.error(`[eval-job] extension install failed for ${id} (status ${r.status}) — continuing anyway`);
		}
	} else if (wantedExts.length) {
		console.error("[eval-job] --ext/KRONYX_EVAL_EXTENSIONS set but no --extensions-dir in KRONYX_IDE_CLI_ARGS — skipping install");
	}
	console.log(`[eval-job] scenario=${sc.id} root=${root}`);
	console.log(`[eval-job] launching: ${cli} --new-window ${extraArgs.join(" ")} ${root}`);
	const launchedAt = Date.now();
	const child = spawn(cli, ["--new-window", ...extraArgs, root], { detached: true, stdio: "ignore" });
	child.unref();

	const donePath = path.join(resultsDir, "eval-done.json");
	const deadline = Date.now() + args.timeout;
	process.stdout.write("[eval-job] waiting for eval-done.json");
	while (Date.now() < deadline) {
		if (existsSync(donePath)) {
			console.log("");
			const done = JSON.parse(readFileSync(donePath, "utf8")) as Record<string, unknown>;
			console.log(`[eval-job] done: status=${done.status} ok=${done.ok} runId=${done.runId} lsReady=${done.languageServerReady}`);
			console.log(`[eval-job] results: ${resultsDir}`);
			// Scenario gates (incl. artifact oracles) decide real success — a
			// "completed" loop can still ship a fake implementation. Same exit
			// contract as eval/cli.ts: harness-kind failures fail the run,
			// model-kind gaps are measured, not failed.
			let harnessFail = false;
			try {
				const gates = await evalGates(sc, root, done, launchedAt);
				if (gates) {
					for (const g of gates.filter((x) => !x.pass)) {
						console.log(`[eval-job] ${g.kind === "harness" ? "FAIL" : "model-gap"}: ${g.name}${g.detail ? ` — ${g.detail}` : ""}`);
					}
					harnessFail = gates.some((g) => g.kind === "harness" && !g.pass);
					console.log(`[eval-job] gates: ${gates.filter((g) => g.pass).length}/${gates.length} pass${harnessFail ? " (harness failures)" : ""}`);
				}
			} catch (err) {
				console.error(`[eval-job] gate evaluation failed: ${err instanceof Error ? err.message : err}`);
			}
			process.exit(done.ok && !harnessFail ? 0 : 1);
		}
		process.stdout.write(".");
		await sleep(5000);
	}
	console.log("");
	console.error(`[eval-job] timed out after ${Math.round(args.timeout / 60000)}min — the editor window was left open; close it manually. Results (if any): ${resultsDir}`);
	process.exit(2);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(2);
});
