/**
 * Git-commit-backed checkpoint provider (vscode-free, PLAN-024 6.1). Snapshot
 * stages and commits every change; restore hard-resets to a prior commit.
 * Deliberately simple over something like `git stash` — a real commit needs
 * no special handling for untracked files and is trivial to reason about.
 *
 * Commits land on whatever branch is checked out. That is fine for eval/cloud
 * throwaway copies, but it writes real commits into a real user's history —
 * so this provider is opt-in (wired by a profile/host that has measured it),
 * never part of the kernel or default steering.
 *
 * Unavailable conditions (not a git repo, nothing to commit, command failure)
 * degrade to undefined/false rather than throwing: callers treat checkpointing
 * as best-effort, never a reason to fail the run.
 */

import type { CheckpointProvider } from "../core/policies/checkpoint";

export type ShellExec = (command: string) => Promise<{ ok: boolean; output: string }>;

/** Single-quote shell escaping — safe for arbitrary label text, including
 *  embedded quotes, backticks and `$`. */
const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export function createGitCheckpointProvider(shellExec: ShellExec): CheckpointProvider {
	return {
		async snapshot(label) {
			// Eval fixture workspaces are plain temp dirs, not repos — initialize
			// lazily so the first snapshot becomes the baseline commit. In a real
			// repo this is a no-op probe.
			const inside = await shellExec("git rev-parse --is-inside-work-tree");
			if (!inside.ok) {
				const init = await shellExec("git init -q");
				if (!init.ok) return undefined;
			}
			const add = await shellExec("git add -A");
			if (!add.ok) return undefined;
			const message = shellQuote(`kronyx-checkpoint: ${label}`.slice(0, 200));
			// -c identity flags: eval/CI environments may have no git identity
			// configured, and a checkpoint commit must never depend on the host's.
			const commit = await shellExec(`git -c user.name=kronyx-checkpoint -c user.email=checkpoint@kronyx.local commit --no-verify -m ${message}`);
			// A clean add with nothing to commit is not a failure — the last
			// checkpoint (or the run's starting state) already covers this state.
			if (!commit.ok) return undefined;
			const rev = await shellExec("git rev-parse HEAD");
			return rev.ok ? rev.output.trim().split(/\r?\n/)[0]?.trim() || undefined : undefined;
		},
		async restore(id) {
			const reset = await shellExec(`git reset --hard ${shellQuote(id)}`);
			return reset.ok;
		},
	};
}
