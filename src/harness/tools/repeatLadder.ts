/**
 * What to say when a failure is back after another edit (vscode-free). Saying the same thing again did not work: in the
 * recorded runs, 38 of 51 repeated failures got the same Next with a new counter, one of them for 8 builds
 * (nemotron adv-pkg-r39). From the third round on, each round takes a different approach:
 *
 *   block  replace the code that makes the result as one block, shown with its line numbers
 *   aside  leave this failure for one round and work on another failing check
 *   core   what Next says anyway: the traced value, the hint, or the whole file sent once
 */
import { blankStringsAndComments } from "./requirementCheck";

/** Small edits are the first thing to try; from this round they are not the thing to repeat. */
export const LADDER_FROM = 3;

export type Rung = "block" | "aside" | "core";

/** The approach for a round. Neighbouring rounds always differ. */
export function rungFor(round: number, canSetAside: boolean): Rung {
	if (round < LADDER_FROM) return "core";
	const k = round - LADDER_FROM;
	return canSetAside ? (["block", "aside", "core"] as const)[k % 3]! : k % 2 === 0 ? "block" : "core";
}

/** Counts the rounds a failure has lasted: its results since it last changed, one per edit between them. */
export function roundsOf(results: ReadonlyArray<{ seq: number; failure: string | undefined }>, writeSeqs: readonly number[]): number {
	const last = results.at(-1);
	if (!last?.failure) return 0;
	let rounds = 1;
	let from = last.seq;
	for (let i = results.length - 2; i >= 0 && results[i]!.failure === last.failure; i--) {
		const at = results[i]!.seq;
		if (writeSeqs.some((w) => w > at && w < from)) {
			rounds++;
			from = at;
		}
	}
	return rounds;
}

/** A block of this many lines or fewer says too little to be the thing to replace. */
const SMALL = 5;
/** How far the statements around a line reach, each way. */
const AROUND = 15;

export interface Block { from: number; to: number }

