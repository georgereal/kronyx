/** Source excerpts as shown to the model (vscode-free). */
import type { BuildError, ReadText, SourceExcerpt } from "./types";

/** Excerpts as numbered lines, `⋮` between ranges of one file. */
export function renderExcerpts(excerpts: readonly SourceExcerpt[]): string {
	const width = String(Math.max(...excerpts.map((x) => x.from + x.lines.length - 1), 1)).length;
	const parts: string[] = [];
	let last: string | undefined;
	for (const x of excerpts) {
		if (x.path !== last) parts.push(`${x.path}:`);
		else parts.push(" ".repeat(width) + " ⋮");
		last = x.path;
		x.lines.forEach((l, i) => parts.push(`${String(x.from + i).padStart(width)}| ${l}`));
	}
	return parts.join("\n");
}

type Add = (path: string, from: number, to: number) => void;
type Lines = (path: string) => string[] | undefined;

/** The lines a build's errors stand on with two around each, then `more`, then `extra` lines by path; `maxLines` in all. */
export function excerptsAround(errors: readonly BuildError[], readText: ReadText, extra: Readonly<Record<string, readonly number[]>> = {}, maxLines = 60, more?: (add: Add, lines: Lines) => void): SourceExcerpt[] {
	const byPath = new Map<string, Array<[number, number]>>();
	const texts = new Map<string, string[] | undefined>();
	const lines: Lines = (p) => {
		if (!texts.has(p)) texts.set(p, readText(p)?.replace(/\r\n/g, "\n").split("\n"));
		return texts.get(p);
	};
	let budget = maxLines;
	const add: Add = (p, from, to) => {
		const n = lines(p)?.length ?? 0;
		if (!n || budget <= 0) return;
		const a = Math.max(1, from);
		const b = Math.min(n, to, a + budget - 1);
		// An error line past the end of the file as it is now (the file changed since the build) has nothing to show.
		if (b < a) return;
		const list = byPath.get(p) ?? [];
		const fresh = [...Array(b - a + 1)].map((_, i) => a + i).filter((l) => !list.some(([x, y]) => l >= x && l <= y)).length;
		if (!fresh) return;
		budget -= fresh;
		list.push([a, b]);
		byPath.set(p, list);
	};
	for (const e of errors) add(e.path, e.line - 2, e.line + 2);
	more?.(add, lines);
	for (const [p, ls] of Object.entries(extra)) for (const l of ls) add(p, l, l);
	const out: SourceExcerpt[] = [];
	for (const [p, ranges] of byPath) {
		const text = lines(p)!;
		const merged: Array<[number, number]> = [];
		for (const r of ranges.sort((x, y) => x[0] - y[0])) {
			const last = merged.at(-1);
			if (last && r[0] <= last[1] + 3) last[1] = Math.max(last[1], r[1]);
			else merged.push([r[0], r[1]]);
		}
		for (const [a, b] of merged) out.push({ path: p, from: a, lines: text.slice(a - 1, b) });
	}
	return out;
}
