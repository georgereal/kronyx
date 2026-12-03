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
