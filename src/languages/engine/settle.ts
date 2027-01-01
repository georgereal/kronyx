/**
 * Follows a build's hints to their end before the model sees them (vscode-free). The exact edits are made together in a copy in
 * memory and compiled; an error that only shows up behind them gets its own hint, and so on until nothing new comes. What the
 * model then reads is the whole change, or the facts of what is left.
 *
 * Why: of twelve exact lines given in the runs up to tiers-r10 ten did not make the build better. Most were right and only the
 * first step (one exception of a call after the other, a turn each), and the rest had been tried alone, not together.
 */
import type { BuildError, BuildHint, CheckSession, ReadText, Together } from "../types";

interface Change { path: string; line: number; text: string; how: "line" | "before" | "import" }

const ROUNDS = 10;
const first = (s: string) => s.split("\n")[0]!.trim();
const keyOf = (e: { path: string; line: number; message: string }) => `${e.path}|${e.line}|${first(e.message).replace(/\.{2,}$|…$/, "").slice(0, 90)}`;
/** One line can lack two names under the same message. */
const fullKey = (e: BuildError) => `${keyOf(e)}|${e.detail.symbol ?? ""}`;
const base = (p: string) => p.split("/").pop()!;
/** A choice is the model's: no edit of it is the one. */
const CHOICE = /Each of these takes/;
const LINE = /(?:([\w$.-]+\.\w+) )?\b[Ll]ine (\d+) (?:becomes|to) `([^`]+)`/g;

/** The edits a hint spells out. Of "line 7 becomes …, or wrap line 8" the first. */
export function editsOf(h: BuildHint, files: readonly string[]): Change[] {
	if (CHOICE.test(h.fix)) return [];
	if (h.parts?.length) return h.parts.some((p) => p.now.includes("…")) ? [] : h.parts.map((p) => ({ path: p.path, line: p.line, text: p.now, how: p.before ? "before" as const : "line" as const }));
	const imports = [...h.fix.matchAll(/[Aa]dd `(import [^`]+)` (?:with the other imports|to the imports)/g)].map((m) => ({ path: h.path, line: 0, text: m[1]!, how: "import" as const }));
	const gone = /delete (?:that line|lines? [\d-]+) with replace_lines \(start_line (\d+), end_line (\d+)/i.exec(h.fix);
	if (gone) return Array.from({ length: Number(gone[2]) - Number(gone[1]) + 1 }, (_, i) => ({ path: h.path, line: Number(gone[1]) + i, text: "", how: "line" as const }));
	const lines: Change[] = [];
	for (const m of h.fix.matchAll(LINE)) {
		const path = m[1] ? files.find((f) => base(f) === m[1]) : h.path;
		if (!path || m[3]!.endsWith("…")) return [];
		lines.push({ path, line: Number(m[2]), text: m[3]!, how: "line" });
	}
	return [...imports, ...lines];
}

/** The project's files with edits made, every line on the number it had. */
class Copy {
	private readonly files = new Map<string, { was: string[]; now: string[]; imports: string[] }>();
	constructor(private readonly read: ReadText) {}
	private file(path: string) {
		let f = this.files.get(path);
		const text = f ? undefined : this.read(path);
		if (!f && text !== undefined) { const was = text.split(/\r?\n/); this.files.set(path, (f = { was, now: [...was], imports: [] })); }
		return f;
	}
	/** False when it can not be made, or another edit already holds that line. */
	make(c: Change, over = false): boolean {
		const f = this.file(c.path);
		if (!f) return false;
		if (c.how === "import") { if (!f.imports.includes(c.text)) f.imports.push(c.text); return true; }
		const now = f.now[c.line - 1];
		if (now === undefined) return false;
		const text = c.text.trim().replace(/\n\s*/g, c.text.includes("//") ? "\n" : " ");
		if (text.includes("\n")) return false;
		const indent = /^\s*/.exec(now)![0];
		const next = c.how === "before" ? `${indent}${text} ${now.trim()}` : text && indent + text;
		if (now === next) return true;
		if (c.how === "line" && now !== f.was[c.line - 1] && !over) return false;
		f.now[c.line - 1] = next;
		return true;
	}
	undo(c: Change): void {
		const f = this.files.get(c.path);
		if (f && c.how === "import") f.imports = f.imports.filter((i) => i !== c.text);
		else if (f) f.now[c.line - 1] = f.was[c.line - 1]!;
	}
	texts(importsIn: (text: string, imports: readonly string[]) => string): Map<string, string> {
		return new Map([...this.files].filter(([, f]) => f.imports.length || f.now.some((l, i) => l !== f.was[i])).map(([p, f]) => [p, f.imports.length ? importsIn(f.now.join("\n"), f.imports) : f.now.join("\n")]));
	}
	line(path: string, n: number): string | undefined { return this.file(path)?.now[n - 1]; }
	was(path: string, n: number): string | undefined { return this.file(path)?.was[n - 1]; }
	readNow: ReadText = (path) => { const f = this.files.get(path); return f ? f.now.join("\n") : this.read(path); };
}

