/**
 * What an edit call says, when it is written another way than the tool asks (vscode-free, pure). Models send the arguments of
 * other tools they know (`file_path`, `old_string`, `"lines": "11-13"`), wrap them once more, name a file by its last part, or
 * put into the text what stood around it: a code fence, line numbers, `-`/`+` marks, `&lt;` for `<`. Each has one reading, and
 * the call is put into the tool's own form before it is logged, so the log, the tool and later requests all have the same edit.
 *
 * Nothing is guessed: text is rewritten only when old_text is not in the file as sent and is there after the rewrite, and a path
 * only when one file is meant. The list of ways is eval/faults/edits.ts (`npm run edit-score`): 40 of 121 were made as meant before.
 */
import { isReadOnlyCommand } from "../harness/tools/shellReadOnly";
import { languageOf } from "../languages";
import { findMatches, lineLikeness, rejoinLiterals } from "./matching";

export interface CallForm { name: string; input: Record<string, unknown>; notes: string[] }
/** The workspace as the call sees it. Without it only names and shapes are put right. */
export interface FormFiles { root: string; files: readonly string[]; read(rel: string): string | undefined; /** Whether an absolute path is there. Without it no path outside the workspace is put right. */ exists?(abs: string): boolean }
type Rec = Record<string, unknown>;

const EDITS = new Set(["edit_file", "replace_lines", "insert_lines", "write_file"]);
const PATH = ["file_path", "filepath", "filePath", "filename", "file_name", "fileName", "file", "target_file", "targetFile"];
const OLD = ["old_string", "old_str", "oldText", "oldString", "oldStr", "old", "search", "find", "original", "before", "old_content"];
const NEW = ["new_string", "new_str", "newText", "newString", "newStr", "new", "replace", "replacement", "updated", "after", "new_content"];
const START = ["startLine", "start", "from_line", "fromLine", "from", "line_start", "first_line"];
const END = ["endLine", "end", "to_line", "toLine", "to", "line_end", "last_line"];

