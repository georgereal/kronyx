/**
 * Command verifier (vscode-free). A task's acceptance is a shell command; it
 * passes when the command exits 0. Execution is injected, so the harness never
 * imports VS Code or the process layer. Reviewer acceptance is not enabled.
 */

import { limitOutput } from "../../context/ingest/commandOutput";
import { testSummary, type TestRun } from "../../languages/testSummary";
import type { Task, VerifierPort } from "../core/contracts";
import { isVerificationCommand } from "../tools/verification";

export interface ExecResult {
	exitCode?: number;
	ok: boolean;
	output: string;
	/** The part of `output` that came on stderr, from a host that keeps the two apart. */
	stderr?: string;
	/** The tests as the runner's own report tells them (`testResults`: "reports"). */
	tests?: TestRun;
}

export type ExecPort = (command: string) => Promise<ExecResult>;

export class CommandVerifier implements VerifierPort {
	/** `root`: where the commands run, for a test runner that writes its messages to report files. */
	constructor(private readonly exec: ExecPort, private readonly root?: string) {}

	async check(task: Task): Promise<{ ok: boolean; detail: string; exitCode?: number; stderr?: string }> {
		if (task.acceptance.kind !== "command") {
			return { ok: false, detail: "reviewer acceptance is not enabled; use a command check" };
		}
		const { command } = task.acceptance;
		try {
			const since = Date.now();
			const result = await this.exec(command);
			const output = isVerificationCommand(command) ? testSummary(result.output, this.root ? { root: this.root, since, run: result.tests } : undefined) : result.output;
			return { ok: result.ok, ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }), ...(result.stderr === undefined ? {} : { stderr: limitOutput(result.stderr) }), detail: `${result.ok ? "passed" : "failed"}: ${command}\n${limitOutput(output)}`.trim() };
		} catch (err) {
			return { ok: false, detail: `could not run ${command}: ${err instanceof Error ? err.message : String(err)}` };
		}
	}
}
