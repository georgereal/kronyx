/**
 * eval:ide-job — drives an eval scenario through the REAL editor via the
 * job-file trigger (PLAN-024 Phase 4).
 *
 *   node scripts/eval-ide-job.mjs --scenario=<id> [--model=<id> --profile=<name>]
 *                                 [--engine=<kind>] [--mode=<mode>] [--timeout=<ms>]
 *                                 [--root=<workspace>] [--probe=<file>] [--ls-wait=<ms>]
 *                                 [--execution-mode=scaffolded|continuous|full-continuous] [--close]
 *
 * The driver prepares the scenario's disposable workspace (same prepare() /
 * fixtureWorkspace() the CLI eval uses — in-place scenarios are refused: an
 * eval job auto-approves writes, which must never touch the user's repo),
 * drops .kronyx/eval-job.json into it, launches the user's normal editor on
 * that folder, and polls <resultsDir>/eval-done.json. The extension claims
 * the job on activation, waits for language-server readiness, runs the task
 * through the literal SessionController path with auto-approved writes,
 * exports session.jsonl + report.json, writes eval-done.json, and (with --close) closes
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

import { dropEditorCaches } from "./editorCache";
import { closeEvalWindow, exportStalled, OUTSIDE_GRACE_MS, stallWatch } from "./stallExport";
import { postRunCell, postRunConsole } from "./postRun";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fixtureWorkspace, RESULTS_DIR, loadEvalEnv, loadEvalModels, PROVIDER, BASE_URL, analyze, catalogContextWindow, type LiveRun } from "./engine";
import { SCENARIOS, type Scenario, type Gate } from "./scenarios";
import { FileEventLog } from "../src/harness/core/eventLog";
import type { SessionEvent } from "../src/harness/core/contracts";
import { buildTrace, renderTraceMarkdown, renderTraceSummary } from "../src/harness/report/trace";
import { artifactSecretFindings, redactArtifact } from "../src/tools/redact";
import { AUTONOMY_TIERS, type AutonomyTier } from "../src/harness/control";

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
	/** Overrides the scenario's turn cap: a short probe of the opening turns (facts → plan). */
	maxTurns?: number;
	noCompaction?: boolean;
	contextScope?: "task";
	/** Files asked for in one reply (--reply-files=N); absent: the model's measured level. */
	replyFiles?: number;
	/** A/B experiment arm: "minimal" switches off the steering notes and gates named in src/harness/core/arms.ts. */
	arm?: "minimal";
	/** Where test results are read from (--test-results=text|reports). */
	testResults?: "text" | "reports";
	results?: string;
	extensions: string[];
	executionMode?: "scaffolded" | "continuous" | "full-continuous";
	autonomy?: AutonomyTier;
	/** Behavior profile id from the active rule set (explicit; wins over the model match). */
	behavior?: string;
	/** Close the job window when the run ends. Off by default: the window stays open so each step can be inspected. */
	close?: boolean;
	noBuild?: boolean;
}


