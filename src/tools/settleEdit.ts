/**
 * What an edit is turned into before it is written, for a language with a parser (src/languages). The harness corrects
 * what has one certain answer (a copy of the lines next to the edit, a line the language can fix) and holds back an edit
 * that would stop a file from parsing. Measured on 260 recorded runs: 66 such edits were written, and each cost builds and repairs.
 */
import { languageOf, type SyntaxCheck } from "../languages";
import type { FixTrial } from "./matching";

export interface Settled {
	text: string;
	/** What the harness changed, one sentence each. */
	notes: string[];
	/** Why nothing should be written. */
	refusal?: string;
}

/** Starts every refusal for syntax; the Next line reads the rest from the message. */
export const WOULD_NOT_PARSE = "Nothing was written: with this edit";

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

export async function settleEdit(rel: string, before: string, after: string, syntax: SyntaxCheck): Promise<Settled> {
	const language = languageOf(rel);
	if (!language || before === after) return { text: after, notes: [] };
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
		if (without.join("\n") === before) return { text: before, notes, refusal: `Nothing was written: the lines this edit adds are already in ${rel}, right beside it (\`${cut(a.slice(copy.at - copy.size).find(isCode) ?? "")}\`).` };
		notes.push(`The edit left ${copy.size === 1 ? "a line" : `${copy.size} lines`} in the file twice (\`${cut(b.slice(copy.at, copy.at + copy.size).find(isCode) ?? b[copy.at]!)}\`); the harness kept one copy.`);
		b = without;
		counts = next;
	}
	const now = counts?.[1];
	const text = b.join("\n");
	// Only a file that parses is protected. A broken one takes any edit: refusing the way back is what traps a run.
	if (found && now && found[0]!.count === 0 && now.count > 0) {
		const line = now.line ? b[now.line - 1] : undefined;
		const fix = line ? language.fixLine?.(line, text) : undefined;
		return {
			text, notes,
			refusal: `${WOULD_NOT_PARSE} ${rel} would no longer parse, and it does now. Line ${now.line ?? "?"} would be \`${cut(line ?? "")}\`: ${now.error ?? "syntax error"}.${fix ? ` With escapes ${language.name} has it is \`${cut(fix.line)}\`.` : ""}${now.count > 1 ? ` ${now.count - 1} more error${now.count === 2 ? "" : "s"} follow${now.count === 2 ? "s" : ""}.` : ""}`,
		};
	}
	return { text, notes };
}

/** What the parser says of each text an edit could leave: `fine` when it reads no worse than the file does now. Undefined
 *  without a parser. */
export async function readsFine(before: string, afters: readonly string[], syntax: SyntaxCheck | undefined): Promise<Array<{ fine: boolean; line?: number; error?: string }> | undefined> {
	const found = await syntax?.([before, ...afters]);
	return found?.slice(1).map((r) => ({ fine: r.count <= found[0]!.count, ...(r.line ? { line: r.line, error: r.error } : {}) }));
}

/** What to do with an edit whose brackets do not add up: `refusal` says why it is not written, `text` is the file with the
 *  one fix it can have (`note` tells the model). Undefined when the edit is fine. Counting brackets only words the reason:
 *  whether there is one is the parser's to say, and a fix is made or offered only once the parser has read the file with
 *  it. Counting decides alone where the language has no parser here. */
export async function damageOf(rel: string, before: string, after: string, syntax: SyntaxCheck | undefined, say: (trial: FixTrial) => string | undefined): Promise<{ refusal: string; text?: undefined } | { refusal?: undefined; text: string; note: string } | undefined> {
	const trial: FixTrial = {};
	const message = say(trial);
	if (!message) return undefined;
	const read = await readsFine(before, [after, ...(trial.text === undefined ? [] : [trial.text])], syntax);
	if (!read) return { refusal: message };
	if (read[0]!.fine) return undefined;
	if (trial.text !== undefined && trial.done && read[1]!.fine) return { text: trial.text, note: trial.done };
	const { line, error } = read[0]!;
	const seen = line ? ` ${languageOf(rel)?.name ?? "The"}'s parser stops at line ${line} of the result, \`${cut(after.split("\n")[line - 1] ?? "")}\`: ${error}.` : "";
	return { refusal: `${read[1] && !read[1].fine ? say({ skip: true }) ?? message : message}${seen}` };
}

/** An edit that touched only comments or blank lines, in words: the program does what it did before. */
export function sameProgram(rel: string, before: string, after: string): string | undefined {
	const code = languageOf(rel)?.withoutComments;
	if (!code || before === after) return undefined;
	const bare = (t: string) => code(t).split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
	return bare(before) === bare(after) ? "Only comments or blank lines changed: the program does exactly what it did before this edit." : undefined;
}
