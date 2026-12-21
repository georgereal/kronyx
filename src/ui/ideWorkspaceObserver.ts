/**
 * IDE workspace observer: disk observation plus what only the editor knows — unsaved buffers, and a
 * file watcher whose events feed discovery (workspaces without git have no other way to see a file a
 * command created without naming it). Correctness never rests on the watcher: tracked files are still
 * checked on disk at every call boundary, because watcher events can arrive late or not at all.
 */

import * as path from "node:path";
import * as vscode from "vscode";
import type { WorkspaceObserver } from "../harness/core/policies/workspace";
import { createFsWorkspaceObserver, withEditorSignals } from "../harness/tools/workspaceObserver";

/** Watcher paths kept between drains; a burst beyond this (a checkout, a build) is noise for discovery. */
const MAX_PENDING = 500;

export function createIdeWorkspaceObserver(root: string): WorkspaceObserver & vscode.Disposable {
	const rel = (abs: string): string | undefined => {
		const r = path.relative(root, abs);
		return !r || r.startsWith("..") || path.isAbsolute(r) ? undefined : r.split(path.sep).join("/");
	};
	const pending = new Set<string>();
	const note = (uri: vscode.Uri) => {
		const r = rel(uri.fsPath);
		if (r && pending.size < MAX_PENDING) pending.add(r);
	};
	const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, "**/*"));
	const subs = [watcher.onDidCreate(note), watcher.onDidChange(note), watcher.onDidDelete(note)];
	const observer = withEditorSignals(createFsWorkspaceObserver(root), {
		unsavedText: (p) => {
			const abs = path.resolve(root, p);
			const doc = vscode.workspace.textDocuments.find((d) => d.isDirty && d.uri.scheme === "file" && d.uri.fsPath === abs);
			return doc?.getText();
		},
		drainChanged: () => {
			const out = [...pending];
			pending.clear();
			return out;
		},
	});
	return {
		observe: (paths, max) => observer.observe(paths, max),
		dirty: () => observer.dirty!(),
		dispose: () => {
			for (const s of subs) s.dispose();
			watcher.dispose();
		},
	};
}
