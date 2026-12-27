/**
 * What an edit to a Java file is turned into before it is written. The harness corrects what has one certain answer (a
 * copy of the lines next to the edit, a regex escape Java does not have) and holds back an edit that would stop a file
 * from parsing. Measured on 260 recorded runs: 66 such edits were written, and each cost builds and repairs.
 */
import { escapeFix } from "../languages/java/compileHints";
import type { JavaSyntaxCheck } from "../languages/java/javaSyntax";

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

/** A copy of a neighbouring block that this edit made: `at` and `size` of the copy in `b`. One of the two was in the
 *  file before; both inside the new text are the model's own words and stay. */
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
	const c = changed(a, b);
	return pairs(b).find((p) => {
		const i = had.indexOf(p.key);
		if (i >= 0) { had.splice(i, 1); return false; }
		return p.at - p.size < c.from || p.at + p.size > c.to;
	});
}

const cut = (l: string) => (l.trim().length > 160 ? `${l.trim().slice(0, 157)}…` : l.trim());

export async function settleEdit(rel: string, before: string, after: string, syntax: JavaSyntaxCheck): Promise<Settled> {
	if (!rel.endsWith(".java") || before === after) return { text: after, notes: [] };
	const a = before.split("\n");
	let b = after.split("\n");
	const notes: string[] = [];

	// A regex escape written once where Java needs it twice. Only in a regex call, where doubling is the one reading, and
	// never beside a text block, whose quotes this does not follow.
	if (!after.includes('"""')) {
		const c = changed(a, b);
		b = b.map((l, i) => {
			const fix = i >= c.from && i < c.to ? escapeFix(l) : undefined;
			if (!fix?.regex) return l;
			notes.push(`Line ${i + 1} held ${[...new Set(fix.bad)].map((x) => `\`${x}\``).join(", ")}, an escape Java does not have; the harness wrote it as \`${cut(fix.line)}\`.`);
			return fix.line;
		});
	}

	const dropped = (() => {
		const copy = copiedBlock(a, b);
		return copy ? { copy, lines: [...b.slice(0, copy.at), ...b.slice(copy.at + copy.size)] } : undefined;
	})();
	const texts = [before, b.join("\n"), ...(dropped ? [dropped.lines.join("\n")] : [])];
	const found = await syntax(texts);
	let now = found?.[1];
	// The copy goes only when the parser agrees the file is no worse without it.
	if (dropped && found && found[2]!.count <= found[1]!.count) {
		if (texts[2] === before) return { text: before, notes, refusal: `Nothing was written: the lines this edit adds are already in ${rel}, right beside it (\`${cut(a.slice(dropped.copy.at - dropped.copy.size).find(isCode) ?? "")}\`).` };
		const { copy } = dropped;
		notes.push(`The edit left ${copy.size === 1 ? "a line" : `${copy.size} lines`} in the file twice (\`${cut(b.slice(copy.at, copy.at + copy.size).find(isCode) ?? b[copy.at]!)}\`); the harness kept one copy.`);
		b = dropped.lines;
		now = found[2];
	}
	const text = b.join("\n");
	// Only a file that parses is protected. A broken one takes any edit: refusing the way back is what traps a run.
	if (found && now && found[0]!.count === 0 && now.count > 0) {
		const line = now.line ? b[now.line - 1] : undefined;
		const fix = line ? escapeFix(line) : undefined;
		return {
			text, notes,
			refusal: `${WOULD_NOT_PARSE} ${rel} would no longer parse, and it does now. Line ${now.line ?? "?"} would be \`${cut(line ?? "")}\`: ${now.error ?? "syntax error"}.${fix ? ` With escapes Java has it is \`${cut(fix.line)}\`.` : ""}${now.count > 1 ? ` ${now.count - 1} more error${now.count === 2 ? "" : "s"} follow${now.count === 2 ? "s" : ""}.` : ""}`,
		};
	}
	return { text, notes };
}
