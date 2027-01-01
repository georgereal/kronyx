/**
 * WorkspaceObserver implementations (vscode-free).
 *
 * - createFsWorkspaceObserver: local disk (IDE, evals). Content is cached by
 *   mtime+size so an unchanged file is never re-read or re-hashed.
 * - createShellWorkspaceObserver: any host that can run a command where the
 *   files live (the cloud sandbox). One batched python3 call per observation.
 */

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { FileObservation, WorkspaceObserver } from "../core/policies/workspace";

/** Files larger than this are hashed by size+mtime instead of content: no pin could hold them anyway. */
const MAX_HASH_BYTES = 2_000_000;

const hashBytes = (buf: Buffer | string): string => createHash("sha1").update(buf).digest("hex").slice(0, 16);

/** Workspace-relative paths only; anything escaping the root is reported absent, never read. */
function resolveInside(root: string, rel: string): string | undefined {
	const abs = path.resolve(root, rel);
	const r = path.relative(root, abs);
	if (!r || r.startsWith("..") || path.isAbsolute(r)) return undefined;
	return abs;
}

/** Porcelain v1 -z: "XY path\0" entries; renames carry a second path (the source) right after. */
export function parsePorcelainZ(out: string): string[] {
	const parts = out.split("\0").filter(Boolean);
	const paths: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i]!;
		if (entry.length < 4) continue;
		const xy = entry.slice(0, 2);
		paths.push(entry.slice(3));
		if (xy.includes("R") || xy.includes("C")) i++; // skip the rename source
	}
	return paths;
}

/** The paths git has never had (`??`, or added in this work). */
const newIn = (out: string): string[] => out.split("\0").flatMap((e) => (/^(\?\?|A.) /.test(e) ? [e.slice(3)] : []));

export function createFsWorkspaceObserver(root: string): WorkspaceObserver {
	let listed: Set<string> | undefined;
	let fresh = new Set<string>();
	const cache = new Map<string, { mtimeMs: number; size: number; hash: string; text?: string }>();
	return {
		async observe(paths, maxContentChars) {
			const out: FileObservation[] = [];
			for (const p of paths) {
				const abs = resolveInside(root, p);
				if (!abs) {
					out.push({ path: p, exists: false });
					continue;
				}
				try {
					const st = await fs.stat(abs);
					if (!st.isFile()) {
						out.push({ path: p, exists: false });
						continue;
					}
					let entry = cache.get(abs);
					if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
						if (st.size > MAX_HASH_BYTES) entry = { mtimeMs: st.mtimeMs, size: st.size, hash: hashBytes(`${st.size}:${st.mtimeMs}`) };
						else {
							const buf = await fs.readFile(abs);
							const text = buf.includes(0) ? undefined : buf.toString("utf8");
							entry = { mtimeMs: st.mtimeMs, size: st.size, hash: hashBytes(buf), ...(text === undefined ? {} : { text }) };
						}
						cache.set(abs, entry);
					}
					out.push({ path: p, exists: true, hash: entry.hash, ...(entry.text !== undefined && entry.text.length <= maxContentChars ? { content: entry.text } : {}) });
				} catch {
					cache.delete(abs);
					out.push({ path: p, exists: false });
				}
			}
			return out;
		},
		dirty: () =>
			new Promise<string[]>((resolve) => {
				execFile("git", ["status", "--porcelain=v1", "-z", "-uall"], { cwd: root, timeout: 5_000, maxBuffer: 4_000_000 }, (err, stdout) => {
					const paths = err ? [] : parsePorcelainZ(stdout);
					listed = err ? undefined : new Set(paths);
					fresh = new Set(err ? [] : newIn(stdout));
					resolve(paths);
				});
			}),
		isNew: (p) => (listed?.has(p) ? fresh.has(p) : undefined),
	};
}

/** Runs where the files live. `run` executes a shell command in the workspace root. */
export type ShellRunner = (command: string) => Promise<{ stdout: string; exitCode: number }>;

