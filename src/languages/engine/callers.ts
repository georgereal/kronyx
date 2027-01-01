/**
 * Code that still uses a function, method or type the way it was before an edit (vscode-free, pure, in any language).
 * A compiler names such lines one source folder at a time, and only after everything before them builds; a language
 * without one names them when they run, if a test runs them at all. So the harness reads them from the text: what a file
 * offered when the run began, what it offers now, and who still counts on the difference.
 *
 * Only what the text shows is said. A method name that several classes of the project have, or that the language's own
 * types have, counts only on a value the file shows to be of that class. Classes that implement or extend one another
 * count as one: their methods of one name are the same method, and change together.
 */
import { blanked, declarations, type Declares } from "./doubles";

export interface Source { path: string; text: string }
/** How many arguments a call may have. */
export interface Arity { min: number; max: number }
export interface Offered { owner?: string; name: string; kind: "type" | "function"; takes: Arity[]; params: string[]; /** Its return type, where the code states one. */ returns?: string; line: number }
export interface CallPlace { path: string; line: number; text: string }
export interface ApiChange {
	path: string;
	owner?: string;
	name: string;
	/** Gone, there with other parameters, or there with another return type. */
	what: "gone" | "parameters" | "returns";
	was: string;
	now?: string;
	calls: CallPlace[];
}

const MAX_CHANGES = 6;
const esc = (s: string) => s.replace(/[$]/g, "\\$&");
const CONSTRUCTOR = /^(?:constructor|__init__)$/;

/** Splits at the commas that stand in no bracket. */
function parts(text: string): string[] {
	const out: string[] = [];
	let d = 0, from = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
		if ("([{".includes(c) || (c === "<" && /[\w$]/.test(text[i - 1] ?? "") && /^<[\w$\s,.?<>[\]&|]*>/.test(text.slice(i)))) d++;
		else if (")]}".includes(c) || (c === ">" && d > 0 && text[i - 1] !== "=" && text[i - 1] !== "-")) d = Math.max(0, d - 1);
		else if (c === "," && !d) { out.push(text.slice(from, i)); from = i + 1; }
	}
	out.push(text.slice(from));
	return out.map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean);
}

function arityOf(params: readonly string[]): Arity {
	const named = params.filter((p) => p !== "*" && p !== "/");
	const rest = named.some((p) => /^\*|\.\.\./.test(p));
	const fixed = named.filter((p) => !/^\*|\.\.\./.test(p));
	return { min: fixed.filter((p) => !/=(?!>)/.test(p) && !/^(?:(?:[\w$]+\s+)*[\w$]+|[{[][^]*[}\]])\s*\?/.test(p)).length, max: rest ? Infinity : fixed.length };
}

/** The return type a declaration states: before the name, or after the brackets. */
function returnsOf(head: string, name: string, after: string, how: Declares): string | undefined {
	const t = how.overloads
		? new RegExp(`^\\s*((?:[\\w$<>[\\],.?@]+\\s+)+)${esc(name)}\\s*\\(`).exec(head)?.[1]?.replace(/@\w+\s+|\b(?:public|protected|private|static|final|synchronized|abstract|default|native)\s+/g, "")
		: (how.indented ? /^\)\s*->\s*([^:]+):/ : /^\)\s*:\s*([\w$<>[\],.| ]+?)\s*(?:\{|;|=>)/).exec(after)?.[1];
	return t?.replace(/\s+/g, "") || undefined;
}

