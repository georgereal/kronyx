/**
 * Job-file-triggered eval runs inside the real editor (PLAN-024 Phase 4).
 *
 * A driver script prepares a throwaway workspace, drops `.kronyx/eval-job.json`
 * into it, and launches the user's normal editor on that folder. On activation
 * (and on workspace-folder changes) the extension claims the job — atomically
 * renaming the file so a reload can't re-run it — waits for language-server
 * readiness, then drives the literal SessionController.runOnHarness path with
 * auto-approved writes. Results land outside the workspace: a session.jsonl
 * copy, a report.json built by the same buildHarnessReport the dashboard uses,
 * and an eval-done.json sentinel the driver polls for.
 *
 * This is deliberately not @vscode/test-electron: the job runs in the user's
 * real installed extension inside a normally launched window, so language
 * extensions (Java/redhat.java etc.) are already installed, configured and
 * warm — the exact conditions production runs experience.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { AgentMode } from "../agent/types";
import type { EngineKind } from "../agent/engine";
import { FileEventLog } from "../harness/core/eventLog";
import { buildHarnessReport } from "../harness/report/report";
import { redactArtifact } from "../tools/redact";
import { shouldStall } from "./evalStall";
import type { SessionController } from "./sessionController";
import type { AutonomyTier } from "../harness/control/types";

export interface EvalJob {
	/** The task prompt, verbatim — same text a user would type. */
	task: string;
	/** The Kronyx account key for the rule-set sync (.env.eval KRONYX_RULES_TOKEN). Never written to the results copy. */
	ruleToken?: string;
	/** Optional model pick; absent → the window's current selection. */
	modelId?: string;
	profile?: string;
	/** Eval credentials (.env.eval) — bypasses SecretStorage resolution so a
	 *  job can run in any editor profile. Never logged. */
	provider?: { providerId?: string; baseUrl: string; apiKey: string; modelId: string; profile?: string; contextWindow?: number; executionMode?: "scaffolded" | "continuous" | "full-continuous"; autonomy?: AutonomyTier };
	mode?: AgentMode;
	engine?: EngineKind;
	/** Turn budget override — same role as Scenario.maxTurns in eval/cli.ts. */
	maxTurns?: number;
	/** Wait for a language server to index before starting (ms). 0 disables. */
	languageServerWaitMs?: number;
	/** Workspace-relative file to probe for symbol readiness; default: first source file found. */
	probePath?: string;
	/** Absolute dir for eval-done.json / session.jsonl / report.json. Default: <root>/.kronyx/eval-results. */
	resultsDir?: string;
	/** Stall watchdog: abort the run when the session log has not grown for this
	 *  long (ms). Default 600000 — a quiet-but-alive run still appends events. */
	stallMs?: number;
	/** Per-run input-token ceiling override — replaces the resolved behavior's
	 *  inputTokenCeiling for this job's run (matrix sweeps over ceilings without
	 *  editing profiles). */
	inputTokenCeiling?: number;
	/** False runs the job with model-generated recaps disabled
	 *  (behavior.recapEnabled = false) — whole-run no-compaction evals. */
	compaction?: boolean;
	/** Capture exact provider request/response bodies in session.jsonl for wire inspection. */
	wireCapture?: boolean;
	/** Context-scope override for this job's run ("task"); the published rule set is untouched. */
	contextScope?: "task";
	/** Files asked for in one reply (--reply-files=N). */
	replyFiles?: number;
	/** A/B experiment arm (see harness/core/arms.ts). */
	arm?: "minimal";
	/** Where test results are read from: "text" (default) or "reports" (the runner's own report). */
	testResults?: "text" | "reports";
	/** Free-form label echoed into eval-done.json (scenario id, matrix cell, …). */
	scenarioId?: string;
	/** Close the window when the run finishes. Default true — the window exists only for the job. */
	closeWhenDone?: boolean;
}

const JOB_REL = path.join(".kronyx", "eval-job.json");
const CLAIM_SUFFIX = ".consumed.json";
const POLL_MS = 2000;
const WATCHDOG_MS = 30_000;
const DEFAULT_STALL_MS = 600_000;

let running = false;

