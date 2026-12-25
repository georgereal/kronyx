/**
 * Placeholders and thinking left in code (vscode-free). A write can compile while it still stubs the work or
 * carries the model's deliberation as comments: nemotron adv-v10-plan-r5 wrote 371 lines of which 88 were comments,
 * 20 of them "Actually…", "Let me re-read…", "Hmm…", ending in `return emptyList(); // placeholder` for the whole
 * .xlsx path. Deterministic shapes only: placeholder words in a comment, and first-person deliberation openers.
 */

const SOURCE = /\.(?:java|kt|scala|groovy|ts|tsx|js|jsx|mjs|cjs|py|go|rs|cs|swift|rb|php)$/i;
/** A comment's text: `// x`, `/* x`, ` * x`, `# x` (python/ruby), or a trailing `code; // x`. */
const COMMENT = /^\s*(?:\/\/+|\/\*+|\*(?!\/)|#(?![!{[]))\s?(.*)$/;
const TRAILING = /[;{})\]]\s*\/\/\s?(.*)$/;
const PLACEHOLDER = /\b(?:placeholder|todo|fixme|xxx|stub(?:bed)?|not (?:yet )?implemented|for now|come back to|temporary hack|dummy (?:value|data|impl\w*))\b/i;
const DELIBERATION = /^(?:actually\b|hmm+\b|wait\b|let me\b|let's\b|i think\b|i need\b|i realize\b|i'll\b|i should\b|i guess\b|maybe i\b|ok(?:ay)?,? so\b|on second thought|looking (?:at|more)\b.*\b(?:carefully|again)\b|re-?read)/i;

export interface Leftover {
	line: number;
	text: string;
	kind: "placeholder" | "deliberation" | "filler" | "noop" | "debug";
	/** For filler: what each default literal stands in for (`0 for lineNumber`). */
	detail?: string;
}

/** A default literal: what a call passes to make the build pass without the value (0, 0.0, -1, "", null, false). */
const DEFAULT_LITERAL = /^(?:-?0(?:\.0+)?[dDfFlL]?|-1|""|null|false|'\\0')$/;

