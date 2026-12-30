/**
 * What a plan step or a test says about the input files, held against the files (vscode-free). nemotron adv-focus-r36:
 * the plan said a run on repos_dupes.csv alone drops one duplicate; that file repeats nothing by itself, only a row of
 * repos.csv. The test written from it could not pass, and eighteen turns went by on the wording of its messages.
 */
import path from "node:path";
import { parseSize, type DataRows } from "./outputFormat";

type RowsOf = (file: string) => DataRows | undefined;
export interface Repeat { value: string; file: string; line: number; firstFile: string; firstLine: number }

/** The rows whose `key` value an earlier row of these files has, read in this order. Undefined when a file is not known. */
export function repeats(rowsOf: RowsOf, files: readonly string[], key: string): Repeat[] | undefined {
	const seen = new Map<string, { file: string; line: number }>();
	const out: Repeat[] = [];
	for (const file of files) {
		const data = rowsOf(file);
		if (!data || !data.header.some((h) => h.toLowerCase() === key)) return undefined;
		for (const r of data.rows) {
			const value = r.values[key] ?? "";
			const first = seen.get(value);
			if (first) out.push({ value, file, line: r.line, firstFile: first.file, firstLine: first.line });
			else seen.set(value, { file, line: r.line });
		}
	}
	return out;
}

const list = (files: readonly string[]) => files.map((f) => path.basename(f)).join(" and ");

/** Said when these files repeat nothing: which other file gives the repeat, when one does. */
export function noRepeats(rowsOf: RowsOf, files: readonly string[], all: readonly string[], key: string): string | undefined {
	if (!files.length || repeats(rowsOf, files, key)?.length !== 0) return undefined;
	for (const other of all.filter((f) => !files.includes(f))) {
		// In the order the request names them: the first of the two keeps its row.
		const both = all.filter((f) => files.includes(f) || f === other);
		const r = repeats(rowsOf, both, key)?.[0];
		if (r) return `${list(files)} repeat${files.length === 1 ? "s" : ""} no ${key} ${files.length === 1 ? "by itself" : "between them"}, so nothing is dropped there. ${list(both)} together do: ${r.value} is on ${path.basename(r.firstFile)} line ${r.firstLine} and again on ${path.basename(r.file)} line ${r.line}.`;
	}
	return `${list(files)} repeat${files.length === 1 ? "s" : ""} no ${key}, and no other input file of the project does with ${files.length === 1 ? "it" : "them"}: a test of it needs an input it writes itself.`;
}

/** What a step says about an input file that the file does not hold. Each clause is held against the files it names. */
export function wrongClaims(text: string, o: { rowsOf: RowsOf; files: readonly string[]; key?: string; size?: { column: string; base: number } }): string[] {
	const out: string[] = [];
	for (const clause of text.split(/;|\n|(?=\([a-z]\)\s)|\.\s+(?=[A-Z])/)) {
		const named = o.files.filter((f) => new RegExp(`(?<![\\w.-])${path.basename(f).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(clause));
		// A file the test makes, or a statement that there is none: nothing to hold against the files.
		if (!named.length || /\b(?:no|without|not a|zero|0) (?:duplicates?|repeat|bad|malformed)/i.test(clause)) continue;
		if (o.key && /\bduplicate|\bdedup/i.test(clause)) out.push(...[noRepeats(o.rowsOf, named, o.files, o.key)].filter((x): x is string => !!x));
		if (o.size && /\bmalformed|\bbad (?:row|size|filesize)|\bunpars/i.test(clause)) {
			const bad = (f: string) => o.rowsOf(f)?.rows.find((r) => parseSize(r.values[o.size!.column] ?? "", o.size!.base) === undefined);
			if (named.every((f) => o.rowsOf(f) && !bad(f))) {
				const other = o.files.find((f) => bad(f));
				out.push(`${list(named)} ha${named.length === 1 ? "s" : "ve"} no row whose ${o.size.column} cannot be read.${other ? ` ${path.basename(other)} line ${bad(other)!.line} has one.` : ""}`);
			}
		}
	}
	return [...new Set(out)];
}
