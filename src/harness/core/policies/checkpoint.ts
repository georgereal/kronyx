/**
 * Checkpoint policy (vscode-free): a seam for bounded loop recovery (PLAN-024
 * 6.1). The kernel and default steering never require this — it is wired in
 * only by hosts/profiles that opt into automatic snapshot-and-rollback, so
 * the capability can be measured before it is trusted by default.
 */

export interface CheckpointProvider {
	/** Snapshot the current workspace state; returns an opaque checkpoint id,
	 *  or undefined when snapshotting failed or is unavailable (not a git repo,
	 *  no shell access, nothing to commit). */
	snapshot(label: string): Promise<string | undefined>;
	/** Restore the workspace to a prior snapshot. Returns true on success. */
	restore(id: string): Promise<boolean>;
}
