/**
 * Build hints that know what the run itself changed (vscode-free, pure, in any language). A change of a signature breaks
 * everyone who uses it, and the shortest edit that compiles again is the one that takes the change back: nemotron
 * tiers-r9-java-billing was told to "change Totals.java line 13 to `public static long sum(…)`" one turn after it had
 * written the `List<Money>` the request asks for, and did so in all three runs. Such an edit is not offered; the lines that
 * are still in the old form are what is named.
 */
import type { BuildHint, ReadText } from "../types";
import type { ApiChange } from "./callers";
import { offers, type Offered } from "./callers";
import type { Shape } from "./stated";
import type { Declares } from "./doubles";

export interface Edited { path: string; before: string; after: string }
interface Form { name: string; owner?: string; path: string; was: string; now: string; old: string }

const flat = (s: string) => s.replace(/\s+/g, " ").replace(/\s*\{\s*\}?\s*$/, "").replace(/;\s*$/, "").trim();
const esc = (s: string) => s.replace(/[$]/g, "\\$&");
const written = (o: Offered, returns: boolean) => `${o.owner ? `${o.owner}.` : ""}${o.name}(${o.params[0] ?? ""})${returns && o.returns ? ` returning ${o.returns}` : ""}`;

/** The functions whose declaration the run wrote in another form. */
export function newForms(edited: readonly Edited[], how: Declares): Form[] {
	return edited.flatMap((f) => {
		const before = f.before.split(/\r?\n/);
		const now = new Map(offers(f.after, how).filter((o) => o.kind === "function").map((o) => [`${o.owner ?? ""}#${o.name}`, o]));
		const there = new Set(f.after.split(/\r?\n/).map(flat));
		return offers(f.before, how).filter((o) => o.kind === "function").flatMap((o) => {
			const n = now.get(`${o.owner ?? ""}#${o.name}`);
			const old = flat(before[o.line - 1] ?? "");
			const returns = !!n && !!o.returns && !!n.returns && o.returns !== n.returns;
			if (!n || there.has(old) || (o.params[0] === n.params[0] && !returns)) return [];
			return [{ name: o.name, ...(o.owner ? { owner: o.owner } : {}), path: f.path, was: written(o, returns), now: written(n, returns), old }];
		});
	});
}

/** The declaration line with the parameters of the form it has to follow. */
function followed(line: string, name: string, params: string): string | undefined {
	const m = new RegExp(`^(.*(?<![\\w$.])${esc(name)}\\s*\\()([^()]*)(\\).*)$`).exec(line);
	return m ? `${m[1]}${params}${m[3]}`.trim() : undefined;
}

/** Two changed functions can be called on one line; the compiler says which of them it is about (nemotron
 *  tiers-r10-java-billing: `Cents.format(i.tax())` lacked the currency, and the hint spoke of `tax`). */
const inError = (h: BuildHint, f: Form) => new RegExp(`(?<![\\w$])${esc(f.name)}(?![\\w$])`).test(h.error);

const AGREE = /Make the two agree|Match the call to the declared|[Cc]hange the declaration on line/;
const QUOTED = /`((?:\\.|[^`])+)`/g;

/** What the request states and the code has otherwise (`notAsStated` in stated.ts): a declaration that is still to be changed. */
export interface Due { shape: Shape; said: string }

/** A hint on a line that is ahead of a declaration the request wants changed. The shortest edit that compiles is the old form
 *  again: an argument less, or a return type the request does not ask for (eval:walk half, java-billing: `tax(net(), date)`
 *  was to lose its `date` while `TaxRule.tax(long net, LocalDate date)` was still to be written). */
function aheadOf(h: BuildHint, texts: readonly string[], due: readonly Due[]): string | undefined {
	for (const { shape: x, said } of due) {
		if (x.type) continue;
		if (x.gone) {
			// The line has the new name already, and the edit offers the old one.
			if (texts.some((t) => new RegExp(`(?<![\\w$])${esc(x.name)}(?![\\w$])`).test(t))) return `${said}. Rename it there: a line that uses \`${x.gone}\` stays as it is.`;
			continue;
		}
		const called = new RegExp(`(?<![\\w$])${esc(x.name)}\\s*\\(`);
		const declared = new RegExp(`(?<![\\w$.])${esc(x.name)}\\s*\\(`);
		const source = flat(h.source ?? "");
		// The error is about that function, and the line is written for the form the request asks for.
		if (x.takes !== undefined && new RegExp(`\\b${esc(x.name)}\\b`).test(h.error) && (called.test(source) || texts.some((t) => called.test(t)))) return `${said}. Change that declaration: a call in the form the request asks for stays as it is.`;
		// The edit it offers is another declaration than the one the request states.
		if (x.returns && texts.some((t) => declared.test(t) && !called.test(source.replace(/[\w$]+\./g, "")) && t !== source)) return `${said}. Change that declaration to what the request says, and then this line to go with it.`;
	}
	return undefined;
}

