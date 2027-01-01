/** Errors about a value without a type that only come from an import the compiler did not find (vscode-free). Told as faults
 *  of their own they send the model to lines that are right: `catch (e) { if (e instanceof SettingsError) … }` was answered
 *  with "test it first" because `SettingsError` came from a file whose import was wrong. */
import * as path from "node:path";
import type { BuildHint, ReadText } from "../types";

const IMPORT = /^TS(?:2307|2835|2834|2305|2724|2613|2614|1192|2306):/;
const UNTYPED = /^TS(?:18046|2571|7006|7031|7053):/;
const bare = (p: string) => p.replace(/\.d\.ts$|\.[cm]?[jt]sx?$/, "").replace(/\/index$/, "");

/** The names a file imports from the project's own files, with the file each comes from (no ending). */
function imported(file: string, text: string): Array<{ name: string; from: string }> {
	return [...text.matchAll(/\bimport\b([^;'"]*?)\bfrom\s*["'](\.[^"']*)["']/g)].flatMap((m) =>
		m[1]!.replace(/\btype\b/g, " ").split(/[{},]/).map((n) => n.trim().split(/\s+as\s+/).at(-1)!).filter((n) => /^[\w$]+$/.test(n)).map((name) => ({ name, from: bare(path.posix.join(path.posix.dirname(file), m[2]!)) })));
}

export function followingImports(hints: readonly BuildHint[], read: ReadText): BuildHint[] {
	const broken = hints.filter((h) => IMPORT.test(h.error));
	if (!broken.length) return [...hints];
	return hints.map((h) => {
		if (!UNTYPED.test(h.error)) return h;
		const text = read(h.path) ?? "", line = text.split(/\r?\n/)[h.line - 1] ?? "";
		const used = imported(h.path, text).filter((i) => new RegExp(`(?<![\\w$.])${i.name.replace(/\$/g, "\\$")}(?![\\w$])`).test(line));
		const root = broken.find((b) => used.some((i) => i.from === bare(b.path)) || (b.path === h.path && used.some((i) => /['"](\.[^'"]+)['"]/.test(b.source ?? "") && i.from === bare(path.posix.join(path.posix.dirname(b.path), /['"](\.[^'"]+)['"]/.exec(b.source!)![1]!)))));
		return root ? { path: h.path, line: h.line, error: h.error, fix: `This follows from line ${root.line} of ${path.posix.basename(root.path)}: while that import does not resolve, what comes through it has no type here. Leave this line as it is.`, ...(h.source ? { source: h.source } : {}) } : h;
	});
}
