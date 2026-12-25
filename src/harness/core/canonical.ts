/**
 * Canonical JSON (vscode-free): stable serialization with sorted object keys,
 * so equal arguments produce equal fingerprints regardless of key order.
 */

import { createHash } from "node:crypto";
import { shellWritePaths } from "../tools/shellPlan";

export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
	const entries = Object.keys(value as Record<string, unknown>)
		.sort()
		.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
	return `{${entries.join(",")}}`;
}

/** Fingerprint of one tool call: name plus canonical arguments. */
/**
 * Shell-command canonical form for loop detection: flags sorted within each
 * pipeline segment, whitespace collapsed. `grep -r foo` and `grep foo -r` are
 * the same attempt — exact-fingerprint repeat detection is blind to that drift,
 * and flag-shuffling is the first variation a looping model reaches for.
 * Positional arguments keep order (they are semantics); flags don't carry it.
 */
export const canonicalCommand = (command: string): string =>
	command
		.split(/(\|\||&&|;|\|)/)
		.map((seg) => {
			if (/^(\|\||&&|;|\|)$/.test(seg)) return seg;
			const tokens = seg.trim().split(/\s+/).filter(Boolean);
			if (tokens.length <= 2) return tokens.join(" ");
			const [head, ...rest] = tokens;
			const flags = rest.filter((t) => t.startsWith("-")).sort();
			const positional = rest.filter((t) => !t.startsWith("-"));
			return [head, ...positional, ...flags].join(" ");
		})
		.join(" ");

export const callFingerprint = (name: string, input: unknown): string => {
	if ((name === "run_command" || name === "start_process") && input && typeof input === "object" && typeof (input as { command?: unknown }).command === "string") {
		return `${name}:${canonicalCommand((input as { command: string }).command)}`;
	}
	return `${name}:${canonicalJson(input)}`;
};

export const hashText = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

/**
 * Conservative extraction of workspace write targets from a shell command, for
 * the harness's write tracking (stale-read supersede, change map, loop-control
 * write-reset). Only unambiguous single-purpose shapes yield targets; anything
 * ambiguous — substitutions, variables, globs, absolute paths — yields nothing.
 * False negatives cost the status quo; false positives would collapse reads
 * that should survive, so the bias is heavily toward missing.
 */
const WRITE_EXCLUDE = /^(\.\.\/|\.git\/|\.kronyx\/|node_modules\/)/;

const cleanTarget = (raw: string | undefined): string | undefined => {
	if (!raw) return undefined;
	const t = raw.replace(/^['"]|['"]$/g, "");
	if (!t || t.startsWith("/") || t.startsWith("-") || t.startsWith("$") || t.includes("*") || t.includes("$(") || t.includes("`")) return undefined;
	if (WRITE_EXCLUDE.test(t)) return undefined;
	if (!/[.\w]/.test(t)) return undefined;
	return t;
};

/**
 * Workspace-relative paths a shell command writes: the single write detector is
 * `shellWritePaths` in tools/shellPlan.ts (redirects, tee, python open(…,'w'), perl/sed -i,
 * cp/mv destinations). This keeps only the unambiguous ones: absolute, dynamic (variables,
 * globs, substitutions) and private-to-harness paths are dropped. False negatives cost the status
 * quo; false positives would collapse reads that should survive.
 */
export function shellWriteTargets(command: string): string[] {
	const out = new Set<string>();
	for (const p of shellWritePaths(command)) {
		const t = cleanTarget(p);
		if (t) out.add(t);
	}
	return [...out];
}

/** True when a shell command performs a file write whose target the static
 *  parser cannot name: a scripted open(VAR, 'w') / write_text / writeFileSync.
 *  Such a write may touch any file, so every pinned copy must be treated as
 *  possibly stale. (measured 2026-12-19, r27: `open(p,'w')` with p a variable
 *  left the pre-edit ThreadEstimator.java pinned as "current" and the model
 *  rewrote a file that was already correct.) */
export function shellWriteUnknown(command: string): boolean {
	const scriptedOpen = /\bopen\(\s*[^'"()\s][^()]*,\s*['"](?:w|a|x|w\+|a\+|r\+)b?['"]/.test(command);
	const pathlibWrite = /\.write_(?:text|bytes)\(/.test(command);
	const nodeWrite = /\bwriteFile(?:Sync)?\(|\bfs\.(?:write|append)\w*\(/.test(command);
	return scriptedOpen || pathlibWrite || nodeWrite;
}

/** Workspace-relative path normalization shared by every per-file rule state
 *  map and the working-files projection: backslashes → "/", strip a leading
 *  "./", and when the workspace root is known, absolute-inside-workspace →
 *  relative. Run A refused a legal write because the same file arrived once
 *  as an absolute /var/folders/… path and once relative — the maps disagreed. */
export const normWorkspacePath = (p: string, workspaceRoot?: string): string => {
	const s = p.replace(/\\/g, "/").replace(/^\.\//, "");
	if (workspaceRoot) {
		const root = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
		// macOS /var is a symlink to /private/var: javac prints /private/var/folders/…
		// while the workspace root is /var/folders/…, and a plain prefix strip never
		// matches (run 7a84ceaf — probe paths stayed absolute, dedupe keys disagreed).
		const roots = [root];
		if (root.startsWith("/private/")) roots.push(root.slice("/private".length));
		else roots.push(`/private${root}`);
		for (const r of roots) {
			if (s === r) return "";
			if (s.startsWith(`${r}/`)) return s.slice(r.length + 1);
		}
	}
	return s;
};

/** Normalize the path fields a tool call can carry (`path`, `files[].path`)
 *  to workspace-relative before the loop stores, steers, or executes it. */
export const normalizeCallInputPaths = (input: unknown, workspaceRoot?: string): unknown => {
	if (!workspaceRoot || !input || typeof input !== "object" || Array.isArray(input)) return input;
	const o = { ...(input as Record<string, unknown>) };
	if (typeof o.path === "string") o.path = normWorkspacePath(o.path, workspaceRoot);
	if (Array.isArray(o.files))
		o.files = o.files.map((f) =>
			f && typeof f === "object" && typeof (f as { path?: unknown }).path === "string"
				? { ...(f as Record<string, unknown>), path: normWorkspacePath((f as { path: string }).path, workspaceRoot) }
				: f,
		);
	return o;
};