const isRec = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);
const filled = (v: unknown): boolean => v !== undefined && v !== null && v !== "";
const json = (v: unknown): unknown => { if (typeof v !== "string" || !/^\s*[[{]/.test(v)) return undefined; try { return JSON.parse(v); } catch { return undefined; } };
/** The first of `names` the record has becomes `to`, when it has no `to` of its own. */
function rename(rec: Rec, to: string, names: readonly string[], ok: (v: unknown) => boolean): void {
	if (filled(rec[to])) return;
	const n = names.find((k) => k in rec && ok(rec[k]));
	if (n) { rec[to] = rec[n]; delete rec[n]; }
}
const text = (v: unknown): boolean => typeof v === "string" || (Array.isArray(v) && v.length > 0 && v.every((l) => typeof l === "string"));
const joined = (rec: Rec, key: string): void => { if (Array.isArray(rec[key]) && text(rec[key])) rec[key] = (rec[key] as string[]).map((l) => l.replace(/\n$/, "")).join("\n"); };
const whole = (v: unknown): boolean => filled(v) && Number.isInteger(Number(v)) && Number(v) > 0;

const FIELD = new RegExp(`(?<=^|[{\\[,]\\s*)"(${["old_text", "new_text", "replace_all", "path", "file_path", ...OLD, ...NEW].join("|")})"\\s*:\\s*`, "g");
/** What a JSON text says, read three ways. A model that forgets one escape forgets it in a pattern: quotes only, backslashes
 *  too, or the `\n` of a string in the code as well. The file decides which one was meant. */
const READINGS: ReadonlyArray<(t: string) => string> = [
	(t) => t.replace(/\\(u[0-9a-fA-F]{4}|[\s\S])/g, (_, c: string) => (c.length > 1 ? String.fromCharCode(parseInt(c.slice(1), 16)) : c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "" : c === "b" || c === "f" ? `\\${c}` : /["\\/]/.test(c) ? c : `\\${c}`)),
	(t) => t.replace(/\\([\s\S])/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "" : c === '"' ? '"' : `\\${c}`)),
	(t) => t.replace(/\\([\s\S])|"/g, (() => {
		let open = false;
		return (all: string, c?: string) => {
			if (all === '"' || c === '"') { open = !open; return '"'; }
			if (open && c !== "\\") return all;
			return c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "" : all;
		};
	})()),
];
/** Marks of a text read the wrong way: a string left open on its line, an escape no language's plain string has (`\\.`). */
const misread = (t: string): number => t.split("\n").filter((l) => !l.includes('"""') && (l.replace(/\\.|'"'/g, "").match(/"/g)?.length ?? 0) % 2 === 1).length + ((t.match(/"(?:\\.|[^"\\\n])*"/g) ?? []).join("").replace(/\\\\/g, "").match(/\\[.$()[\]{}*+?|dwWDS]/g)?.length ?? 0);

/**
 * `edits` sent as text that is not JSON, because the code in it has `"` that was not escaped. The names of the fields still say
 * where each text starts and ends. Undefined when they do not: a text cut off has no closing quote.
 * nemotron adv-focus-r39: ten calls, 15% of the run, each answered with "check quotes and escapes".
 */
export function editsFromText(raw: string, content?: string): Array<Record<string, unknown>> | undefined {
	const at = [...raw.matchAll(FIELD)];
	if (!at.length || !/^\s*[[{]/.test(raw)) return undefined;
	type Entry = { old?: string; now?: string; all?: boolean; plain?: boolean };
	const entries: Entry[] = [{}];
	for (const [i, m] of at.entries()) {
		const value = raw.slice(m.index + m[0].length, at[i + 1]?.index ?? raw.length);
		if (m[1] === "path" || m[1] === "file_path") continue;
		const key = m[1] === "replace_all" ? "all" : m[1] === "old_text" || OLD.includes(m[1]!) ? "old" : "now";
		if (key in entries.at(-1)!) entries.push({});
		const entry = entries.at(-1)!;
		if (key === "all") { entry.all = /^\s*"?true/i.test(value); continue; }
		const block = /^"""\n?([\s\S]*?)\n?"""[\s}\]),[{]*$/.exec(value);
		const text = block ?? /^"([\s\S]*)"[\s}\]),[{]*$/.exec(value);
		// A field's name inside a text: its end was not found, so where one text stops is a guess.
		if (!text || /\b(?:old|new)_text\b/.test(text[1]!)) return undefined;
		if (block) entry.plain = true;
		// The closing quote was escaped by mistake.
		entry[key] = /(?:^|[^\\])(?:\\\\)*\\$/.test(text[1]!) ? text[1]!.slice(0, -1) : text[1]!;
	}
	const file = content?.replace(/\r\n/g, "\n");
	return entries.every((e) => e.old !== undefined) ? entries.map((e) => {
		const ways = (e.plain ? [(t: string) => t] : READINGS).map((read) => ({ old: read(e.old!), now: e.now === undefined ? undefined : read(e.now) }));
		const found = file === undefined ? [] : ways.filter((w) => w.old.trim() && findMatches(file, w.old).length > 0);
		// With no place in the file, the reading closest to it, so that the answer names a real difference.
		const lines = new Set((file ?? "").split("\n").map((l) => l.trim()));
		const apart = (w: { old: string; now?: string }) => misread(w.now ?? "") + (found.length ? 0 : 100 * w.old.split("\n").filter((l) => !lines.has(l.trim())).length);
		const best = (found.length ? found : ways).reduce((a, b) => (apart(b) < apart(a) ? b : a));
		return { old_text: best.old, ...(best.now === undefined ? {} : { new_text: best.now }), ...(e.all ? { replace_all: true } : {}) };
	}) : undefined;
}

/** One entry of `edits`, whatever its keys. */
function oneEdit(v: unknown): unknown {
	const e = Array.isArray(v) && v.length === 2 && v.every((t) => typeof t === "string") ? { old_text: v[0], new_text: v[1] } : json(v) ?? v;
	if (!isRec(e)) return e;
	const out = { ...e };
	rename(out, "old_text", OLD, text);
	if (!("new_text" in out)) rename(out, "new_text", NEW, text);
	joined(out, "old_text");
	joined(out, "new_text");
	return out;
}

function shaped(name: string, input: Rec): Rec {
	let rec: Rec = { ...input };
	for (const k of ["arguments", "input", "parameters", "args", "params"]) {
		const inner = isRec(rec[k]) ? rec[k] : json(rec[k]);
		if (isRec(inner) && !filled(rec.path) && !filled(rec.edits)) rec = { ...inner };
	}
	rename(rec, "path", PATH, (v) => typeof v === "string");
	if (name === "edit_file") {
		const list = json(rec.edits) ?? rec.edits;
		if (isRec(list)) rec.edits = [oneEdit(list)];
		else if (Array.isArray(list)) rec.edits = (list.length === 2 && list.every((t) => typeof t === "string" && json(t) === undefined) ? [list] : list).map(oneEdit);
		else if (!filled(rec.script)) {
			const e = oneEdit(rec) as Rec;
			if (typeof e.old_text === "string") rec = { ...(filled(rec.path) ? { path: rec.path } : {}), edits: [{ old_text: e.old_text, ...("new_text" in e ? { new_text: e.new_text } : {}), ...(filled(rec.replace_all) ? { replace_all: rec.replace_all } : {}) }] };
		}
		const entries = Array.isArray(rec.edits) ? rec.edits.filter(isRec) : [];
		if (!filled(rec.path)) {
			const named = new Set(entries.map((e) => ["path", ...PATH].map((k) => e[k]).find((v) => typeof v === "string")));
			if (named.size === 1 && [...named][0]) rec.path = [...named][0];
		}
	}
	if (name === "replace_lines") {
		const range = rec.lines ?? rec.line_range ?? rec.range;
		const pair = Array.isArray(range) ? range : typeof range === "string" ? /^\s*L?(\d+)\s*(?:-|,|:|to)\s*L?(\d+)\s*$/i.exec(range)?.slice(1) : undefined;
		if (pair?.length === 2 && pair.every(whole) && !filled(rec.start_line) && !filled(rec.end_line)) { rec.start_line = Number(pair[0]); rec.end_line = Number(pair[1]); for (const k of ["lines", "line_range", "range"]) delete rec[k]; }
		rename(rec, "start_line", START, whole);
		rename(rec, "end_line", END, whole);
		if (!("new_text" in rec) || rec.new_text === null) rename(rec, "new_text", [...NEW, "content", "text"], text);
		joined(rec, "new_text");
		for (const k of ["start_line", "end_line"]) if (typeof rec[k] === "string" && whole(rec[k])) rec[k] = Number(rec[k]);
		// One line sent for one line named: that line. More lines do not say where the range ends.
		if (whole(rec.start_line) && !filled(rec.end_line) && typeof rec.new_text === "string" && !rec.new_text.trimEnd().includes("\n") && !filled(rec.reuse_call_id)) rec.end_line = rec.start_line;
		if (whole(rec.start_line) && whole(rec.end_line) && Number(rec.start_line) > Number(rec.end_line)) [rec.start_line, rec.end_line] = [rec.end_line, rec.start_line];
	}
	if (name === "insert_lines" || name === "write_file") {
		rename(rec, "content", ["text", "new_text", "contents", "file_text", "code", "file_content", "body"], text);
		joined(rec, "content");
		if (name === "insert_lines") rename(rec, "line", ["insert_line", "line_number", "at", "before_line"], whole);
	}
	return rec;
}

/** Paths into a folder with the workspace's own name, whose way there is all but the workspace's and which is not there: the
 *  workspace, mistyped (nemotron adv-focus-r41 T29-T32: `…gn_T/ws` for `…gn/T/ws`, four turns of "No such file"). */
function inWorkspace(text: string, w: FormFiles): { text: string; from: string } | undefined {
	const root = w.root.replace(/\/+$/, "");
	const name = root.split("/").pop()!;
	const own = [root, root.startsWith("/private/") ? root.slice(8) : `/private${root}`];
	if (!w.exists || name.length < 3) return undefined;
	let from: string | undefined;
	const out = text.replace(new RegExp(`(?<![\\w./~$-])/[^\\s'"|;&]*?/${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=/|$|[\\s'"|;&])`, "g"), (p) => {
		if (own.includes(p) || !own.some((o) => lineLikeness(p, o) >= 0.9) || w.exists!(p)) return p;
		from = p;
		return root;
	});
	return from ? { text: out, from } : undefined;
}

/** The file a path means: without what was put around it, and by its name when one file has that name. */
function meantPath(p: string, w: FormFiles, mayBeNew: boolean): string | undefined {
	const has = (f: string) => !f.startsWith("/") && (w.files.includes(f) || w.read(f) !== undefined);
	const root = w.root.replace(/\/+$/, "");
	const roots = [root, root.startsWith("/private/") ? root.slice(8) : `/private${root}`];
	let s = p.trim().replace(/^(["'`<])(.*)["'`>]$/, "$2").trim().replace(/^file:(?:\/\/)?(?=\/)/, "").replace(/\\/g, "/").replace(/^\.\//, "");
	s = inWorkspace(s, w)?.text ?? s;
	for (const r of roots) if (s.startsWith(`${r}/`)) s = s.slice(r.length + 1);
	if (s !== p && has(s)) return s;
	if (has(s)) return undefined;
	const cut = [s.replace(/(?::|#L)\d+(?:-L?\d+)?(?::\d+)?$/, ""), s.replace(/^\/+/, ""), s.replace(/^[ab]\//, ""), s.replace(/^\/?(?:workspace|repo|project)\//, "")].find((c) => c !== s && has(c));
	if (cut) return cut;
	if (!mayBeNew) {
		const base = s.replace(/(?::|#L)\d+(?:-L?\d+)?$/, "").split("/").pop()!;
		const named = w.files.filter((f) => f.split("/").pop() === base);
		if (base && named.length === 1) return named[0];
	}
	// `/src/New.java`: a new file in a folder the workspace has.
	const top = /^\/+([^/]+\/).*/.exec(s);
	if (top && w.files.some((f) => f.startsWith(top[1]!))) return s.replace(/^\/+/, "");
	return s !== p && s && !s.startsWith("/") ? s : undefined;
}

const nonBlank = (t: string): string[] => t.split("\n").filter((l) => l.trim());
const NUMBER = /^\s*(\d+)(?: ?\| ?|\t|: )/;
/** Lines that all carry their number, one after the other. A single one counts only with the reader's own `12| `. */
function numbered(t: string, from?: number): boolean {
	const ls = nonBlank(t), all = t.split("\n");
	if (!ls.length || !ls.every((l) => NUMBER.test(l))) return false;
	if (ls.length === 1) return /^\s*\d+ ?\|/.test(ls[0]!) && (from === undefined || Math.abs(Number(NUMBER.exec(ls[0]!)![1]) - from) <= 1);
	const first = all.findIndex((l) => l.trim());
	const base = Number(NUMBER.exec(all[first]!)![1]) - first;
	return all.every((l, i) => !l.trim() || Number(NUMBER.exec(l)![1]) === base + i);
}
const unnumbered = (t: string): string => t.split("\n").map((l) => l.replace(NUMBER, "")).join("\n");
const FENCE = /^\s*(```|~~~)[\w+#.-]*[ \t]*\n([\s\S]*?)\n?\1\s*$/;
const unfenced = (t: string): string => { const m = FENCE.exec(t); return m && !m[2]!.includes(m[1]!) ? m[2]! : t; };
const ENTITY: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&", "#39": "'", "#34": '"', nbsp: " " };
const unescaped = (t: string): string => t.replace(/\\(n|t|r|"|')/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "" : c));
/** `\\n` outside quotes made line ends; one between quotes is the code's own (nemotron tiers-r9-java-billing run 2 T13:
 *  `.append('\\n');` was written with a line end between the quotes). Where the quotes are escaped too, all of it was. */
const QUOTED = /"(?:[^"\\]|\\.)*"|(?<!\w)'(?:[^'\\]|\\.)*'|(?<=(?<!\w)[fFrRbBuU]{1,2})'(?:[^'\\]|\\.)*'/;
const lineEnds = (t: string): string => (/\\["']/.test(t.replace(new RegExp(QUOTED, "g"), "")) ? unescaped(t) : t.replace(new RegExp(`${QUOTED.source}|\\\\[ntr]`, "g"), (x) => (x === "\\n" ? "\n" : x === "\\t" ? "\t" : x === "\\r" ? "" : x)));
const strip = (mark: string) => (t: string): string => t.split("\n").map((l) => (l.startsWith(mark) ? l.slice(mark.length) : l)).join("\n");
const allStart = (t: string, marks: RegExp): boolean => nonBlank(t).length > 0 && nonBlank(t).every((l) => marks.test(l));

/** What may stand around or in place of the text, each with the way back. */
const REWRITES: ReadonlyArray<{ what: string; old: (t: string) => string; now?: (t: string) => string }> = [
	{ what: "a code fence around it", old: unfenced },
	{ what: "line numbers in front of its lines", old: (t) => (numbered(t) ? unnumbered(t) : t) },
	{ what: "a diff's `-` and `+` in front of its lines", old: (t) => (allStart(t, /^[- ]/) && /^-/m.test(t) ? t.split("\n").map((l) => l.slice(1)).join("\n") : t), now: (t) => (allStart(t, /^[+ ]/) && /^\+/m.test(t) ? t.split("\n").map((l) => l.slice(1)).join("\n") : t) },
	{ what: "`> ` in front of its lines", old: (t) => (allStart(t, /^> ?/) ? strip("> ")(t) : t) },
	{ what: "the marks of a search-and-replace block around it", old: (t) => t.replace(/^\s*<{5,} ?SEARCH[ \t]*\n/, "").replace(/\n?={5,}\s*$/, ""), now: (t) => t.replace(/^\s*={5,}[ \t]*\n/, "").replace(/\n>{5,} ?REPLACE\s*$/, "") },
	{ what: "`<![CDATA[` around it", old: (t) => t.replace(/^\s*<!\[CDATA\[/, "").replace(/\]\]>\s*$/, "") },
	{ what: "`&lt;`, `&gt;` or `&quot;` in place of the signs", old: (t) => t.replace(/&(lt|gt|quot|apos|amp|nbsp|#39|#34);/g, (_, n: string) => ENTITY[n]!) },
	{ what: "curly quotes in place of plain ones", old: (t) => t.replace(/[“”„]/g, '"').replace(/[‘’]/g, "'") },
	{ what: "special blanks in place of plain ones", old: (t) => t.replace(/[\u00a0\u2007\u202f]/g, " ") },
	{ what: "`\\n` written out in place of line ends", old: (t) => (t.includes("\n") ? t : lineEnds(t)), now: (t) => (t.includes("\n") ? t : lineEnds(t)) },
	{ what: "`\\n` written out in place of line ends, inside its strings too", old: (t) => (t.includes("\n") ? t : unescaped(t)), now: (t) => (t.includes("\n") ? t : unescaped(t)) },
];

const ELIDED = /^\s*(?:\/\/|\/\*|#|--|<!--)?\s*(?:\.{3}|…)\s*(?:\(?(?:the )?(?:existing|rest|remaining|other|previous|unchanged|same|more)\b.*)?(?:\.{3}|…)?\s*\)?\s*(?:\*\/|-->)?\s*$|^\s*(?:\/\/|\/\*|#|<!--)\s*(?:the )?(?:rest of|remaining|existing|previous|other)\b.*\b(?:unchanged|same|as before|as is|here|code)\b.*$/i;
/** Lines that stand for code left out, which the file itself does not have. A bare `...` can be code (Python), so it does not count. */
export function elidedLines(now: string, before: string): string[] {
	const own = new Set(before.split("\n").map((l) => l.trim()));
	return now.split("\n").filter((l) => /\.{3}|…|unchanged|as before|same/i.test(l) && /^\s*(?:\/\/|\/\*|<!--)|[a-z]{4}/i.test(l) && ELIDED.test(l) && !own.has(l.trim())).map((l) => l.trim());
}

/** Why text with code left out is not written: the code its line stands for would be gone. Undefined when nothing would be lost. */
export function elidedMessage(where: string, now: string, before: string): string | undefined {
	const left = elidedLines(now, before);
	if (!left.length || nonBlank(now).length >= nonBlank(before).length + left.length) return undefined;
	return `${where} has \`${left[0]!.slice(0, 100)}\` where the file has code, and that code would be deleted: text is written exactly as sent, nothing is filled in. Send an edit of only the lines that change, or write those lines out in full.`;
}

/** An edit whose old_text and new_text leave the same lines out: the parts between the marks are the edits. */
function split(content: string, old: string, now: string): Array<{ old_text: string; new_text: string }> | undefined {
	const cut = (t: string) => { const parts: string[][] = [[]]; for (const l of t.split("\n")) { if (ELIDED.test(l) && /\.{3}|…/.test(l)) parts.push([]); else parts.at(-1)!.push(l); } return parts.map((p) => p.join("\n")); };
	const [a, b] = [cut(old), cut(now)];
	if (a.length < 2 || a.length !== b.length) return undefined;
	const changed = a.flatMap((o, i) => (o === b[i] ? [] : [{ old_text: o, new_text: b[i]! }]));
	return changed.length && changed.every((e) => e.old_text.trim() && findMatches(content, e.old_text).length === 1) ? changed : undefined;
}

function textsOf(name: string, rec: Rec, content: string | undefined, notes: string[]): void {
	const plain = (key: string, from?: number): void => {
		let t = rec[key];
		if (typeof t !== "string") return;
		const say = (what: string, to: string) => { if (to !== t) { notes.push(`The text was sent with ${what}; that was left out.`); t = to; } };
		if (!/\.(?:md|mdx|markdown|txt|rst)$/i.test(String(rec.path ?? ""))) say("a code fence around it", unfenced(t) !== t && name === "write_file" ? `${unfenced(t).replace(/\n$/, "")}\n` : unfenced(t));
		if (numbered(t as string, from)) say("line numbers in front of its lines", unnumbered(t as string));
		// Written out `\n` where no text literal can hold it: outside every pair of quotes.
		const s = t as string;
		if (!s.trimEnd().includes("\n") && /\\n/.test(s)) {
			const back = lineEnds(s.replace(/\\\\/g, "\u0001")).replace(/\u0001/g, "\\");
			if (back.trimEnd().includes("\n")) { notes.push("The text was sent with `\\n` written out in place of line ends; they were made line ends."); t = back; }
		}
		// The other way round: a line end between two quotes was the code's `\n`.
		if (languageOf(String(rec.path ?? ""))) {
			const whole = rejoinLiterals(t as string);
			if (whole !== t) { notes.push("A text in quotes ran over a line end, which no string here can: it was written as `\\n`."); t = whole; }
		}
		rec[key] = t;
	};
	if (name === "replace_lines") plain("new_text", Number(rec.start_line));
	if (name === "insert_lines") plain("content", Number(rec.line));
	if (name === "write_file") plain("content");
	if (name !== "edit_file" || !Array.isArray(rec.edits) || content === undefined) return;
	const file = content.replace(/\r\n/g, "\n");
	const has = (t: string) => findMatches(file, t.replace(/\r\n/g, "\n")).length > 0;
	rec.edits = rec.edits.flatMap((e: unknown): unknown[] => {
		if (!isRec(e) || typeof e.old_text !== "string" || typeof e.new_text !== "string" || !e.old_text.trim()) return [e];
		if (has(e.old_text)) {
			let now = e.new_text;
			// A diff sent as the new text: its `-` lines are the ones to go.
			if (/^-/m.test(now) && /^\+/m.test(now) && allStart(now, /^[-+ ]/) && nonBlank(now).filter((l) => l.startsWith("-")).every((l) => (e.old_text as string).includes(l.slice(1).trim()))) {
				now = now.split("\n").filter((l) => !l.startsWith("-")).map((l) => l.slice(1)).join("\n");
				notes.push("new_text was sent as a diff; its `+` and unmarked lines were taken as the new text.");
			}
			// The numbers and blanks old_text is forgiven are never written into the file.
			for (const r of REWRITES.filter((x) => /fence|numbers|special/.test(x.what))) { const to = r.old(now); if (to !== now && !(/special/.test(r.what) && file.includes("\u00a0"))) { notes.push(`new_text was sent with ${r.what}; that was left out.`); now = to; } }
			const whole = languageOf(String(rec.path ?? "")) ? rejoinLiterals(now) : now;
			if (whole !== now) { notes.push("A text in quotes ran over a line end in new_text, which no string here can: it was written as `\\n`."); now = whole; }
			return [now === e.new_text ? e : { ...e, new_text: now }];
		}
		for (const r of REWRITES) {
			const old = r.old(e.old_text);
			if (old === e.old_text || !old.trim() || !has(old)) continue;
			notes.push(`The text was sent with ${r.what}; it was read without.`);
			return [{ ...e, old_text: old, new_text: (r.now ?? r.old)(e.new_text) }];
		}
		const parts = split(file, e.old_text, e.new_text);
		if (parts) { notes.push("old_text and new_text left the same lines out; those stay as they are, and the parts around them were edited."); return parts; }
		return [e];
	});
}

/** The call in the tool's own form, or undefined when it is in it already. */
export function inToolForm(name: string, input: unknown, w?: FormFiles): CallForm | undefined {
	if (name === "read_file" && isRec(input) && whole(input.start_line) && whole(input.end_line) && Number(input.start_line) > Number(input.end_line)) {
		const [from, to] = [Number(input.end_line), Number(input.start_line)];
		return { name, input: { ...input, start_line: from, end_line: to }, notes: [`start_line ${to} is after end_line ${from}, so lines ${from}-${to} were read.`] };
	}
	// Only a command that reads: another one is run on nothing but what it names.
	if (name === "run_command" && isRec(input) && typeof input.command === "string" && w && isReadOnlyCommand(input.command)) {
		const put = inWorkspace(input.command, w);
		return put && { name, input: { ...input, command: put.text }, notes: [`\`${put.from}\` does not exist; the workspace is ${w.root.replace(/\/+$/, "")}, so the command was run with that path.`] };
	}
	if (!EDITS.has(name) || !isRec(input)) return undefined;
	const notes: string[] = [];
	let rec = shaped(name, input);
	// `replace_lines` with old_text and no line numbers is an edit_file call under the wrong name (nemotron adv-focus-r37
	// T56-T66: seven were refused for "whole line numbers", and one would have applied as sent).
	if (name === "replace_lines" && !whole(rec.start_line) && !whole(rec.end_line) && !filled(rec.reuse_call_id)) {
		const e = oneEdit(rec) as Rec;
		if (typeof e.old_text === "string" && e.old_text.trim() && typeof e.new_text === "string") {
			name = "edit_file";
			rec = { ...(typeof rec.path === "string" ? { path: rec.path } : {}), edits: [{ old_text: e.old_text, new_text: e.new_text }] };
			notes.push("This was sent as replace_lines with old_text and no line numbers. That is what edit_file does, so it was run as edit_file.");
		}
	}
	// An edit_file call that names lines and holds no old_text is a replace_lines call (nemotron adv-focus-r40 T50-T52: sent
	// three times, answered "edits is missing" each time).
	if (name === "edit_file") {
		const one = !filled(rec.edits) ? rec : Array.isArray(rec.edits) && rec.edits.length === 1 && isRec(rec.edits[0]) ? rec.edits[0] : undefined;
		const lines = one && !filled(one.old_text) ? shaped("replace_lines", { ...one, ...(filled(rec.path) ? { path: rec.path } : {}) }) : undefined;
		if (lines && whole(lines.start_line) && whole(lines.end_line) && typeof lines.new_text === "string") {
			name = "replace_lines";
			rec = { ...(filled(lines.path) ? { path: lines.path } : {}), start_line: lines.start_line, end_line: lines.end_line, new_text: lines.new_text };
			notes.push("This was sent as edit_file with line numbers and no old_text. That is what replace_lines does, so it was run as replace_lines.");
		}
	}
	if (w && typeof rec.path === "string" && rec.path.trim()) {
		const p = meantPath(rec.path, w, name === "write_file");
		if (p !== undefined && p !== rec.path) {
			if (p.split("/").pop() !== rec.path.trim().split(/[\\/]/).pop() || !rec.path.replace(/\\/g, "/").endsWith(p)) notes.push(`\`${rec.path.trim()}\` was read as ${p}.`);
			rec.path = p;
		}
	}
	const content = w && typeof rec.path === "string" ? w.read(rec.path) : undefined;
	if (name === "edit_file" && typeof rec.edits === "string") {
		const read = editsFromText(rec.edits, content);
		if (read) {
			rec.edits = read;
			notes.push('`edits` was text in which the `"` of the code were not escaped. It was read by its field names; send `edits` as a list.');
		}
	}
	textsOf(name, rec, content, notes);
	return JSON.stringify(rec) === JSON.stringify(input) && !notes.length ? undefined : { name, input: rec, notes: [...new Set(notes)] };
}
