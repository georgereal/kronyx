/** A compiler's errors by its patterns (`reads.error`), and what its rules say about them (vscode-free, pure). */
import { excerptsAround } from "../excerpts";
import type { BuildError, BuildHint, Language, ReadText } from "../types";
import { answer, everywhere, type MessageRule } from "./messages";
import { LIBRARY_PATH } from "./results";

export interface CodedError extends BuildError { code?: string }

export function errorsBy(patterns: readonly string[], output: string, mine: (path: string) => boolean): CodedError[] {
	const out: CodedError[] = [];
	for (const p of patterns) for (const m of output.matchAll(everywhere(p))) {
		const g = m.groups!;
		const path = g.path!.replace(/^\.\//, "");
		if (!mine(path) || LIBRARY_PATH.test(path)) continue;
		const e: CodedError = { path, line: Number(g.line), column: Number(g.column ?? 0), message: `${g.code ? `${g.code}: ` : ""}${g.message!.trimEnd()}`, detail: {}, ...(g.code ? { code: g.code } : {}) };
		if (!out.some((o) => o.path === e.path && o.line === e.line && o.column === e.column && o.message === e.message)) out.push(e);
	}
	return out;
}

/** The errors that follow from another one say so by their code, and come after it. */
export function hintsBy(errors: readonly CodedError[], rules: readonly MessageRule[], readText: ReadText, max = 6): BuildHint[] {
	return errors.flatMap((e) => {
		const said = answer(rules, { name: e.code ?? "", msg: e.code ? e.message.slice(e.code.length + 2) : e.message });
		const source = readText(e.path)?.split(/\r?\n/)[e.line - 1]?.trim();
		return said ? [{ path: e.path, line: e.line, error: e.message.split("\n")[0]!, fix: said, general: true as const, ...(source ? { source } : {}) }] : [];
	}).slice(0, max);
}

/** The build part of a language whose compiler is read by patterns alone. */
export function buildBy(patterns: readonly string[], rules: readonly MessageRule[], extensions: readonly string[]): NonNullable<Language["build"]> {
	const errors = (output: string) => errorsBy(patterns, output, (p) => extensions.some((x) => p.endsWith(x)));
	const hints = (output: string, readText: ReadText, max?: number) => hintsBy(errors(output), rules, readText, max);
	return {
		errors,
		hints,
		hintsIn: async (_root, output, readText, max) => hints(output, readText, max),
		excerpts: (output, readText, extra) => excerptsAround(errors(output), readText, extra),
		missingImports: () => [],
	};
}
