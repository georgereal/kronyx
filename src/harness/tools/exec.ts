/** Shell execution for the command verifier (vscode-free). Exit 0 is a pass; a pipeline passes only if every stage does. */

import { exec } from "node:child_process";
import type { ExecPort, ExecResult } from "../defaults/verifier";
import { retryFetch } from "./fetchRetry";
import { commandEnv } from "../../languages";
import { reportFor, type TestResults } from "../../languages/testSummary";
import { isVerificationCommand } from "./verification";
import { endTree, watchCommand, withoutAsking } from "./stuck";

const shell = process.platform === "win32" ? undefined : "/bin/bash";

export const shellExec =
	(cwd: string, timeoutMs = 120_000, testResults: TestResults = "text"): ExecPort =>
	(command) => retryFetch(() => (testResults === "reports" && isVerificationCommand(command) ? withReport(cwd, timeoutMs, command) : execOnce(cwd, timeoutMs, command)), (r) => (r.ok ? "" : r.output));

async function withReport(cwd: string, timeoutMs: number, command: string): Promise<ExecResult> {
	const report = await reportFor(command, cwd);
	const r = await execOnce(cwd, timeoutMs, report?.command ?? command, report?.env);
	if (!report) return r;
	const { output, run } = report.read(r.output);
	return { ...r, output, ...(run ? { tests: run } : {}) };
}

const execOnce = (cwd: string, timeoutMs: number, command: string, more?: Record<string, string>): Promise<ExecResult> =>
	new Promise((resolve) => {
		const script = shell ? `set -o pipefail; ${command}` : command;
		let seen = "";
		const child = exec(script, { cwd, maxBuffer: 4 * 1024 * 1024, shell, env: { ...commandEnv(cwd), PYTHONFAULTHANDLER: "1", ...more } }, async (error, stdout, stderr) => {
			await stop();
			const exitCode = late ? undefined : !error ? 0 : !error.killed && !error.signal && typeof error.code === "number" && error.code > 0 ? error.code : undefined;
			const output = `${stdout}${stderr}`.trim();
			resolve({ ok: !error && !late, exitCode, output: late ? `${late}\n${withoutAsking(output)}`.trim() : output, stderr: stderr.trim() });
		});
		let late = "";
		const keep = (d: unknown) => { seen += String(d); };
		child.stdout?.on("data", keep);
		child.stderr?.on("data", keep);
		// The shell alone is not enough: what it started would go on, and hold this open for as long as it runs.
		const stop = watchCommand({ pid: child.pid, root: cwd, limitMs: timeoutMs, early: true, output: () => seen, end: (why) => { late = why; if (child.pid) void endTree(child.pid); } });
	});