const ARROW = /^\s*(?:export\s+)?(?:default\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s+)?\(/;

/** The functions, methods and types a file offers, each with the parameters it takes. What a function declares inside
 *  itself is nobody else's. */
export function offers(text: string, how: Declares): Offered[] {
	const src = text.replace(/\r\n/g, "\n");
	const code = blanked(src, !!how.indented);
	const lines = code.split("\n");
	const all = declarations(src, how);
	const within = (d: { at: { from: number; to: number }; line: number }, type: boolean) =>
		all.filter((o) => o.type === type && o.line < d.line && o.at.to >= d.at.to).sort((a, b) => b.line - a.line)[0];
	const found = new Map<string, Offered>();
	const add = (owner: string | undefined, name: string, kind: Offered["kind"], params: string[] | undefined, line: number, returns?: string) => {
		const key = `${owner ?? ""}#${name}`;
		const o = found.get(key) ?? { ...(owner ? { owner } : {}), name, kind, takes: [], params: [], line, ...(returns ? { returns } : {}) };
		if (params) { o.takes.push(arityOf(params)); o.params.push(params.join(", ")); }
		found.set(key, o);
	};
	for (const d of all) {
		const fn = within(d, false), type = within(d, true);
		if (fn && (!type || fn.line > type.line)) continue;
		if (d.type) { if (!found.has(`#${d.name}`)) add(undefined, d.name, "type", undefined, d.line); continue; }
		const head = lines[d.line - 1]!;
		if (type && /^\s*(?:private\b|#)/.test(head)) continue;
		let params = parts(d.params ?? "");
		if (type && how.indented && /^(?:self|cls)\b/.test(params[0] ?? "")) params = params.slice(1);
		// What makes an object is called by the type's own name.
		if (type && (d.name === type.name || CONSTRUCTOR.test(d.name))) add(undefined, type.name, "type", params, d.line);
		else {
			const rest = lines.slice(d.line - 1, d.line + 20).join("\n");
			const open = rest.indexOf("(");
			add(type?.name, d.name, "function", params, d.line, returnsOf(head, d.name, rest.slice(open + 1 + (bracket(rest, open)?.length ?? 0)), how));
		}
	}
	if (!how.indented && !how.overloads) lines.forEach((l, i) => {
		const m = ARROW.exec(l);
		if (!m || all.some((o) => !o.type && o.line <= i + 1 && o.at.to >= i + 1) || /^\s/.test(l)) return;
		const rest = lines.slice(i, i + 40).join("\n");
		const inside = bracket(rest, m[0].length - 1);
		if (inside !== undefined && /^\)\s*(?::[^=]+)?=>/.test(rest.slice(m[0].length + inside.length))) add(undefined, m[1]!, "function", parts(inside), i + 1);
	});
	// A method without a body: in an interface, or abstract.
	if (!how.indented) for (const t of all.filter((d) => d.type)) {
		const open = /\binterface\b/.test(lines[t.line - 1]!);
		for (let i = t.line; i < t.at.to; i++) {
			const l = lines[i]!;
			const m = how.overloads ? /^\s*((?:[\w$<>[\],.?@]+\s+)+)([\w$]+)\s*\(/.exec(l) : /^\s*((?:\w+\s+)*)([\w$]+)\s*\(/.exec(l);
			if (!m || (!open && !/\babstract\b/.test(m[1]!)) || /\b(?:return|new|throw|else)\b/.test(m[1]!) || all.some((o) => o !== t && o.line <= i + 1 && o.at.to >= i + 1 && o.line >= t.line)) continue;
			const rest = lines.slice(i, i + 20).join("\n");
			const inside = bracket(rest, m[0].length - 1);
			const after = inside === undefined ? "" : rest.slice(m[0].length + inside.length);
			if (/^\)[^{}()=]*;/.test(after)) add(t.name, m[2]!, "function", parts(inside!), i + 1, returnsOf(l, m[2]!, after, how));
		}
	}
	return [...found.values()];
}

/** What stands between the bracket at `open` and its partner. */
function bracket(text: string, open: number): string | undefined {
	let d = 0;
	for (let k = open; k < text.length; k++) {
		if ("([{".includes(text[k]!)) d++;
		else if (")]}".includes(text[k]!) && --d === 0) return text.slice(open + 1, k);
	}
	return undefined;
}

interface Read { path: string; raw: string; /** Strings and comments blanked, but not what a string works out. */ code: string; /** Comments blanked, strings marked. */ filled: string; offers: Offered[] }
const readAll = (project: readonly Source[], how: Declares): Read[] => project.map((f) => {
	const raw = f.text.replace(/\r\n/g, "\n");
	return { path: f.path, raw, code: blanked(raw, !!how.indented, " ", true), filled: blanked(raw, !!how.indented, "_", true), offers: offers(raw, how) };
});

const fits = (n: number, takes: readonly Arity[]) => takes.some((a) => n >= a.min && n <= a.max);
const same = (a: readonly Arity[], b: readonly Arity[]) => a.every((x) => b.some((y) => y.min <= x.min && y.max >= x.max));
const written = (o: Offered) => `${o.owner ? `${o.owner}.` : ""}${o.name}${o.takes.length ? `(${o.params[0]})` : ""}`;

/** Types that implement or extend one another, each by one name for all of them. */
function families(files: readonly Read[]): (type: string | undefined) => string | undefined {
	const up = new Map<string, string>();
	const top = (t: string): string => { let x = t; while (up.has(x) && up.get(x) !== x) x = up.get(x)!; return x; };
	const known = new Set(files.flatMap((f) => f.offers.filter((o) => o.kind === "type").map((o) => o.name)));
	for (const f of files) for (const m of f.code.matchAll(/\b(?:class|interface|enum|record|struct)\s+([\w$]+)([^{;:]*)/g)) {
		const parents = /\b(?:extends|implements)\b/.test(m[2]!) ? m[2]!.slice(m[2]!.search(/\b(?:extends|implements)\b/)) : /^\s*\(/.test(m[2]!) && !/[\w>\]]\s+\w/.test(m[2]!) ? m[2]! : "";
		for (const p of parents.match(/[\w$]+/g) ?? []) if (known.has(p) && p !== m[1] && top(p) !== top(m[1]!)) up.set(top(m[1]!), top(p));
	}
	return (t) => t && top(t);
}

/** A line that looks like its declaration, or hands it on from elsewhere: then the text was not read whole (an unusual
 *  form, a pattern with a quote in it, code that does not parse yet), and nothing is said about it. */
function seemsThere(code: string, name: string): boolean {
	const n = esc(name);
	return new RegExp(`\\b(?:class|interface|enum|record|struct|trait|def|function|const|let|var|type)\\s+\\*?${n}(?![\\w$])`).test(code)
		|| new RegExp(`^[ \\t]*(?:export|from)\\b[^\\n]*\\b${n}(?![\\w$])`, "m").test(code)
		|| new RegExp(`^[ \\t]*(?!(?:return|new|throw|else|await|yield|case)\\b)(?:[\\w$<>[\\],.?@]+[ \\t]+)+${n}[ \\t]*\\(`, "m").test(code)
		|| new RegExp(`^[ \\t]*${n}[ \\t]*\\([^;]*\\{[ \\t]*$`, "m").test(code);
}

/** What files offered before and do not offer in that form any more. `edited`: each with its text from before;
 *  `project`: every source file as it is now, read only when something changed. */
export function callersLeft(edited: ReadonlyArray<{ path: string; before: string; after: string }>, project: () => readonly Source[], how: Declares): ApiChange[] {
	const changed: Array<{ path: string; old: Offered; now?: Offered; what: ApiChange["what"] }> = [];
	for (const f of edited) {
		const now = new Map(offers(f.after, how).map((o) => [`${o.owner ?? ""}#${o.name}`, o]));
		for (const old of offers(f.before, how)) {
			const o = now.get(`${old.owner ?? ""}#${old.name}`);
			if (!o) { if (!seemsThere(f.after, old.name)) changed.push({ path: f.path, old, what: "gone" }); }
			else if (old.takes.length && o.takes.length && !same(old.takes, o.takes)) changed.push({ path: f.path, old, now: o, what: "parameters" });
			// Another return type is a change for who used the value; nobody did with `void` or `None`.
			if (o && old.kind === "function" && old.takes.length === 1 && o.takes.length === 1 && old.returns && o.returns && old.returns !== o.returns && !/^(?:void|None)$/.test(old.returns)) changed.push({ path: f.path, old, now: o, what: "returns" });
		}
	}
	if (!changed.length) return [];
	const files = readAll(project(), how);
	const family = families(files);
	const before = new Map(edited.map((f) => [f.path, new Set(f.before.split(/\r?\n/).map((l) => l.trim()))]));
	const out: Array<ApiChange & { key: string }> = [];
	for (const c of changed) {
		const { old, now, what } = c;
		// The whole type went: its methods went with it, and the type is what has to be said.
		if (!now && old.owner && changed.some((x) => !x.now && x.path === c.path && !x.old.owner && x.old.name === old.owner)) continue;
		// It stands in another file now: whether a line has to change is a matter of its imports, and the build or the tests say it.
		if (!now && !old.owner && files.some((f) => f.offers.some((o) => !o.owner && o.name === old.name))) continue;
		const kin = family(old.owner);
		const calls = placesOf(files, c.path, old, family, how, (f, at) => {
			// The line was written for the new type when it is not one of the lines from before.
			if (what === "returns") return !/^(?:import|from|export\s*\{)\b|^[\w$]+,?$/.test(lineAt(f, at).text) && (!before.has(f.path) || before.get(f.path)!.has(lineAt(f, at).text));
			if (what === "gone") return true;
			const open = /^\s*(?:<[^()]*>)?\s*\(/.exec(f.code.slice(at + old.name.length))?.[0].length;
			const inside = open === undefined ? undefined : bracket(f.filled, at + old.name.length + open - 1);
			if (inside === undefined) return false;
			const args = parts(inside);
			return !args.some((a) => /^(?:\*|\.\.\.)/.test(a)) && fits(args.length, old.takes) && !fits(args.length, now!.takes);
		});
		// The same method in the types that implement or extend this one, still in its old form.
		if (kin && now) for (const f of files) for (const o of f.offers) {
			if (o.owner === old.owner || o.name !== old.name || family(o.owner) !== kin) continue;
			if (what === "parameters" ? same(o.takes, old.takes) && !same(o.takes, now.takes) : o.returns === old.returns) calls.push(place(f, o.line));
		}
		const key = `${kin ?? c.path}#${old.name}#${what}`;
		const known = out.find((x) => x.key === key);
		if (known) known.calls.push(...calls.filter((x) => !known.calls.some((y) => y.path === x.path && y.line === x.line)));
		else if (calls.length) out.push({ key, path: c.path, ...(old.owner ? { owner: old.owner } : {}), name: old.name, what, was: what === "returns" ? `${written(old)}: ${old.returns}` : written(old), ...(now ? { now: what === "returns" ? now.returns! : written(now) } : {}), calls });
	}
	return out.slice(0, MAX_CHANGES).map(({ key: _key, ...c }) => c);
}

const place = (f: Read, line: number): CallPlace => ({ path: f.path, line, text: f.raw.split("\n")[line - 1]!.trim().slice(0, 160) });
const lineAt = (f: Read, at: number) => { const line = f.code.slice(0, at).split("\n").length; return { line, text: f.raw.split("\n")[line - 1]!.trim() }; };

/** The lines of the project that use it, as far as the text shows whose it is. */
function placesOf(files: readonly Read[], home: string, o: Offered, family: ReturnType<typeof families>, how: Declares, keep: (f: Read, at: number) => boolean = () => true): CallPlace[] {
	const shared = !!o.owner && ((how.common ?? []).includes(o.name) || files.some((f) => f.offers.some((x) => x.owner && family(x.owner) !== family(o.owner) && x.name === o.name)));
	const out: CallPlace[] = [];
	for (const f of files) for (const at of usesOf(f, home, o, shared, how)) {
		if (!keep(f, at)) continue;
		const p = place(f, lineAt(f, at).line);
		if (!out.some((x) => x.path === p.path && x.line === p.line)) out.push(p);
	}
	return out;
}

/** Where a file's code uses what another file (or itself) offered. */
function usesOf(f: Read, home: string, o: Offered, shared: boolean, how: Declares): number[] {
	const name = esc(o.name);
	const all = (re: RegExp, group = false) => [...f.code.matchAll(re)].map((m) => m.index + (group ? m[0].length - o.name.length : 0));
	const own = f.path === home;
	const declares = (at: number) => {
		const line = f.code.slice(f.code.lastIndexOf("\n", at - 1) + 1, at);
		return /\b(?:class|interface|enum|record|struct|trait|def|function|const|let|var|type)\s+$/.test(line);
	};
	if (o.owner) {
		const owner = esc(o.owner);
		// A value the file shows to be of that class: declared with the type, or made from it.
		const values = new Set([
			...[...f.code.matchAll(new RegExp(`\\b${owner}(?:<[^>\\n]*>)?[ \\t]+([\\w$]+)\\s*[=;,):]`, "g"))].map((m) => m[1]!),
			...[...f.code.matchAll(new RegExp(`([\\w$]+)\\s*\\??:\\s*${owner}\\b`, "g"))].map((m) => m[1]!),
			...[...f.code.matchAll(new RegExp(`([\\w$]+)\\s*=\\s*(?:new\\s+)?(?:[\\w$]+\\.)?${owner}\\s*(?:<[^>\\n]*>)?\\(`, "g"))].map((m) => m[1]!),
		]);
		return all(new RegExp(`(?:\\.|::)\\s*${name}\\b${how.overloads ? "(?=\\s*\\(|(?<=::\\s*\\w+))" : ""}`, "g"), true).filter((at) => {
			const before = f.code.slice(0, at).replace(/\??(?:\.|::)\s*$/, "");
			const receiver = /([\w$]+)\s*$/.exec(before)?.[1];
			if (receiver === "self" || receiver === "this" || receiver === "cls") return own && !f.offers.some((x) => x.owner && x.owner !== o.owner && x.name === o.name);
			if (receiver === "super") return false;
			if (receiver === o.owner) return true;
			if (receiver && values.has(receiver)) return true;
			return !shared && !/\bimport\b[^\n]*$/.test(before);
		});
	}
	const bare = new RegExp(`(?<![\\w$.])${name}(?![\\w$])`, "g");
	if (own) return all(bare).filter((at) => !declares(at));
	// Another file has to be seen to mean this one: it imports the name from there, or needs no import.
	const stem = home.split("/").pop()!.replace(/\.[^.]+$/, "");
	const homes = new Set([stem, ...home.split("/").slice(0, -1)]);
	const imports = f.raw.split("\n").filter((l) => /^\s*(?:import|from|export)\b|\brequire\s*\(/.test(l));
	const wide = f.raw.match(/\bimport\s*(?:type\s*)?\{[^}]*\}\s*from\s*["'][^"']+["']/g) ?? [];
	const naming = [...imports, ...wide].filter((l) => new RegExp(`\\b${name}\\b`).test(l));
	const fromHome = (l: string) => (/["']([^"']+)["']/.exec(l)?.[1] ?? /\bfrom\s+([\w.]+)/.exec(l)?.[1] ?? /\bimport\s+(?:static\s+)?([\w.]+)/.exec(l)?.[1] ?? "").split(/[./]/).some((w) => homes.has(w) || (how.overloads && w === o.name));
	const out: number[] = [];
	if (naming.some(fromHome) || (!naming.length && how.overloads)) {
		if (how.overloads && naming.length && !naming.some((l) => l.includes(home.split("/").slice(-2)[0] ?? ""))) return [];
		out.push(...all(new RegExp(`(?<![\\w$.])${name}(?![\\w$])`, "g")));
	}
	// The module itself is imported: `orders.total(…)`.
	for (const l of imports.filter((x) => fromHome(x) && !new RegExp(`\\b${name}\\b`).test(x))) {
		const as = /\bas\s+([\w$]+)/.exec(l)?.[1] ?? (new RegExp(`\\b${esc(stem)}\\b`).test(l) ? stem : undefined);
		if (as && !how.overloads) out.push(...all(new RegExp(`(?<![\\w$.])(?:[\\w$]+\\.)?${esc(as)}\\.${name}(?![\\w$])`, "g"), true));
	}
	return [...new Set(out)].filter((at) => !declares(at)).sort((a, b) => a - b);
}

/** Who uses what a text names in code marks: `Order.getCust()`, `total`. For a request that changes them, before it does. */
export function usersOf(text: string, project: readonly Source[], how: Declares): ApiChange[] {
	const wanted = [...text.matchAll(/`([^`\n]+)`/g)].flatMap(([, m]) => { const [, owner, name] = /^(?:([A-Za-z_$][\w$]*)\.)?([A-Za-z_$][\w$]*)(?:\([^)]*\))?$/.exec(m!) ?? []; return name ? [{ owner, name }] : []; });
	if (!wanted.length) return [];
	const files = readAll(project, how);
	const out: ApiChange[] = [];
	for (const f of project) for (const o of files.find((x) => x.path === f.path)!.offers) {
		if (o.kind === "type" || !wanted.some((w) => w.name === o.name && (!w.owner || w.owner === o.owner || f.path.split("/").pop()!.startsWith(`${w.owner}.`)))) continue;
		if (out.some((x) => x.path === f.path && x.name === o.name && x.owner === o.owner)) continue;
		const calls = placesOf(files, f.path, o, families(files), how);
		if (calls.length) out.push({ path: f.path, ...(o.owner ? { owner: o.owner } : {}), name: o.name, what: "gone", was: written(o), calls });
	}
	return out.slice(0, MAX_CHANGES);
}

const SHOWN = 14;
function places(calls: readonly CallPlace[]): string {
	const rows = calls.slice(0, SHOWN).map((c) => `  ${c.path}:${c.line}: ${c.text}`);
	if (calls.length > SHOWN) {
		const left = new Map<string, number[]>();
		for (const c of calls.slice(SHOWN)) left.set(c.path, [...(left.get(c.path) ?? []), c.line]);
		rows.push(...[...left].map(([p, ls]) => `  ${p}: line${ls.length > 1 ? "s" : ""} ${ls.join(", ")}`));
	}
	return rows.join("\n");
}

/** The lines left behind, and the two ways to bring both sides together. */
export function sayCallersLeft(changes: readonly ApiChange[], asked = false): string {
	return changes.map((c) => {
		const file = c.path.split("/").pop();
		const one = c.calls.length === 1;
		const what = c.what === "returns" ? `\`${c.was}\` in ${file} now returns \`${c.now}\`, and ${one ? "this line was" : "these lines were"} written for the old type (code that puts it into a text still builds)` : c.what === "gone" ? `\`${c.was}\` is no longer in ${file}, and ${one ? "this line still uses" : "these lines still use"} it` : `\`${c.was}\` in ${file} is now \`${c.now}\`, and ${one ? "this line still calls" : "these lines still call"} it the old way`;
		return `${what}:\n${places(c.calls)}`;
	}).join("\n") + (asked
		? `\nThe request asks for the new form: change ${changes.flatMap((c) => c.calls).length === 1 ? "that line" : "all of these lines"} in one reply, and leave the declaration as it is now.`
		: `\nIf the request asks for the new form, change ${changes.flatMap((c) => c.calls).length === 1 ? "that line" : "all of these lines"} in one reply. If it does not, give the code its old form back.`);
}

/** Who uses what the request names, as a fact. */
export const sayUsers = (found: readonly ApiChange[]): string => `Where the code uses what the request names:\n${found.map((c) => `\`${c.was}\` (${c.path}):\n${places(c.calls)}`).join("\n")}`;
