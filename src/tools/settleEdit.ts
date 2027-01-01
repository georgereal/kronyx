/**
 * What an edit is turned into before it is written, for a language with a parser (src/languages). The harness corrects
 * what the parser agrees with (a copy of the lines next to the edit, a missing bracket, a line the language can fix). Any
 * other edit is written as it came: when the file no longer parses, the result says which line is wrong and gives the model
 * its two ways on, a correction or `undo_edit`. An edit is never held back for what it does to the file.
 */
import { doubled, sayDoubled, withLastBrace } from "../languages/engine/doubles";
import { languageOf, type SyntaxCheck } from "../languages";
import { addsUp, bracketBalance, type FixTrial } from "./matching";
import { UNDO_EDIT } from "./undoEdits";

export interface Settled {
	text: string;
	/** What the harness changed, one sentence each. */
	notes: string[];
	/** The file already reads like this: there is nothing to write. */
	unchanged?: string;
}

/** Begins the comment on an edit that was written and left its file broken; the Next line is made from it. */
export const LEFT_BROKEN = "The edit is written, and";

const twoWays = (rel: string) => `Correct it with another edit, or take this edit back with ${UNDO_EDIT} (path "${rel}").`;

interface Changed { from: number; to: number; oldTo: number }

/** The changed lines: `from` to `to` (exclusive) of the new text stand in for `from` to `oldTo` of the old. */
function changed(a: readonly string[], b: readonly string[]): Changed {
	let from = 0;
	while (from < a.length && from < b.length && a[from] === b[from]) from++;
	let tail = 0;
	while (tail < a.length - from && tail < b.length - from && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
	return { from, to: b.length - tail, oldTo: a.length - tail };
}

/** A line long enough to be code rather than a brace, a comment or a lone `else {`. */
const isCode = (l: string) => l.trim().length >= 12 && /\w/.test(l) && !/^\s*(?:\/\/|\/?\*)/.test(l);

/** A block this edit left twice in a row: `at` and `size` of the second one in `b`. The file held it before; two equal
 *  blocks it did not hold are the model's own words and stay. */
export function copiedBlock(a: readonly string[], b: readonly string[]): { at: number; size: number } | undefined {
	const pairs = (lines: readonly string[]) => {
		const found: Array<{ at: number; size: number; key: string }> = [];
		for (let i = 0; i < lines.length; i++) for (let k = Math.min(40, Math.floor((lines.length - i) / 2)); k >= 1; k--) {
			const block = lines.slice(i, i + k);
			if (!block.some(isCode) || !block.every((l, j) => l.trim() === lines[i + k + j]!.trim())) continue;
			found.push({ at: i + k, size: k, key: block.map((l) => l.trim()).join("\n") });
			i += k - 1;
			break;
		}
		return found;
	};
	const had = pairs(a).map((p) => p.key);
	const old = `\n${a.map((l) => l.trim()).join("\n")}\n`;
	return pairs(b).find((p) => {
		const i = had.indexOf(p.key);
		if (i >= 0) { had.splice(i, 1); return false; }
		return old.includes(`\n${p.key}\n`);
	});
}

const cut = (l: string) => (l.trim().length > 160 ? `${l.trim().slice(0, 157)}…` : l.trim());

export async function settleEdit(rel: string, before: string, after: string, syntax: SyntaxCheck | undefined, what = ""): Promise<Settled> {
	const language = languageOf(rel);
	const said = what ? [`${LEFT_BROKEN} the brackets of ${rel} no longer add up (they did before it). ${what} ${twoWays(rel)}`] : [];
	if (!language || !syntax || before === after) return { text: after, notes: said };
	const a = before.split("\n");
	let b = after.split("\n");
	const notes: string[] = [];

	const c = changed(a, b);
	b = b.map((l, i) => {
		const fix = i >= c.from && i < c.to ? language.fixLine?.(l, after) : undefined;
		if (!fix?.certain) return l;
		notes.push(`Line ${i + 1} held ${[...new Set(fix.bad)].map((x) => `\`${x}\``).join(", ")}, an escape ${language.name} does not have; the harness wrote it as \`${cut(fix.line)}\`.`);
		return fix.line;
	});

	// One copy at a time, each judged by the parser: an edit script can leave several (nemotron adv-v10-plan-r32: two).
	let counts = await syntax([before, b.join("\n")]);
	const found = counts;
	for (let round = 0; counts && round < 6; round++) {
		const copy = copiedBlock(a, b);
		if (!copy) break;
		const without = [...b.slice(0, copy.at), ...b.slice(copy.at + copy.size)];
		const next = await syntax([before, without.join("\n")]);
		// The copy goes only when the parser agrees the file is no worse without it.
		if (!next || next[1]!.count > counts[1]!.count) break;
		if (without.join("\n") === before) return { text: before, notes, unchanged: `Nothing changed: the lines this edit adds are already in ${rel}, right beside it (\`${cut(a.slice(copy.at - copy.size).find(isCode) ?? "")}\`).` };
		notes.push(`The edit left ${copy.size === 1 ? "a line" : `${copy.size} lines`} in the file twice (\`${cut(b.slice(copy.at, copy.at + copy.size).find(isCode) ?? b[copy.at]!)}\`); the harness kept one copy.`);
		b = without;
		counts = next;
	}
	if (!counts) return { text: b.join("\n"), notes: [...notes, ...said] };
	const was = found![0]!;
	if (was.count === 0 && counts[1]!.count > 0) {
		const fixed = closeParen(b, changed(a, b));
		const next = fixed && await syntax([before, fixed.lines.join("\n")]);
		if (fixed && next?.[1]!.count === 0) {
			notes.push(`Line ${fixed.at + 1} had ${fixed.added ? "a `(` that was never closed" : "one `)` too many"}: the harness wrote it as \`${cut(fixed.lines[fixed.at]!)}\`. If the bracket belongs elsewhere in that line, change it.`);
			b = fixed.lines;
			counts = next;
		}
	}
	if (was.count === 0 && counts[1]!.count > 0) {
		const whole = withLastBrace(b.join("\n"));
		const next = whole === undefined ? undefined : await syntax([before, whole]);
		if (whole !== undefined && next?.[1]!.count === 0) {
			notes.push(`The file ended before its outermost block did; the harness put the missing \`}\` at its end.`);
			b = whole.split("\n");
			counts = next;
		}
	}
	// Declared again beside the old one. Not every language says so itself: in some the later one just replaces the first.
	let left = counts;
	if (language.declares && left[1]!.count <= was.count) {
		const had = doubled(before, language.declares).map((d) => d.name);
		for (let round = 0; round < 4; round++) {
			const d = doubled(b.join("\n"), language.declares).find((x) => !had.includes(x.name));
			if (!d) break;
			const without = [...b.slice(0, d.second.from - 1), ...b.slice(d.second.to)];
			const next = d.same ? await syntax([before, without.join("\n")]) : undefined;
			if (!next || next[1]!.count > left[1]!.count) { notes.push(sayDoubled(d, b.join("\n"), before)); break; }
			notes.push(`The edit left \`${d.name}\` in the file twice, word for word; the harness kept the one on lines ${d.first.from}-${d.first.to}.`);
			b = without;
			left = next;
		}
	}
	const now = left[1]!;
	const text = b.join("\n");
	if (was.count === 0 && now.count > 0) {
		const line = now.line ? b[now.line - 1] : undefined;
		const fix = line ? language.fixLine?.(line, text) : undefined;
		notes.push(`${LEFT_BROKEN} ${rel} no longer parses (it did before it). ${now.line ? `Line ${now.line} is \`${cut(line ?? "")}\`: ` : ""}${now.error ?? "syntax error"}.${fix ? ` With escapes ${language.name} has it is \`${cut(fix.line)}\`.` : ""}${now.count > 1 ? ` ${now.count - 1} more error${now.count === 2 ? "" : "s"} follow${now.count === 2 ? "s" : ""}.` : ""}${what ? ` ${what}` : ""} ${twoWays(rel)}`);
	}
	return { text, notes };
}

/** The one changed line whose round brackets are off by one, with the bracket put in at its end or the extra one taken
 *  out. Undefined when no line, or more than one, is off. */
function closeParen(b: readonly string[], c: Changed): { lines: string[]; at: number; added: boolean } | undefined {
	const off = [];
	for (let i = c.from; i < c.to; i++) {
		const x = bracketBalance(b[i]!);
		if (x.openStrings || x.square) return undefined;
		if (x.paren) off.push({ i, by: x.paren });
	}
	if (off.length !== 1 || Math.abs(off[0]!.by) !== 1) return undefined;
	const { i, by } = off[0]!;
	const line = b[i]!;
	const lines = [...b];
	if (by > 0) {
		const tail = /\s*[;{:]?\s*$/.exec(line)!;
		// A line that stops where more has to come was cut off, or goes on below.
		if (/[(,=+\-*/.&|?<>]$/.test(line.slice(0, tail.index))) return undefined;
		lines[i] = `${line.slice(0, tail.index)})${line.slice(tail.index)}`;
		return { lines, at: i, added: true };
	}
	let depth = 0;
	for (let k = 0; k < line.length; k++) {
		const ch = line[k];
		if (ch === '"' || ch === "'") { let e = k + 1; while (e < line.length && line[e] !== ch) e += line[e] === "\\" ? 2 : 1; k = e; continue; }
		if (ch === "(") depth++;
		else if (ch === ")" && --depth < 0) { lines[i] = line.slice(0, k) + line.slice(k + 1); return { lines, at: i, added: false }; }
	}
	return undefined;
}

/** What the parser says of each text an edit could leave: `fine` when it reads no worse than the file does now. Undefined
 *  without a parser. */
export async function readsFine(before: string, afters: readonly string[], syntax: SyntaxCheck | undefined): Promise<Array<{ fine: boolean; line?: number; error?: string }> | undefined> {
	const found = await syntax?.([before, ...afters]);
	return found?.slice(1).map((r) => ({ fine: r.count <= found[0]!.count, ...(r.line ? { line: r.line, error: r.error } : {}) }));
}

/** An edit whose brackets do not add up. `text` is the file with the fix the parser accepts, and `note` tells the model
 *  what was put where; `what` says what is wrong when there is no such fix, and the edit is then written as it came.
 *  Undefined when the edit is fine: counting only words the comment, whether there is a fault is the parser's to say.
 *  Without a parser the count decides. */
export async function mendBrackets(rel: string, before: string, after: string, syntax: SyntaxCheck | undefined, say: (trial: FixTrial) => string | undefined): Promise<{ text: string; note: string; range?: { s: number; e: number }; what?: undefined } | { what: string; text?: undefined } | undefined> {
	const trial: FixTrial = {};
	const what = say(trial);
	if (!what) return undefined;
	const fixed = trial.done && trial.text !== before ? trial.text : undefined;
	const read = await readsFine(before, [after, ...(fixed === undefined ? [] : [fixed])], syntax);
	if (read?.[0]!.fine) return undefined;
	if (fixed !== undefined && (!read || read[1]!.fine)) return { text: fixed, note: trial.done!, ...(trial.range ? { range: trial.range } : {}) };
	return { what };
}

/** Everything done to an edit's text before it is written, for every edit tool: the bracket fix the parser accepts, the
 *  copies and escapes `settleEdit` corrects, and the comment on what is left. `instead` is a reading of the edit to take when
 *  it adds up and the edit as sent does not. */
export async function finishEdit(rel: string, before: string, after: string, syntax: SyntaxCheck | undefined, say: (trial: FixTrial) => string | undefined, instead?: { text: string; note: string }): Promise<Settled & { range?: { s: number; e: number } }> {
	const mended = await mendBrackets(rel, before, after, syntax, say);
	const other = mended && instead && ((await readsFine(before, [instead.text], syntax))?.[0]!.fine ?? addsUp(before, instead.text)) ? instead : undefined;
	const fixed = other ?? (mended?.text !== undefined ? mended : undefined);
	const settled = await settleEdit(rel, before, fixed?.text ?? after, syntax, fixed ? "" : mended?.what);
	const same = settled.unchanged ? undefined : sameProgram(rel, before, settled.text);
	return { ...settled, notes: [...(fixed ? [fixed.note] : []), ...settled.notes, ...(same ? [same] : [])], ...(!other && mended && "range" in mended && mended.range ? { range: mended.range } : {}) };
}

/** An edit that touched only comments or blank lines, in words: the program does what it did before. */
export function sameProgram(rel: string, before: string, after: string): string | undefined {
	const code = languageOf(rel)?.withoutComments;
	if (!code || before === after) return undefined;
	const bare = (t: string) => code(t).split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
	return bare(before) === bare(after) ? "Only comments or blank lines changed: the program does exactly what it did before this edit." : undefined;
}
