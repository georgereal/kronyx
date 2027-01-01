/**
 * The lines the latest failed build is about, by file (vscode-free). An edit whose old_text stands in a file several times
 * is made at the place the build names: solar excel-solar-r7 sent the edit our own hint asked for three times, and it was
 * refused each time because the same three fields stood in another class too.
 */
import * as fs from "node:fs";
import type { TextMatch } from "./matching";

/** `line` as the file was when they were noted, with its text. The lines a fix goes on come before those that only show the error. */
export interface WantedLine { line: number; text: string; fix: boolean }

const registry = new Map<string, Map<string, WantedLine[]>>();
const key = (root: string) => { try { return fs.realpathSync(root); } catch { return root; } };
const tidy = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");

export function noteWantedLines(root: string, byPath: ReadonlyMap<string, readonly WantedLine[]>): void {
	registry.set(key(root), new Map([...byPath].map(([p, w]) => [tidy(p), [...w]])));
}

/** Those lines followed through the edits of one call. */
export class WantedLines {
	private at: Array<{ line: number; fix: boolean }>;

	constructor(root: string, rel: string, text: string) {
		const lines = text.split("\n");
		this.at = (registry.get(key(root))?.get(tidy(rel)) ?? []).filter((w) => w.text.trim() !== "" && lines[w.line - 1]?.trim() === w.text.trim());
	}

	/** The one match that holds a wanted line, when the others hold none. */
	pick(text: string, matches: readonly TextMatch[]): { match: TextMatch; line: number; others: number[] } | undefined {
		const lineOf = (i: number) => text.slice(0, i).split("\n").length;
		const spans = matches.map((m) => ({ m, from: lineOf(m.start), to: lineOf(Math.max(m.start, m.end - 1)) }));
		for (const fix of [true, false]) {
			const hit = spans.filter((s) => this.at.some((w) => w.fix === fix && w.line >= s.from && w.line <= s.to));
			if (hit.length === 1) return { match: hit[0]!.m, line: hit[0]!.from, others: spans.filter((s) => s !== hit[0]).map((s) => s.from) };
			if (hit.length) return undefined;
		}
		return undefined;
	}

	/** An edit put `added` lines in place of the lines `from` to `to`. */
	moved(from: number, to: number, added: number): void {
		this.at = this.at.flatMap((w) => (w.line < from ? [w] : w.line > to ? [{ ...w, line: w.line + added - (to - from + 1) }] : []));
	}
}

/** What the result says of such an edit. */
export const pickedNote = (p: { line: number; others: readonly number[] }): string =>
	` old_text is in the file ${p.others.length + 1} times; the harness took the place the failed build is about, line ${p.line}. ${p.others.length === 1 ? `Line ${p.others[0]} reads` : `Lines ${p.others.join(", ")} read`} the same and ${p.others.length === 1 ? "was" : "were"} left as ${p.others.length === 1 ? "it is" : "they are"}.`;