/** The same where indentation makes the blocks: a header that ends in `:` with all that is indented under it. */
function indentedBlock(lines: readonly string[], line: number, max: number): Block | undefined {
	const depth = (l: string) => /^\s*/.exec(l)![0].length;
	const blocks: Block[] = [];
	let at = line;
	let inner = depth(lines[line - 1] ?? "") + 1;
	for (; at >= 1; at--) {
		const l = lines[at - 1]!;
		if (!l.trim() || depth(l) >= inner) continue;
		if (at !== line) inner = depth(l);
		if (/:\s*(?:#.*)?$/.test(l) && !/^\s*#/.test(l)) {
			let to = at;
			for (let n = at + 1; n <= lines.length && (!lines[n - 1]!.trim() || depth(lines[n - 1]!) > depth(l)); n++) if (lines[n - 1]!.trim()) to = n;
			if (to >= line && to > at && to - at < max) blocks.push({ from: at, to });
		}
		inner = depth(l);
		if (!inner) break;
	}
	return blocks.sort((a, b) => b.to - b.from - (a.to - a.from))[0];
}

/** The largest brace block around a line that is at most `max` lines and can be replaced on its own: it closes only
 *  what it opens, so `} else {` is taken with its `if`. */
export function blockAround(source: string, line: number, max = 60): Block | undefined {
	const code = blankStringsAndComments(source).split("\n");
	if (!code.some((l) => /\{\s*$/.test(l)) && code.some((l) => /:\s*(?:#.*)?$/.test(l))) return indentedBlock(source.split("\n"), line, max);
	const open: number[] = [];
	const blocks: Block[] = [];
	code.forEach((text, i) => {
		for (const ch of text) {
			if (ch === "{") open.push(i + 1);
			else if (ch === "}") {
				const from = open.pop();
				if (from !== undefined && from <= line && i + 1 >= line) blocks.push({ from, to: i + 1 });
			}
		}
	});
	const whole = (b: Block): boolean => {
		let depth = 0;
		for (const ch of code.slice(b.from - 1, b.to).join("\n")) {
			if (ch === "{") depth++;
			else if (ch === "}" && --depth < 0) return false;
		}
		return depth === 0;
	};
	// A block that starts on `} else {` grows upward to the statement it belongs to.
	const grown = blocks.flatMap((b) => {
		for (let from = b.from; from >= 1 && b.to - from < max; from--) if (whole({ from, to: b.to })) return [{ from, to: b.to }];
		return [];
	});
	const fits = grown.filter((b) => b.to > b.from && b.to - b.from < max).sort((a, b) => b.to - b.from - (a.to - a.from))[0];
	if (fits && fits.to - fits.from >= SMALL) return fits;
	// A long main: its own block is too long to send, and the block inside it is a line or two. The whole
	// statements around the line go together instead.
	const lines = source.split("\n");
	const inBody = (n: number) => n >= 1 && n <= lines.length;
	// A range that ends on the last statement of a block around it, without the block's `}`, is left out: its `return` was
	// taken for a part of the piece to rewrite, and was gone (nemotron tiers-r7-node-settings T18: three turns).
	const cuts = (to: number) => { let n = to; while (n < code.length && !code[n]!.trim()) n++; return /^\s*\}/.test(code[n] ?? ""); };
	const own = fits;
	let near = fits;
	for (const whatever of [false, true]) {
	if (near && whatever) break;
	for (let from = line; inBody(from) && line - from <= AROUND; from--) {
		for (let to = Math.max(line, from + 1); inBody(to) && to - line <= AROUND; to++) {
			// Whole statements: each side ends one, or is blank.
			const ends = (n: number) => !inBody(n) || !code[n - 1]!.trim() || /[;{}]\s*$/.test(code[n - 1]!);
			if (!lines[from - 1]!.trim() || !lines[to - 1]!.trim() || !ends(from - 1) || !ends(to)) continue;
			if (whole({ from, to }) && (whatever || !cuts(to) || to === own?.to) && to - from < max && (!near || to - from > near.to - near.from)) near = { from, to };
		}
	}
	}
	return near;
}

/** Words of a failing check that its code would hold: its options, and the plain words of the text it lacks. */
export function wordsOf(command: string, reason: string): string[] {
	const flags = [...command.matchAll(/(?<![\w-])--([a-z][\w-]*)(?:=([a-z]\w*))?/gi)].flatMap((m) => [m[1]!, ...(m[2] ? [m[2]] : [])]);
	const quoted = [...reason.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!).filter((t) => !t.includes("://"));
	const said = quoted.flatMap((t) => t.match(/[A-Za-z]{5,}/g) ?? []);
	return [...new Set([...said, ...flags].map((w) => w.toLowerCase()))];
}

/** Reading an option off the command line is seldom what is wrong with its result; using it is (nemotron adv-pkg-r42:
 *  `--sort=size` was read right at line 44 and sorted the wrong way round at line 114). */
const READS_ARGS = /\bargs?\b|"--/;

/** The line that most likely makes the result: it holds a string literal, and most of the check's words, in the literal
 *  or in the code beside it. */
export function lineFor(source: string, words: readonly string[]): number | undefined {
	let best: { line: number; score: number } | undefined;
	// The loop that reads the arguments: everything in it is reading, whatever each line says.
	const reading: Block[] = [];
	const open: Array<{ line: number; args: boolean }> = [];
	blankStringsAndComments(source).split("\n").forEach((text, i) => {
		for (const ch of text) {
			if (ch === "{") open.push({ line: i + 1, args: /\b(?:for|while)\b.*\bargs\b/.test(text) });
			else if (ch === "}") {
				const b = open.pop();
				if (b?.args) reading.push({ from: b.line, to: i + 1 });
			}
		}
	});
	source.split("\n").forEach((text, i) => {
		if (/^\s*(?:\/\/|\*|\/\*)/.test(text)) return;
		const literals = (text.match(/"(?:[^"\\]|\\.)*"/g) ?? []).join(" ").toLowerCase();
		if (!words.some((w) => literals.includes(w))) return;
		const all = text.toLowerCase();
		// Earlier words weigh more: the missing text itself comes before the options of the command.
		const score = words.reduce((n, w, k) => n + (all.includes(w) ? words.length - k + (/\bprint(?:ln|f)?\b/.test(text) ? 1 : 0) : 0), 0) * (READS_ARGS.test(text) || reading.some((b) => i + 1 >= b.from && i + 1 <= b.to) || /^\s*case\b/.test(text) || /\berror\b/.test(literals) ? 0.4 : 1);
		if (score > 0 && (!best || score > best.score)) best = { line: i + 1, score };
	});
	return best?.line;
}

/** Where to look when no literal holds the check's words: the loop that reads the arguments for a failure about an
 *  option, else the print whose text made what the run showed, by its words or by its punctuation (`[%s](%s),%s` for
 *  `[alpha](https://…),alpha`). Undefined when nothing matches: a guess would send the edit to the wrong code. */
export function fallbackLine(source: string, aboutOption: boolean, printed: string): number | undefined {
	const code = blankStringsAndComments(source).split("\n");
	if (aboutOption) {
		const at = code.findIndex((l) => /\b(?:for|while)\b.*\b(?:args|argv)\b/.test(l));
		if (at >= 0) return at + 1;
	}
	const words = [...new Set((printed.replace(/\S*:\/\/\S*/g, " ").match(/[A-Za-z]{5,}/g) ?? []).map((w) => w.toLowerCase()))];
	const marks = [...new Set(printed.match(/[^\w\s.:/\\"'-]{2,}/g) ?? [])];
	let best: { line: number; score: number } | undefined;
	source.split("\n").forEach((text, i) => {
		if (!code[i]!.trim()) return;
		const literals = (text.match(/"(?:[^"\\]|\\.)*"/g) ?? []).join(" ").toLowerCase();
		const score = words.filter((w) => literals.includes(w)).length * 2 + marks.filter((m) => literals.includes(m)).length;
		if (score > 0 && (!best || score > best.score)) best = { line: i + 1, score };
	});
	return best?.line;
}

export function renderBlock(source: string, b: Block): string {
	const width = String(b.to).length;
	return source.split("\n").slice(b.from - 1, b.to).map((l, i) => `${String(b.from + i).padStart(width)}| ${l}`).join("\n");
}
