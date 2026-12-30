/**
 * Fixture mapping on test failure (vscode-free, reads the workspace).
 *
 * A failing test often comes from its own input fixture: a CSV-style header and row written in the
 * test, where the row's values do not sit under the headers they were meant for (csv-solar-v10-r1: the
 * row `https://…,zeta,1536` under `REPONAME,FileSize,GitHubUrl` put the URL in the repo-name slot for
 * ~20 rounds of code edits). The note maps the header to the first row's values, so the mismatch is
 * visible on the first failure, before any code is changed.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import type { HookRule } from "../core/contracts";
import type { HookDecision } from "../core/contracts/ports";
import { SHELL_TOOL_NAMES } from "../tools/readOnly";
import { isVerificationCommand, verificationExitCanBeMasked } from "../tools/verification";

const MAX_NOTES = 3;
const SKIP_DIRS = new Set(["target", ".git", "node_modules", ".kronyx"]);

/** Test methods named in a failing build's output: `Class.method:12` (surefire) or `… Class.method -- Time elapsed` (summary). */
export function failingTestMethods(output: string): Array<{ cls: string; method: string }> {
	const found: Array<{ cls: string; method: string }> = [];
	const seen = new Set<string>();
	for (const m of output.matchAll(/\b([A-Z]\w*)\.(\w+)(?=:\d+\b| -- | — )/g)) {
		const key = `${m[1]}.${m[2]}`;
		if (seen.has(key)) continue;
		seen.add(key);
		found.push({ cls: m[1]!, method: m[2]! });
	}
	return found;
}

function findFile(root: string, name: string, depth = 0): string | undefined {
	if (depth > 8) return undefined;
	let entries: string[];
	try {
		entries = readdirSync(root);
	} catch {
		return undefined;
	}
	for (const e of entries) {
		if (e === name) return path.join(root, e);
	}
	for (const e of entries) {
		if (SKIP_DIRS.has(e)) continue;
		const p = path.join(root, e);
		try {
			if (statSync(p).isDirectory()) {
				const hit = findFile(p, name, depth + 1);
				if (hit) return hit;
			}
		} catch {
			// unreadable entry: skip
		}
	}
	return undefined;
}

/** The text from just inside an opening brace to its closing one. */
function blockAt(source: string, from: number): string {
	let depth = 1;
	for (const m of source.slice(from).matchAll(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[{}]/g)) {
		if (m[0] === "{") depth++;
		else if (m[0] === "}" && --depth === 0) return source.slice(from, from + m.index);
	}
	return source.slice(from);
}

/** The method's CSV-style literals, first as the header and then the first row, mapped field by field. */
export function fixtureMapping(source: string, method: string): string | undefined {
	const at = source.search(new RegExp(`\\b${method}\\s*\\(`));
	if (at < 0) return undefined;
	const next = source.indexOf("@Test", at + 1);
	const body = source.slice(at, next < 0 ? undefined : next);
	// A helper that writes the header itself is given rows only (adv-focus-r26: two rows were read as a header and its row).
	const plain = source.replace(/\/\*[\s\S]*?\*\/|(?<![:"\w])\/\/[^\n]*/g, "");
	const fields = (l: string) => l.split(/\\n|\n/)[0]!.split(",").length;
	for (const m of plain.matchAll(/\b(\w+)\s*\([^()]*\)\s*(?:throws\s+[\w.,\s]+)?\{/g)) {
		if (m[1] === method || !new RegExp(`(?<![.\\w])${m[1]}\\s*\\(`).test(body)) continue;
		const own = blockAt(plain, m.index + m[0].length);
		if ([...own.matchAll(/"((?:[^"\\]|\\.)*)"/g)].some((x) => fields(x[1]!) > 1)) return undefined;
	}
	// What an assertion expects is output, not input (csv-input run: the expected rows were read as a header and its row).
	const input = body.replace(/\bassert\w*\s*\((?:"(?:[^"\\]|\\.)*"|[^";])*;/g, "");
	const literals = [...input.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\n/g, "\n")).filter((l) => l.includes(","));
	const header = literals[0]?.split("\n")[0]?.split(",").map((f) => f.trim());
	const row = literals[1]?.split("\n")[0]?.split(",").map((f) => f.trim());
	if (!header || !row || header.length < 2 || header.length !== row.length || header.some((h) => h === "")) return undefined;
	const pairs = header.map((h, i) => `${h}=\`${row[i]}\``).join(", ");
	return `Fixture check for ${method}: its header is \`${header.join(",")}\`; the first row gives ${pairs}. If a value sits under the wrong header, the fixture is wrong, not the code.`;
}

export function fixtureMappingNote(output: string, workspaceRoot: string): string | undefined {
	const lines: string[] = [];
	for (const t of failingTestMethods(output)) {
		const file = findFile(path.join(workspaceRoot, "src", "test"), `${t.cls}.java`);
		if (!file || !existsSync(file)) continue;
		const note = fixtureMapping(readFileSync(file, "utf8"), t.method);
		if (note) lines.push(note);
		if (lines.length >= 2) break;
	}
	return lines.length ? lines.join(" ") : undefined;
}

/** afterTool rule: a failed verification whose failing test has a readable CSV-style fixture gets the mapping. */
export function fixtureMappingRule(workspaceRoot: string): HookRule<{ call: { name: string; input?: unknown }; ok: boolean; output?: string }> {
	let notes = 0;
	return {
		id: "implementation.fixture-mapping",
		point: "afterTool",
		order: 12,
		decide: ({ call, ok, output }): HookDecision => {
			if (ok || notes >= MAX_NOTES || !output) return { kind: "allow" };
			if (!SHELL_TOOL_NAMES.has(call.name)) return { kind: "allow" };
			const command = String(((call.input ?? {}) as { command?: unknown }).command ?? "");
			if (!isVerificationCommand(command) || verificationExitCanBeMasked(command, output)) return { kind: "allow" };
			if (!/Failures: [1-9]|FAILURE!/.test(output)) return { kind: "allow" };
			const text = fixtureMappingNote(output, workspaceRoot);
			if (!text) return { kind: "allow" };
			notes++;
			return { kind: "note", text };
		},
	};
}