/** First workspace folder carrying an unclaimed job file, if any. */
async function findJobRoot(): Promise<string | undefined> {
	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		try {
			await fs.access(path.join(folder.uri.fsPath, JOB_REL));
			return folder.uri.fsPath;
		} catch {
			/* no job here */
		}
	}
	return undefined;
}

/** Read + claim the job by renaming it aside — a second activation pass sees nothing. */
async function claimJob(root: string): Promise<EvalJob | undefined> {
	const jobPath = path.join(root, JOB_REL);
	const claimed = path.join(root, ".kronyx", `eval-job${CLAIM_SUFFIX}`);
	try {
		await fs.rename(jobPath, claimed);
	} catch {
		return undefined; // already claimed or vanished
	}
	try {
		const job = JSON.parse(await fs.readFile(claimed, "utf8")) as EvalJob;
		// The job file can carry eval credentials — remove it once parsed so the
		// key doesn't linger in the (throwaway but inspectable) workspace.
		await fs.rm(claimed, { force: true }).catch(() => undefined);
		if (typeof job.task !== "string" || !job.task.trim()) {
			await fs.writeFile(path.join(root, ".kronyx", "eval-job.error.txt"), "eval-job.json: missing non-empty 'task'\n");
			return undefined;
		}
		return job;
	} catch (err) {
		await fs.writeFile(path.join(root, ".kronyx", "eval-job.error.txt"), `eval-job.json: ${err instanceof Error ? err.message : String(err)}\n`);
		return undefined;
	}
}

/**
 * Language-server readiness probe: polls documentSymbol on a workspace source
 * file until the language extension returns symbols or the budget expires.
 * Returns true when there was nothing to probe (non-code workspace) or symbols
 * arrived; false on timeout — the caller records the outcome but still runs,
 * since "no language intelligence" is itself a valid A/B data point.
 */
async function languageServerReady(root: string, job: EvalJob): Promise<boolean> {
	const waitMs = job.languageServerWaitMs ?? 0;
	if (!waitMs) return true;
	let uri: vscode.Uri | undefined;
	if (job.probePath) {
		uri = vscode.Uri.file(path.join(root, job.probePath));
		try {
			await fs.access(uri.fsPath);
		} catch {
			return true;
		}
	} else {
		const found = await vscode.workspace.findFiles("**/*.{java,kt,scala,ts,tsx,js,jsx,py,go,rs,cs,cpp,c,h}", "**/node_modules/**", 1);
		uri = found[0];
		if (!uri) return true;
	}
	const deadline = Date.now() + waitMs;
	while (Date.now() < deadline) {
		try {
			const syms = await vscode.commands.executeCommand<vscode.DocumentSymbol[] | undefined>("vscode.executeDocumentSymbolProvider", uri);
			if (syms && syms.length > 0) return true;
		} catch {
			/* provider not ready */
		}
		await new Promise((r) => setTimeout(r, POLL_MS));
	}
	return false;
}

async function writeDone(resultsDir: string, payload: Record<string, unknown>): Promise<void> {
	await fs.mkdir(resultsDir, { recursive: true });
	await fs.writeFile(path.join(resultsDir, "eval-done.json"), `${JSON.stringify(payload, null, 2)}\n`);
}

/**
 * Entry point called from extension activation (and on workspace-folder
 * changes). No-ops unless a job file is present; serializes concurrent calls.
 */
