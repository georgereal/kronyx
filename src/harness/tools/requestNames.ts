/**
 * The names and examples a request gives in code marks, looked for in the project (vscode-free). A green test run says
 * nothing about a class the request names and nobody wrote: nemotron tiers-r7-node-settings closed "thrown as one
 * `SettingsError`" and "`maxRetries` is `APP_MAX_RETRIES`" on tests that used neither. This only looks whether a name
 * stands anywhere; whether it has to is the model's to say.
 */

/** Why a requirement that only a green test run shows stays open until the model has compared it once. */
export const COMPARE_FIRST = "the tests pass, and which parts of it they show has not been compared yet";

/** Why a requirement is open whatever the tests say: the request states a type or a signature, and the code has it otherwise. */
export const NOT_THERE = "not in the code yet: ";

export interface StatedNames {
	/** Names of code: words with a hump or an underscore inside, so that a plain word is not taken for one. */
	names: string[];
	/** Example values: short texts with a digit. */
	examples: string[];
	/** Names the request wants in a file of their own ("exported from index.ts") that this file does not have. */
	places?: Place[];
	/** Options the code declares and nothing reads. */
	unread?: string[];
	/** Files of classes the sentence is about, each with a mark of its text: the same mark later means nobody changed it. */
	untouched?: string[];
}
export interface Place { name: string; file: string }

