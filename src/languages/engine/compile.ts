/** A compiler's errors by its patterns (`reads.error`), and what its rules say about them (vscode-free, pure). */
import { excerptsAround } from "../excerpts";
import type { BuildError, BuildHint, FileRepair, Language, ReadText } from "../types";
import { withLastBrace } from "./doubles";
import { answer, everywhere, pattern, type MessageRule } from "./messages";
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

/** Where the project declares a type, in any language that writes a keyword and the name. Two places: neither is named. */
export function declaredAt(name: string, readText: ReadText, sources: readonly string[]): string | undefined {
	if (!/^[A-Za-z_$][\w$]*$/.test(name)) return undefined;
	const at = new RegExp(`^\\s*(?:[\\w@]+\\s+)*(?:class|interface|enum|record|struct|type)\\s+${name.replace(/\$/g, "\\$&")}(?![\\w$])`);
	const found = sources.flatMap((path) => (readText(path) ?? "").split(/\r?\n/).flatMap((l, i) => (at.test(l) ? [{ path, line: i + 1 }] : [])));
	if (found.length > 1) return undefined;
	return found.length ? `\`${name}\` is declared in ${found[0]!.path} line ${found[0]!.line}.` : `\`${name}\` is not declared in this project, so nothing can be added to it here; a type of your own that extends it can have what it lacks.`;
}

/** The errors that follow from another one say so by their code, and come after it. */
export function hintsBy(errors: readonly CodedError[], rules: readonly MessageRule[], readText: ReadText, max = 6, sources?: readonly string[]): BuildHint[] {
	return errors.flatMap((e) => {
		const msg = e.code ? e.message.slice(e.code.length + 2) : e.message;
		let where: string | undefined;
		const sentence = answer(rules, { name: e.code ?? "", msg }, undefined, undefined, (r) => {
			const type = r.type && sources ? pattern(r.when ?? "").exec(msg)?.[r.type] : undefined;
			where = type && declaredAt(type, readText, sources!);
		});
		const said = sentence && where ? `${sentence} ${where}` : sentence;
		const source = readText(e.path)?.split(/\r?\n/)[e.line - 1]?.trim();
		return said ? [{ path: e.path, line: e.line, error: e.message.split("\n")[0]!, fix: said, general: true as const, ...(source ? { source } : {}) }] : [];
	}).slice(0, max);
}

/** A file that ends before its outermost block does: the `}` at its end, when it can go nowhere else. */
export function lastBrace(hint: BuildHint, readText: ReadText, files: readonly string[]): FileRepair | undefined {
	const text = /reached end of file while parsing|'\}' expected/.test(hint.error) && files.includes(hint.path) ? readText(hint.path) : undefined;
	const whole = text === undefined ? undefined : withLastBrace(text);
	return whole === undefined ? undefined : { path: hint.path, text: whole, said: "the `}` that closes the outermost block was added at the end of the file" };
}

/** The build part of a language whose compiler is read by patterns alone. */
export function buildBy(patterns: readonly string[], rules: readonly MessageRule[], extensions: readonly string[]): NonNullable<Language["build"]> {
	const errors = (output: string) => errorsBy(patterns, output, (p) => extensions.some((x) => p.endsWith(x)));
	const hints = (output: string, readText: ReadText, max?: number, sources?: readonly string[]) => hintsBy(errors(output), rules, readText, max, sources?.filter((p) => extensions.some((x) => p.endsWith(x)) && !LIBRARY_PATH.test(p)));
	return {
		errors,
		hints,
		hintsIn: async (_root, output, readText, max, sources) => hints(output, readText, max, sources),
		excerpts: (output, readText, extra) => excerptsAround(errors(output), readText, extra),
		missingImports: () => [],
		// The error is gone and no more than before are there.
		better: (before, after, hint) => {
			const [was, now] = [errors(before), errors(after)];
			return now.length < was.length || (now.length === was.length && !now.some((e) => e.path === hint.path && e.message.split("\n")[0] === hint.error && Math.abs(e.line - hint.line) <= 2));
		},
		repair: lastBrace,
	};
}
