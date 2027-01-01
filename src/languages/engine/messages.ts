/**
 * Reads the message rules of a language (vscode-free, pure). A rule says which text it is for and what to tell the model;
 * the rules themselves are JSON, in `<language>/rules/`, one file per tool or library. docs/language-rules.md describes them.
 */
import { edits } from "./near";

/** A pattern per name: a group of `when` by its number, `msg` for the whole text, `near` for the word found by `near`. */
export type Conditions = Readonly<Record<string, string>>;
export interface MessageCase { if?: Conditions; say: string }
export interface MessageRule {
	/** The failure's own name without Exception/Error. Left out: any. */
	name?: string;
	/** A regular expression over the message. Left out: any message. `(?m)` in front: `^` and `$` are line ends. */
	when?: string;
	/** Finds the word nearest to a group among `words`, for `{near}`; at most two letters may differ. */
	near?: { of: number; words: readonly string[] };
	/** The sentence, or cases of which the first that fits counts. When none fits, the next rule is tried. */
	say?: string | readonly MessageCase[];
	/** The group that names a type: where the project declares it is added to the sentence. */
	type?: number;
	/** What a sentence cannot work out: a function of the language's module, by name. */
	use?: string;
	/** What the whole output has to hold as well: a trace through the library this rule is about. */
	seen?: string;
	/** A warning that the output holds beside the failure: said after the failure's own sentence, not in its place. */
	beside?: boolean;
	/** A text this rule answers. Needed unless a recorded output does (test/languages/rules.test.ts). */
	example?: string;
}
export interface Failure { name: string; msg: string }
/** The functions `use` may name. They get the groups and the failure. */
export type Computed = Readonly<Record<string, (m: RegExpExecArray, f: Failure) => string | undefined>>;
/** What may follow a value in a sentence: `{1|short|code}`. */
export type Filters = Readonly<Record<string, (value: string) => string>>;

export const code = (t: string): string => `\`${t.length > 160 ? `${t.slice(0, 159)}…` : t}\``;
export const an = (t: string): string => `${/^[AEIOU]/i.test(t) ? "an" : "a"} ${code(t)}`;
const COMMON: Filters = {
	code,
	an,
	An: (t) => an(t).replace(/^a/, "A"),
	trim: (t) => t.trim(),
	lower: (t) => t.toLowerCase(),
	title: (t) => t.charAt(0).toUpperCase() + t.slice(1).toLowerCase(),
	line: (t) => t.split("\n")[0]!,
	s: (t) => (t === "1" ? "" : "s"),
};

const compiled = new Map<string, RegExp>();
/** A pattern from a rule file. JavaScript has no `(?m)` in front, so it is read here. */
export function pattern(source: string): RegExp {
	let re = compiled.get(source);
	if (!re) {
		const flags = /^\(\?([ims]+)\)/.exec(source);
		re = new RegExp(flags ? source.slice(flags[0].length) : source, flags?.[1] ?? "");
		compiled.set(source, re);
	}
	return re;
}

/** The same for every place it fits. */
export const everywhere = (source: string): RegExp => { const re = pattern(source); return new RegExp(re.source, `${re.flags}g`); };

/** `{1}`, `{1/2}` (the first that is there), `{msg}`, `{near}`, `{#file}` (a word of the build tool), each with filters. Other braces stay as they are. */
export function fill(text: string, value: (key: string) => string | undefined, filters: Filters): string {
	return text.replace(/\{((?:\d+|msg|near|#\w+)(?:\/\d+)*)((?:\|\w+)*)\}/g, (_, keys: string, pipes: string) => {
		const found = keys.split("/").map(value).find((v) => v !== undefined) ?? "";
		return pipes.split("|").filter(Boolean).reduce((v, name) => {
			const filter = filters[name];
			if (!filter) throw new Error(`no filter called ${name}`);
			return filter(v);
		}, found);
	});
}

const nearest = (word: string, words: readonly string[]): string | undefined => {
	const best = words.map((w) => [w, edits(w.toLowerCase(), word.toLowerCase())] as const).sort((a, b) => a[1] - b[1])[0];
	return best && best[1] <= 2 && best[0] !== word ? best[0] : undefined;
};

/** What the first rule that fits says. `hit` is told which one it was. */
export function answer(rules: readonly MessageRule[], f: Failure, computed: Computed = {}, extra: Filters = {}, hit?: (r: MessageRule) => void, words: Readonly<Record<string, string>> = {}): string | undefined {
	const filters = { ...COMMON, ...extra };
	for (const rule of rules) {
		if (rule.name !== undefined && rule.name !== f.name) continue;
		const m = pattern(rule.when ?? "^[^]*$").exec(f.msg);
		if (!m) continue;
		const near = rule.near && nearest(m[rule.near.of] ?? "", rule.near.words);
		const value = (key: string) => (key.startsWith("#") ? words[key.slice(1)] : key === "msg" ? f.msg : key === "near" ? near : m[Number(key)]);
		const say = typeof rule.say === "string" ? rule.say : rule.say?.find((c) => Object.entries(c.if ?? {}).every(([k, re]) => pattern(re).test(value(k) ?? "")))?.say;
		const text = say !== undefined ? fill(say, value, filters) : rule.use ? computed[rule.use]!(m, f) : undefined;
		if (text) { hit?.(rule); return text; }
	}
	return undefined;
}