/** The top-level arguments of the call whose `(` is at `open`, or undefined when it does not close on the line. */
function callArgs(line: string, open: number): string[] | undefined {
	const args: string[] = [];
	let depth = 0;
	let quote: string | undefined;
	let from = open + 1;
	for (let i = open; i < line.length; i++) {
		const ch = line[i]!;
		if (quote) {
			if (ch === "\\") i++;
			else if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if (ch === ")" || ch === "]" || ch === "}") {
			if (--depth === 0) {
				args.push(line.slice(from, i).trim());
				return args.filter((a, k) => a || k > 0);
			}
		} else if (ch === "," && depth === 1) {
			args.push(line.slice(from, i).trim());
			from = i + 1;
		}
	}
	return undefined;
}

/** Calls constructing a class this file declares that fill two or more parameters with default literals: values
 *  that make the build pass while carrying nothing (nemotron adv-v10-plan-r13: `new RowData(…, line, 0, 0, "")` for
 *  the new fields filesizeParse, lineNumber and rawFilesize, after the build named the missing constructor arguments). */
function fillerCalls(text: string, before: ReadonlySet<string>): Leftover[] {
	const ctors = new Map<string, string[][]>();
	for (const m of text.matchAll(/(?<!new\s+)\b([A-Z]\w*)\s*\(([^)]*)\)\s*(?:throws[^{]*)?\{/g)) {
		if (!new RegExp(`\\b(?:class|record)\\s+${m[1]}\\b`).test(text)) continue;
		const params = m[2]!.split(",").map((p) => p.trim().split(/\s+/).pop()!).filter(Boolean);
		ctors.set(m[1]!, [...(ctors.get(m[1]!) ?? []), params]);
	}
	const out: Leftover[] = [];
	text.split(/\r?\n/).forEach((raw, i) => {
		const line = raw.trim();
		if (!line || before.has(line)) return;
		for (const m of raw.matchAll(/\bnew\s+([A-Z]\w*)\s*\(/g)) {
			const options = ctors.get(m[1]!);
			const args = options && callArgs(raw, m.index! + m[0].length - 1);
			const params = args && options!.find((p) => p.length === args.length);
			if (!params) continue;
			const filled = args.map((a, k) => ({ a, name: params[k]! })).filter((x) => DEFAULT_LITERAL.test(x.a));
			if (filled.length >= 2) out.push({ line: i + 1, text: line, kind: "filler", detail: filled.map((x) => `${x.a} for ${x.name}`).join(", ") });
		}
	});
	return out;
}

/** Code that computes nothing: a ternary whose two branches are the same (`… == 0 ? 0 : 0`, nemotron adv-v10-plan-r16
 *  T10: it compiled and gave 0 for every row), and a loop whose body only skips or comments (r16's .xlsx reader looped
 *  over the printed rows and kept none). */
/** A line without its `//` comment; a `//` inside a string literal stays. */
function withoutLineComment(line: string): string {
	for (let k = 0; k < line.length; k++) {
		const ch = line[k];
		if (ch === '"' || ch === "'") {
			for (k++; k < line.length && line[k] !== ch; k++) if (line[k] === "\\") k++;
		} else if (ch === "/" && line[k + 1] === "/") return line.slice(0, k);
	}
	return line;
}

function noopCode(text: string, before: ReadonlySet<string>): Leftover[] {
	const out: Leftover[] = [];
	const lines = text.split(/\r?\n/);
	const code = lines.map((l) => l.replace(/\/\/.*$/, "").replace(/"(?:\\.|[^"\\])*"/g, '""'));
	code.forEach((c, i) => {
		const line = lines[i]!.trim();
		if (!line || before.has(line)) return;
		// Branches are compared with their string literals as written: blanked, `? "" : "s"` read as the same branch twice
		// (nemotron adv-v10-plan-r18: the plural of "duplicate" was flagged as computing nothing, and held its step open).
		const raw = withoutLineComment(lines[i]!);
		const same = /\?\s*((?:"(?:\\.|[^"\\])*"|[\w.()'-])+?)\s*:\s*((?:"(?:\\.|[^"\\])*"|[\w.()'-])+?)\s*[;),]/.exec(raw);
		if (same && same[1] === same[2]) out.push({ line: i + 1, text: line, kind: "noop", detail: `\`? ${same[1]} : ${same[2]}\` gives ${same[1]} either way` });
		// A branch switched off by a constant: its body never runs (r25 T9: `if (formatCsv)` became `if (false)`, and
		// --format=csv never worked).
		if (/\bif\s*\(\s*(?:false|true)\s*\)/.test(c)) out.push({ line: i + 1, text: line, kind: "noop", detail: /\(\s*false\s*\)/.test(c) ? "`if (false)` never runs its body" : "`if (true)` decides nothing" });
		if (/^\s*(?:for|while)\s*\(.*\)\s*\{\s*$/.test(c)) {
			let depth = 0;
			const body: string[] = [];
			for (let k = i; k < code.length; k++) {
				for (const ch of code[k]!) depth += ch === "{" ? 1 : ch === "}" ? -1 : 0;
				if (k > i) body.push(code[k]!.trim());
				if (depth <= 0 && k > i) break;
			}
			const stmts = body.slice(0, -1).filter((b) => b && !/^\*|^\/\*/.test(b));
			if (stmts.every((b) => /^(?:if\s*\(.*\)\s*)?continue;$/.test(b))) out.push({ line: i + 1, text: line, kind: "noop", detail: "the loop's body does nothing with each item" });
		}
	});
	return out;
}

/** A print the run added to look at a value: its text starts with DEBUG/DBG/TRACE (nemotron adv-v10-plan-r29 T25 left
 *  `System.err.println("DEBUG: ext=" + ext)` in the program, printed on every run). */
const DEBUG_PRINT = /\b(?:System\.(?:out|err)\.print\w*|console\.(?:log|debug|error|warn)|printf?|fmt\.(?:Print|Fprint)\w*|eprintln!|println!)\s*\(\s*(?:[\w.]+\s*,\s*)?f?"\s*\[?(?:DEBUG|DBG|TRACE)\b/i;

/** Marker lines of a source file. `original`, the file's text before the run, excludes markers it already had. */
export function leftoversIn(path: string, text: string, original?: string): Leftover[] {
	if (!SOURCE.test(path)) return [];
	const before = new Set((original ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
	const out: Leftover[] = /\.java$/i.test(path) ? [...fillerCalls(text, before), ...noopCode(text, before)] : [];
	text.split(/\r?\n/).forEach((raw, i) => {
		const line = raw.trim();
		if (!line || before.has(line)) return;
		if (DEBUG_PRINT.test(raw)) {
			out.push({ line: i + 1, text: line, kind: "debug" });
			return;
		}
		const comment = COMMENT.exec(raw)?.[1] ?? TRAILING.exec(raw)?.[1];
		if (comment === undefined) return;
		const body = comment.replace(/\*\/\s*$/, "").trim();
		if (PLACEHOLDER.test(body)) out.push({ line: i + 1, text: line, kind: "placeholder" });
		else if (DELIBERATION.test(body)) out.push({ line: i + 1, text: line, kind: "deliberation" });
	});
	return out;
}

/** The note for a file's leftovers: each line quoted, capped, with what to do. */
export function leftoversNote(path: string, found: readonly Leftover[]): string {
	const placeholders = found.filter((f) => f.kind === "placeholder");
	const thinking = found.filter((f) => f.kind === "deliberation");
	const filler = found.filter((f) => f.kind === "filler");
	const noop = found.filter((f) => f.kind === "noop");
	const debug = found.filter((f) => f.kind === "debug");
	const quote = (f: Leftover) => `  ${f.line}: ${f.text.length > 140 ? `${f.text.slice(0, 137)}…` : f.text}${f.detail ? `  — ${f.kind === "filler" ? "passes " : ""}${f.detail}` : ""}`;
	const shown = [...noop, ...filler, ...placeholders, ...debug, ...thinking].slice(0, 8);
	const more = found.length - shown.length;
	const parts = [
		noop.length ? `${noop.length} line${noop.length === 1 ? "" : "s"} of code that compute${noop.length === 1 ? "s" : ""} nothing` : "",
		filler.length ? `${filler.length} call${filler.length === 1 ? "" : "s"} filling constructor parameters with default values (0, "", null) instead of the real ones` : "",
		placeholders.length ? `${placeholders.length} placeholder${placeholders.length === 1 ? "" : "s"} (code that stands in for the work)` : "",
		debug.length ? `${debug.length} debug print${debug.length === 1 ? "" : "s"} (printed on every run, and not part of the output the request asks for)` : "",
		thinking.length ? `${thinking.length} comment line${thinking.length === 1 ? "" : "s"} of working-out (reasoning written into the file)` : "",
	].filter(Boolean).join(" and ");
	const fix = [
		noop.length ? "write what each of those lines should compute (a build that passes on them is not the behaviour)" : "",
		filler.length ? "pass the real value for each named parameter (the build passing does not make 0 or \"\" the value)" : "",
		placeholders.length ? "replace each placeholder with the real code" : "",
		debug.length ? "delete the debug prints" : "",
		thinking.length ? "delete the working-out comments; decide the open question in your reply or the plan, not in the file" : "",
	].filter(Boolean).join("; ");
	return `${path} now has ${parts}:\n${shown.map(quote).join("\n")}${more > 0 ? `\n  … ${more} more` : ""}\n${fix[0]!.toUpperCase()}${fix.slice(1)}. The board step for ${path} stays open while these lines are there.`;
}

/** A comment that asks and answers itself: "Determine max width for githuburl column? No, just print as-is." */
const SELF_ANSWER = /\?\s*(?:no|yes|nope|not needed)\b/i;
/** Reasoning words anywhere in a comment line, counted across a block. */
const REASONING = /\b(?:let me|let's|we need|we could|we can|i could|i need|i think|rethink|tricky|alternative(?:ly)?:?|actually|hmm|but (?:there|that|for|then|wait|the)|so the approach|the problem|a problem|wait|or\.\.\.|looking at)\b|\?\s*$|\.\.\.\s*$/i;

/** What `stripWorkingOut` removed from one text: the lines' count and the first few as written. */
export interface StrippedWorkingOut {
	text: string;
	removed: number;
	sample: string[];
}

/** Working-out removed from text a write is about to put in a file (nemotron adv-v10-plan-r15: 134 of 440 lines were
 *  comments, deliberation blocks like "// Actually we need to… / // Let's rethink: … / // Actually, re-reading…", and
 *  the file was re-sent every turn). A run of `//` comment lines goes when it holds a deliberation opener; a trailing
 *  `// Actually…` on a code line goes, the code stays. Lines in `keep` (the file's text before the run, and the text an
 *  edit replaces) are never touched, nor is code, javadoc or any comment without a deliberation opener. */
export function stripWorkingOut(path: string, text: string, keep: ReadonlySet<string>): StrippedWorkingOut {
	if (!SOURCE.test(path) || /\.py$|\.rb$/i.test(path)) return { text, removed: 0, sample: [] };
	const lines = text.split("\n");
	const out: string[] = [];
	const sample: string[] = [];
	let removed = 0;
	const lineComment = (l: string) => /^\s*\/\/(.*)$/.exec(l)?.[1];
	for (let i = 0; i < lines.length; ) {
		if (lineComment(lines[i]!) === undefined) {
			const raw = lines[i]!;
			const trailing = TRAILING.exec(raw);
			if (trailing && !keep.has(raw.trim()) && DELIBERATION.test(trailing[1]!.trim()) && !/["'`]/.test(raw.slice(raw.lastIndexOf("//")))) {
				const code = raw.slice(0, raw.lastIndexOf("//")).trimEnd();
				out.push(code);
				removed++;
				if (sample.length < 3) sample.push(raw.trim());
			} else out.push(raw);
			i++;
			continue;
		}
		// Blank lines inside a comment block belong to it (the model spaces its working-out into paragraphs).
		let j = i;
		for (;;) {
			while (j < lines.length && lineComment(lines[j]!) !== undefined) j++;
			let k = j;
			while (k < lines.length && !lines[k]!.trim()) k++;
			if (k > j && k < lines.length && lineComment(lines[k]!) !== undefined) j = k;
			else break;
		}
		const run = lines.slice(i, j);
		const fresh = run.every((l) => !l.trim() || !keep.has(l.trim()));
		const bodies = run.filter((l) => l.trim()).map((l) => lineComment(l)!.trim());
		const opener = bodies.some((b) => DELIBERATION.test(b) || SELF_ANSWER.test(b));
		// A longer block is working-out when several of its lines reason aloud, wherever the words fall in the line.
		const reasoning = bodies.length >= 3 && bodies.filter((b) => REASONING.test(b)).length >= 2;
		if (fresh && (opener || reasoning)) {
			removed += bodies.length;
			for (const b of run.filter((l) => l.trim())) if (sample.length < 3) sample.push(b.trim());
		} else out.push(...run);
		i = j;
	}
	return removed ? { text: out.join("\n"), removed, sample } : { text, removed: 0, sample: [] };
}

/** A write call's input with working-out comments taken out of the text it writes: write_file content, edit_file and
 *  file_editor new text, replace_lines and insert text. Lines the file had before the run (`original`) and the text an
 *  edit replaces are kept. Shared by the loop (before a write executes) and by replays of recorded runs, which must
 *  write what the run wrote, not what the model sent. */
export function stripWorkingOutInput(input: Record<string, unknown>, path: string, original: string | undefined): { input: Record<string, unknown>; removed: number; sample: string[] } {
	const keep = new Set((original ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
	let removed = 0;
	const sample: string[] = [];
	const clean = (text: unknown, replaced?: unknown): unknown => {
		if (typeof text !== "string") return text;
		const k = typeof replaced === "string" ? new Set([...keep, ...replaced.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)]) : keep;
		const r = stripWorkingOut(path, text, k);
		removed += r.removed;
		for (const l of r.sample) if (sample.length < 3) sample.push(l);
		return r.text;
	};
	const next: Record<string, unknown> = { ...input };
	for (const key of ["content", "new_text", "text", "file_text"]) if (key in next) next[key] = clean(next[key], key === "new_text" ? input.old_text : undefined);
	if ("new_str" in next) next.new_str = clean(next.new_str, input.old_str);
	if (Array.isArray(input.edits)) {
		next.edits = input.edits.map((e) => {
			if (!e || typeof e !== "object") return e;
			const ed = e as Record<string, unknown>;
			return { ...ed, ...("new_text" in ed ? { new_text: clean(ed.new_text, ed.old_text ?? ed.old_str) } : {}), ...("new_str" in ed ? { new_str: clean(ed.new_str, ed.old_str ?? ed.old_text) } : {}) };
		});
	}
	return { input: next, removed, sample };
}