/** One value from .env.eval (or .env), without the KRONYX_EVAL_ filter loadEvalEnv applies. */
function readEnvFileValue(name: string): string | undefined {
	for (const file of [".env.eval", ".env"]) {
		try {
			for (const line of readFileSync(path.join(process.cwd(), file), "utf8").split("\n")) {
				const m = new RegExp(`^\\s*${name}\\s*=\\s*(.*?)\\s*$`).exec(line);
				if (m && m[1]) return m[1].replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim() || undefined;
			}
		} catch {
			/* file absent */
		}
	}
	return undefined;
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
		else if (k === "max-turns") args.maxTurns = Number(val);
		else if (k === "no-compaction") args.noCompaction = true;
		else if (k === "context-scope" && val === "task") args.contextScope = "task";
		else if (k === "reply-files") {
			if (!/^[1-5]$/.test(val ?? "")) throw new Error(`--reply-files is 1 to 5, not ${val}`);
			args.replyFiles = Number(val);
		}
		else if (k === "arm" && val === "minimal") args.arm = "minimal";
		else if (k === "test-results") {
			if (val !== "text" && val !== "reports") throw new Error(`--test-results is text or reports, not ${val}`);
			args.testResults = val;
		}
		else if (k === "close") args.close = true;
		else if (k === "execution-mode") {
			if (val !== "scaffolded" && val !== "continuous" && val !== "full-continuous") {
				console.error(`--execution-mode must be "scaffolded", "continuous", or "full-continuous", got: ${val}`);
				process.exit(2);
			}
			args.executionMode = val;
		} else if (k === "autonomy") {
			if (!(AUTONOMY_TIERS as readonly string[]).includes(val)) {
				console.error(`--autonomy must be one of ${AUTONOMY_TIERS.join(", ")}, got: ${val}`);
				process.exit(2);
			}
			args.autonomy = val as AutonomyTier;
		} else if (k === "behavior") {
			if (!val) {
				console.error("--behavior needs a profile id from the active rule set");
				process.exit(2);
			}
			args.behavior = val;
		} else if (k === "no-build") args.noBuild = true;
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

function gitOutput(args: string[]): string | undefined {
	const r = spawnSync("git", args, { encoding: "utf8", timeout: 3000 });
	return !r.error && r.status === 0 ? r.stdout.trim() : undefined;
}

/** Driver-side build facts, copied into job.json so even a zero-turn artifact
 *  proves what the driver believed it launched. The authoritative buildId is
 *  still the extension's durable harness.control event. */
function driverBuildProvenance(): Record<string, unknown> {
	let version: string | undefined;
	let bundleHash: string | undefined;
	try {
		version = (JSON.parse(readFileSync("package.json", "utf8")) as { version?: string }).version;
		bundleHash = createHash("sha256").update(readFileSync(path.join("dist", "extension.js"))).digest("hex");
	} catch {
		/* provenance is best-effort here; harness.control is authoritative */
	}
	const gitSha = gitOutput(["rev-parse", "HEAD"]);
	const dirty = gitOutput(["status", "--porcelain"]);
	return {
		...(version ? { extensionVersion: version } : {}),
		...(bundleHash ? { bundleHash } : {}),
		...(gitSha ? { gitSha } : {}),
		...(dirty !== undefined ? { gitDirty: dirty.length > 0 } : {}),
	};
}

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
	// IDE-job approvals are auto-allowed inside the extension's pipeline, not
	// recorded as durable events — the gate asking "did write/run tools pass
	// through approval" can only be answered from the calls the pipeline
	// actually executed. Synthesize those as auto-approvals: a tool that never
	// ran can never satisfy the gate either way.
	const approvals = events
		.filter((e): e is Extract<SessionEvent, { type: "tool.requested" }> => e.type === "tool.requested")
		.map((e) => ({ name: e.name, input: e.input, decision: "auto-allow" }));
	const run: LiveRun = { outcome, events, totalEvents: events.length, logPath: sessionCopy, log, root, wallMs, approvals };
	const a = analyze({ outcome, events, wallMs, approvals });
	const gates = sc.gates(run, a);
	writeFileSync(path.join(path.dirname(sessionCopy), "gates.json"), `${JSON.stringify(gates, null, 2)}\n`);
	const trace = buildTrace(events);
	writeFileSync(path.join(path.dirname(sessionCopy), "trace.md"), `${renderTraceMarkdown(trace)}\n`);
	writeFileSync(path.join(path.dirname(sessionCopy), "trace.json"), `${JSON.stringify(trace, null, 2)}\n`);
	console.log(renderTraceSummary(trace));
	// Post-run checks after every run: postrun.json plus a section at the top of trace.md.
	for (const line of postRunConsole(path.basename(path.dirname(sessionCopy)), postRunCell(path.dirname(sessionCopy), { scenarioId: sc.id, workspace: root }))) console.log(line);
	return gates;
}

/** Regression scan for the artifact-credential leak class. Scans every JSON/JSONL
 *  artifact in the results directory for the exact eval key, credential-shaped
 *  strings, and unredacted secret-bearing object fields. */