const HUMPED = /^(?=.{5,})(?:[A-Za-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+)$/;
/** All capitals without an underscore (`HTTP404`) is no name of its own. */
const isName = (w: string): boolean => HUMPED.test(w) && (/_/.test(w) || (/[a-z]/.test(w) && /[A-Z]/.test(w)));

/** `checks`: the commands the request names, which are no examples. */
export function statedNames(text: string, checks: readonly string[] = []): StatedNames {
	const names = new Set<string>();
	const examples = new Set<string>();
	// "Exactly one hour is printed as `60m 0s`. They should be `1h 0m 0s`": what stands before is the fault, not an example to meet.
	const wanted = text.search(/\b(?:they|it|this|that|these|those) should\b/i);
	for (const { 1: span, index } of text.matchAll(/`([^`\n]+)`/g)) {
		const s = span!.trim();
		if (checks.some((c) => c.includes(s) || s.includes(c))) continue;
		// What stands in brackets are parameters, whose names are free; so is what a signature says it throws.
		const head = s.replace(/\([^]*$/, "").replace(/<[^>]*>/g, " ").replace(/\{[^]*$/, "");
		for (const w of head.split(/[^\w]+/)) if (isName(w)) names.add(w);
		// A plain word with brackets is a name too: `idle()`, `static List<Rule> load(Path file)`.
		const called = /(?:^|[\s.>])([A-Za-z_]\w{2,})\s*\([^()]*\)?/.exec(s.replace(/<[^<>]*>/g, ">"))?.[1];
		if (called && /^(?:[\w.]+|(?:[\w.<>[\], ]+\s)[\w.]+)\s*\(/.test(s) && !/^(?:if|for|while|switch|return|catch)$/.test(called)) names.add(called);
		if (index >= wanted && /^[\w :.,#%$/-]{4,40}$/.test(s) && /\d/.test(s) && /[\s:]|\d[a-z]/i.test(s) && !/^(?:[\w./-]+\s+)?-/.test(s)) examples.add(s);
	}
	// A word with a hump needs no code marks: "the optional parameters done and dueBefore". A capital in front may be a product.
	for (const [w] of text.replace(/`[^`\n]*`|"[^"\n]*"/g, " ").matchAll(/(?<![\w./@-])[a-z]{2,}(?:[A-Z][a-z]+)+(?![\w/@-]|\.\w)/g)) names.add(w);
	// An output value between plain quotes: an amount, a date with its words ("12.50 USD").
	for (const [, q] of text.replace(/`[^`\n]*`/g, " ").matchAll(/"([^"\n]{4,40})"/g)) if (/^[\d.,:/-]+\s+[A-Za-z%]{1,12}$|^[A-Za-z%]{1,12}\s+[\d.,:/-]+$/.test(q!) && /\d/.test(q!)) examples.add(q!);
	return { names: [...names], examples: [...examples] };
}

/** Options a request states by name: `secret: true`, `add(job, { retries, delay })`. */
export function statedOptions(text: string): string[] {
	const out = new Set<string>();
	for (const [, span] of text.matchAll(/`([^`\n]+)`/g)) {
		const one = /^([a-z]\w{2,}):\s*(?:true|false|-?\d+|"[^"]*"|'[^']*')$/.exec(span!.trim());
		if (one) out.add(one[1]!);
		const held = /\{([^{}"']*)\}/.exec(span!)?.[1];
		if (held && /\(/.test(span!)) for (const part of held.split(",")) { const w = /^\s*([a-z]\w{2,})\s*(?::[^]*)?$/.exec(part)?.[1]; if (w) out.add(w); }
	}
	return [...out];
}

const wordIn = (n: string): RegExp => new RegExp(`(?<![A-Za-z0-9_])${n}(?![A-Za-z0-9_])`, "g");

/** What a request says a class of the project has or uses: "CsvExport has one more column, `currency`", "the exporters (A, B and
 *  C) … All three exporters use Pricing". Judged by the file of that class. `whole` is the request, where a group gets its name. */
export function statedUses(text: string, whole: string, files: readonly string[]): Place[] {
	const fileOf = (cls: string): string | undefined => { const hit = files.filter((f) => f.split("/").pop()!.replace(/\.\w+$/, "") === cls && !/(?:^|\/)(?:tests?|__tests__)\//.test(f)); return hit.length === 1 ? hit[0] : undefined; };
	const listed = (s: string): string[] => s.split(/\s*,\s*(?:and\s+)?|\s+and\s+/).map((w) => w.replace(/`/g, "").trim()).filter(Boolean);
	const LIST = "`?[A-Z]\\w+`?(?:\\s*,\\s*(?:and\\s+)?`?[A-Z]\\w+`?|\\s+and\\s+`?[A-Z]\\w+`?)*";
	const groups = new Map([...whole.matchAll(new RegExp(`\\b([a-z]{4,}s)\\b[^.()\\n]{0,40}\\((${LIST})\\)`, "g"))].map((m) => [m[1]!, listed(m[2]!)]));
	const out: Place[] = [];
	const put = (classes: readonly string[], name: string) => {
		const at = classes.map(fileOf);
		// A word of the list that is no class of the project: the sentence is about something else.
		if (at.length && at.every(Boolean)) for (const file of at) if (!out.some((p) => p.file === file && p.name === name)) out.push({ name, file: file! });
	};
	for (const raw of text.match(/(?:`[^`]*`|[^.!?\n]|[.!?](?!\s|$))+/g) ?? []) {
		const s = raw.trim();
		if (/\b(?:no|not|never|nothing|without|instead|longer|goes)\b/i.test(s)) continue;
		const has = new RegExp(`^(${LIST}) (?:now |then |also |each )?(?:has|have|gets?|needs?|shows?|prints?|writes?) [^\`]{0,60}\`([a-z]\\w{2,})\`(?=\\W*$| for it| for them)`).exec(s);
		if (has) put(listed(has[1]!), has[2]!);
		const uses = new RegExp(`^(?:(${LIST})|(?:[Aa]ll|[Ee]ach|[Ee]very)(?: of)?(?: the)?(?: \\w+)? ([a-z]{4,}s)) (?:now |then |also |all |each )?(?:uses?|calls?) (?:the )?\`?([A-Z]\\w{2,})\`?\\W*$`).exec(s);
		if (uses) put(uses[1] ? listed(uses[1]) : (groups.get(uses[2]!) ?? []), uses[3]!);
	}
	return out;
}

/** Classes of the project a sentence says something new about: "`Main` takes the option …", "`StockReport` stays as it is, but a
 *  line … ends with". Not those that only stay as they are. */
export function statedSubjects(text: string, files: readonly string[]): string[] {
	const out = new Set<string>();
	for (const raw of text.match(/(?:`[^`]*`|[^.!?\n]|[.!?](?!\s|$))+/g) ?? []) {
		const s = raw.trim();
		const m = /^`?([A-Z]\w+)`?(?:\.\w+(?:\([^)]*\))?`?)? (?:now |then |also )?(has|gets?|takes?|returns?|writes?|prints?|shows?|reads?|uses?|accepts?|supports?|needs?|throws?|stays)\b/.exec(s);
		if (!m) continue;
		const rest = s.slice(m[0].length);
		const but = /\bbut\b/.test(rest);
		if (!but && (m[2] === "stays" || /\b(?:as (?:it is|they are|today|now|before)|unchanged|exactly what|the same|no|not|never)\b/i.test(rest))) continue;
		const at = files.filter((f) => f.split("/").pop()!.replace(/\.\w+$/, "") === m[1]);
		if (at.length === 1) out.add(at[0]!);
	}
	return [...out];
}
/** A mark of a text, without its blanks: a file saved again is no change. */
const markOf = (path: string, text: string): string => { let h = 5381; for (const c of text.replace(/\s+/g, "")) h = (h * 33 + c.charCodeAt(0)) >>> 0; return `${path}@${h.toString(36)}`; };

/** Everything of this kind a requirement states and the files do not have. */
export function lookedFor(r: { text?: string; checks: readonly string[] }, whole: string, files: ReadonlyArray<{ path: string; text: string }>, isCode: (path: string) => boolean): StatedNames {
	const text = r.text ?? "";
	const stated = statedNames(text, r.checks);
	const options = statedOptions(text);
	const code = files.filter((f) => isCode(f.path)).map((f) => f.text);
	const out = missingFrom({ ...stated, names: [...new Set([...stated.names, ...options])] }, files.map((f) => f.text));
	const uses = statedUses(text, whole, files.map((f) => f.path)).filter((p) => !files.find((f) => f.path === p.file)!.text.match(wordIn(p.name)));
	return { ...out, places: [...notInPlace(statedPlaces(text), files), ...uses], unread: options.filter((n) => code.reduce((k, t) => k + (t.match(wordIn(n))?.length ?? 0), 0) === 1), untouched: statedSubjects(text, files.map((f) => f.path)).filter(isCode).map((p) => markOf(p, files.find((f) => f.path === p)!.text)) };
}

/** Names a sentence puts into a file: "`SettingsError` (an Error, exported from index.ts)", "add `topWords` to `words.py`". A file
 *  the sentence only mentions says nothing about a name. nemotron tiers-r8-node-settings: the class was written, tested and never
 *  exported, and a name that stands somewhere counted as there. */
export function statedPlaces(text: string): Place[] {
	const out: Place[] = [];
	for (const s of text.match(/(?:`[^`]*`|[^.!?\n]|[.!?](?!\s|$))+/g) ?? []) {
		for (const m of s.matchAll(/\b(exported|exposed|available|importable|imported) (?:from|by|in|through) (?:the )?`?([\w./-]+\.[a-z]{1,5})\b`?|\b(?:to|into|in) (?:the )?(?:file )?`?([\w./-]+\.[a-z]{1,5})\b`?/gi)) {
			const before = s.slice(0, m.index);
			if (!m[1] && !/\b(?:add|put|move|declare|define|export|place|write)\s+(?:(?:a|an|the|new|class|function|method|record|interface|type|static)\s+)*`[^`]*`[^`]{0,30}$/i.test(before)) continue;
			const span = [...before.matchAll(/`([^`\n]+)`/g)].at(-1)?.[1];
			const name = span && statedNames(`\`${span}\``).names[0];
			if (name) out.push({ name, file: (m[2] ?? m[3])!.replace(/^\.?\//, "") });
		}
	}
	return out;
}

/** The places whose file is there and does not have the name. A file that passes on all of another one is not judged. */
export function notInPlace(places: readonly Place[], files: ReadonlyArray<{ path: string; text: string }>): Place[] {
	return places.filter(({ name, file }) => {
		const held = files.filter((f) => f.path === file || f.path.endsWith(`/${file}`));
		return held.length > 0 && held.every((f) => !new RegExp(`(?<!\\w)${name}(?!\\w)`).test(f.text) && !/(?:^|\n)\s*(?:export|from|import)\b[^\n;]*\*/.test(f.text));
	});
}

/** Which of them stand in none of the files. */
export function missingFrom(stated: StatedNames, files: readonly string[]): StatedNames {
	const word = (n: string) => new RegExp(`(?<![A-Za-z0-9_])${n}(?![A-Za-z0-9_])`);
	return {
		names: stated.names.filter((n) => !files.some((f) => word(n).test(f))),
		examples: stated.examples.filter((x) => !files.some((f) => f.includes(x))),
	};
}

/** Whether a requirement has parts to compare: a name nobody wrote, or more than one sentence or list part. */
export const hasParts = (text: string): boolean => (text.replace(/`[^`\n]*`/g, "x").match(/[.;:!?](?=\s|$)|,\s+(?:and|or)\s|,(?=[^,]*,)/g) ?? []).length > 1;

/** How the missing ones are said: in the reason, and so in Next. */
export function sayMissing(m: StatedNames): string {
	const list = (l: readonly string[]) => l.slice(0, 4).map((x) => `\`${x}\``).join(", ");
	return [m.names.length ? `no code or test has ${list(m.names)}` : "", m.examples.length ? `no code or test uses its example${m.examples.length === 1 ? "" : "s"} ${list(m.examples)}` : "", ...(m.places ?? []).slice(0, 3).map((p) => `\`${p.file}\` does not have \`${p.name}\`, which the request wants there`), ...(m.unread?.length ? [`the code declares ${list(m.unread)} and nothing reads ${m.unread.length === 1 ? "it" : "them"}`] : []), ...(m.untouched?.length ? [`this run has not changed ${m.untouched.slice(0, 4).map((x) => `\`${x.replace(/@\w+$/, "")}\``).join(", ")}, which the sentence is about`] : [])].filter(Boolean).join("; ");
}