export async function maybeRunEvalJob(openSession: () => Promise<SessionController>, output: vscode.OutputChannel): Promise<void> {
	if (running) return;
	const root = await findJobRoot();
	if (!root) return;
	const job = await claimJob(root);
	if (!job) return;
	running = true;
	try {
		const resultsDir = job.resultsDir ?? path.join(root, ".kronyx", "eval-results");
		const lsReady = await languageServerReady(root, job);
		output.appendLine(`[eval-job] claimed job in ${root} (scenario=${job.scenarioId ?? "-"}, lsReady=${lsReady})`);
		const controller = await openSession();
		// Stall watchdog: an unattended window whose session log stops growing is
		// a hung job (a question pause nobody answered, a wedged resume path).
		// Abort the run, report "stalled", still export what the log captured.
		const stallMs = job.stallMs ?? DEFAULT_STALL_MS;
		const harnessDir = path.join(root, ".kronyx", "harness");
		let lastSize = -1;
		let lastGrowthAt = Date.now();
		let stalled: string | undefined;
		const watchdog = setInterval(() => {
			void (async () => {
				try {
					const files = await fs.readdir(harnessDir).catch(() => [] as string[]);
					let size = 0;
					for (const f of files) {
						if (!f.endsWith(".jsonl")) continue;
						size += (await fs.stat(path.join(harnessDir, f)).catch(() => undefined))?.size ?? 0;
					}
					if (size !== lastSize) {
						lastSize = size;
						lastGrowthAt = Date.now();
					} else if (shouldStall(lastGrowthAt, Date.now(), stallMs)) {
						stalled = `no session-log activity for ${Math.round(stallMs / 1000)}s`;
						clearInterval(watchdog);
						output.appendLine(`[eval-job] stalled: ${stalled} — aborting run`);
						controller.stopRun();
					}
				} catch {
					/* watchdog best-effort */
				}
			})();
		}, WATCHDOG_MS);
		const result = await controller.runEvalJob({
			task: job.task,
			mode: job.mode,
			modelId: job.modelId,
			profile: job.profile,
			engine: job.engine,
			maxTurns: job.maxTurns,
			provider: job.provider,
			inputTokenCeiling: job.inputTokenCeiling,
			...(job.compaction === false ? { compaction: false } : {}),
			...(job.wireCapture ? { wireCapture: true } : {}),
			...(job.contextScope ? { contextScope: job.contextScope } : {}),
			...(job.replyFiles !== undefined ? { replyFiles: job.replyFiles } : {}),
			...(job.arm ? { arm: job.arm } : {}),
			...(job.testResults ? { testResults: job.testResults } : {}),
			...(job.ruleToken ? { ruleToken: job.ruleToken } : {}),
		});
		clearInterval(watchdog);
		// Copy the durable session log out of the workspace and build the same
		// report the dashboard renders, scoped to this run.
		let sessionCopy: string | undefined;
		let reportPath: string | undefined;
		const knownSecrets = [job.provider?.apiKey, job.ruleToken].filter((v): v is string => !!v);
		if (result.sessionLog) {
			try {
				const events = await (await FileEventLog.open(result.sessionLog)).read();
				const scoped = events.filter((e) => !result.runId || (e as { runId?: string }).runId === result.runId);
				const safeScoped = redactArtifact(scoped, knownSecrets);
				await fs.mkdir(resultsDir, { recursive: true });
				sessionCopy = path.join(resultsDir, "session.jsonl");
				await fs.writeFile(sessionCopy, safeScoped.map((e) => JSON.stringify(e)).join("\n") + "\n");
				reportPath = path.join(resultsDir, "report.json");
				await fs.writeFile(reportPath, JSON.stringify(redactArtifact(buildHarnessReport(safeScoped, { runId: result.runId || undefined }), knownSecrets), null, 2));
			} catch (err) {
				output.appendLine(`[eval-job] result export failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		await writeDone(resultsDir, redactArtifact({
			ok: !stalled && result.status === "completed",
			status: stalled ? "stalled" : result.status ?? "failed",
			reason: stalled ?? result.reason,
			runId: result.runId,
			scenarioId: job.scenarioId,
			sessionLog: result.sessionLog,
			sessionCopy,
			reportPath,
			languageServerReady: lsReady,
			finishedAt: new Date().toISOString(),
		}, knownSecrets));
		output.appendLine(`[eval-job] done: status=${result.status ?? "failed"} runId=${result.runId}`);
		if (job.closeWhenDone !== false) {
			setTimeout(() => void vscode.commands.executeCommand("workbench.action.closeWindow"), 1500);
		}
	} catch (err) {
		const resultsDir = job.resultsDir ?? path.join(root, ".kronyx", "eval-results");
		await writeDone(resultsDir, {
			ok: false,
			status: "error",
			error: err instanceof Error ? err.message : String(err),
			scenarioId: job.scenarioId,
			finishedAt: new Date().toISOString(),
		}).catch(() => undefined);
		output.appendLine(`[eval-job] failed: ${err instanceof Error ? err.message : String(err)}`);
	} finally {
		running = false;
	}
}
