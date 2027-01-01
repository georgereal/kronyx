/**
 * Why a run printed what it printed (vscode-free). Starting at the output that is wrong, the recorded run (`runTrace.ts`) is
 * walked backwards: the line that printed it, the lines that set the values it used, the conditions they passed. What comes
 * out is a short list of lines that ran, each with the values it had: facts of this run, not a reading of the source.
 */
import { blankStringsAndComments } from "../../harness/tools/requirementCheck";
import { hidesError, hidingBlock, renderHidden } from "../engine/hidden";
import type { RunTrace, TraceStep } from "./runTrace";

export interface Wanted { /** Every line the run should print, in order. */ lines: readonly string[]; /** Nothing else may be printed. */ exact?: boolean; /** Parts of lines the run did print as it should: a line with one of them is not followed. */ fine?: readonly string[]; exit?: "zero" | "nonzero"; exitCode?: number; /** The text of the run's input files; undefined when not all of it is known. */ data?: string }
export interface SourceText { path: string; text: string }

const MAX_LINES = 9;
/** How many it goes through before the ones to show are chosen. */
const COLLECT = 24;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const words = (s: string) => s.match(/[\p{L}\p{N}][\p{L}\p{N}_.-]*[\p{L}\p{N}]|[\p{L}\p{N}]/gu) ?? [];
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plain = (v: string) => v.replace(/#\d+/g, "");
/** What an object holds, without what its class and fields are called: `Trip{line="B2"}` has nothing to do with "line 4". */
const unnamed = (v: string) => (v.includes("{") ? v.replace(/(?<=[{ ])[A-Za-z_$][\w$]*=/g, "").replace(/\b[A-Z][\w$]*\{/g, "{") : v);
const holds = (text: string, word: string, v = unnamed(text)) => new RegExp(`(?<![\\p{L}\\p{N}_])${esc(word)}(?![\\p{L}\\p{N}_])`, "u").test(v);

/** A source with what a line needs to be read: the statement on it, and the conditions that decide whether it runs. */
class Source {
	readonly lines: string[];
	readonly code: string[];
	constructor(readonly name: string, text: string) {
		this.lines = text.split("\n");
		this.code = blankStringsAndComments(text).split("\n");
	}
	/** The statement that starts on a line, over all its lines. */
	statement(n: number, code = false): string {
		// One stage of a chain on its own: only a lambda in it stops there.
		if (/^\s*\./.test(this.code[n - 1]!)) {
			let out = "";
			let depth = 0;
			for (let i = n - 1; i < Math.min(this.lines.length, n + 7); i++) { out += `${out ? " " : ""}${(code ? this.code : this.lines)[i]!.trim()}`; for (const c of this.code[i]!) depth += c === "(" ? 1 : c === ")" ? -1 : 0; if (depth <= 0) break; }
			return out;
		}
		while (n > 1 && /^\s*(?:\+|\?|:|&&|\|\|)/.test(this.code[n - 1]!)) n--;
		let depth = 0;
		let out = "";
		for (let i = n - 1; i < Math.min(this.lines.length, n + 7); i++) {
			out += `${out ? " " : ""}${(code ? this.code : this.lines)[i]!.trim()}`;
			for (const c of this.code[i]!) depth += c === "(" ? 1 : c === ")" ? -1 : 0;
			if (depth <= 0 && /[;{}]\s*$/.test(this.code[i]!)) break;
		}
		return out;
	}
	/** The line a statement starts on, for one of its lines: a chain's stages, an argument list that goes on below. */
	first(n: number): number {
		for (let k = n; k > Math.max(1, n - 12); k--) {
			if (/^\s*(?:\.|\+|\?|:|&&|\|\|)/.test(this.code[k - 1]!)) continue;
			let depth = 0;
			for (const c of this.code.slice(k - 1, n - 1).join("\n")) depth += c === "(" ? 1 : c === ")" ? -1 : 0;
			if (k === n || depth > 0 || /^\s*(?:\.|\+|\?|:|&&|\|\|)/.test(this.code[k]!)) {
				let open = 0;
				for (let j = k - 2; j >= Math.max(0, k - 10) && !/[;{}]\s*$/.test(this.code[j]!); j--) { for (const c of this.code[j]!) open += c === "(" ? 1 : c === ")" ? -1 : 0; if (open > 0) return this.first(j + 1); }
				return k;
			}
		}
		return n;
	}
	/** The line a statement ends on. */
	last(n: number): number {
		let depth = 0;
		for (let i = n - 1; i < Math.min(this.code.length, n + 14); i++) {
			for (const c of this.code[i]!) depth += c === "(" ? 1 : c === ")" ? -1 : 0;
			if (depth <= 0 && /[;{}]\s*$/.test(this.code[i]!)) return i + 1;
		}
		return n;
	}
	/** Condition lines around a line, nearest first (an else branch gives its whole chain), and the ones before it whose block
	 *  leaves (`continue`, `return`, …) when they hold. */
	conditions(n: number): { around: number[]; guards: number[]; loops: number[] } {
		const around: number[] = [];
		const guards: number[] = [];
		const loops: number[] = [];
		let closed = 0;
		let left = false;
		if (/^\s*(?:\}\s*else\s+)?if\s*\(.*\)\s*\S/.test(this.code[n - 1] ?? "") && !/\{\s*$/.test(this.code[n - 1]!)) around.push(n);
		const above = this.code[n - 2] ?? "";
		if (/^\s*(?:\}\s*else\s+)?(?:if|while)\s*\(.*\)\s*$/.test(above)) around.push(n - 1);
		for (let i = n - 2; i >= 0; i--) {
			const l = this.code[i]!;
			const opens = (l.match(/\{/g) ?? []).length;
			const closes = (l.match(/\}/g) ?? []).length;
			const isIf = /\bif\s*\(/.test(l);
			// `} else if (x) {` ends one block and starts another at the same depth.
			if (/^\s*\}\s*else\b/.test(l) && opens === 1 && closes === 1) {
				if (closed === 0) { if (isIf) around.push(i + 1); this.chain(i, around); closed = 0; let d = 0; for (; i >= 0; i--) { d += (this.code[i]!.match(/\}/g) ?? []).length - (this.code[i]!.match(/\{/g) ?? []).length; if (d < 0 || (d === 0 && /^\s*if\b/.test(this.code[i]!))) break; } }
				continue;
			}
			if (closes > opens) {
				closed += closes - opens;
				if (closed === 1) left = /\b(?:continue|return|break|throw|exit)\b/.test(this.code.slice(Math.max(0, i - 2), i).join(" "));
				continue;
			}
			if (opens > closes) {
				if (closed > 0) {
					closed -= opens - closes;
					if (closed === 0 && left && isIf) guards.push(i + 1);
					continue;
				}
				if (/\b(?:class|interface|enum|record)\s+\w/.test(l) || /^\s*(?:public|private|protected|static|final|abstract|synchronized|[\w<>[\], .?]+\s+)*[\w<>[\], .?]*\s*\w+\s*\([^;]*\)\s*(?:throws [\w., ]+)?\{\s*$/.test(l) && !/^\s*(?:\}\s*)?(?:if|for|while|switch|else|try|catch|do|synchronized)\b/.test(l) && !/[=.]|->|\bnew\b|\breturn\b/.test(l.split("(")[0]!)) break;
				if (isIf || /\b(?:while|switch|case)\b/.test(l)) around.push(i + 1);
				else if (/\bfor\s*\(/.test(l)) loops.push(i + 1);
			} else if (closed === 0 && /^\s*if\s*\(.*\)\s*(?:(?:continue|return|break|throw)\b|\{.*\b(?:continue|return|break|throw)\b.*\}\s*$)/.test(l)) guards.push(i + 1);
		}
		return { around, guards, loops };
	}
	/** The earlier tests of an else branch that starts on line index `i`. */
	private chain(i: number, out: number[]): void {
		let d = 0;
		for (let k = i - 1; k >= 0; k--) {
			const l = this.code[k]!;
			const isElse = /^\s*\}\s*else\b/.test(l);
			d += (l.match(/\}/g) ?? []).length - (l.match(/\{/g) ?? []).length;
			if (isElse && d === 0) { if (/\bif\s*\(/.test(l)) out.push(k + 1); continue; }
			if (d < 0) { if (/\bif\s*\(/.test(l)) out.push(k + 1); return; }
		}
	}
}

interface Site { file: string; line: number; parts: string[]; shape: RegExp; words: number }

/** The parts of a `+` chain or an argument list, at the top level. */
function split(expr: string, at: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let cur = "";
	for (let i = 0; i < expr.length; i++) {
		const c = expr[i]!;
		if (c === '"' || c === "'") { let k = i + 1; while (k < expr.length && expr[k] !== c) k += expr[k] === "\\" ? 2 : 1; cur += expr.slice(i, k + 1); i = k; continue; }
		if ("([{".includes(c)) depth++;
		if (")]}".includes(c)) depth--;
		if (c === at && depth === 0 && expr[i + 1] !== at && expr[i - 1] !== at) { out.push(cur.trim()); cur = ""; continue; }
		cur += c;
	}
	return [...out, cur.trim()].filter(Boolean);
}
const unquote = (s: string) => s.slice(1, -1).replace(/\\n|%n/g, "").replace(/\\t/g, "\t").replace(/\\(.)/g, "$1");
const textLiteral = (s: string) => /^"(?:[^"\\]|\\.)*"$/.test(s);

/** The print statement on a line: its varying parts, and the shape of what it prints. */
function siteOf(src: Source, line: number): Site | undefined {
	const s = src.statement(line);
	const m = /\b(?:System\s*\.\s*(?:out|err)|\w*(?:[oO]ut|[eE]rr|[wW]riter))\s*\.\s*(println|print|printf|format)\s*\(/.exec(s);
	if (!m) return undefined;
	let depth = 1;
	let end = m.index + m[0].length;
	for (let q = ""; end < s.length && depth > 0; end++) { const c = s[end]!; if (q) { if (c === "\\") end++; else if (c === q) q = ""; } else if (c === '"' || c === "'") q = c; else depth += c === "(" ? 1 : c === ")" ? -1 : 0; }
	let inner = s.slice(m.index + m[0].length, end - 1);
	const wrapped = /^String\s*\.\s*format\s*\(([\s\S]*)\)$/.exec(inner);
	const formatted = !!wrapped || m[1] === "printf" || m[1] === "format";
	if (wrapped) inner = wrapped[1]!;
	const parts: string[] = [];
	let shape = "";
	let fixed = "";
	if (formatted) {
		const [f, ...args] = split(inner, ",");
		if (!f || !split(f, "+").every(textLiteral)) return undefined;
		const pattern = split(f, "+").map(unquote).join("");
		let k = 0;
		for (const p of pattern.split(/(%[-#+ 0,(]*\d*(?:\.\d+)?[a-zA-Z%])/)) {
			if (/^%.*[a-zA-Z]$/.test(p)) { parts.push(args[k++] ?? ""); shape += "\\s*(.*?)\\s*"; } else { const t = p === "%%" ? "%" : p; shape += esc(t); fixed += t; }
		}
	} else for (const p of split(inner, "+")) {
		if (textLiteral(p)) { shape += esc(unquote(p)); fixed += unquote(p); } else { parts.push(p); shape += "(.*?)"; }
	}
	return { file: src.name, line, parts, shape: new RegExp(`^${shape}$`), words: fixed.replace(/\s/g, "").length };
}

class Run {
	readonly files = new Map<string, Source>();
	/** The stops of the frame each step is in, and the step's place among them. */
	private readonly frame: number[] = [];
	private readonly stops: number[][] = [];
	/** The step that called each frame. */
	private readonly caller: Array<number | undefined> = [];
	readonly t: RunTrace;
	constructor(raw: RunTrace, sources: readonly SourceText[]) {
		for (const s of sources) this.files.set(s.path.split("/").pop()!, new Source(s.path.split("/").pop()!, s.text));
		// A statement over several lines stops on each of them, and is one line here; a lambda in it is its own.
		const starts = new Map<string, number>();
		// A lambda with a body has statements of its own; one without is a stage of the chain it stands in.
		const bodies = new Map<string, number>();
		for (const s of raw.steps) if (s.m.startsWith("lambda$")) bodies.set(s.f + s.m, Math.min(bodies.get(s.f + s.m) ?? Infinity, s.l));
		const t: RunTrace = { ...raw, steps: raw.steps.map((s) => {
			const src = this.files.get(s.f.split("/").pop()!);
			if (!src) return s;
			const key = `${s.f}:${s.l}:${s.m.startsWith("lambda$") ? s.m : ""}`;
			if (!starts.has(key)) { const at = src.first(s.l); starts.set(key, at < (bodies.get(s.f + s.m) ?? 0) ? s.l : at); }
			return starts.get(key) === s.l ? s : { ...s, l: starts.get(key)! };
		}) };
		this.t = t;
		// A stream calls its stages from the library, so a lambda that is done still looks open: the line that called a
		// method is one that names it.
		const names = (at: TraceStep, m: string): boolean => {
			const src = this.files.get(at.f.split("/").pop()!);
			const text = !src ? "" : src.statement(at.l);
			return m === "<init>" ? true : m.startsWith("lambda$") ? /->/.test(text) : at.m.startsWith("lambda$") && new RegExp(`::\\s*${m.replace(/\$/g, "\\$")}\\b`).test(text) ? false : new RegExp(`\\b${m.replace(/\$/g, "\\$")}\\b`).test(text);
		};
		const open: number[] = [];
		t.steps.forEach((s, i) => {
			open.length = Math.min(open.length, s.d);
			if (s.n || open.length < s.d) { open.length = s.d - 1; open[s.d - 1] = this.stops.push([]) - 1; const up = open.slice(0, s.d - 1).filter((x) => x !== undefined).reverse(); const by = up.find((x) => names(t.steps[this.stops[x]!.at(-1)!]!, s.m)) ?? up[0]; this.caller.push(by === undefined ? undefined : this.stops[by]!.at(-1)); }
			this.frame[i] = open[s.d - 1]!;
			this.stops[open[s.d - 1]!]!.push(i);
		});
	}
	step(i: number): TraceStep { return this.t.steps[i]!; }
	stopsAt(file: string, line: number): number[] { return this.t.steps.flatMap((s, i) => (s.l === line && s.f.split("/").pop() === file ? [i] : [])); }
	source(i: number): Source | undefined { return this.files.get(this.step(i).f.split("/").pop()!); }
	callerOf(i: number): number | undefined { return this.caller[this.frame[i]!]; }
	/** The first stop on the line a step is on: coming back from a call stops on it again. */
	start(i: number): number {
		for (let p = this.before(i); p !== undefined && this.step(p).l === this.step(i).l && !Object.keys(this.step(i).v).length; p = this.before(p)) i = p;
		return i;
	}
	/** The stop that shows what a line changed. */
	end(i: number): number | undefined {
		let n = this.after(i);
		while (n !== undefined && this.step(n).l === this.step(i).l && !Object.keys(this.step(n).v).length) n = this.after(n);
		return n;
	}
	/** The argument a step's method was given for one of its parameters. */
	argument(i: number, name: string): string | undefined {
		const by = this.callerOf(i);
		const src = by === undefined ? undefined : this.source(by);
		if (!src) return undefined;
		const first = this.step(this.back(i).at(-1)!);
		const at = Object.keys(first.v).filter((n) => !n.startsWith(".")).indexOf(name);
		const text = src.statement(this.step(by!).l);
		const cls = first.f.split("/").pop()!.replace(".java", "");
		const call = new RegExp(first.m === "<init>" ? `new\\s+(?:\\w+\\.)?${cls}\\s*\\(` : `\\b${esc(first.m)}\\s*\\(`).exec(text);
		if (at < 0 || !call) return undefined;
		let depth = 1;
		let end = call.index + call[0].length;
		for (; end < text.length && depth > 0; end++) depth += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0;
		return split(text.slice(call.index + call[0].length, end - 1), ",")[at];
	}
	before(i: number): number | undefined { const s = this.stops[this.frame[i]!]!; return s[s.indexOf(i) - 1]; }
	after(i: number): number | undefined { const s = this.stops[this.frame[i]!]!; return s[s.indexOf(i) + 1]; }
	/** The stops of a frame before this one, latest first, this one included. */
	back(i: number): number[] { const s = this.stops[this.frame[i]!]!; return s.slice(0, s.indexOf(i) + 1).reverse(); }
	forth(i: number): number[] { const s = this.stops[this.frame[i]!]!; return s.slice(s.indexOf(i) + 1); }
	/** What the variables in scope hold when a line is about to run. */
	vars(i: number): Map<string, string> {
		const out = new Map<string, string>();
		for (const k of this.back(i)) for (const [n, v] of Object.entries(this.step(k).v)) if (!out.has(n)) out.set(n, v);
		return out;
	}
	/** Steps made in the methods a line called, one level down: their frames. */
	called(i: number): number[] {
		const out: number[] = [];
		// Between two calls on one line the run stops on it again.
		i = this.start(i);
		const end = this.end(i) ?? this.t.steps.length;
		const own = this.frame[i]!;
		for (let k = i + 1; k < end; k++) {
			if (this.step(k).d < this.step(i).d) break;
			const by = this.callerOf(k);
			if (by !== undefined && this.frame[by] === own && this.step(by).l === this.step(i).l) out.push(k);
		}
		return out;
	}
	/** The step whose line gave a variable the value it has at step `i`. A collection is followed by its identity, into the
	 *  method that changed it; a field through every method of its class. */
	setBy(name: string, i: number, want?: string): number | undefined {
		const value = this.vars(i).get(name);
		if (value === undefined) return undefined;
		const id = /#\d+$/.exec(value)?.[0];
		if (id && /element\(s\)|^text "/.test(value)) {
			// The change that brought in the word asked for, else the last one.
			let at: number | undefined;
			let last: string | undefined;
			for (let k = 0; k <= i; k++) for (const v of Object.values(this.step(k).v)) {
				if (!v.endsWith(id) || v === last || !/element\(s\)|^text "/.test(v)) continue;
				const p = this.before(k);
				if (p !== undefined && !this.step(k).n && (last === undefined || !want || !holds(plain(last), want) || !holds(plain(v), want))) at = want && last && holds(plain(last), want) && holds(plain(v), want) ? at : p;
				last = v;
			}
			return at;
		}
		if (name.startsWith(".")) {
			for (let k = i; k >= 0; k--) {
				const s = this.step(k);
				if (s.f === this.step(i).f && !s.n && s.v[name] === value) return this.before(k);
			}
			return undefined;
		}
		for (const k of this.back(i)) if (this.step(k).v[name] !== undefined) return this.step(k).n ? this.caller[this.frame[k]!] : this.before(k);
		return undefined;
	}
	/** The line that last changed an array or list before step `i`, or one place in it. */
	changed(id: string, i: number, way: ReadonlyArray<number | string> = []): number | undefined {
		const find = new RegExp(`${id}(?!\\d)`);
		let last: string | undefined;
		let at: number | undefined;
		for (let k = 0; k <= i; k++) for (const [n, v] of Object.entries(this.step(k).v)) {
			if (!find.test(v)) continue;
			// Held on its own, or in a field of an object.
			const shown = v.endsWith(id) ? v : [...v.matchAll(/(\w+)=\[/g)].map((m) => part(v, [m[1]!])).find((x) => x?.endsWith(id));
			if (!shown || shown.startsWith("[...]")) continue;
			const now = way.length ? part(shown, way) : shown;
			if (now === undefined || now === last) continue;
			const p = this.step(k).n ? this.callerOf(k) : this.before(k);
			// The first time it is seen after a method was entered it only came along.
			if (p !== undefined && !(this.step(k).n && last === undefined && n.startsWith("."))) at = p;
			last = now;
		}
		return at;
	}
	/** The lines that put something into a list or map, or took it out, in the order they ran. */
	changes(id: string): number[] {
		const out: number[] = [];
		let last: string | undefined;
		for (let k = 0; k < this.t.steps.length; k++) for (const v of Object.values(this.step(k).v)) {
			if (!v.endsWith(id) || (/#\d+$/.exec(v)?.[0] !== id) || v === last) continue;
			const p = this.before(k);
			if (last !== undefined && p !== undefined && !this.step(k).n) out.push(p);
			last = v;
		}
		return out;
	}
	/** The line that made an object: the first one after which something held it. */
	madeBy(id: string): number | undefined {
		const at = this.heldFirst(id);
		// First seen on its own when it came out of a collection: the line that put it in.
		const own = at === undefined ? undefined : this.t.steps.slice(at).flatMap((s) => Object.values(s.v)).find((v) => v.endsWith(id) && /^\w+\{.*\}#\d+$/.test(v));
		if (own === undefined) return at;
		for (let k = 0; k < at!; k++) for (const v of Object.values(this.step(k).v)) if (/element\(s\)/.test(v) && !this.step(k).n && plain(v).includes(plain(own))) return this.before(k);
		return at;
	}
	private heldFirst(id: string): number | undefined {
		for (let k = 0; k < this.t.steps.length; k++) for (const v of Object.values(this.step(k).v)) if (new RegExp(`${id}(?!\\d)`).test(v) && !(this.step(k).n && v.endsWith(id) && this.step(k).m === "<init>")) return this.step(k).n ? this.callerOf(k) : this.before(k);
		return undefined;
	}
}

/** One part of what is shown: `at("[[1, 2]#5, [3]#6]#7", [1, 0])` is "3", `at("Maze{n=2, rows=[1]#4}#3", ["rows"])` is "[1]#4". */
function part(shown: string, way: ReadonlyArray<number | string>): string | undefined {
	for (const k of way) {
		const open = shown.search(typeof k === "number" ? /^\[/ : /\{/);
		if (open < 0) return undefined;
		const cells = split(shown.slice(open + 1, shown.lastIndexOf(typeof k === "number" ? "]" : "}")), ",").map((x) => x.trim());
		const cell = typeof k === "number" ? cells[k] : cells.find((x) => x.startsWith(`${k}=`))?.slice(k.length + 1);
		if (cell === undefined || cell === "...") return undefined;
		shown = cell;
	}
	return shown;
}

const NAMES = /(?<![\w$."])[a-zA-Z_$][\w$]*(?!\s*\()/g;

/** The lines a value came through, nearest first. */
class Slice {
	private readonly seen = new Set<number>();
	private readonly entered = new Set<number>();
	private readonly ways = new Set<string>();
	private readonly lines: number[] = [];
	/** The lines to show, nearest first. With too many, those that only pass a value on go first, then a second run of a
	 *  line, then the farthest. */
	get found(): number[] {
		const out = [...this.lines];
		const at = (i: number) => `${this.run.step(i).f}:${this.run.step(i).l}`;
		const drop = (which: (i: number, x: number) => boolean) => { for (let x = out.length - 1; x > 0 && out.length > MAX_LINES; x--) if (which(out[x]!, x)) out.splice(x, 1); };
		const starts = (i: number) => /[\w\]]\s*=\s*(?!0;|0\.0;)(?:-?[\d.]+\w?|"[^"]+"|true);$/.test(this.run.source(i)!.statement(this.run.step(i).l));
		drop((i) => this.passesOn(i));
		drop((i, x) => out.slice(0, x).some((k) => at(k) === at(i)));
		// Where the value began, when that was written out, stays.
		drop((i) => !starts(i) && out.some((k) => starts(k) && out.indexOf(k) >= MAX_LINES));
		return out.slice(0, MAX_LINES);
	}
	/** Names, calls that fetch or store, and calls of the project's own methods: nothing is worked out on such a line. */
	private passesOn(i: number): boolean {
		const text = this.run.source(i)!.statement(this.run.step(i).l);
		if (/^(?:\}\s*else\s+)?(?:if|while|for|return|case|default|throw)\b/.test(text) || /->|::|\?/.test(text)) return false;
		const own = new Set(this.run.called(i).map((k) => this.run.step(k).m));
		const code = text.replace(/^[\w<>\[\], ]+?\s+(?=\w+\s*=)/, "").replace(/<[^<>()]*>/g, "").replace(/=(?!=)/, "").replace(/\.append\("(?:\\n|[,;\s])*"\)/g, "");
		if (/["'\d+*/%<>=!&|-]/.test(code)) return false;
		return [...code.matchAll(/(?<!new\s)(?<![\w.]\w*\s)\b(\w+)\s*\(/g)].every((m) => own.has(m[1]!) || /^(?:add|addAll|put|get|getOrDefault|append|push|pop|keySet|values|entrySet|toString|iterator|next)$/.test(m[1]!) || /^[A-Z]/.test(m[1]!));
	}
	/** Every step followed, listed or not. */
	get followed(): number[] { return [...this.seen]; }
	constructor(private readonly run: Run) {}
	add(i: number | undefined, room = COLLECT): boolean {
		if (i === undefined || !this.run.source(i)) return false;
		i = this.run.start(i);
		if (this.seen.has(i)) return false;
		this.seen.add(i);
		// A line that only hands a value on is followed and not listed; the same line is listed for two of its runs at most.
		const same = this.lines.filter((k) => this.run.step(k).l === this.run.step(i).l && this.run.step(k).f === this.run.step(i).f).length;
		if (this.lines.length < room && same < (this.run.step(i).m.startsWith("lambda$") ? 1 : 2) && !this.handsOn(i)) this.lines.push(i);
		return true;
	}
	private handsOn(i: number): boolean {
		const text = this.run.source(i)!.statement(this.run.step(i).l);
		const get = /^return (?:this\.)?(\w+);$/.exec(text)?.[1];
		if (get && this.run.back(i).length > 2) return false;
		if (get) return this.run.step(i).m.toLowerCase().includes(get.toLowerCase()) || !Object.keys(this.run.step(this.run.back(i).at(-1)!).v).includes(`.${get}`);
		return /^this\.(\w+) = \1;$/.test(text) || /=\s*new [\w.]+(?:<[^>]*>)?\(\);$/.test(text) || /^switch \([\w.]+\) \{$/.test(text) || /= \w+\.matcher\(\w+\);$/.test(text) || (/^for \(/.test(text) && !/[^{;\s][^{]*;$/.test(text.slice(text.indexOf(")") + 1))) || /^(?:public |static |private )*(?:record|class|enum)\b/.test(text);
	}
	/** The last time the tests around a line, or the ones that leave before it, were made before step `i`. */
	tests(i: number, guards: boolean): number[] {
		const src = this.run.source(i);
		if (!src) return [];
		const c = src.conditions(this.run.step(i).l);
		const back = this.run.back(i);
		// Reached because something was thrown: the catch, and the line that threw.
		let depth = 0;
		let from = 0;
		for (let n = this.run.step(i).l - 1; n > 0 && !from; n--) {
			const l = src.code[n - 1]!;
			if (depth === 0 && /\bcatch\s*\(/.test(l)) from = n;
			depth += (l.match(/\}/g) ?? []).length - (l.match(/\{/g) ?? []).length;
			if (depth < 0) break;
		}
		const threw = from ? back.find((k) => this.run.step(k).l < from) : undefined;
		const thrown = threw === undefined ? [] : [threw];
		return [...thrown, ...[...c.around, ...(guards ? c.guards : [])].flatMap((n) => { const at = back.find((k) => this.run.step(k).l === n); return at === undefined ? [] : [at]; })];
	}
	/** Tests that kept another line with the very same statement from running: what it does was then done here, later. */
	twins(i: number): number[] {
		const src = this.run.source(i)!;
		const l = this.run.step(i).l;
		const text = src.lines[l - 1]!.trim();
		if (!/\(.*\)/.test(text) || /^(?:for|if|while|return|\})/.test(text)) return [];
		const frame = this.run.back(i);
		return src.lines.flatMap((x, n) => {
			if (n + 1 === l || x.trim() !== text || frame.some((k) => this.run.step(k).l === n + 1)) return [];
			const test = src.conditions(n + 1).around[0];
			const at = frame.find((k) => this.run.step(k).l === test);
			return at === undefined ? [] : [at];
		});
	}
	/** The tests in front of the lines that set a place of an array, made for this place; the last ones when it never came up. */
	private passedBy(array: string, way: readonly number[], i: number): number[] {
		const out: number[] = [];
		for (const src of this.run.files.values()) src.code.forEach((code, n) => {
			const m = new RegExp(`(?<![\\w$])${esc(array)}((?:\\[[^\\[\\]]*\\])+)\\s*[-+*/]?=(?!=)`).exec(code);
			if (!m) return;
			const names = [...m[1]!.matchAll(/\[\s*(\w+)\s*\]/g)].map((x) => x[1]!);
			if (names.length !== way.length || !names.every((x) => /^[a-z]/i.test(x))) return;
			const c = src.conditions(n + 1);
			const tests = [...c.around, ...c.loops].map((l) => this.run.stopsAt(src.name, l).filter((k) => k < i));
			const here = tests.flatMap((ks) => ks.filter((k) => { const v = this.run.vars(k); return names.every((x, y) => v.get(x) === String(way[y])); }).slice(-1));
			out.push(...(here.length ? here : tests.flatMap((ks) => ks.slice(-1))));
		});
		return out;
	}
	/** `steps[r][c]` and `maze.steps[exit[0]][1]`: which array, and which place in it. */
	private cells(expr: string, i: number): Array<{ name: string; array: string; id: string; way: number[] }> {
		const vars = this.run.vars(i);
		const get = (n: string) => vars.get(n) ?? vars.get(`.${n}`);
		const num = (e: string): number | undefined => {
			e = e.trim();
			if (/^\d+$/.test(e)) return Number(e);
			const m = /^(\w+)((?:\[[^\[\]]*\])*)$/.exec(e);
			const v = m && get(m[1]!);
			if (!v) return undefined;
			const way = [...m![2]!.matchAll(/\[([^\]]*)\]/g)].map((x) => num(x[1]!));
			const got = way.some((x) => x === undefined) ? undefined : part(v, way as number[]);
			return got !== undefined && /^-?\d+$/.test(got) ? Number(got) : undefined;
		};
		return [...expr.matchAll(/(?<![\w$.])(?:(\w+)\.)?(\w+)((?:\[(?:[^\[\]]|\[[^\[\]]*\])*\])+)/g)].flatMap((m) => {
			const own = m[1] && m[1] !== "this" ? m[1] : undefined;
			const shown = own ? (get(own) ? part(get(own)!, [m[2]!]) : undefined) : get(m[2]!);
			const id = shown?.startsWith("[") ? /#\d+$/.exec(shown)?.[0] : undefined;
			const inner: string[] = [];
			for (let d = 0, from = 0, k = 0; k < m[3]!.length; k++) { if (m[3]![k] === "[" && d++ === 0) from = k + 1; else if (m[3]![k] === "]" && --d === 0) inner.push(m[3]!.slice(from, k)); }
			const way = inner.map(num);
			const name = own ? (vars.has(own) ? own : `.${own}`) : vars.has(m[2]!) ? m[2]! : `.${m[2]}`;
			return id && !way.some((x) => x === undefined) && !/^\s*=(?!=)/.test(expr.slice(m.index + m[0].length)) ? [{ name, array: m[2]!, id, way: way as number[] }] : [];
		});
	}
	/** The names an expression uses that hold something at step `i`: variables, and fields of this object. */
	uses(expr: string, i: number): string[] {
		const vars = this.run.vars(i);
		const code = expr.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
		return [...new Set([...[...code.matchAll(/\bthis\.(\w+)/g)].map((m) => `.${m[1]}`), ...(code.match(NAMES) ?? []).flatMap((n) => (vars.has(n) ? [n] : vars.has(`.${n}`) ? [`.${n}`] : [])), ...[...code.matchAll(/(?<![\w$.])([a-zA-Z_$][\w$]*)(?=\s*\.)/g)].flatMap((m) => (vars.has(m[1]!) ? [m[1]!] : vars.has(`.${m[1]}`) ? [`.${m[1]}`] : []))])].filter((n) => vars.has(n));
	}
	private isSwitch(i: number): boolean { return /\b(?:switch|case)\b/.test(this.run.source(i)!.code[this.run.step(i).l - 1]!); }
	/** What was found out on the way that needs no comparing. */
	note: string | undefined;
	/** What a plain name or a getter on one holds. */
	private valueOf(expr: string, i: number): string | undefined {
		const vars = this.run.vars(i);
		const m = /^\s*(?:this\.)?(\w+)(?:\.(\w+)\(\s*\)?)?\s*$/.exec(expr);
		const v = m && (vars.get(m[1]!) ?? vars.get(`.${m[1]}`));
		if (!v) return undefined;
		const inner = m![2] ? new RegExp(`[{ ]${esc(m![2].replace(/^get(\w)/, (_, c: string) => c.toLowerCase()))}=("(?:[^"]*)"|[^,}]*)`).exec(v)?.[1] : v;
		return inner?.replace(/^["']|["']$/g, "");
	}
	/** An entry of a collection as it is shown: `"ann"=5`, or the element alone. */
	private entry(shown: string, key: string): string | undefined {
		return new RegExp(`"${esc(key)}"=[^,\\]]*`).exec(shown)?.[0] ?? (shown.includes(`"${key}"`) ? key : undefined);
	}
	/** Follows an expression evaluated at step `i` back to where its values were set. */
	follow(expr: string, i: number, word?: string, hops = 300, right = ""): void {
		// `deep`: a place of an array is followed to its beginning before anything else.
		const queue: Array<{ expr: string; i: number; word?: string; deep?: true }> = [{ expr, i, ...(word ? { word } : {}) }];
		// The tests inside a method that was only called on the way come after everything the value itself came through.
		const later: number[] = [];
		// So do options that only choose between two ways of saying it.
		const flags: Array<{ expr: string; i: number; word?: string }> = [];
		const used = new Set<object>();
		for (let n = 0; n < hops && (queue.length || later.length || flags.some((f) => !used.has(f))) && this.lines.length < COLLECT; n++) {
			if (!queue.length && !later.length) { const f = flags.find((x) => !used.has(x))!; used.add(f); queue.push(f); }
			if (!queue.length) { const t = later.shift()!; if (this.add(t)) queue.push({ expr: this.run.source(t)!.statement(this.run.step(t).l), i: t }); continue; }
			const q = queue.shift()!;
			const choice = flags.includes(q) || /^\s*(?:\}\s*else\s+)?(?:if|while)\b/.test(q.expr);
			const src = this.run.source(q.i);
			if (!src) continue;
			// The project's own methods in it: the line each returned from.
			// A loop header calls its methods the first time only.
			// A chain stops on its line again between two elements: each of them is its call.
			const times = this.run.back(q.i).filter((k) => this.run.step(k).l === this.run.step(q.i).l).map((k) => this.run.called(k));
			const inside = /::|->/.test(q.expr) ? [...new Set(times.flat())].sort((a, b) => a - b) : times.find((c) => c.length) ?? [];
			const walked = new Set<string>();
			const lambda = /->|::/.test(q.expr) ? [...new Set(inside.map((k) => this.run.step(k).m).filter((m) => m.startsWith("lambda$")))] : [];
			for (const name of new Set([...lambda, ...[...q.expr.matchAll(/(?:\b|::)([a-zA-Z_$][\w$]*)\s*(?=\()|::(\w+)/g)].map((m) => m[1] ?? m[2]!)])) {
				const ends = inside.filter((k) => this.run.step(k).m === name && this.run.after(k) === undefined);
				// Called once for each element: the call for the one this is about.
				const key = q.word && /^"([^"]*)"=/.exec(q.word)?.[1] || q.word;
				const about = ends.length > 1 && key ? ends.filter((k) => [...this.run.vars(k).values()].some((v) => holds(plain(v), key))) : [];
				for (const other of about.slice(-3, -1)) { const l = this.run.source(other)?.statement(this.run.step(other).l); if (l && this.add(other)) queue.push({ expr: l, i: other }); }
				// Of a collection's elements, one that was kept says more than the last one that was not.
				const gave = /::|->/.test(q.expr) ? ends.filter((k) => !/return (?:Optional\.empty\(\)|null|false);/.test(this.run.source(k)?.statement(this.run.step(k).l) ?? "")) : [];
				const last = (about.length ? about : gave.length ? gave : ends).at(-1);
				// `rank(a) >= rank(b)`: both.
				if (!about.length && ends.length > 1 && q.expr.split(new RegExp(`\\b${esc(name)}\\s*\\(`)).length > 2) { const x = ends.at(-2)!; const l = this.run.source(x)?.statement(this.run.step(x).l); if (l && this.add(/\bswitch\b/.test(l) ? this.run.before(x) ?? x : x)) queue.push({ expr: l, i: x }); }
				const arm = last === undefined ? undefined : this.run.before(last);
				if (arm !== undefined && /\bswitch\b/.test(this.run.source(last!)?.lines[this.run.step(last!).l - 1] ?? "")) this.add(arm);
				const line = last === undefined ? undefined : this.run.source(last)?.statement(this.run.step(last).l);
				if (last === undefined || !line || /^(?:public |static |private )*(?:record|class|enum)\b/.test(line)) continue;
				walked.add(name);
				if (this.add(last)) {
					// `return amount;` works nothing out: the test that led there decided.
					const plainly = /^return (?:"[^"]*"|-?\d+|[\w.]+|new \w+\(\)|[A-Z]\w*\.empty\(\));$/.test(line);
					for (const t of this.tests(last, true)) if (!plainly) later.push(t); else if (this.add(t)) queue.push({ expr: this.run.source(t)!.statement(this.run.step(t).l), i: t });
					queue.push({ expr: line, i: last, ...(q.word ? { word: q.word } : {}) });
				}
			}
			const vars = this.run.vars(q.i);
			const placed = new Set<string>();
			for (const cell of this.cells(q.expr, q.i)) {
				placed.add(cell.name);
				const at = this.run.changed(cell.id, q.i, cell.way);
				if (at === undefined) continue;
				if (!this.add(at)) continue;
				const set = this.run.source(at)!.statement(this.run.step(at).l);
				queue.unshift({ expr: set.replace(/^[^=]*?[\w\]]\s*=(?!=)/, ""), i: at, deep: true });
				// It still has what the array was filled with: the line that gives the others a value, and its tests for this place.
				if (!/\]\s*[-+*/]?=(?!=)/.test(set)) for (const t of this.passedBy(cell.array, cell.way, q.i)) if (this.add(t)) queue.unshift({ expr: this.run.source(t)!.statement(this.run.step(t).l), i: t });
				const near = this.tests(at, false);
				for (const t of near) if (this.add(t)) queue.push({ expr: this.run.source(t)!.statement(this.run.step(t).l), i: t });
			}
			for (const name of this.uses(q.expr, q.i)) {
				if (placed.has(name)) continue;
				const value = vars.get(name)!;
				// `name == null ? "" : name + " = "` only chooses how it is said.
				const code = q.expr.replace(/"(?:[^"\\]|\\.)*"/g, '""');
				if (!choice && /^(?:null|-?\d+)$/.test(value) && new RegExp(`(?<![\\w.])${esc(name.replace(/^\./, ""))}\\s*(?:[=!]=|[<>]=?)[^?;]*\\?\\s*(?:""|null)\\s*:`).test(code)) { flags.push({ expr: name, i: q.i }); continue; }
				if (!choice && /^(?:true|false)$/.test(value)) { flags.push({ expr: name, i: q.i }); continue; }
				// A name the right line has as well is not what is wrong.
				const bare = value.replace(/^"|"$/g, "").trim();
				if (!choice && right && /^"/.test(value) && /^\p{L}[\p{L} ]+$/u.test(bare) && holds(right, bare)) continue;
				// `e.getAmount()` was followed into the method; the object itself adds nothing.
				if ([...q.expr.matchAll(new RegExp(`(?<![\\w.])${esc(name.replace(/^\./, ""))}\\s*\\.\\s*(\\w+)\\s*\\(`, "g"))].some((m) => walked.has(m[1]!)) && !/element\(s\)/.test(value)) continue;
				const id = /#\d+$/.exec(value)?.[0];
				let word = q.word;
				if (/element\(s\)/.test(value)) {
					const use = new RegExp(`(?<![\\w.])(?:this\\.)?${esc(name.replace(/^\./, ""))}\\s*\\.\\s*(\\w+)\\s*\\(`).exec(q.expr);
					const key = use && /^(?:get|getOrDefault|containsKey|contains|add|merge|remove)$/.test(use[1]!) ? this.valueOf(split(q.expr.slice(use.index + use[0].length), ",")[0]!.replace(/\)(?!.*\().*$/, ""), q.i) : undefined;
					// What goes into it here does not come out of it.
					if (use && /^(?:put|push|offer|addLast|addFirst|addAll|append|isEmpty|size)$/.test(use[1]!) && !/^\w+\.size\(\)$/.test(q.expr.trim())) continue;
					if (key !== undefined && /[^\d]/.test(key)) {
						const entry = this.entry(plain(value), key);
						if (!entry) {
							const near = [...plain(value).matchAll(/"([^"]*)"/g)].map((m) => m[1]!).find((x) => x.trim().toLowerCase() === key.trim().toLowerCase());
							if (near === undefined) continue;
							this.note ??= `\`${name.replace(/^\./, "")}\` was asked for "${key}" and holds it as "${near}": both have to be made in the same way.`;
							word = near;
						} else word = entry;
					} else if (use?.[1] === "add") continue;
				}
				const members = id ? [...q.expr.matchAll(new RegExp(`\\b${esc(name.replace(/^\./, ""))}\\s*\\.\\s*(\\w+)`, "g"))].flatMap((m) => new RegExp(`[{ ]${esc(m[1]!.replace(/^get(\w)/, (_, c: string) => c.toLowerCase()))}=("(?:[^"]*)"|[^,}]*)`).exec(value)?.[1] ?? []) : [];
				const at = id && /\{.*\}#/.test(value) ? this.run.madeBy(id) : id && value.startsWith("[") ? this.run.changed(id, q.i) ?? this.run.setBy(name, q.i, word) : this.run.setBy(name, q.i, word);
				// A field worked out where the object was made.
				if (id && at !== undefined && at === this.run.madeBy(id)) for (const m of q.expr.matchAll(new RegExp(`\\b${esc(name.replace(/^\./, ""))}\\s*\\.\\s*(\\w+)`, "g"))) {
					const f = `.${m[1]!.replace(/^get(\w)/, (_, c: string) => c.toLowerCase())}`;
					const set = this.run.called(at).filter((k) => this.run.step(k).m === "<init>" && !this.run.step(k).n && this.run.step(k).v[f] !== undefined).map((k) => this.run.before(k)!)[0];
					if (set !== undefined && this.add(set)) queue.push({ expr: this.run.source(set)!.statement(this.run.step(set).l).replace(/^[^=]*=(?!=)/, ""), i: set });
				}
				if (at === undefined) continue;
				// A line reached for one of its arguments is still new for another.
				const arg = at === this.run.callerOf(q.i) ? this.run.argument(q.i, name) : undefined;
				const way = `${at}:${arg ?? ""}`;
				if (!this.add(at) && (arg === undefined || this.ways.has(way))) continue;
				this.ways.add(way);
				// Another place that calls the same thing, and was turned away: it happened here instead.
				const by = this.run.callerOf(at);
				if (by !== undefined && !this.entered.has(by)) {
					this.entered.add(by);
					// What it was called with was worked out by other calls on that line: those come first.
					const others = this.run.called(by).some((k) => this.run.step(k).m !== this.run.step(at).m);
					if (others) later.push(...this.tests(by, false));
					for (const t of [...this.twins(by), ...(others ? [] : this.tests(by, false))]) if (this.add(t)) queue.push({ expr: this.run.source(t)!.statement(this.run.step(t).l), i: t });
				}
				// A parameter: of the calling line only what was passed for it.
				const given = arg;
				const made = given ?? this.run.source(at)!.statement(this.run.step(at).l);
				// One field of an object: only what was put into that field matters.
				const vs = this.run.vars(at);
				const same = this.uses(made, at).filter((u) => members.includes(vs.get(u)!));
				const [cases, near] = [this.tests(at, false).filter((x) => this.isSwitch(x)), this.tests(at, false).filter((x) => !this.isSwitch(x))];
				later.push(...cases);
				// What a line's own calls gave it comes before the tests in front of it.
				const wait = this.run.called(at).length > 0;
				if (wait) later.push(...near);
				for (const [t, first] of [...(wait ? [] : near).map((x) => [x, false] as const), ...this.twins(at).map((x) => [x, true] as const)]) if (this.add(t)) queue[first ? "unshift" : "push"]({ expr: this.run.source(t)!.statement(this.run.step(t).l), i: t });
				// A total: what it goes through decides which parts are in it.
				if (/\+=|\+\+|\b(\w+)\s*=\s*\1\s*(?:\+|\.\s*add\()/.test(made)) {
					const loop = this.run.source(at)!.conditions(this.run.step(at).l).loops[0];
					const lap = loop === undefined ? undefined : this.run.back(at).find((k) => this.run.step(k).l === loop);
					const through = lap === undefined ? undefined : /:\s*(.*)\)\s*\{?$/.exec(this.run.source(lap)!.statement(loop!))?.[1];
					if (through && this.add(lap)) queue.push({ expr: through, i: lap! });
				}
				queue[q.deep ? "unshift" : "push"]({ ...(q.deep ? { deep: q.deep } : {}), expr: same.length ? same.join(" + ") : made.replace(/^[^=]*?\b\w+\s*=(?!=)/, (m) => (/\+=|-=/.test(m) ? m : "")), i: at, ...(given === undefined && /^for \([^;]*:/.test(made) && /^"[^"]*"=.*(?:element\(s\)|[{[])/.test(value) ? { word: /^"([^"]*)"/.exec(value)![1]! } : given === undefined && /^for \([^;]*:/.test(made) && !/element\(s\)|[{[]/.test(value) ? { word: value.replace(/^["']|["']$/g, "") } : given === undefined && /\.\s*(?:pop|poll|peek|remove|get)\w*\s*\(/.test(made) && !/element\(s\)|[{[]/.test(value) ? { word: value.replace(/^["']|["']$/g, "") } : given === undefined && at === this.run.callerOf(q.i) && this.run.step(q.i).m.startsWith("lambda$") && /^"[^"]+"$/.test(value) ? { word: value.slice(1, -1) } : q.word ? { word: q.word } : {}) });
			}
		}
	}
}

function render(run: Run, at: readonly number[]): string {
	return [...new Set(at)].sort((a, b) => a - b).map((i) => {
		const src = run.source(i)!;
		const s = run.step(i);
		const text = src.statement(s.l);
		const vars = run.vars(i);
		const used = new Slice(run).uses(text, i);
		const next = run.end(i);
		const set = next === undefined ? [] : Object.entries(run.step(next).v).filter(([n]) => new RegExp(`\\b${esc(n.replace(/^\./, ""))}\\b`).test(text) && !(vars.has(n) && vars.get(n) === run.step(next).v[n]));
		const say = (n: string, v: string) => `${n.replace(/^\./, "")} = ${clip(plain(v), 110)}`;
		// What an object that shows nothing was made from.
		const opaque = used.length && used.every((n) => /^#\d+$/.test(vars.get(n)!) || /^i$/.test(n)) ? used.flatMap((n) => { const at = run.setBy(n, i); return at === undefined || !run.source(at) || !/^#/.test(vars.get(n)!) ? [] : new Slice(run).uses(run.source(at)!.statement(run.step(at).l), at).filter((x) => vars.has(x)); }) : [];
		const had = [...new Set([...opaque, ...used])].filter((n) => !/^#\d+$/.test(vars.get(n)!)).slice(0, 4).map((n) => say(n, vars.get(n)!));
		const got = set.filter(([, v]) => !/^#\d+$/.test(v)).slice(0, 2).map(([n, v]) => say(n, v));
		const to = s.m.startsWith("lambda$") ? s.l : src.last(s.l);
		// A chain is read stage by stage; cut short, the stage that matters is the one left out.
		const code = to > s.l + 1 && text.length > 110 ? `lines ${s.l}-${to}:\n${src.lines.slice(s.l - 1, to).map((l, k) => `    ${s.l + k}| ${clip(l.trim(), 150)}`).join("\n")}\n   ` : `line ${s.l}: \`${clip(text, 150)}\``;
		return `  ${src.name} ${code}${had.length ? ` with ${had.join(", ")}` : ""}${got.length ? `${had.length ? ";" : ""} after it ${got.join(", ")}` : ""}`;
	}).join("\n");
}

const norm = (l: string) => l.replace(/\s+/g, " ").trim();
const linesOf = (s: string) => s.split("\n").map(norm).filter(Boolean);

/** The run was given arguments and `main` never looks at them: no input or option can have an effect (adv-focus-r13 T9). */
function argsUnread(run: Run): string | undefined {
	const at = run.t.steps.findIndex((s) => s.m === "main" && run.source(run.t.steps.indexOf(s)));
	const src = at < 0 ? undefined : run.source(at);
	if (!src) return undefined;
	const code = src.code.join("\n");
	const head = /\bstatic\s+(?:final\s+)?void\s+main\s*\(\s*(?:final\s+)?String\s*(?:\[\s*\]|\.\.\.)\s*(\w+)\s*(?:throws\s[^{]*)?\)/.exec(code) ?? /\bvoid\s+main\s*\(\s*(?:final\s+)?String\s*(?:\[\s*\]|\.\.\.)\s*(\w+)\s*\)/.exec(code);
	if (!head || code.match(/\bvoid\s+main\s*\(/g)!.length > 1) return undefined;
	const given = run.vars(at).get(head[1]!);
	if (given === undefined || !/"/.test(plain(given)) || new RegExp(`\\b${head[1]}\\b`).test(code.slice(head.index + head[0].length))) return undefined;
	const line = code.slice(0, head.index).split("\n").length;
	return `The cause: \`main\` (${src.name} line ${line}) never reads \`${head[1]}\`, so nothing given on the command line has an effect: ${clip(plain(given), 160)}. Read the arguments in \`main\` first.`;
}

/** A method the run went into that holds no code, with the line that called it (nemotron adv-focus-r43 T9-T12: "still to be
 *  written", three requests long, and no word of where). One that overrides another may be empty on purpose. */
function emptied(run: Run): string | undefined {
	for (let i = 0; i < run.t.steps.length; i++) {
		const src = run.source(i);
		const s = run.step(i);
		if (!src || s.m === "main" || !/^\w+$/.test(s.m)) continue;
		const head = new RegExp(`\\bvoid\\s+${s.m}\\s*\\([^)]*\\)\\s*(?:throws[^{;]*)?\\{\\s*\\}`, "g");
		const code = src.code.join("\n");
		for (const m of code.matchAll(head)) {
			const from = code.slice(0, m.index).split("\n").length;
			const to = from + m[0].split("\n").length - 1;
			if (s.l < from || s.l > to || /@Override\b[^;{}]*$/.test(code.slice(0, m.index))) continue;
			const by = run.callerOf(i);
			const call = by === undefined ? undefined : run.source(by);
			return `The harness ran it again: ${call ? `${call.name} line ${run.step(by!).l} calls` : "the run called"} \`${s.m}(…)\`, and that method (${src.name} lines ${from}-${to}) holds no code, so the call does nothing. Write what it has to do, or call the code that does it.`;
		}
	}
	return undefined;
}

/** The errors this run caught and said nothing about, when lines it should print are missing. */
function hiddenIn(raw: RunTrace, want: Wanted, sources: readonly SourceText[]): string | undefined {
	const printed = new Set([...linesOf(raw.out), ...linesOf(raw.err)]);
	if (!raw.caught?.length || !want.lines.map(norm).some((w) => w && !printed.has(w))) return undefined;
	const textOf = (p: string) => sources.find((s) => s.path === p)?.text;
	return renderHidden(raw.caught.flatMap((c) => {
		const path = sources.find((s) => s.path === c.f || s.path.endsWith(`/${c.f}`))?.path;
		const block = path && hidingBlock(textOf(path)!, [c.l]);
		return block && hidesError(block, c.error) ? [{ path, from: block.from, to: block.to, error: plain(c.error) }] : [];
	}), textOf);
}

/** What the run did to get this output wrong, or undefined when the record does not show it. An error it hid comes first:
 *  the lines after the one that failed never ran, whatever else the record shows. */
export function whyWrong(raw: RunTrace, want: Wanted, sources: readonly SourceText[]): string | undefined {
	const hidden = hiddenIn(raw, want, sources);
	const why = explain(raw, want, sources);
	return hidden ? `The harness ran it again. ${hidden}${why ? `\n${why}` : ""}` : why;
}

/** A trace shows what the run did, not what is wrong with it: of the 12 wrong answers of the fault score each followed the
 *  right value through the right lines and then called one of them "the line to change". Only a cause worked out keeps that. */
export const seenOnly = (tail: string): string => (tail.startsWith("The cause:") ? tail : tail
	.replace(/the first wrong one shows the line to change, or the method that line calls\./i, (m) => `${m[0]}he first wrong one shows where to look: that line or the method it calls. If it is wrong from the first line here on, it was made before these lines.`)
	.replace(/(: |, )that is the line to change(?=[.,])/g, "$1look there first")
	.replace(/ is the line to change(?=[.,])/g, " is the one to look at first"));

function explain(raw: RunTrace, want: Wanted, sources: readonly SourceText[]): string | undefined {
	const run = new Run(raw, sources);
	const unread = argsUnread(run);
	if (unread) return unread;
	const t = run.t;
	if (!t.steps.some((_, i) => run.source(i))) return undefined;
	const printed = t.steps.flatMap((s, i) => [...linesOf(s.o ?? ""), ...linesOf(s.e ?? "")].map((l) => ({ l, i })));
	const got = printed.map((p) => p.l);
	const wanted = want.lines.map(norm).filter(Boolean);
	const left = [...printed];
	const missing = wanted.filter((w) => { const k = left.findIndex((p) => p.l === w); if (k >= 0) left.splice(k, 1); return k < 0; });
	const crash = /^Exception in thread "[^"]*" ([^\n]*)([\s\S]*)/m.exec(t.err);
	const extra = want.exact || missing.length ? left.filter((p) => !want.fine?.some((f) => p.l.includes(norm(f)))) : [];
	const sites = [...run.files.values()].flatMap((s) => s.lines.flatMap((_, i) => { const x = siteOf(s, i + 1); return x ? [x] : []; }));
	const shaped = (line: string) => sites.filter((s) => s.words > 0 && s.shape.test(line)).sort((a, b) => b.words - a.words);
	/** The constants the shown lines use: they never change, so no line of the record sets them. */
	const constants = (at: readonly number[]): string => {
		const names = new Set(at.flatMap((i) => (run.source(i)!.statement(run.step(i).l).replace(/"(?:[^"\\]|\\.)*"/g, "").match(/(?<![\w$.])[A-Z_][A-Z0-9_]+\b(?!\s*\()/g) ?? []).map((n) => n)));
		const out = [...names].flatMap((n) => [...run.files.values()].flatMap((s) => s.code.flatMap((c, k) => (new RegExp(`\\bfinal\\b.*\\b${n}\\s*=(?!=)`).test(c) ? [`  ${s.name} line ${k + 1}: \`${clip(s.statement(k + 1), 200)}\``] : []))));
		return out.length ? `\nConstants in these lines:\n${out.slice(0, 3).join("\n")}` : "";
	};
	const list = (head: string, at: readonly number[], tail = "Compare each value with what it should be: the first wrong one shows the line to change, or the method that line calls.") => (at.length ? `The harness ran it again and followed ${head}:\n${render(run, at)}${constants(at)}\n${seenOnly(tail)}` : undefined);
	const stepAt = (file: string, line: number) => { const own = run.stopsAt(file, line); return own.length ? own : run.stopsAt(file, run.files.get(file)?.first(line) ?? line); };

	if (crash) {
		const at = [...crash[2]!.matchAll(/^\s*at [\w.$<>]+\((\w+\.java):(\d+)\)/gm)].map((m) => stepAt(m[1]!, Number(m[2])).at(-1)).find((k) => k !== undefined);
		if (at === undefined) return undefined;
		const slice = new Slice(run);
		slice.add(at);
		for (const k of slice.tests(at, true)) slice.add(k);
		slice.follow(run.source(at)!.statement(run.step(at).l), at);
		return list(`the values into the line that threw \`${clip(crash[1]!, 200)}\``, slice.found, "The line that threw got a value it cannot handle: change the line that let it through, or the one that made it.");
	}

	const nothing = missing.length ? emptied(run) : undefined;
	if (nothing) return nothing;

	/** A name in the slice that still holds what it started with. */
	const idleIn = (slice: Slice, at: readonly number[]) => at.flatMap((f) => slice.uses(run.source(f)!.statement(run.step(f).l), f).filter((n) => /^(?:0|0\.0|null|"")$/.test(run.vars(f).get(n)!)).flatMap((n) => {
		const set = run.setBy(n, f);
		const start = set !== undefined && new RegExp(`\\b${esc(n.replace(/^\./, ""))}\\s*=\\s*(?:0|0L|0\\.0|null|""|BigDecimal\\.ZERO|new \\w+(?:<>)?\\(\\))\\s*;`).test(run.source(set)?.statement(run.step(set).l) ?? "");
		return set === undefined || start ? [n.replace(/^\./, "")] : [];
	})).at(0);
	const origin = (at: readonly number[]): number[] => {
		const slice = new Slice(run);
		for (const k of at) slice.add(k);
		for (const k of at) slice.follow(run.source(k)!.statement(run.step(k).l), k, undefined, 40);
		return slice.found;
	};
	/** The lines that would change a name and never ran, with the tests or the empty loop that kept them from it. */
	const notRun = (name: string, seen: Set<string>): string | undefined => {
		if (seen.has(name)) return undefined;
		seen.add(name);
		const change = new RegExp(`(?<![\\w.])(?:this\\.)?${esc(name)}\\s*(?:\\+\\+|--|[-+*/]=|=(?!=)|\\.(?:add|addAll|put|merge|push|offer|append|computeIfAbsent|compute|addLast|addFirst)\\s*\\()`);
		for (const s of run.files.values()) for (let i = 0; i < s.code.length; i++) {
			if (!change.test(s.code[i]!) || /^\s*(?:(?:private|public|protected|static|final)\s+)*[A-Z\w][\w<>[\], ?]*\s+\w+\s*=/.test(s.code[i]!) || stepAt(s.name, i + 1).length) continue;
			const c = s.conditions(i + 1);
			const last = (ns: readonly number[]) => ns.flatMap((n) => stepAt(s.name, n).slice(-1));
			const head = `${s.name} line ${i + 1} (\`${clip(s.lines[i]!.trim(), 100)}\`) is what changes \`${name}\`, and it never ran.`;
			const tests = (at: number[]) => (at.length ? `${head} The tests in front of it, the last time they were made, and what they went by:\n${render(run, origin(at.slice(0, 4)).slice(0, 6))}\n${seenOnly("The one that turned it away is the line to change.")}` : undefined);
			const around = tests(last(c.around));
			if (around) return around;
			const loop = c.loops[0];
			const lap = loop === undefined ? undefined : stepAt(s.name, loop).at(-1);
			const empty = lap === undefined ? undefined : new Slice(run).uses(s.statement(loop!), lap).find((n) => /^0 element\(s\)/.test(run.vars(lap).get(n)!));
			if (empty) return `${head} The loop in front of it goes through \`${empty.replace(/^\./, "")}\`, which is empty. ${notRun(empty.replace(/^\./, ""), seen) ?? ""}`.trim();
			const before = tests(last(c.guards));
			if (before) return before;
		}
		return undefined;
	};
	/** What to say about it: another method counted its own copy, or nothing ran. */
	const idleSays = (name: string): string => {
		for (let i = 0; i < t.steps.length; i++) {
			const by = run.callerOf(i);
			if (t.steps[i]!.n || by === undefined || !run.source(i) || !new RegExp(`[(,]\\s*(?:\\w+\\.)?${esc(name)}\\s*[,)]`).test(run.source(by)?.statement(run.step(by).l) ?? "")) continue;
			const first = run.back(i).at(-1)!;
			const p = run.before(i)!;
			for (const [n, v] of Object.entries(t.steps[i]!.v)) if (!n.startsWith(".") && t.steps[first]!.v[n] === "0" && /^-?\d+$/.test(v) && new RegExp(`\\b${esc(n)}\\s*(?:\\+\\+|[-+]=)|\\+\\+\\s*${esc(n)}\\b`).test(run.source(p)!.statement(run.step(p).l))) {
				return `${run.source(p)!.name} line ${run.step(p).l} counts \`${n}\`, which is that method's own copy: \`${name}\`${declared(run, name)} stays as it was. Return the count from \`${run.step(p).m}\` and add it to \`${name}\` where the method is called (${run.source(by)!.name} line ${run.step(by).l}), or keep it in one static field that both use. That is the line to change.`;
			}
		}
		const values = new Set(t.steps.flatMap((s) => [s.v[name], s.v[`.${name}`]].filter((v) => v !== undefined)));
		if (values.size > 1) return seenOnly("Compare each value with what it should be: the first wrong one shows the line to change, or the method that line calls.");
		const idle = notRun(name, new Set());
		return idle ?? `Nothing in this run ever changed \`${name}\`${declared(run, name)}: change it at the place where what it stands for happens.`;
	};

	/** Where a printed line was put together, when the print only hands out a finished text. */
	const written = (line: string, i: number): number => {
		if (!run.source(i) || siteOf(run.source(i)!, run.step(i).l)?.shape.exec(line)?.some((x, k) => k > 0 && x !== line)) return i;
		const names = new Slice(run).uses(run.source(i)!.statement(run.step(i).l), i);
		for (const n of names) {
			const value = run.vars(i).get(n)!;
			if (!/^(?:text )?"/.test(value)) continue;
			const id = /#\d+$/.exec(value)?.[0];
			const at = t.steps.findIndex((s, k) => k <= i && run.source(k) !== undefined && !s.n && Object.entries(s.v).some(([m, v]) => (id ? v.endsWith(id) : m === n) && v.split(/\n|"/).some((x) => norm(x) === line)));
			const by = at < 0 ? undefined : run.before(at);
			if (by !== undefined) return by;
		}
		return i;
	};
	const nextCode = (src: Source, n: number): number => { while (n < src.code.length && !src.code[n]!.trim()) n++; return n + 1; };
	/** A test that leaves, and did: into its block, or, with the leaving on its own line, not on to the line below it. */
	const sentAway = (src: Source, n: number, k: number): boolean => {
		const end = run.end(k);
		if (/[;}]\s*$/.test(src.code[n - 1]!)) return (end === undefined ? undefined : run.step(end).l) !== nextCode(src, n);
		return end !== undefined && run.step(end).l === nextCode(src, n);
	};
	/** The line that last put something into the collection whose size a part prints. */
	const filledBy = (parts: readonly string[], i: number): number | undefined => {
		for (const p of parts) {
			const n = /^(?:this\.)?(\w+)\.size\(\)$/.exec(p.trim())?.[1];
			const v = n && (run.vars(i).get(n) ?? run.vars(i).get(`.${n}`));
			const id = v && /#\d+$/.exec(v)?.[0];
			const at = id ? run.changed(id, i) : undefined;
			if (at !== undefined && run.source(at) && /\.(?:add|put)\(/.test(run.source(at)!.statement(run.step(at).l))) return at;
		}
		return undefined;
	};
	/** A text that was read with blanks around it, where the right line has it without: the line that made it. */
	const blanks = (line: string, instead: string, i: number): string | undefined => {
		const raw = [t.steps[i]!.o, t.steps[i]!.e].flatMap((x) => (x ?? "").split("\n")).find((l) => norm(l) === instead) ?? instead;
		for (let k = 0; k < i; k++) for (const [n, v] of Object.entries(t.steps[k]!.v)) {
			const text = /^"([^"]*)"$/.exec(v)?.[1];
			const bare = text?.trim();
			if (!text || !bare || bare === text || !raw.includes(text) || line.includes(text) || !line.includes(bare)) continue;
			const by = t.steps[k]!.n ? run.callerOf(k) : run.before(k);
			if (by === undefined || !run.source(by)) return undefined;
			return list(`"${clip(instead, 160)}" back, which stands where "${clip(line, 160)}" belongs`, [by], `The cause: \`${n.replace(/^\./, "")}\` got "${text}", with a blank the right line does not have. Take the blanks off where it is read (\`.strip()\`).`);
		}
		return undefined;
	};
	const explainValue = (line: string, instead: string, i: number): string | undefined => {
		if (!run.source(i)) return undefined;
		const blank = blanks(line, instead, i);
		if (blank) return blank;
		i = run.start(written(instead, i));
		const slice = new Slice(run);
		slice.add(i);
		const site = siteOf(run.source(i)!, run.step(i).l);
		const a = site?.shape.exec(instead);
		const b = site?.shape.exec(line);
		// Two parts with nothing between them share what is printed there.
		const beside = (k: number) => /^(?:\\s\*)*$/.test(site!.shape.source.split("(.*?)")[k]!);
		const apart = (k: number): boolean => {
			let [from, to] = [k, k];
			while (from > 0 && beside(from)) from--;
			while (to + 1 < site!.parts.length && beside(to + 1)) to++;
			for (let x = from; x <= to; x++) if (a![x + 1] !== b![x + 1]) return true;
			return false;
		};
		const differs = site && a && b ? site.parts.filter((_, k) => apart(k)) : [];
		// `%-8s%s` leaves open which part a word came from; a variable that holds what the right line says is not the wrong one.
		const now = run.vars(i);
		const wrong = differs.filter((p) => { const v = now.get(p) ?? now.get(`.${p}`); return v === undefined || !plain(v).replace(/^["']|["']$/g, "").trim() || !holds(line, plain(v).replace(/^["']|["']$/g, "").trim()); });
		// The part that holds the wrong word is the one to follow; the others only stand beside it.
		const odd = (words(instead) as string[]).filter((w) => !(words(line) as string[]).includes(w));
		const number = (v: string) => (/^-?\d+(?:\.\d+)?$/.test(v) ? Number(v) : NaN);
		const carries = differs.filter((p) => new Slice(run).uses(p, i).some((n) => { const v = plain(now.get(n)!).replace(/^["']|["']$/g, ""); return odd.some((w) => v === w || (number(w) !== 0 && Math.abs(number(v) - number(w)) < 0.006)); }));
		const parts = carries.length ? carries : wrong.length ? wrong : differs;
		// The right one was held here once and then replaced: how it was compared comes first.
		if (site && a && b) site.parts.forEach((p, k) => {
			if (a[k + 1] === b[k + 1] || !/^\w+$/.test(p) || !/[^\d.]/.test(b[k + 1]!)) return;
			const had = run.back(i).filter((x) => t.steps[x]!.v[p] === `"${b[k + 1]}"`).at(-1);
			const at = had === undefined ? undefined : run.setBy(p, had);
			if (at === undefined) return;
			for (const x of slice.tests(at, false).slice(0, 1)) if (slice.add(x)) slice.follow(run.source(x)!.statement(run.step(x).l), x);
		});
		if (site && a && b) site.parts.forEach((p, k) => { if (parts.includes(p)) slice.follow(p, i, words(a[k + 1]!)[0] ?? odd[0], 300, line); });
		// The text it is put into is not where its value comes from.
		if (!parts.length) slice.follow(run.source(i)!.statement(run.step(i).l).replace(/^\w+\s*\.\s*append\b/, "").replace(/^\w+\s*\+?=(?!=)/, ""), i, (words(instead) as string[]).find((w) => !(words(line) as string[]).includes(w)), 300, line);
		if (slice.found.length < 3) for (const k of slice.tests(i, false)) slice.add(k);
		// Counted too low: what the tests in front of the counting line sent away.
		const nums = (l: string) => (l.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
		const [had, should] = [nums(instead), nums(line)];
		const low = figures(instead) === figures(line) && had.length === should.length && had.findIndex((n, k) => n !== should[k]) >= 0 && had[had.findIndex((n, k) => n !== should[k])]! < should[had.findIndex((n, k) => n !== should[k])]!;
		const said = (k: number) => run.source(k)!.statement(run.step(k).l);
		const direct = slice.followed.filter((k) => k !== i && !/^(?:for|if|while)\b/.test(said(k)))[0];
		const counting = low && direct !== undefined && /\+\+|\+=|\.merge\(/.test(said(direct)) ? direct : undefined;
		const sized = low ? filledBy(parts, i) : undefined;
		const gathered = sized ?? (low && counting === undefined ? slice.followed.find((k) => /^\w+\.(?:add|put)\(/.test(said(k))) : undefined);
		if (counting !== undefined) {
			const src = run.source(counting)!;
			const text = src.statement(run.step(counting).l);
			const last = run.back(counting).concat(run.forth(counting)).filter((k) => run.step(k).l === run.step(counting).l).at(-1)!;
			for (const n of slice.uses(text, last)) {
				const keys = [...plain(run.vars(run.end(last) ?? last).get(n) ?? "").matchAll(/"([^"]*)"=/g)].map((m) => m[1]!);
				const twin = keys.find((k, x) => keys.some((o, y) => y > x && o.trim().toLowerCase() === k.trim().toLowerCase()));
				if (twin === undefined || !new RegExp(`${esc(n.replace(/^\./, ""))}\\s*\\.\\s*(?:merge|put|compute\\w*)\\s*\\(`).test(text)) continue;
				const own = new Slice(run);
				own.add(last);
				own.follow(split(text.slice(text.indexOf("(") + 1), ",")[0]!, last, undefined, 4);
				const pair = keys.filter((k) => k.trim().toLowerCase() === twin.trim().toLowerCase()).map((k) => `"${k}"`);
				return list(`the lines that count what "${clip(instead, 160)}" prints, where "${clip(line, 160)}" belongs`, own.found, `The cause: \`${n.replace(/^\./, "")}\` holds ${pair.join(" and ")} as different entries, so each has a part of the count. Make the key the same text before it is used.`);
			}
			const away = src.conditions(run.step(counting).l).guards.flatMap((n) => run.back(counting).concat(run.forth(counting)).filter((k) => run.step(k).l === n && sentAway(src, n, k)).slice(-2));
			if (away.length) return list(`the lines that count what "${clip(instead, 160)}" prints, where "${clip(line, 160)}" belongs. These tests sent something away before it was counted`, [...away.slice(0, 5), counting], "If one of them should have been counted, the test that sent it away is the line to change.");
		}
		if (gathered !== undefined) {
			const src = run.source(gathered)!;
			const c = src.conditions(run.step(gathered).l);
			const stops = run.back(gathered).concat(run.forth(gathered));
			// `if (a) {…} else if (b) { here }`: the first test keeps out what passes it.
			const inElse = (n: number): boolean => {
				for (let d = 0, k = n - 1; k < run.step(gathered).l - 1; k++) for (const ch of src.code[k]!.slice(k === n - 1 ? Math.max(0, src.code[k]!.search(/\bif\b/)) : 0)) if (ch === "{") d++; else if (ch === "}" && --d === 0) return true;
				return false;
			};
			const away = [...c.around, ...c.guards].flatMap((n) => stops.filter((k) => run.step(k).l === n && (c.guards.includes(n) ? sentAway(src, n, k) : run.end(k) !== undefined && (run.step(run.end(k)!).l === nextCode(src, n)) === inElse(n))));
			const texts = away.filter((k) => sized !== undefined || slice.uses(said(k), k).some((n) => /^"[^"]*\d/.test(run.vars(k).get(n)!))).slice(-3);
			if (texts.length) return list(`"${clip(instead, 160)}" back, which stands where "${clip(line, 160)}" belongs. Something may be missing from it: the last lines show what these tests kept out of ${src.name} line ${run.step(gathered).l}`, [...slice.found.slice(0, 6), ...(sized !== undefined && !slice.found.includes(sized) ? [sized] : []), ...texts], "Compare each value with what it should be, and look whether one that was kept out belongs in: the first wrong one shows the line to change.");
		}
		// A counter nothing counted.
		const zero = parts.length > 0 && site!.parts.some((p, k) => parts.includes(p) && /^(?:0|0\.0+|null|)$/.test(a![k + 1]!));
		const idle = zero ? idleIn(slice, slice.followed.filter((f) => f !== i)) ?? idleIn(slice, [i]) : undefined;
		return list(`"${clip(instead, 160)}" back, which stands where "${clip(line, 160)}" belongs`, slice.found, idle ? idleSays(idle) : slice.note ? `The cause: ${slice.note}` : undefined);
	};
	const SORT = /\.sort\s*\(|\.sorted\s*\(|new TreeMap|new TreeSet|new PriorityQueue/;
	/** The lines that sorted, or the tests that kept them from it. */
	const sorting = (slice: Slice): string => {
		const all = [...run.files.values()].flatMap((s) => s.code.flatMap((l, i) => (SORT.test(l) && !/^\s*import\b/.test(l) ? [{ s, n: i + 1 }] : [])));
		const ran = all.flatMap((x) => stepAt(x.s.name, x.n).slice(0, 1));
		for (const k of ran) slice.add(k);
		if (ran.length || !all.length) return ran.length ? "sorted" : "none";
		for (const x of all) for (const n of x.s.conditions(x.n).around) { const k = stepAt(x.s.name, n)[0]; if (k !== undefined) slice.add(k); }
		return "skipped";
	};
	/** The same rows in another order, each with the number of its place: the number is right and the list is not. */
	const misplaced = (line: string, instead: string, i: number): string | undefined => {
		const src = run.source(i);
		const site = src && siteOf(src, run.step(i).l);
		const [a, b] = [site?.shape.exec(instead)?.slice(1), site?.shape.exec(line)?.slice(1)];
		if (!src || !site || !a || !b) return undefined;
		// The part that counts: the same in every place, whatever stands there.
		const parts = (ls: readonly string[]) => ls.flatMap((l) => { const m = site.shape.exec(l)?.slice(1); return m ? [m] : []; });
		const [mine, theirs] = [parts(got), parts(wanted)];
		const k = a.findIndex((_, n) => mine.length === theirs.length && mine.every((m, x) => /^\d+$/.test(m[n]!) && m[n] === theirs[x]![n]));
		if (k < 0) return undefined;
		const rows = (ls: readonly string[]) => ls.flatMap((l) => { const m = site.shape.exec(l)?.slice(1); return m ? [{ place: m[k]!, rest: m.filter((_, n) => n !== k).join("\t") }] : []; });
		const [had, should] = [rows(got), rows(wanted)];
		if (had.length < 2 || had.length !== should.length || had.some((r, n) => r.place !== should[n]!.place) || had.map((r) => r.rest).sort().join("\n") !== should.map((r) => r.rest).sort().join("\n")) return undefined;
		const from = src.conditions(run.step(i).l).loops.map((n) => /:\s*(?:this\.)?(\w+)\s*\)/.exec(src.code[n - 1]!)?.[1])[0];
		const id = from && /#\d+$/.exec(run.vars(i).get(from) ?? run.vars(i).get(`.${from}`) ?? "")?.[0];
		if (!id) return undefined;
		const slice = new Slice(run);
		const order = sorting(slice);
		const puts = run.changes(id).filter((x) => run.source(x));
		for (const x of [...puts.slice(0, 2), ...puts.slice(-1)]) slice.add(x);
		return list(`the order of the rows. Each row is right and has the number of the place it is printed at, but \`${from}\` holds them in another order than asked for: "${clip(had[0]!.rest.replace(/\t/g, " "), 60)}" comes first where "${clip(should[0]!.rest.replace(/\t/g, " "), 60)}" belongs. ${order === "sorted" ? "These lines filled and sorted it" : "These lines filled it"}`, slice.found, "The line that puts a row in the wrong place, or the order in which the rows get there, is what to change.");
	};
	const complained = (line: string, i: number): string | undefined => {
		const slice = new Slice(run);
		slice.add(i);
		// The message of something the program threw itself: what counts is there, not where it was printed.
		for (const n of slice.uses(run.source(i)!.statement(run.step(i).l), i)) {
			const v = run.vars(i).get(n)!;
			if (!/^\w*(?:Exception|Error)\b/.test(v)) continue;
			const at = run.back(i).find((k) => t.steps[k]!.v[n] === v);
			let from = at === undefined ? -1 : at - 1;
			while (from > at! - 4 && from > 0 && /\bcatch\b/.test(run.source(from)?.code[run.step(from).l - 1] ?? "")) from--;
			if (from < 0 || !run.source(from) || !/\bthrow\b/.test(run.source(from)!.statement(run.step(from).l))) continue;
			slice.add(from);
			const led = slice.tests(from, true);
			for (const k of led) slice.add(k);
			for (const k of led.slice(0, 2)) slice.follow(run.source(k)!.statement(run.step(k).l), k, undefined, 40);
			slice.follow(run.source(from)!.statement(run.step(from).l), from, undefined, 40);
			const by = run.callerOf(from);
			if (by !== undefined) slice.follow(run.source(by)!.statement(run.step(by).l), by, undefined, 20);
			return list(`"${clip(line, 160)}", which should not be printed. ${run.source(from)!.name} line ${run.step(from).l} threw it`, slice.found, "The input is good, so a test in front of the `throw` or a value it goes by is wrong: compare each value with what it should be. The first wrong one shows the line to change, or the method that line calls.");
		}
		return undefined;
	};
	const unwanted = (line: string, i: number): string | undefined => {
		const threw = complained(line, i);
		if (threw) return threw;
		const slice = new Slice(run);
		slice.add(i);
		const tests = slice.tests(i, true);
		for (const n of slice.uses(run.source(i)!.statement(run.step(i).l), i)) {
			const id = /#\d+$/.exec(run.vars(i).get(n)!)?.[0];
			const at = id && !/element\(s\)/.test(run.vars(i).get(n)!) ? run.madeBy(id) : run.setBy(n, i);
			if (at !== undefined && slice.add(at)) tests.push(...slice.tests(at, true));
		}
		const chain = !tests.length && run.step(i).m.startsWith("lambda$") ? run.callerOf(i) : undefined;
		if (chain !== undefined && run.source(chain)) {
			slice.add(chain);
			slice.follow(run.source(chain)!.lines.slice(run.step(chain).l - 1, run.source(chain)!.last(run.step(chain).l)).join(" "), chain, undefined, 12);
			return list(`"${clip(line, 160)}", which should not be printed. This chain printed it`, slice.found, "The stage that should have stopped it, or the one that made it what it is, is the line to change.");
		}
		if (!tests.length) return undefined;
		for (const k of tests) slice.add(k);
		// What a method of the project gave it to print comes before what the tests went by.
		if (run.called(i).length) slice.follow(run.source(i)!.statement(run.step(i).l), i, undefined, 60);
		for (const k of tests) slice.follow(run.source(k)!.statement(run.step(k).l), k);
		return list(`"${clip(line, 160)}", which should not be printed${got.filter((g) => g === line).length > 1 ? " again" : ""}. It passed these tests and lines`, slice.found, slice.note ? `The cause: ${slice.note}` : "Either the last line prints the wrong thing, or a test above it let this through: that is the line to change.");
	};
	/** The stage of a chain that let a row go: the last filter that was given it. Each of its values is one of this run. */
	const rejected = (line: string, word: string): string | undefined => {
		const all = words(line);
		const score = (v: string) => (/element\(s\)/.test(v) ? 0 : all.filter((w) => holds(plain(v), w)).length);
		const isFilter = (i: number) => /\.\s*filter\s*\(/.test(run.source(i)?.code[run.step(i).l - 1] ?? "");
		let best = 0;
		let element: string | undefined;
		t.steps.forEach((s, i) => { if (s.m.startsWith("lambda$") && isFilter(i)) for (const v of Object.values(s.v)) if (holds(plain(v), word) && score(v) > best) { best = score(v); element = v; } });
		if (!element) return undefined;
		const given = t.steps.flatMap((s, i) => (s.m.startsWith("lambda$") && Object.values(s.v).includes(element!) ? [i] : []));
		const at = given.at(-1);
		if (at === undefined || !isFilter(at)) return undefined;
		// It went on as something else, or into a list: what came after it let it go.
		const own = new Set(run.called(at));
		const before = new Set(t.steps.slice(0, at + 1).flatMap((s) => Object.values(s.v)));
		if (t.steps.some((s, i) => i > at && !own.has(i) && Object.values(s.v).some((v) => !before.has(v) && (/element\(s\)/.test(v) ? all.filter((w) => holds(plain(v), w)).length : score(v)) >= best))) return undefined;
		const src = run.source(at)!;
		// A limit or `distinct()` further down could have dropped it as well.
		const chain = src.first(run.step(at).l);
		const rest = src.code.slice(run.step(at).l, src.last(chain)).join(" ");
		// The filter, what the methods it called went by, and where the values it was given besides the row came from.
		const inside = run.called(at).filter((k) => run.source(k) && !/\b(?:record|enum|class)\s+\w/.test(run.source(k)!.code[run.step(k).l - 1] ?? ""));
		const shown = [at, ...inside.slice(-4)];
		const text = src.statement(run.step(at).l);
		const outer = run.callerOf(at);
		for (const n of new Slice(run).uses(text, at)) {
			const v = run.vars(at).get(n)!;
			const name = n.replace(/^\./, "");
			const set = v === element || outer === undefined ? undefined : run.setBy(run.vars(outer).has(n) ? n : name, outer);
			if (set === undefined || !run.source(set) || run.source(set)!.first(run.step(set).l) === chain) continue;
			const ends = run.called(set).filter((k) => run.source(k) && run.after(k) === undefined && /\breturn\b/.test(run.source(k)!.code[run.step(k).l - 1]!));
			shown.push(set, ...ends.slice(-1));
		}
		const more = /\.\s*(limit|skip|distinct|takeWhile|dropWhile)\s*\(/.exec(rest)?.[1];
		return list(`the row of \`${word}\`, which is missing from the output. ${src.name} line ${run.step(at).l} was the last to look at it (${clip(plain(element), 140)})`, shown, more ? `Either this filter turned it away or the \`${more}\` after it did: that is the line to change, or a value it goes by.` : "This filter turned it away: the filter, the method it calls or a value it goes by is what to change.");
	};
	/** `alone`: go by the one word of the row the run ever held, when nothing else said more. */
	const lost = (line: string, alone = false): string | undefined => {
		const slice = new Slice(run);
		const word = words(line).filter((w) => w.length > 1 && !got.some((l) => holds(l, w))).find((w) => t.steps.some((s) => Object.values(s.v).some((v) => holds(plain(v), w))));
		if (!word) return undefined;
		// Still there where the rows are printed: the order or a limit left it out.
		const site = shaped(line)[0];
		const show = site ? stepAt(site.file, site.line).at(-1) : undefined;
		const lists = show === undefined ? [] : [...run.vars(show)].filter(([, v]) => /element\(s\)/.test(v));
		// The list the print goes through, when its loop names one: another list that still has the row was the input.
		const printsFrom = show === undefined ? undefined : run.source(show)!.conditions(run.step(show).l).loops.map((n) => /:\s*(?:this\.)?(\w+)\s*\)/.exec(run.source(show)!.code[n - 1]!)?.[1]).find((n) => lists.some(([x]) => x.replace(/^\./, "") === n));
		const kept = lists.filter(([n]) => !printsFrom || n.replace(/^\./, "") === printsFrom).find(([, v]) => holds(plain(v), word))?.[0].replace(/^\./, "");
		// Printed at the end of a chain: the list is what the chain began with, and says nothing about what came through.
		const chained = !!site && /\.\s*filter\s*\(/.test(run.files.get(site.file)!.statement(site.line, true));
		const turned = kept && !chained ? undefined : rejected(line, word);
		if (turned) return turned;
		if (kept) {
			const order = sorting(slice);
			for (const k of slice.tests(show!, true)) slice.add(k);
			return list(`the row of \`${word}\`, which is missing from the output. It is in \`${kept}\` when the rows are printed, so the order of the rows or a limit left it out`, slice.found, order === "sorted" ? "Either the order these lines make is not the one asked for, or the limit is wrong: that is the line to change." : order === "skipped" ? "The lines that sort never ran: the test that kept them from it is the line to change." : "The limit is the line to change.");
		}
		let single = -1;
		let many = -1;
		// The first time the whole row was there; a later one when it went on into a collection.
		const all = words(line).filter((w) => t.steps.some((s) => Object.values(s.v).some((v) => holds(plain(v), w))));
		// What the program was started with is a list of its inputs, not a row that is being read.
		const given = Object.values(t.steps[0]?.v ?? {}).find((v) => v.startsWith("["));
		const group = (v: string) => /element\(s\)/.test(v) || v === given;
		const one = alone && all.length === 1;
		const whole = (v: string) => all.filter((w) => holds(plain(v), w)).length;
		// A text of many lines, or an array of them, holds every row: which one is being worked on shows later.
		const page = (v: string) => { const each = v.startsWith('"') ? plain(v).replace(/^"|"$/g, "").trim().split("\n") : /^\[/.test(v) ? v.match(/"[^"]*"/g) ?? [] : []; return each.length > 1 && all.length > 1 && each.some((x) => whole(x) >= 2); };
		const best = Math.max(...t.steps.flatMap((s) => Object.values(s.v).filter((v) => !group(v) && !page(v)).map(whole)));
		// One word of several is an option or a name that stands for something else.
		let taken = false;
		let weak = false;
		const sizes = new Set<string>();
		for (const s of t.steps) for (const v of Object.values(s.v)) if (group(v) && !holds(plain(v), word)) sizes.add(/#\d+$/.exec(v)?.[0] ?? "");
		t.steps.forEach((s, i) => { if (run.source(i) && !/\b(?:record|enum|class)\s+\w/.test(run.source(i)!.code[s.l - 1] ?? "")) for (const v of Object.values(s.v)) {
			if (!holds(plain(v), word) || page(v)) continue;
			if (group(v)) {
				many = i;
				// A collection that grew by it, not the one it was read from.
				const id = /#\d+$/.exec(v)![0];
				if (single >= 0 && whole(v) >= best && sizes.has(id)) taken = true;
				sizes.add(id);
				continue;
			}
			// A part of the row in a method that has ended, and later the whole of it: that is where it went on (nemotron
			// adv-focus-r42: the project's reader printed it, and the code that read that print back lost it).
			const further = single >= 0 && weak && whole(v) >= best && (run.forth(single).at(-1) ?? single) < i;
			if (single < 0 || taken || further) { if (whole(v) >= best || single < 0) { single = i; weak = whole(v) < best; } }
		} });
		// Alone in no variable since it went into a collection: what goes through the collection is where to look.
		let late = -1;
		t.steps.forEach((s, i) => { if (run.source(i) && !/\b(?:record|enum|class)\s+\w/.test(run.source(i)!.code[s.l - 1] ?? "") && Object.values(s.v).some((v) => !group(v) && holds(plain(v), word))) late = i; });
		const into = many < 0 ? undefined : run.setBy(Object.entries(t.steps[many]!.v).find(([, v]) => group(v) && holds(plain(v), word))![0], many);
		const inGroup = into !== undefined && one && words(line).length > 1 && late < (run.end(into) ?? into);
		if (into !== undefined && one && words(line).length > 1 && !inGroup && single < into) single = late;
		if (single >= 0 && !inGroup && (best > 1 || words(line).length === 1 || one)) {
			// Until the variable holds something else, or its method ends.
			const names = Object.entries(t.steps[single]!.v).filter(([, v]) => holds(plain(v), word)).map(([n]) => n);
			// Out of a method that only made an object of it, back to the line that called it.
			let from = single;
			while (t.steps[from]!.m === "<init>" && run.callerOf(from) !== undefined) from = run.callerOf(from)!;
			const on = run.forth(from);
			const until = on.findIndex((k) => names.some((n) => t.steps[k]!.v[n] !== undefined && !holds(plain(t.steps[k]!.v[n]!), word)));
			const rest = [from, ...(until < 0 ? on : on.slice(0, until))];
			// Only the lines of this row: one that comes back starts the next.
			const head = rest.findIndex((k, x) => x > 0 && (rest.slice(0, x - 1).some((p) => t.steps[p]!.l === t.steps[k]!.l) && t.steps[rest[x - 1]!]!.l !== t.steps[k]!.l || /^\s*(?:for|while)\b/.test(run.source(k)?.code[t.steps[k]!.l - 1] ?? "")));
			const row = head < 0 ? rest : rest.slice(0, head);
			const before = run.back(from);
			const isTest = (k: number) => /\b(?:if|while|switch|case)\b/.test(run.source(k)?.code[t.steps[k]!.l - 1] ?? "");
			const lastTest = row.filter(isTest).at(-1) ?? before.find(isTest);
			// A method it went into gave nothing back: the lines that decided that.
			for (const k of row) {
				const inside = run.called(k);
				const nothing = run.end(k) !== undefined && Object.values(run.step(run.end(k)!).v).some((v) => v === "null" || v === "false") || row.some((x) => x !== k && /[!=]= null/.test(run.source(x)?.lines[t.steps[x]!.l - 1] ?? ""));
				if (nothing && inside.some((x) => Object.values(t.steps[x]!.v).some((v) => holds(plain(v), word)))) for (const x of inside.filter((y) => run.source(y)).slice(-3)) slice.add(x);
			}
			for (const k of row.slice(-7)) slice.add(k, 5);
			if (lastTest !== undefined) { slice.add(lastTest); slice.follow(run.source(lastTest)!.statement(t.steps[lastTest]!.l), lastTest, undefined, 2); }
			// Its last line put it into a list: it is still there, and what prints does not read that list.
			const holder = late > row.at(-1)! ? undefined : row.slice(1).concat(run.after(row.at(-1)!) ?? []).flatMap((k) => Object.entries(run.step(k).v).filter(([, v]) => /element\(s\)/.test(v) && holds(plain(v), word) && whole(v) >= best).map(([n]) => n.replace(/^\./, ""))).at(-1);
			return list(`the row of \`${word}\`, which is missing from the output. These are the last lines that had it`, slice.found, holder ? `The last of them put it into \`${holder}\`, and no later line took it out: what should print it does not read that \`${holder}\`, or never runs.` : "After them nothing held it any more: the test or line that lets it go is the line to change, or the line that made a wrong value it goes by.");
		}
		if (many < 0 || !Object.values(t.steps[many]!.v).some((v) => holds(plain(v), word) && (whole(v) > 1 || words(line).length === 1 || one))) return undefined;
		const name = Object.entries(t.steps[many]!.v).find(([, v]) => holds(plain(v), word))![0];
		const uses = [...(inGroup ? run.forth(into!) : [many, ...run.forth(many)])].filter((k) => run.source(k) && slice.uses(run.source(k)!.statement(t.steps[k]!.l), k).includes(name));
		const lines = new Map<string, number>();
		const put = (k: number | undefined) => { if (k !== undefined && run.source(k)) lines.set(`${run.step(k).f}:${run.step(k).l}`, k); };
		put(run.setBy(name, many));
		for (const k of uses) { put(run.back(k).find((x) => t.steps[x]!.l === run.source(k)!.conditions(t.steps[k]!.l).loops[0])); put(k); }
		// Handed to a method of the project: what that gave back.
		if (inGroup) for (const k of uses) for (const m of new Set(run.called(k).map((x) => run.step(x).m).filter((m) => !m.startsWith("lambda$") && m !== "<init>"))) {
			const inside = run.called(k).filter((x) => run.step(x).m === m);
			if (inside.some((x) => run.step(x).n && Object.values(run.step(x).v).some((v) => group(v) && holds(plain(v), word)))) put(inside.at(-1));
		}
		// The loop left before its end: the line that left it.
		for (const k of uses.slice(-1)) {
			const src = run.source(k)!;
			const from = /^\s*for\b.*\{\s*$/.test(src.code[t.steps[k]!.l - 1]!) ? t.steps[k]!.l : src.conditions(t.steps[k]!.l).loops[0];
			if (from === undefined) continue;
			let depth = 0;
			let to = from;
			for (let n = from - 1; n < src.code.length; n++) { for (const c of src.code[n]!) depth += c === "{" ? 1 : c === "}" ? -1 : 0; if (depth <= 0 && n >= from) { to = n + 1; break; } }
			const last = [...run.back(k).reverse(), ...run.forth(k)].filter((x) => t.steps[x]!.l >= from && t.steps[x]!.l <= to).at(-1);
			if (last !== undefined && t.steps[last]!.l !== from) {
				const left = new Slice(run);
				left.add(last);
				for (const x of left.tests(last, false)) left.add(x);
				return list(`the row of \`${word}\`, which is missing from the output. It is in \`${name.replace(/^\./, "")}\`, and the loop that goes through it (${src.name} line ${from}) ended before it got there`, left.found, "The loop ended at the last of these lines: that is the line to change.");
			}
		}
		return list(`the row of \`${word}\`, which is missing from the output. It is in \`${name.replace(/^\./, "")}\`, and no step ever took it out of there`, [...lines.values()].slice(0, 5), "Either the loop or call that goes through it leaves this one out, or nothing was written to print it.");
	};
	const unprinted = (line: string, only = false): string | undefined => {
		// Where the program would print it, and never got to.
		const own = shaped(line).find((s) => s.words > 2 && !stepAt(s.file, s.line).length);
		// Or where it would throw it.
		const thrown = own ? undefined : [...run.files.values()].flatMap((s) => s.lines.flatMap((l, k) => {
			const text = /\bthrow\s+new\s+[\w.]+\s*\(\s*"((?:[^"\\]|\\.){6,})"/.exec(l)?.[1];
			return text && line.includes(norm(text)) && !stepAt(s.name, k + 1).length ? [{ file: s.name, line: k + 1, shape: new RegExp(`^.*${esc(norm(text))}(.*)$`) }] : [];
		}));
		if (only && own) return undefined;
		const site = own ?? (thrown?.length === 1 ? thrown[0] : undefined);
		if (!site) return undefined;
		const slice = new Slice(run);
		const src = run.files.get(site.file)!;
		const c = src.conditions(site.line);
		const cells = site.shape.exec(line)?.slice(1).flatMap((x) => words(x ?? "")) ?? [];
		const head = `why "${clip(line, 160)}" was not printed. ${site.file} line ${site.line} ${own ? "prints" : "throws"} it and never ran`;
		for (const n of c.around) {
			const all = stepAt(site.file, n);
			if (!all.length) continue;
			// The time the line's own values were there, else the last one.
			const score = (i: number) => { const vs = [...run.vars(i).values()].filter((v) => !/element\(s\)/.test(v)).join(" "); return cells.filter((w) => holds(vs, w)).length; };
			const at = all.reduce((b, i) => (score(i) >= score(b) ? i : b));
			slice.add(at);
			slice.follow(src.statement(n), at);
			const idle = idleIn(slice, [at]);
			return list(head, slice.found, idle && all.length === 1 ? idleSays(idle) : undefined);
		}
		return undefined;
	};

	/** A line whose own words are nowhere in the program and in no value it ever held: no line of it can print that yet.
	 *  nemotron adv-focus-r40 T53-T60: the summary line had never been written, and a right error message was followed. */
	const unwrittenLine = (line: string): string | undefined => {
		const code = [...run.files.values()].map((s) => s.lines.join("\n").replace(/"(?:[^"\\\n]|\\.)*"|\/\/.*|\/\*[\s\S]*?\*\//g, (x) => (x.startsWith("/") ? " " : x))).join("\n");
		// A name is printed as it is written, if at all: a variable `total` is no text "Total".
		const texts = (code.match(/"(?:[^"\\\n]|\\.)*"/g) ?? []).join("\n").toLowerCase();
		// A value the record cut short could hold the word, unless the whole input is known.
		if (pairs.some((p) => p.w === line) || (want.data === undefined && t.steps.some((s) => Object.values(s.v).some((v) => v.includes("..."))))) return undefined;
		const word = words(line).filter((w) => /^\p{L}{4,}$/u.test(w)).find((w) => !want.data?.toLowerCase().includes(w.toLowerCase()) && !texts.includes(w.toLowerCase()) && !code.includes(w) && !t.steps.some((s) => Object.values(s.v).some((v) => v.toLowerCase().includes(w.toLowerCase()))));
		if (!word) return undefined;
		let out = t.steps.length - 1;
		while (out >= 0 && !(t.steps[out]!.o?.trim() && run.source(out))) out--;
		const at = out < 0 ? undefined : `${run.source(out)!.name} line ${run.step(out).l}: \`${clip(run.source(out)!.statement(run.step(out).l), 200)}\``;
		return `The harness ran it again: no line of the program prints "${clip(line, 160)}". The word "${word}" is in no text of its code, nor in any value it had, so this line is still to be written.${at ? ` The last line this run printed on stdout came from ${at}.` : ""} What it did print is not the reason.`;
	};

	// The first wrong line in time is the nearest to what made it wrong.
	const figures = (l: string) => l.replace(/\d+(?:[.,]\d+)*/g, "#");
	const near = (line: string, i: number) => {
		const where = run.source(i) ? siteOf(run.source(i)!, run.step(i).l) : undefined;
		const theirs = new Set(words(line.toLowerCase()));
		const shape = where?.words ? where.shape.exec(line) : undefined;
		const all = missing.map((w) => { const mine = words(w.toLowerCase()); const n = mine.filter((x) => theirs.has(x)).length; return { w, n, all: mine.length, same: !!shape && !!where!.shape.exec(w) && (shape.length < 3 || where!.shape.exec(w)!.some((x, k) => k > 0 && x.toLowerCase() === shape[k]!.toLowerCase())), site: !!shape && where!.shape.test(w) }; });
		const best = all.filter((x) => x.same || (!x.site && (x.n * 2 > x.all || (x.n > 0 && figures(x.w) === figures(line))))).sort((a, b) => Number(b.same) - Number(a.same) || b.n / b.all - a.n / a.all)[0]?.w;
		// Every part of it is wrong: the one missing line of that print is still the one it stands for.
		const only = all.filter((x) => x.site);
		return best ?? (only.length === 1 && missing.length === 1 && extra.length === 1 ? only[0]!.w : undefined);
	};
	const isError = (x: { l: string; i: number }) => linesOf(t.steps[x.i]!.e ?? "").includes(x.l);
	/** The check says what belongs on stderr too: an error message it does not name is one too many. */
	const saysErrors = linesOf(t.err).some((l) => wanted.includes(l) || !!want.fine?.some((f) => norm(f) === l));
	/** An error message of a run that ended as it should, and that says nothing about a missing line, is no fault. */
	const inOrder = (x: { l: string; i: number }) => isError(x) && !saysErrors && (want.exit === "nonzero" ? t.exit !== 0 : t.exit === 0) && !missing.some((w) => words(w).some((v) => /\p{L}/u.test(v) && v.length > 2 && holds(x.l, v)));
	const wrongEnd = want.exitCode !== undefined ? t.exit !== want.exitCode : want.exit === "zero" ? t.exit !== 0 : want.exit === "nonzero" ? t.exit === 0 : false;
	// A run that gave up says so in its last message; an earlier one is about something it went on after.
	const lastError = want.exit === "zero" && t.exit !== 0 ? extra.filter((x) => run.source(x.i) && isError(x)).at(-1) : undefined;
	const first = lastError ?? extra.filter((x) => run.source(x.i) && !inOrder(x))[0];
	/** Where every line is known, a line too many is wrong; where the check only names what has to be there, it is not. */
	const mayBlame = !!first && (!!want.exact || wrongEnd || isError(first));
	/** A line that has nothing in common with the right one, but stands between the same two others. */
	const inPlace = (x: { l: string; i: number }): string | undefined => {
		// Each stream has its own order.
		const err = isError(x);
		const own = t.steps.flatMap((s, i) => linesOf((err ? s.e : s.o) ?? "").map((l) => ({ l, i })));
		const at = own.findIndex((p) => p.i === x.i && p.l === x.l);
		const place = (l: string) => (own.filter((g) => g.l === l).length === 1 && wanted.filter((w) => w === l).length === 1 ? wanted.indexOf(l) : -1);
		let up = 1;
		while (at - up >= 0 && place(own[at - up]!.l) < 0) up++;
		let down = 1;
		while (at + down < own.length && place(own[at + down]!.l) < 0) down++;
		const above = at - up < 0 ? undefined : place(own[at - up]!.l);
		const below = at + down >= own.length ? undefined : place(own[at + down]!.l);
		// An error message comes when something went wrong: only between two right ones does it stand for another.
		if (err ? above === undefined || below === undefined : above === undefined && below === undefined) return undefined;
		const n = above === undefined ? below! - down : above + up;
		if (above !== undefined && below !== undefined && below - n !== down) return undefined;
		const w = wanted[n];
		// Another statement prints that one.
		const theirs = w === undefined ? undefined : shaped(w)[0];
		if (theirs && theirs.words > 2 && !(run.step(x.i).l === theirs.line && run.source(x.i)?.name === theirs.file)) return undefined;
		return w !== undefined && missing.includes(w) ? w : undefined;
	};
	const pairs = extra.flatMap((x) => { const w = near(x.l, x.i) ?? inPlace(x); return w ? [{ w, x }] : []; });
	const other = pairs.length && extra.indexOf(pairs[0]!.x) === 0 ? pairs[0] : undefined;
	const stands = other?.w;
	const missed = (l: string) => { const n = unwrittenLine(l); if (n) return n; const u = unprinted(l); return u || pairs.some((p) => p.w === l) ? undefined : lost(l); };
	const early = want.exit === "zero" && t.exit !== 0 && first && !stands;
	/** The same rows, written another way: nothing was lost and no value has to be followed; the print is what is wrong. */
	const otherForm = (): string | undefined => {
		// The two hold the same values, whatever the order and however often; what only one of them has must be numbers with
		// their units (nemotron adv-focus-r40: `[alpha](https://…/alpha),alpha,512.00 KB` for `https://…/alpha,alpha,524288`).
		const same = (a: string, b: string) => {
			const [mine, theirs] = [new Set<string>(words(a)), new Set<string>(words(b))];
			const measure = (rest: string[]) => rest.every((w) => /^\d[\d.,_]*\p{L}{0,2}$/u.test(w) || /^(?:[KMGT]?i?B|bytes?)$/i.test(w));
			// Two names or more: rows that share one number or one name are other rows.
			return [...mine].filter((w) => theirs.has(w) && /\p{L}/u.test(w)).length >= 2
				&& measure([...mine].filter((w) => !theirs.has(w))) && measure([...theirs].filter((w) => !mine.has(w)))
				&& a.replace(/[\p{L}\p{N}\s.]/gu, "") !== b.replace(/[\p{L}\p{N}\s.]/gu, "");
		};
		const free = [...missing];
		const rows = extra.flatMap((x) => { const k = free.findIndex((w) => same(w, x.l)); return k < 0 ? [] : [{ x, w: free.splice(k, 1)[0]! }]; });
		// One row alone could be an accident, and every line of that print has to be such a row.
		if (rows.length < 2 || rows.some((r) => r.x.i !== undefined && run.step(r.x.i).l !== run.step(rows[0]!.x.i).l)) return undefined;
		const { x, w } = rows[0]!;
		const src = run.source(x.i);
		if (!src || !siteOf(src, run.step(x.i).l)?.words || extra.some((e) => run.step(e.i).f === run.step(x.i).f && run.step(e.i).l === run.step(x.i).l && !rows.some((r) => r.x === e))) return undefined;
		const slice = new Slice(run);
		slice.add(x.i);
		let tested = false;
		for (let at: number | undefined = x.i; at !== undefined; at = run.callerOf(at)) {
			if (at !== x.i) slice.add(at);
			for (const k of slice.tests(at, true)) { slice.add(k); tested = true; }
		}
		const none = free.filter((l) => !shaped(l).some((s) => s.words > 0));
		return list(`the form of the rows. "${clip(x.l, 160)}" was printed where "${clip(w, 160)}" belongs: the same row, written another way, and so for ${rows.length} rows${none.length ? `. No line of the program prints "${clip(none[0]!, 120)}" either` : ""}. This printed them`, slice.found,
			tested ? "The rows are there; how they are written is wrong: change this print, or the test in front of it that should have led to another one." : "The rows are there; how they are written is wrong. No test stands in front of this print, so every run writes them this way: this is the place for the other form.");
	};
	const said = otherForm() ?? (early && mayBlame ? unwanted(first.l, first.i) : undefined)
		?? missing.slice(0, stands ? missing.indexOf(stands) : 0).map(missed).find(Boolean)
		?? (stands ? misplaced(stands, first!.l, first!.i) ?? explainValue(stands, first!.l, first!.i) : undefined)
		?? missing.map(missed).find(Boolean)
		?? (mayBlame ? complained(first.l, first.i) : undefined)
		?? missing.map((l) => unprinted(l, true)).find(Boolean)
		?? (mayBlame ? unwanted(first.l, first.i) : undefined)
		?? missing.map((l) => unprinted(l)).find(Boolean)
		?? pairs.map((p) => explainValue(p.w, p.x.l, p.x.i)).find(Boolean)
		?? missing.map((l) => lost(l, true)).find(Boolean);
	if (said) return said;
	const out = linesOf(t.out);
	const errLines = linesOf(t.err);
	const onOut = wanted.filter((w) => { const k = out.includes(w) ? -1 : errLines.indexOf(w); if (k >= 0) errLines.splice(k, 1); return k < 0; });
	if (!missing.length && !extra.length && want.exact && wanted.some((_, i) => i < out.length && onOut.length === out.length && out[i] !== onOut[i])) {
		const slice = new Slice(run);
		const order = sorting(slice);
		return order === "none" ? undefined : list(`the order of the rows. Every line is right, and they come out in another order than they should. ${order === "sorted" ? "This sorted them" : "The lines that sort never ran; these are the tests in front of them"}`, slice.found, order === "sorted" ? "The order it makes is not the one asked for: that is the line to change." : "The test that kept the sort from running is the line to change.");
	}
	const wrongExit = want.exitCode !== undefined ? t.exit !== want.exitCode : want.exit === "zero" ? t.exit !== 0 : want.exit === "nonzero" ? t.exit === 0 : false;
	if (wrongExit && !missing.length) {
		const at = t.steps.length - 1;
		const slice = new Slice(run);
		if (!run.source(at)) return undefined;
		slice.add(at);
		for (const k of slice.tests(at, false)) slice.add(k);
		return list(`how it ended with exit ${t.exit}${want.exitCode !== undefined ? ` where ${want.exitCode} belongs` : ""}. The last line that ran, and the tests that led to it`, slice.found, "The run has to end there with the exit code asked for: that is the line to change.");
	}
	return undefined;
}

/** Where a name is declared, when one place declares it. */
function declared(run: Run, name: string): string {
	const at = [...run.files.values()].flatMap((s) => s.code.flatMap((l, i) => (new RegExp(`^\\s*(?:(?:private|public|protected|static|final|volatile)\\s+)*(?:int|long|double|float|boolean|String|Integer|Long|Double)\\s+${esc(name)}\\s*(?:=|;)`).test(l) ? [`${s.name} line ${i + 1}`] : [])));
	return at.length === 1 ? ` (${at[0]})` : "";
}
