/**
 * Canonical JSON (vscode-free): stable serialization with sorted object keys,
 * so equal arguments produce equal fingerprints regardless of key order.
 */

import { createHash } from "node:crypto";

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

export function shellWriteTargets(command: string): string[] {
	const out = new Set<string>();
	// Scripted edits: python open(PATH, 'w'|'a'|'x', …) and perl -i / -pi with a literal path are
	// file writes exactly like sed -i. Without this the harness never saw an edit made by a script:
	// no write tracking, no build owed, Current state silent (measured 2026-12-18 — models now edit
	// with python -c / heredocs). Dynamic targets (variables, globs) still yield nothing.
	for (const m of command.matchAll(/\bopen\(\s*['"]([^'"\s]+)['"]\s*,\s*['"](?:w|a|x|w\+|a\+|r\+)b?['"]/g)) {
		const t = cleanTarget(m[1]);
		if (t) out.add(t);
	}
	for (const piece of command.split(/(\|\||&&|;|\|)/)) {
		const tokens = piece.trim().split(/\s+/).filter(Boolean);
		if (tokens[0] !== "perl" || !tokens.some((t) => /^-[A-Za-z]*i/.test(t))) continue;
		const positional = tokens.slice(1).filter((t) => !t.startsWith("-") && !/^['"].*['"]$/.test(t) && !/^s[\/|#]/.test(t));
		const t = cleanTarget(positional.at(-1));
		if (t) out.add(t);
	}
	// Redirects are segment-independent operators, not pipe separators — split
	// them out first so `foo > a` and `foo 2>> b` both yield their targets.
	for (const piece of command.split(/(\|\||&&|;|\|)/)) {
		if (/^(\|\||&&|;|\|)$/.test(piece.trim())) continue;
		// Redirect targets: > or >> not preceded by a digit-only fd is still a
		// write; `2>` writes a file too. Capture the token after the operator.
		for (const m of piece.matchAll(/>>?\s*([^\s;&|]+)/g)) {
			const t = cleanTarget(m[1]);
			if (t) out.add(t);
		}
		const tokens = piece.replace(/>>?\s*[^\s;&|]+/g, " ").trim().split(/\s+/).filter(Boolean);
		if (!tokens.length) continue;
		const head = tokens[0];
		const positional = tokens.slice(1).filter((t) => !t.startsWith("-"));
		if (head === "sed" && tokens.some((t) => t === "-i" || t === "--in-place" || /^-i/.test(t))) {
			// sed -i SCRIPT FILE — the file is the last positional.
			const t = cleanTarget(positional.at(-1));
			if (t && positional.length >= 2) out.add(t);
		} else if ((head === "cp" || head === "mv" || head === "install") && positional.length >= 2) {
			const dst = cleanTarget(positional.at(-1));
			if (dst && !dst.endsWith("/")) out.add(dst);
		} else if (head === "tee") {
			for (const p of positional) {
				const t = cleanTarget(p);
				if (t) out.add(t);
			}
		}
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
