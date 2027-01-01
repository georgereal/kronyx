/**
 * Workspace observation seam (vscode-free). The harness checks files at call
 * boundaries instead of predicting writes from command text: whatever changed a
 * file (a tool, a script, a formatter, the user in the editor), the observation
 * is the fact. Results become durable `workspace.changed` events, so replay and
 * resume stay pure over the log.
 */

export interface FileObservation {
	/** Workspace-relative path, as asked. */
	path: string;
	exists: boolean;
	/** Content hash; absent when the file does not exist. */
	hash?: string;
	/** The file's text when it exists, is text, and fits `maxContentChars`. */
	content?: string;
	/** The text came from an editor buffer with unsaved changes, not from disk. */
	unsaved?: boolean;
}

export interface WorkspaceObserver {
	/** Stat and hash the given workspace-relative paths. Must never throw for a missing file. */
	observe(paths: readonly string[], maxContentChars: number): Promise<FileObservation[]>;
	/** Optional discovery: workspace-relative paths the VCS reports modified, added, deleted or
	 *  untracked. Lets the harness see files a command created that it never named. */
	dirty?(): Promise<string[]>;
	/** Whether a path of the last `dirty()` is new to the project, or was there and changed; undefined when not known. */
	isNew?(path: string): boolean | undefined;
}