/** A hint without the edit it spells out: what it knows of the code stays. */
const facts = (h: BuildHint, files: readonly string[]): string => h.fix.split(/(?<=[.:])\s+(?=[A-Z`])/).filter((s) => !editsOf({ ...h, parts: undefined, fix: s }, files).length && !/^(?:The harness compiled|Or wrap)/.test(s)).join(" ").trim();

export interface Settled { hints: BuildHint[]; together?: Together }

/**
 * `errors`: what the build said. `parse`: reads the session's output. `keep`: files the request
 * keeps as they are, where no edit is tried. Without a session, or where its first answer is not the build's own, the hints stay as they are.
 */
export async function settle(hints: readonly BuildHint[], errors: readonly BuildError[], read: ReadText, session: CheckSession, parse: (output: string) => BuildError[], keep: readonly string[] = [], max = 6): Promise<Settled> {
	const kept = { hints: [...hints] };
	const copy = new Copy(read);
	const files = [...new Set([...session.files, ...errors.map((e) => e.path)])];
	const compile = async () => { const out = await session.errors(copy.texts(session.withImports)); return out === undefined ? undefined : { out, errors: parse(out) }; };
	const plan = hints.map((h) => ({ h, edits: editsOf(h, files) }));
	if (!plan.some((p) => p.edits.length)) return kept;
	const start = await compile();
	const known = new Set(start?.errors.map(fullKey));
	const places = new Set(start?.errors.map(keyOf));
	// Another compiler, other options or generated code: then what it says of an edit is worth nothing either.
	if (!start || errors.some((e) => !places.has(keyOf(e))) || start.errors.some((e) => !errors.some((x) => keyOf(x) === keyOf(e)) && errors.some((x) => x.path === e.path))) return kept;
	const others = new Set(start.errors.map(keyOf).filter((k) => !errors.some((e) => keyOf(e) === k)));

	const apply = (edits: readonly Change[], over = false): boolean => {
		const done: Change[] = [];
		for (const c of edits) { if (!copy.make(c, over)) { for (const d of done) copy.undo(d); return false; } done.push(c); }
		return edits.length > 0;
	};
	let live = plan.filter((p) => apply(p.edits));
	let now = await compile();
	if (!now) return kept;
	const stands = (h: { path: string; line: number; error: string }, es: readonly BuildError[]) => es.some((e) => keyOf(e) === keyOf({ path: h.path, line: h.line, message: h.error }));
	// An exact line that leaves its own error standing is no fix: only what it knows of the code is said.
	const failed = live.filter((p) => stands(p.h, now!.errors));
	if (failed.length) {
		for (const p of failed) for (const c of p.edits) copy.undo(c);
		live = live.filter((p) => !failed.includes(p));
		now = await compile();
		if (!now) return kept;
	}
	const seen = new Set([...known]);
	const behind: Array<{ e: BuildError; h: BuildHint }> = [];
	for (let n = 0; n < ROUNDS; n++) {
		const next = now.errors.filter((e) => !known.has(fullKey(e)) && !seen.has(fullKey(e)));
		if (!next.length || !live.length) break;
		for (const e of next) seen.add(fullKey(e));
		let any = false;
		for (const h of await session.hints(now.out, copy.readNow)) {
			const e = next.find((x) => x.path === h.path && x.line === h.line && first(x.message) === first(h.error));
			const edits = editsOf(h, files);
			if (!e || edits.some((c) => keep.includes(c.path)) || !apply(edits, true)) continue;
			any = true;
			behind.push({ e, h });
		}
		if (!any) break;
		now = await compile();
		if (!now) return kept;
	}
	const left = now.errors.filter((e) => !known.has(fullKey(e)));
	// More came up than went away, and nothing answers it: the edits were no way out.
	const worse = left.length > live.length + 1;
	if (worse) live = [];

	// The line as it is once everything is settled. The other way the hint had is then only part of a way.
	const shown = (h: BuildHint): string => { const fix = lastForm(h); return fix === h.fix ? fix : fix.replace(/ Or wrap line \d+ in `[^`]*`\./, ""); };
	const lastForm = (h: BuildHint): string => h.fix.replace(LINE, (all, file: string | undefined, n: string, text: string) => {
		const path = file ? files.find((f) => base(f) === file) : h.path;
		const then = path && copy.line(path, Number(n))?.trim();
		return then && then !== text && !then.includes("`") ? all.replace(text, () => then) : all;
	});
	const target = (h: BuildHint) => editsOf(h, files).map((c) => (c.how === "import" ? c.text : `${c.path}:${c.line}`));
	const sameTarget = (a: BuildHint, b: BuildHint) => { const t = target(b); return target(a).every((x) => t.includes(x)); };
	const out: BuildHint[] = [];
	for (const { h, edits } of plan) {
		// An import is tried in the project itself, where a class of the right name and the wrong library is recognised.
		if (edits.length && (worse || failed.some((p) => p.h === h)) && edits.every((c) => c.how === "import")) { out.push(h); continue; }
		if (failed.some((p) => p.h === h) || (worse && edits.length)) {
			out.push({ ...h, fix: `${facts(h, files) || "What the compiler says is all that is certain here."} The harness tried the nearest edit, and the build still fails with it, so it is not given.`, parts: undefined, basis: "read" });
			continue;
		}
		const mine = live.some((p) => p.h === h);
		if (!mine) { out.push({ ...h, basis: /The harness compiled|Each of these/.test(h.fix) ? "compiled" : "read" }); continue; }
		const same = behind.filter((b) => b.e.path === h.path && b.e.line === h.line && sameTarget(b.h, h)).map((b) => first(b.e.message));
		out.push({ ...h, fix: `${shown(h)}${same.length ? ` Behind this error the same line has ${same.length > 1 ? `${same.length} more` : "one more"}: ${same.join("; ")}. The line given here answers ${same.length > 1 ? "them all" : "both"}; an edit of your own has to as well.` : ""}`, basis: "compiled" });
	}
	if (!worse) for (const b of behind) {
		if (out.some((h) => h.path === b.e.path && h.line === b.e.line && sameTarget(b.h, h))) continue;
		if (out.length >= max + 4) break;
		const source = copy.was(b.e.path, b.e.line)?.trim();
		out.push({ path: b.e.path, line: b.e.line, error: first(b.e.message), fix: shown(b.h), basis: "compiled", behind: true, ...(source ? { source: source.slice(0, 160) } : {}) });
	}
	if (!live.length) return { hints: out };
	return { hints: out, together: { builds: now.errors.length === 0, ...(left.length ? { left: left.slice(0, 4).map((e) => ({ path: e.path, line: e.line, message: first(e.message) })) } : {}), ...(others.size ? { elsewhere: others.size } : {}) } };
}

/** What the compiled edits come to, for the end of the message. */
export function sayTogether(t: Together | undefined): string {
	if (!t) return "";
	if (t.builds) return "\nThe harness made these edits together in a copy, and it builds.";
	if (t.left) return `\nThe harness made these edits together in a copy. This then comes up, so settle it in the same edit: ${t.left.map((e) => `${base(e.path)} line ${e.line}: ${e.message.replace(/\.$/, "")}`).join("; ")}.`;
	return "";
}

const ASKS = /becomes `|\b(?:change|add|declare|delete|replace|call|use|make|write|put|drop|remove|import|return|wrap|pass)\b/i;
export const NOT_COMPILED = "Not compiled, so only a suggestion.";
/** A fix nobody compiled is a suggestion, and says so. What states facts only stays as it is. */
export function withBasis(h: BuildHint): BuildHint {
	const compiled = h.basis === "compiled" || /The harness compiled|Each of these takes/.test(h.fix);
	return { ...h, basis: compiled ? "compiled" : "read", ...(compiled || !ASKS.test(h.fix.replace(/`[^`]*`/g, "")+ (h.fix.includes("becomes `") ? " becomes `" : "")) || h.fix.includes(NOT_COMPILED) ? {} : { fix: `${h.fix.trimEnd()} ${NOT_COMPILED}` }) };
}