const OBSERVE_SCRIPT = `
import sys, json, base64, hashlib, os
req = json.loads(base64.b64decode(sys.argv[1]).decode())
root = os.path.realpath(".")
out = []
for p in req["paths"]:
    a = os.path.realpath(os.path.join(root, p))
    if not a.startswith(root + os.sep) or not os.path.isfile(a):
        out.append({"path": p, "exists": False}); continue
    try:
        st = os.stat(a)
        if st.st_size > ${MAX_HASH_BYTES}:
            out.append({"path": p, "exists": True, "hash": hashlib.sha1(("%d:%d" % (st.st_size, st.st_mtime_ns)).encode()).hexdigest()[:16]}); continue
        b = open(a, "rb").read()
        o = {"path": p, "exists": True, "hash": hashlib.sha1(b).hexdigest()[:16]}
        if b"\\0" not in b:
            t = b.decode("utf-8", "replace")
            if len(t) <= req["max"]: o["content"] = t
        out.append(o)
    except OSError:
        out.append({"path": p, "exists": False})
print(json.dumps(out))
`;

export function createShellWorkspaceObserver(run: ShellRunner): WorkspaceObserver {
	return {
		async observe(paths, maxContentChars) {
			if (!paths.length) return [];
			const arg = Buffer.from(JSON.stringify({ paths, max: maxContentChars })).toString("base64");
			const script = Buffer.from(OBSERVE_SCRIPT).toString("base64");
			const r = await run(`python3 -I -c "import base64;exec(base64.b64decode('${script}'))" ${arg}`).catch(() => undefined);
			// An observation that failed says nothing: return none, so no file is reported changed or deleted.
			if (!r || r.exitCode !== 0) return [];
			try {
				return JSON.parse(r.stdout.trim().split("\n").pop() ?? "[]") as FileObservation[];
			} catch {
				return [];
			}
		},
		async dirty() {
			const r = await run("git status --porcelain=v1 -uall | cut -c4-").catch(() => undefined);
			if (!r || r.exitCode !== 0) return [];
			return r.stdout.split("\n").map((l) => l.trim().replace(/^.* -> /, "").replace(/^"|"$/g, "")).filter(Boolean);
		},
	};
}

/** Hash of text as the disk observers hash its UTF-8 bytes: a buffer saved unchanged hashes the same,
 *  so saving it never reports a second change. */
export const contentHash = (text: string): string => hashBytes(Buffer.from(text, "utf8"));

/** What an editor knows that the disk does not. */
export interface EditorSignals {
	/** Text of an open buffer with unsaved changes for this workspace-relative path; undefined otherwise. */
	unsavedText(path: string): string | undefined;
	/** Workspace-relative paths the editor's file watcher reported created, changed or deleted since the
	 *  last drain. Discovery only: never trusted to say a file did NOT change (events can arrive late). */
	drainChanged?(): string[];
}

/** Layers editor facts over a disk observer: unsaved buffers are the current text of their files, and
 *  watcher-reported paths join VCS discovery (the only discovery in workspaces without git). */
export function withEditorSignals(base: WorkspaceObserver, editor: EditorSignals): WorkspaceObserver {
	return {
		async observe(paths, maxContentChars) {
			const fromDisk: string[] = [];
			const buffered = new Map<string, FileObservation>();
			for (const p of paths) {
				const text = editor.unsavedText(p);
				if (text === undefined) fromDisk.push(p);
				else buffered.set(p, { path: p, exists: true, hash: contentHash(text), unsaved: true, ...(text.length <= maxContentChars ? { content: text } : {}) });
			}
			const disk = fromDisk.length ? await base.observe(fromDisk, maxContentChars) : [];
			const byPath = new Map(disk.map((o) => [o.path, o]));
			return paths.flatMap((p) => buffered.get(p) ?? byPath.get(p) ?? []);
		},
		async dirty() {
			const vcs = (await base.dirty?.().catch(() => [] as string[])) ?? [];
			return [...new Set([...vcs, ...(editor.drainChanged?.() ?? [])])];
		},
		...(base.isNew ? { isNew: (p: string) => base.isNew!(p) } : {}),
	};
}
