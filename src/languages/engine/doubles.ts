/**
 * Code an edit left in a file twice (vscode-free, pure, in any language): a type or function declared again beside the old
 * one, or the body of one that lost its first line. solar excel-solar-r7 T11-T20 wrote a class again instead of replacing
 * it and spent ten turns on what that left: "class X is already defined" and "reached end of file" had no word on which
 * lines were the copy.
 */
import type { BuildError, BuildHint, ReadText, SourcePast } from "../types";

export interface Lines { from: number; to: number }
export interface Doubled { name: string; first: Lines; second: Lines; same: boolean }

/** How a language writes declarations. `overloads`: one name may stand for several functions with other parameter types.
 *  `indented`: a block is what is indented below its line. */
export interface Declares {
	overloads?: boolean;
	indented?: boolean;
	/** Method names the language's own types have: a call of one says nothing about whose method it is. */
	common?: readonly string[];
	/** Methods of its own types that change the object they are called on. */
	inPlace?: readonly string[];
}

const bare = (s: string) => s.replace(/\s+/g, "");
const isComment = (l: string) => /^\s*(?:\/\/|\/\*|\*|#(?!\w+!?\[))/.test(l);
const esc = (s: string) => s.replace(/[$]/g, "\\$&");

/** The text with what is in strings and comments blanked, lines and columns kept. `mark` stands for a string's text where a
 *  reader has to see that there is one; `code` keeps what a string works out (`${…}`, `{…}` in an f-string). */
export function blanked(text: string, indented: boolean, mark = " ", code = false): string {
	const re = indented
		? /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g
		: /"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
	return text.replace(re, (m, at: number) => {
		const blank = m.replace(/[^\n]/g, /^["'`]/.test(m) ? mark : " ");
		const hole = !code ? undefined : m[0] === "`" ? /\$\{/g : indented && /^["']/.test(m) && /\b[rR]?[fF][rR]?$/.test(text.slice(Math.max(0, at - 3), at)) ? /(?<!\{)\{(?!\{)/g : undefined;
		if (!hole) return blank;
		let out = blank;
		for (const h of m.matchAll(hole)) {
			const from = h.index + h[0].length;
			let d = 1, to = from;
			for (; to < m.length; to++) { if (m[to] === "{") d++; else if (m[to] === "}" && --d === 0) break; }
			if (d === 0) out = out.slice(0, from) + blanked(m.slice(from, to), indented, mark, true) + out.slice(to);
		}
		return out;
	});
}

const TYPE = /^\s*(?:[\w@]+\s+)*(?:class|interface|enum|record|struct|trait)\s+([A-Za-z_$][\w$]*)/;
const DEF = /^\s*(?:async\s+)?def\s+(\w+)\s*\(/;
const FUNCTION = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)\s*(?:<[^>]*>)?\(/;
const METHOD = /^\s*((?:[\w$<>[\],.?@]+\s+)*)([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\(/;
const NOT_A_NAME = /^(?:if|for|while|switch|catch|return|new|throw|else|do|try|synchronized|await|yield|typeof|with|case|super|this|function|in|of|delete)$/;

export interface Found { name: string; key: string; at: Lines; scope: number; marked: boolean; type: boolean; /** The line with its name. */ line: number; /** What stands in its brackets; undefined for a type. */ params?: string }

/** What stands in the first brackets from a line on. */
function paramsAt(code: readonly string[], i: number): string {
	const rest = code.slice(i, i + 40).join("\n");
	const from = rest.indexOf("(");
	let d = 0;
	for (let k = from; k >= 0 && k < rest.length; k++) { if ("([{".includes(rest[k]!)) d++; else if (")]}".includes(rest[k]!) && --d === 0) return rest.slice(from + 1, k); }
	return "";
}

/** Every declaration that has a body, with its comments and annotations. */
export function declarations(text: string, how: Declares): Found[] {
	const lines = text.split("\n");
	const code = blanked(text, !!how.indented).split("\n");
	const depth = (l: string) => /^[ \t]*/.exec(l)![0].length;
	const above = (i: number) => { let n = i; while (n > 0 && (isComment(lines[n - 1]!) || /^\s*@[\w.]+(?:\(.*\))?\s*$/.test(lines[n - 1]!))) n--; return n; };
	const out: Found[] = [];
	const open: number[] = [];
	for (let i = 0; i < code.length; i++) {
		const l = code[i]!;
		const type = TYPE.exec(l);
		const fn = type ? undefined : how.indented ? DEF.exec(l) : FUNCTION.exec(l);
		const method = type || fn || how.indented ? undefined : METHOD.exec(l);
		const name = type?.[1] ?? fn?.[1] ?? (method && !NOT_A_NAME.test(method[2]!) && !method[1]!.trim().split(/\s+/).some((w) => w !== "synchronized" && NOT_A_NAME.test(w)) ? method[2] : undefined);
		if (name) {
			let to: number | undefined;
			let params = "";
			let scope = open.at(-1) ?? -1;
			if (how.indented) {
				const own = depth(l);
				scope = -1;
				for (let k = i - 1; k >= 0; k--) if (code[k]!.trim() && depth(code[k]!) < own) { scope = k; break; }
				to = i;
				for (let k = i + 1; k < code.length; k++) if (code[k]!.trim()) { if (depth(code[k]!) <= own && !/^\s*[)\]]/.test(code[k]!)) break; to = k; }
				if (to === i) to = undefined;
			} else {
				const rest = code.slice(i).join("\n");
				const start = type ? type[0].length : rest.indexOf("(");
				let k = start;
				if (!type) {
					let d = 0;
					for (; k < rest.length; k++) { if (rest[k] === "(") d++; else if (rest[k] === ")" && --d === 0) break; }
					params = rest.slice(start + 1, k);
					k++;
				}
				const brace = rest.indexOf("{", k);
				// A call ends in `;` or `)`; a declaration has only its type or `throws` before the body.
				if (brace >= 0 && (type ? !/[;}]/.test(rest.slice(k, brace)) : /^\s*(?:(?::|throws\b)[^;(){}=]*)?$/.test(rest.slice(k, brace)))) {
					let d = 0;
					for (let c = brace; c < rest.length; c++) { if (rest[c] === "{") d++; else if (rest[c] === "}" && --d === 0) { to = i + rest.slice(0, c).split("\n").length - 1; break; } }
				}
			}
			if (to !== undefined) {
				const from = above(i);
				const types = how.overloads ? params.replace(/@\w+(?:\([^)]*\))?\s*|\bfinal\s+/g, "").split(/,(?![^<]*>)/).map((p) => bare(p.trim().replace(/\s+\w+$/, ""))).join(",") : "";
				const mods = how.overloads ? "" : (/\b(?:get|set|static)\b/g.exec(method?.[1] ?? "")?.[0] ?? "");
				out.push({ name, key: `${type ? "type" : "function"} ${mods} ${name}(${types})`, at: { from: from + 1, to: to + 1 }, scope, type: !!type, line: i + 1, ...(type ? {} : { params: how.indented ? paramsAt(code, i) : params }), marked: !!how.indented && lines.slice(from, i).some((x) => /^\s*@/.test(x)) });
			}
		}
		for (const c of l) if (c === "{") open.push(i); else if (c === "}") open.pop();
	}
	return out;
}

/** Declarations of one name in one place, in the order they stand. */
export function doubled(text: string, how: Declares): Doubled[] {
	const all = declarations(text.replace(/\r\n/g, "\n"), how);
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const body = (r: Lines) => bare(lines.slice(r.from - 1, r.to).filter((l) => !isComment(l)).join("\n"));
	const out: Doubled[] = [];
	all.forEach((b, i) => {
		// A decorator can make the second one a part of the first (a setter, an overload).
		const a = b.marked ? undefined : all.slice(0, i).reverse().find((x) => x.key === b.key && x.scope === b.scope && !x.marked && x.at.to < b.at.from);
		if (a) out.push({ name: b.name, first: a.at, second: b.at, same: body(a.at) === body(b.at) });
	});
	return out;
}

const span = (r: Lines) => (r.from === r.to ? `line ${r.from}` : `lines ${r.from}-${r.to}`);

/** Which lines hold it, how the two differ, and which goes. Lines to delete are named as such only when both read the same. */
export function sayDoubled(d: Doubled, text: string, before?: string): string {
	const said = `\`${d.name}\` is declared twice here: on ${span(d.first)} and on ${span(d.second)}.`;
	const drop = (r: Lines) => `replace_lines (start_line ${r.from}, end_line ${r.to}, new_text "")`;
	if (d.same) return `${said} Both read the same. Delete lines ${d.second.from}-${d.second.to} with ${drop(d.second)}.`;
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const code = (r: Lines) => lines.slice(r.from - 1, r.to).filter((l) => l.trim() && !isComment(l) && /\w/.test(l)).map((l) => l.trim());
	const [a, b] = [code(d.first), code(d.second)];
	const only = (x: string[], y: string[]) => { const has = new Set(y.map(bare)); return x.filter((l) => !has.has(bare(l))).slice(0, 3).map((l) => `\`${l.length > 100 ? `${l.slice(0, 99)}…` : l}\``).join(", "); };
	const [inA, inB] = [only(a, b), only(b, a)];
	const differ = `${inA ? ` Only the first has ${inA}.` : ""}${inB ? ` Only the second has ${inB}.` : ""}`;
	const was = before === undefined ? undefined : bare(before.split(/\r?\n/).filter((l) => !isComment(l)).join("\n"));
	const old = was === undefined ? [] : [d.first, d.second].filter((r) => was.includes(bare(lines.slice(r.from - 1, r.to).filter((l) => !isComment(l)).join("\n"))));
	const which = old.length === 1
		? ` The one on ${span(old[0]!)} was there before your last edit, which added the other. When the new one replaces it, take the old one out: ${drop(old[0]!)}.`
		: ` Keep the one that does what is asked and take the other out whole: ${drop(d.first)} for the first, ${drop(d.second)} for the second.`;
	return `${said}${differ}${which}`;
}

/** Code lines without their blanks, as one string, with the line each character is on. */
function stream(lines: readonly string[]): { text: string; at: number[]; start: Map<number, number>; end: Map<number, number> } {
	let text = "";
	const at: number[] = [];
	const start = new Map<number, number>(), end = new Map<number, number>();
	lines.forEach((l, i) => {
		const s = isComment(l) ? "" : bare(l);
		if (!s) return;
		start.set(i + 1, text.length);
		text += s;
		end.set(i + 1, text.length);
		for (let k = 0; k < s.length; k++) at.push(i + 1);
	});
	return { text, at, start, end };
}

/** At least this much code, so two lines that happen to be alike are no copy. */
const COPY_LINES = 6;
const COPY_CHARS = 160;

/** What a parser says of code that stands where it cannot. */
const MISPLACED = /\bexpected\b|\bunexpected\b|\billegal start\b|\borphaned\b|\bnot a statement\b|\bend of file\b/i;
const misplaced = (e: Pick<BuildError, "message">) => MISPLACED.test(e.message) && !/\barguments?\b/i.test(e.message);

/** For each line, the lines that open the blocks it stands in, the outermost first. */
function blocks(code: readonly string[], indented: boolean): number[][] {
	const open: number[] = [];
	const depth = (l: string) => /^\s*/.exec(l)![0].length;
	return code.map((l, i) => {
		if (indented) {
			if (l.trim()) { while (open.length && depth(code[open.at(-1)!]!) >= depth(l)) open.pop(); }
			const at = [...open];
			if (/:\s*$/.test(l)) open.push(i);
			return at;
		}
		const at = [...open];
		for (const c of l) if (c === "{") open.push(i); else if (c === "}") open.pop();
		return at;
	});
}

/** Lines that stand in the file twice, however they are wrapped: the longest such block one of `errors` is in. Only what
 *  the body of a removed class or function leaves: it stands in the block around the one that has the other copy, and in
 *  no function. Two tests may well begin with the same ten lines (adv-solar-v20-r1, csv-solar-v6-r1). */
export function copiedLines(text: string, errors: readonly Pick<BuildError, "line" | "message">[], indented = false): { copy: Lines; of: Lines } | undefined {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const code = blanked(lines.join("\n"), indented).split("\n");
	const s = stream(lines);
	const within = blocks(code, indented);
	const left = (from: number, to: number, of: number) => {
		const [a, b] = [within[from - 1]!, within[of - 1]!];
		return a.length < b.length && a.every((x, i) => x === b[i] && (TYPE.test(code[x]!) || TYPE.test(code[x - 1] ?? "")))
			// Statements may stand outside every block in some languages.
			&& errors.some((e) => e.line >= from && e.line <= to && (a.length > 0 || misplaced(e)));
	};
	let best: { copy: Lines; of: Lines; size: number } | undefined;
	for (const [from, a] of s.start) {
		if (best && from <= best.copy.to && from >= best.copy.from) continue;
		const head = s.text.slice(a, a + 24);
		if (head.length < 24) continue;
		for (let b = s.text.indexOf(head); b >= 0; b = s.text.indexOf(head, b + 1)) {
			if (b === a) continue;
			let n = head.length;
			const room = b > a ? b - a : a - b;
			while (n < room && a + n < s.text.length && b + n < s.text.length && s.text[a + n] === s.text[b + n]) n++;
			// Whole lines, with every block they open closed again.
			let to = 0, depth = 0;
			for (let l = from; l <= lines.length; l++) {
				const e = s.end.get(l);
				if (e !== undefined && e > a + n) break;
				for (const c of code[l - 1]!) { if (c === "{") depth++; else if (c === "}") depth--; }
				if (depth < 0) break;
				if (depth === 0 && e !== undefined) to = l;
			}
			const size = to ? s.end.get(to)! - a : 0;
			if (size < COPY_CHARS || (best && size <= best.size)) continue;
			let count = 0;
			for (let l = from; l <= to; l++) if (s.end.has(l)) count++;
			if (count < COPY_LINES || !left(from, to, s.at[b]!)) continue;
			const of = { from: s.at[b]!, to: s.at[b + size - 1]! };
			// The other one is as broken, or this is the part that has an error of its own.
			if (errors.some((e) => e.line >= of.from && e.line <= of.to)) continue;
			best = { copy: { from, to }, of, size };
		}
	}
	return best && { copy: best.copy, of: best.of };
}

/** Where a piece of code stands in the text, however it is wrapped. */
export function whereIs(text: string, piece: string): Lines | undefined {
	const s = stream(text.replace(/\r\n/g, "\n").split("\n"));
	const want = stream(piece.split("\n")).text;
	const at = want.length >= COPY_CHARS ? s.text.indexOf(want) : -1;
	return at < 0 ? undefined : { from: s.at[at]!, to: s.at[at + want.length - 1]! };
}

/** The text with the one `}` its end lacks. Only when every other block ends where it began and the one still open is the
 *  outermost, so there is no other place for it. */
export function withLastBrace(text: string): string | undefined {
	const code = blanked(text.replace(/\r\n/g, "\n"), false).split("\n");
	const depth = (l: string) => /^[ \t]*/.exec(l)![0];
	// A header over several lines closes at the indentation of its first.
	const starts = (i: number) => { let n = i; while (n > 0 && code[n - 1]!.trim() && !/[;{}]\s*$/.test(code[n - 1]!)) n--; return n; };
	const open: number[] = [];
	for (const [i, l] of code.entries()) {
		for (let k = 0; k < l.length; k++) {
			if (l[k] === "{") open.push(i);
			else if (l[k] === "}") {
				const from = open.pop();
				if (from === undefined || (!l.slice(0, k).trim() && !code.slice(starts(from), from + 1).some((x) => depth(x) === depth(l)))) return undefined;
			}
		}
	}
	return open.length === 1 && depth(code[starts(open[0]!)]!) === "" ? `${text.replace(/\s*$/, "")}\n}\n` : undefined;
}

const DEFINED_TWICE = /\balready (?:been )?(?:defined|declared)\b|\bDuplicate (?:identifier|function implementation|class)\b|\bCannot redeclare\b/;

/** The hints of a build, with the lines an edit left twice named in place of what follows from them. */
export function withDoubled(hints: readonly BuildHint[], errors: readonly BuildError[], how: (path: string) => Declares | undefined, readText: ReadText, past: SourcePast | undefined, max: number): BuildHint[] {
	let out = [...hints];
	const lead: BuildHint[] = [];
	for (const path of new Set(errors.map((e) => e.path))) {
		const text = readText(path);
		const as = how(path);
		if (text === undefined || !as) continue;
		const mine = errors.filter((e) => e.path === path);
		const source = (line: number) => text.split(/\r?\n/)[line - 1]?.trim().slice(0, 160);
		const say = (e: BuildError, fix: string, covers: (line: number) => boolean) => {
			const also = [...new Set(mine.filter((x) => x !== e && covers(x.line) && x.line !== e.line).map((x) => x.line))];
			const src = source(e.line);
			lead.push({ path, line: e.line, error: e.message.split("\n")[0]!, fix, ...(also.length ? { also } : {}), ...(src ? { source: src } : {}) });
			out = out.filter((h) => h.path !== path || !(h.line === e.line || covers(h.line)));
		};
		let left = mine;
		for (const d of doubled(text, as)) {
			const inside = (r: Lines) => (l: number) => l >= r.from && l <= r.to;
			const e = left.find((x) => DEFINED_TWICE.test(x.message) && inside(d.second)(x.line) && new RegExp(`(?<![\\w$])${esc(d.name)}(?![\\w$])`).test(source(x.line) ?? ""));
			if (!e) continue;
			// Some compilers report both places.
			const other = left.find((x) => DEFINED_TWICE.test(x.message) && inside(d.first)(x.line));
			say(e, sayDoubled(d, text, past?.before?.(path)), (l) => (d.same ? inside(d.second)(l) : false) || l === other?.line);
			left = left.filter((x) => x !== e && x !== other);
		}
		const c = lead.some((h) => h.path === path) ? undefined : copiedLines(text, mine, as.indented);
		if (c) {
			const inside = (l: number) => l >= c.copy.from && l <= c.copy.to;
			say(mine.find((e) => inside(e.line))!, `Lines ${c.copy.from}-${c.copy.to} are a second copy of the code on lines ${c.of.from}-${c.of.to}, left over from an edit. Delete lines ${c.copy.from}-${c.copy.to} with replace_lines (start_line ${c.copy.from}, end_line ${c.copy.to}, new_text "").`, inside);
		}
	}
	return [...lead, ...out].slice(0, max);
}
