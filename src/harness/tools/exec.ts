/** Shell execution for the command verifier (vscode-free). Exit 0 is a pass; a pipeline passes only if every stage does. */

import { exec } from "node:child_process";
import type { ExecPort } from "../defaults/verifier";

const shell = process.platform === "win32" ? undefined : "/bin/bash";

export const shellExec =
	(cwd: string, timeoutMs = 120_000): ExecPort =>
	(command) =>
		new Promise((resolve) => {
			const script = shell ? `set -o pipefail; ${command}` : command;
			exec(script, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, shell }, (error, stdout, stderr) => {
				const exitCode = !error ? 0 : !error.killed && !error.signal && typeof error.code === "number" && error.code > 0 ? error.code : undefined;
				resolve({ ok: !error, exitCode, output: `${stdout}${stderr}`.trim(), stderr: stderr.trim() });
			});
		});