/** `left`: who still uses the old forms (engine/callers.ts). `asked`: the request states this form. `due`: what it states and
 *  the code does not have yet. Every hint of a build goes through here, so that none asks for less than the request does. */
export function withMeant(hints: readonly BuildHint[], edited: readonly Edited[], left: readonly ApiChange[], read: ReadText, how: Declares, asked: (name: string, owner?: string) => boolean, due: readonly Due[] = []): BuildHint[] {
	const forms = newForms(edited, how);
	if ((!forms.length && !due.length) || !hints.length) return [...hints];
	const say = (f: Form) => `\`${f.was}\` is now \`${f.now}\`, changed in this run, and this line is still written for the old form. ${asked(f.name, f.owner) ? "The request asks for the new form, so the declaration stays:" : "If the request asks for the new form, the declaration stays:"} change this line to go with it.`;
	const out: BuildHint[] = [];
	const merged = new Map<string, BuildHint>();
	for (const h of hints) {
		// A type that has to follow: its own method of that name still has the old parameters.
		if (/overrid|abstract|implement/i.test(h.error)) {
			const text = read(h.path);
			const own = text === undefined ? [] : offers(text, how);
			const c = left.find((x) => x.what === "parameters" && x.now && own.some((o) => o.name === x.name && o.kind === "function" && x.calls.some((p) => p.path === h.path && p.line === o.line)));
			const o = c && own.find((x) => x.name === c.name && c.calls.some((p) => p.path === h.path && p.line === x.line));
			if (c && o && h.line <= o.line) {
				const key = `${h.path}:${o.line}`;
				const known = merged.get(key);
				if (known) { if (h.line !== known.line) known.also = [...new Set([...(known.also ?? []), h.line])]; continue; }
				const source = text!.split(/\r?\n/)[o.line - 1]!.trim();
				const to = followed(source, c.name, /\((.*)\)$/.exec(c.now!)?.[1] ?? "");
				const { parts: _parts, general: _general, ...rest } = h;
				const hint: BuildHint = { ...rest, source, fix: `\`${c.now}\` is the form ${c.path.split("/").pop()} declares now, and this type still has the old one. ${to ? `Change line ${o.line} to \`${to}\`` : `Give the method on line ${o.line} the same parameters`}, and use the new parameter in its body where the request asks for it.` };
				merged.set(key, hint);
				out.push(hint);
				continue;
			}
		}
		const texts = [...[...h.fix.matchAll(QUOTED)].map((m) => flat(m[1]!)), ...(h.parts ?? []).map((p) => flat(p.now))];
		const ahead = aheadOf(h, texts, due);
		if (ahead) { const { parts: _p, general: _g, ...bare } = h; out.push({ ...bare, fix: ahead }); continue; }
		const back = forms.find((f) => texts.includes(f.old));
		const called = back ?? (AGREE.test(h.fix) ? [...forms].sort((a, b) => Number(inError(h, b)) - Number(inError(h, a))).find((f) => new RegExp(`(?<![\\w$])${esc(f.name)}\\s*\\(`).test(h.source ?? "")) : undefined);
		if (!called) { out.push({ ...h }); continue; }
		const { parts: _parts, general: _general, ...rest } = h;
		out.push({ ...rest, fix: say(called) });
	}
	return out;
}
