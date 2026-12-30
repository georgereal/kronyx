/**
 * "exception X is never thrown in body of corresponding try statement" facts
 * (vscode-free). javac reports this at the catch clause, but the fix depends on
 * the try body's callee: whether it declares `throws X`. The harness reads that
 * declaration from the workspace and states it, so the model does not have to
 * guess between "catch a broader type" and "declare the throws clause".
 */
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { skipsDir } from "../../tools/buildDirs";

export interface NeverThrownSite {
	path: string;
	line: number;
	exception: string;
}

const SITE = /([\w./\\-]+\.(?:java|kt))\s*:\s*\[(\d+),\d+\]\s+exception\s+([\w.]+)\s+is never thrown in body of corresponding try statement/g;

/** Distinct never-thrown sites in a failed build's output, in order. */
export function neverThrownSites(output: string, cap = 3): NeverThrownSite[] {
	const out: NeverThrownSite[] = [];
	const seen = new Set<string>();
	for (const m of output.matchAll(SITE)) {
		const site = { path: m[1]!.replace(/\\/g, "/"), line: Number(m[2]), exception: m[3]! };
		const key = `${site.path}:${site.line}:${site.exception}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(site);
		if (out.length >= cap) break;
	}
	return out;
}

const NOT_CALLS = new Set(["if", "for", "while", "switch", "catch", "try", "return", "new", "super", "this", "synchronized", "println", "printf", "print", "format", "valueOf", "add", "put", "get", "append", "close", "toString", "equals", "size", "length", "of"]);

/** Method names invoked inside the try block that encloses `errLine` (1-based). */
export function tryBodyCalls(fileText: string, errLine: number): string[] {
	const lines = fileText.split("\n");
	let start = -1;
	for (let i = Math.min(errLine - 1, lines.length) - 1; i >= 0; i--) {
		if (/\btry\s*\{/.test(lines[i]!)) {
			start = i;
			break;
		}
	}
	if (start < 0) return [];
	const names = new Set<string>();
	for (const line of lines.slice(start, errLine - 1)) {
		for (const m of line.matchAll(/\b([a-z_]\w*)\s*\(/gi)) {
			if (!NOT_CALLS.has(m[1]!)) names.add(m[1]!);
		}
	}
	return [...names];
}

export interface Declaration {
	path: string;
	line: number;
	text: string;
	throws: boolean;
}

const SKIP_DIRS = new Set([".git", "node_modules", "target", "build", "out", "dist", ".kronyx", ".devhost"]);
const MAX_FILES = 2000;
const MAX_BYTES = 400_000;

/** Declarations of `name` (a method with an access modifier) in the workspace's Java/Kotlin sources. */
export async function findDeclarations(root: string, name: string, cap = 3): Promise<Declaration[]> {
	const decl = new RegExp(`^\\s*(?:public|protected|private|static|final|abstract|synchronized)\\b[^=;(]*\\b${name}\\s*\\(`);
	const out: Declaration[] = [];
	let scanned = 0;
	const walk = async (dir: string): Promise<void> => {
		if (out.length >= cap || scanned >= MAX_FILES) return;
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (out.length >= cap || scanned >= MAX_FILES) return;
			const abs = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!skipsDir(SKIP_DIRS, entry.name, dir, root)) await walk(abs);
				continue;
			}
			if (!entry.isFile() || !/\.(java|kt)$/.test(entry.name)) continue;
			try {
				if ((await stat(abs)).size > MAX_BYTES) continue;
				scanned++;
				const lines = (await readFile(abs, "utf8")).split("\n");
				const rel = path.relative(root, abs).split(path.sep).join("/");
				lines.forEach((line, i) => {
					if (out.length < cap && decl.test(line)) out.push({ path: rel, line: i + 1, text: line.trim(), throws: /\bthrows\b/.test(line) });
				});
			} catch {
				/* unreadable files cannot declare the method */
			}
		}
	};
	await walk(root);
	return out;
}

/** A compiler path as a workspace-relative path: strip the recorded root, or from the first `src/`. */
export function relativeToRoot(root: string, file: string): string {
	const normalized = file.replace(/\\/g, "/");
	const r = root.replace(/\\/g, "/").replace(/\/$/, "");
	if (r && normalized.startsWith(`${r}/`)) return normalized.slice(r.length + 1);
	const i = normalized.indexOf("/src/");
	return i >= 0 ? normalized.slice(i + 1) : normalized;
}

/** One fact sentence per never-thrown site whose try body calls a method declared in this workspace. */
export async function neverThrownFacts(root: string, output: string): Promise<string[]> {
	const facts: string[] = [];
	for (const raw of neverThrownSites(output)) {
		// javac prints absolute paths from whatever root compiled the code; the workspace is what matters.
		const rel = relativeToRoot(root, raw.path);
		const site = { ...raw, path: rel };
		let text: string;
		try {
			text = await readFile(path.join(root, rel), "utf8");
		} catch {
			continue;
		}
		for (const name of tryBodyCalls(text, site.line).slice(0, 4)) {
			const decls = await findDeclarations(root, name, 2);
			for (const d of decls) {
				facts.push(`${site.path}:${site.line} catches ${site.exception}, but the try body calls ${name}(), declared at ${d.path}:${d.line} as \`${d.text}\`${d.throws ? "" : " with no throws clause"}. Nothing in that try body throws ${site.exception}, so the catch cannot run.`);
			}
			if (facts.length >= 3) return facts;
		}
	}
	return facts;
}
