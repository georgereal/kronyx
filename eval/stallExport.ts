/** The stall check outside the editor window. The window's own watchdog runs in the process that runs the harness, so a
 *  frozen harness freezes it too (adv-focus-r26: 17 minutes at full CPU until it was stopped by hand). */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { redactArtifact } from "../src/tools/redact";

/** Longer than the window's own watchdog, which aborts and reports by itself when it can. */
export const OUTSIDE_GRACE_MS = 3 * 60_000;

const logsOf = (root: string): string[] => {
	const dir = path.join(root, ".kronyx", "harness");
	return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dir, f)) : [];
};

/** Tells, each time it is asked, for how long the run's log has not grown once that is past the limit. Silent until the
 *  run has a log: the language server may still be starting. */
export function stallWatch(root: string, limitMs: number): (now: number) => number | undefined {
	let size = -1;
	let since = 0;
	return (now) => {
		let total = 0;
		try {
			total = logsOf(root).reduce((n, f) => n + statSync(f).size, 0);
		} catch {
			return undefined;
		}
		if (!total) return undefined;
		if (total !== size) {
			size = total;
			since = now;
			return undefined;
		}
		return now - since >= limitMs ? now - since : undefined;
	};
}

/** Writes what the frozen window cannot: the session log and `eval-done.json`, marked stalled. */
export function exportStalled(o: { root: string; resultsDir: string; idleMs: number; scenarioId: string; secrets: readonly string[] }): void {
	const log = logsOf(o.root).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
	const events = (log ? readFileSync(log, "utf8") : "").split("\n").flatMap((l): Array<{ runId?: string }> => {
		// The last line may be half written.
		try { return l.trim() ? [JSON.parse(l) as { runId?: string }] : []; } catch { return []; }
	});
	const runId = events.at(-1)?.runId;
	const scoped = redactArtifact(events.filter((e) => !runId || e.runId === runId), o.secrets);
	const sessionCopy = path.join(o.resultsDir, "session.jsonl");
	writeFileSync(sessionCopy, `${scoped.map((e) => JSON.stringify(e)).join("\n")}\n`);
	writeFileSync(path.join(o.resultsDir, "eval-done.json"), JSON.stringify({
		ok: false,
		status: "stalled",
		reason: `the editor window stopped responding: no session-log activity for ${Math.round(o.idleMs / 1000)}s; exported by the driver`,
		runId,
		scenarioId: o.scenarioId,
		sessionLog: log,
		sessionCopy,
		finishedAt: new Date().toISOString(),
	}, null, 2));
}

/** Stops the evals' editor: asked first, then forced, since a frozen process does not answer. */
export async function closeEvalWindow(userData: string): Promise<void> {
	const pids = () => (spawnSync("pgrep", ["-f", "--", `--user-data-dir=${userData}`], { encoding: "utf8" }).stdout ?? "").split("\n").map(Number).filter((p) => p && p !== process.pid);
	for (const signal of ["SIGTERM", "SIGKILL"] as const) {
		for (const pid of pids()) {
			try { process.kill(pid, signal); } catch { /* already gone */ }
		}
		for (let i = 0; i < 10 && pids().length; i++) await new Promise((r) => setTimeout(r, 1000));
	}
}