function scanResultArtifacts(resultsDir: string, knownSecrets: string[]): string[] {
	const findings: string[] = [];
	for (const file of readdirSync(resultsDir).filter((f) => /\.(?:json|jsonl|md)$/.test(f))) {
		const filePath = path.join(resultsDir, file);
		const text = readFileSync(filePath, "utf8");
		if (file.endsWith(".jsonl")) {
			for (const [index, line] of text.split("\n").filter(Boolean).entries()) {
				try {
					findings.push(...artifactSecretFindings(JSON.parse(line), knownSecrets, `${file}:${index + 1}`));
				} catch {
					findings.push(...artifactSecretFindings(line, knownSecrets, `${file}:${index + 1}`));
				}
			}
		} else if (file.endsWith(".json")) {
			try {
				findings.push(...artifactSecretFindings(JSON.parse(text), knownSecrets, file));
			} catch {
				findings.push(...artifactSecretFindings(text, knownSecrets, file));
			}
		} else {
			findings.push(...artifactSecretFindings(text, knownSecrets, file));
		}
	}
	return [...new Set(findings)];
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	if (!args.scenario) {
		console.error("usage: eval-ide-job --scenario=<id> [--model --profile --engine --mode --timeout --root --probe --ls-wait --results --autonomy=<tier> --behavior=<profile-id> --execution-mode --no-build --close]");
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

	// A real-editor measurement must prove it ran the current extension bundle.
	// Build by default: --no-build is only for matrix drivers that already built
	// and verified one bundle for the whole batch.
	if (!args.noBuild) {
		console.log("[eval-job] building extension before launch (use --no-build only after a verified matrix build)");
		const build = spawnSync("npm", ["run", "build"], { stdio: "inherit" });
		if (build.status !== 0) {
			console.error(`[eval-job] extension build failed (status ${build.status}) — refusing to produce an untrusted measurement`);
			process.exit(2);
		}
	}

	// Same workspace preparation as eval/cli.ts: prepare() owns a disposable
	// root; otherwise a fresh fixture workspace.
	const root = args.root ?? sc.prepare?.() ?? fixtureWorkspace(sc.fixture);
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	// --results must be absolute: the extension host's cwd is neither the repo
	// nor the workspace, so a relative path strands eval-done.json in the void
	// (the 2026-12-15 nano cell completed honestly and exported nothing).
	const resultsDir = args.results ? path.resolve(args.results) : path.join(RESULTS_DIR, "ide-job", stamp, sc.id);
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
					...(args.executionMode ? { executionMode: args.executionMode } : {}),
					...(args.autonomy ? { autonomy: args.autonomy } : {}),
					...(args.behavior ? { behaviorProfile: args.behavior } : {}),
				}
			: undefined;

	// The Kronyx account key the rule-set sync uses (.env.eval KRONYX_RULES_TOKEN). It travels in the workspace job
	// file the extension reads, like the provider key, and is kept out of the results copy (job.json).
	const ruleToken = readEnvFileValue("KRONYX_RULES_TOKEN");
	const job = {
		task: sc.task,
		...(modelId && !provider ? { modelId } : {}),
		...(!provider && args.profile ? { profile: args.profile } : {}),
		...(provider ? { provider } : {}),
		...(args.mode ?? sc.mode ? { mode: args.mode ?? sc.mode } : {}),
		...(args.engine ? { engine: args.engine } : {}),
		...(args.maxTurns ?? sc.maxTurns ? { maxTurns: args.maxTurns ?? sc.maxTurns } : {}),
		languageServerWaitMs: args.lsWait,
		...(args.probe ? { probePath: args.probe } : {}),
		...(args.stallMs ? { stallMs: args.stallMs } : {}),
		...(args.tokenCeiling ? { inputTokenCeiling: args.tokenCeiling } : {}),
		...(args.noCompaction ? { compaction: false } : {}),
		...(args.contextScope ? { contextScope: args.contextScope } : {}),
		...(args.replyFiles !== undefined ? { replyFiles: args.replyFiles } : {}),
		...(args.arm ? { arm: args.arm } : {}),
		...(args.testResults ? { testResults: args.testResults } : {}),
		wireCapture: true,
		scenarioId: sc.id,
		build: driverBuildProvenance(),
		resultsDir,
		closeWhenDone: args.close === true,
		...(ruleToken ? { ruleToken } : {}),
	};
	writeFileSync(path.join(root, ".kronyx", "eval-job.json"), JSON.stringify(job, null, 2));
	disableJavaAutobuild(root);
	const { ruleToken: _ruleToken, ...artifactJob } = job;
	void _ruleToken;
	const secrets = [env.KRONYX_EVAL_API_KEY, ruleToken].filter((v): v is string => !!v);
	writeFileSync(path.join(resultsDir, "job.json"), JSON.stringify(redactArtifact({ ...artifactJob, root }, secrets), null, 2));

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
	// Every eval workspace is a fresh tmpdir, so without this flag each window
	// opens in Restricted Mode with a trust dialog — and Kronyx (which declares no
	// untrusted-workspace capability, correctly for an agent that writes files)
	// never activates, the job file is never claimed, and the cell burns its whole
	// timeout producing zero events. The eval instance is dedicated to throwaway
	// fixture workspaces, so instance-wide trustless mode is correct here. NOTE:
	// the flag applies at instance start — windows delegating to an already-running
	// eval instance inherit whatever that instance was launched with.
	let userData = "";
	const udiIdx = extraArgs.findIndex((a) => a === "--user-data-dir" || a.startsWith("--user-data-dir="));
	if (udiIdx >= 0) {
		const rawUdi = extraArgs[udiIdx].includes("=") ? extraArgs[udiIdx].split("=").slice(1).join("=") : extraArgs[udiIdx + 1];
		const udi = (rawUdi ?? "").replace(/^~(?=\/|$)/, process.env.HOME ?? "~");
		if (udi) {
			const ps = spawnSync("pgrep", ["-fl", udi], { encoding: "utf8" });
			const victims = (ps.stdout ?? "")
				.split("\n")
				.filter((line) => line.trim() && !line.includes("pgrep") && !line.includes("--type="))
				.map((line) => Number(line.trim().split(/\s+/)[0]))
				.filter((pid) => pid && pid !== process.pid);
			for (const pid of victims) {
				console.log(`[eval-job] killing stale eval instance pid ${pid} (windows on a long-lived instance silently fail to initialize — measured twice 2026-12-16)`);
				try { process.kill(pid); } catch { /* already gone */ }
			}
			if (victims.length) await sleep(2000);
			userData = udi;
			// What earlier runs left behind, a window that stayed open among them.
			await dropEditorCaches(udi);
		}
	}
	console.log(`[eval-job] launching: ${cli} --new-window --disable-workspace-trust ${extraArgs.join(" ")} ${root}`);
	const launchedAt = Date.now();
	const child = spawn(cli, ["--new-window", "--disable-workspace-trust", ...extraArgs, root], { detached: true, stdio: "ignore" });
	child.unref();

	const donePath = path.join(resultsDir, "eval-done.json");
	const deadline = Date.now() + args.timeout;
	// Claim watchdog: a healthy window claims the job (the file vanishes) within
	// a minute or two of launch. If it never does, the window wedged before
	// activation — a stale delegated instance ate the open request (measured
	// 2026-12-16: cells burning their whole 45min timeout with zero events).
	// Fail fast instead; the matrix's sequential design makes a retry cheap.
	const claimDeadline = Date.now() + 6 * 60_000;
	const jobFile = path.join(root, ".kronyx", "eval-job.json");
	const idle = stallWatch(root, (args.stallMs ?? 600_000) + OUTSIDE_GRACE_MS);
	process.stdout.write("[eval-job] waiting for eval-done.json");
	while (Date.now() < deadline) {
		const idleMs = existsSync(donePath) ? undefined : idle(Date.now());
		if (idleMs !== undefined) {
			console.log("");
			console.error(`[eval-job] no session-log activity for ${Math.round(idleMs / 60_000)}min and the window did not report it: exporting its log and closing it`);
			// Only the evals' own editor profile: with no profile given this could be the user's editor.
			if (userData) await closeEvalWindow(userData);
			exportStalled({ root, resultsDir, idleMs, scenarioId: sc.id, secrets: [env.KRONYX_EVAL_API_KEY, env.KRONYX_RULES_TOKEN].filter((v): v is string => !!v) });
		}
		if (Date.now() >= claimDeadline && existsSync(jobFile)) {
			console.log("");
			console.error("[eval-job] job file never claimed within 6min — the editor window wedged before activation (check for a stale devhost instance). Failing fast.");
			process.exit(2);
		}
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
			const secretFindings = scanResultArtifacts(resultsDir, env.KRONYX_EVAL_API_KEY ? [env.KRONYX_EVAL_API_KEY] : []);
			if (secretFindings.length) {
				harnessFail = true;
				for (const finding of secretFindings.slice(0, 20)) console.error(`[eval-job] FAIL: artifact secret redaction — ${finding}`);
				if (secretFindings.length > 20) console.error(`[eval-job] FAIL: artifact secret redaction — ${secretFindings.length - 20} more finding(s)`);
			}
			// The window closes itself after the job; its language server takes a few seconds more to let go.
			if (userData) await dropEditorCaches(userData, { only: root, waitMs: 45_000 });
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

/** The Java language server's autobuild writes into target/ while the harness's own builds run there: r14's baseline
 *  `mvn -q test` failed in 3s with ExcelReader "not found", which passed in r11-r13, and r8's false pass came from an
 *  IDE stub class. Eval workspaces turn autobuild off; the server still parses and reports diagnostics on open files. */
function disableJavaAutobuild(root: string): void {
	const file = path.join(root, ".vscode", "settings.json");
	let settings: Record<string, unknown> = {};
	try {
		settings = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	} catch {
		/* none, or not plain JSON: start fresh */
	}
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify({ ...settings, "java.autobuild.enabled": false }, null, 2));
}
