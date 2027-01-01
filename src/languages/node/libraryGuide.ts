/** A package feature the project does not use yet, read from the package's own type declarations and readme (vscode-free).
 *  Nothing is loaded: that would run it. */
import { existsSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { readmeExample, renderGuide, sharedNames, useOf, type Guide, type GuideMember, type GuideType } from "../engine/guide";
import { sharingWords, wordsOf } from "../engine/near";

const read = (f: string): string | undefined => { try { return statSync(f).isFile() ? readFileSync(f, "utf8") : undefined; } catch { return undefined; } };
const json = (f: string): Record<string, unknown> => { try { return JSON.parse(read(f) ?? "{}") as Record<string, unknown>; } catch { return {}; } };
const flat = (s: string) => s.replace(/\s+/g, " ").trim();

/** Splits at a separator that stands outside every bracket. */
function split(text: string, at: string): string[] {
	const out: string[] = [];
	let depth = 0, from = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
		if (c === "=" && text[i + 1] === ">") { i++; continue; }
		if ("([{<".includes(c)) depth++;
		else if (")]}>".includes(c)) depth--;
		else if (c === at && depth === 0) { out.push(text.slice(from, i)); from = i + 1; }
	}
	return [...out, text.slice(from)].map((t) => t.trim()).filter(Boolean);
}
const closing = (text: string, open: number): number => { let depth = 0; for (let i = open; i < text.length; i++) { if ("({[".includes(text[i]!)) depth++; else if (")}]".includes(text[i]!) && --depth === 0) return i; } return text.length; };

function signature(name: string, rest: string, line: string, more: Partial<GuideMember>): GuideMember | undefined {
	const open = rest.indexOf("(");
	if (open < 0 || !/^(?:<[^]*>)?$/.test(rest.slice(0, open).trim())) return undefined;
	const end = closing(rest, open);
	const given = split(rest.slice(open + 1, end), ",").filter((p) => !/^(?:\.\.\.|this\b)|^\w+\?/.test(p));
	const returns = /^\s*:\s*([^]+)$/.exec(rest.slice(end + 1))?.[1];
	return { name, params: given.map((p) => p.slice(p.indexOf(":") + 1).trim()), ...(returns ? { returns: flat(returns) } : {}), line: flat(line).slice(0, 200), call: `${more.ctor ? `new ${name}` : name}(${given.map((p) => p.split(/[?:]/)[0]!.trim()).join(", ")})`, ...more };
}

/** A doc comment as text: what it says, then its parameters and what it gives; no examples. */
const docText = (raw: string): string => flat(raw.replace(/^\s*\*? ?/gm, "").replace(/\{@\w+\s+([^}|]*)(?:\|[^}]*)?\}/g, "$1").replace(/^@(?:example|internal|since|see|template|public|category|module)\b[^]*?(?=^@|(?![^]))/gm, "").replace(/^@param\s+(?:\{[^}]*\}\s*)?([\w$.]+)\s*-?\s*/gm, "$1: "));

/** Pure: what a declaration file declares, exported or not. */
export function declarationsIn(source: string): GuideType[] {
	// A doc comment stays as a mark in front of what it is about; every other comment goes.
	const docs: string[] = [];
	const text = source.replace(/\/\*\*(?!\/)([^]*?)\*\/|\/\*[^]*?\*\/|(^|\s)\/\/[^\n]*/g, (_m, doc: string | undefined, gap: string | undefined) => (doc === undefined ? gap ?? "" : `\u0001${docs.push(docText(doc)) - 1}\u0002`));
	const mark = /\u0001(\d+)\u0002/g;
	const docIn = (t: string): { doc?: string } => { const n = [...t.matchAll(mark)].at(-1)?.[1]; const doc = n && docs[Number(n)]; return doc ? { doc } : {}; };
	const docBefore = (at: number) => { const m = /\u0001\d+\u0002\s*$/.exec(text.slice(Math.max(0, at - 200), at)); return m ? docIn(m[0]) : {}; };
	const out = new Map<string, GuideType>();
	for (const m of text.matchAll(/^[ \t]*(?:\u0001\d+\u0002[ \t]*)?(?:export\s+)?(?:default\s+)?(?:declare\s+)?(abstract\s+)?(class|interface)\s+([\w$]+)([^{]*)\{/gm)) {
		const open = m.index + m[0].length - 1;
		const heads = m[4]!.replace(mark, "").replace(/^\s*<[^]*?>(?=\s*(?:extends|implements|$))/, "");
		const type: GuideType = { name: m[3]!, short: m[3]!, ...(m[2] === "interface" ? { interface: true } : {}), ...(m[1] ? { abstract: true } : {}), supers: split(heads.replace(/\b(?:extends|implements)\b/g, ","), ","), members: out.get(m[3]!)?.members ?? [], ...docIn(m[0]), ...docBefore(m.index) };
		for (const part of split(text.slice(open + 1, closing(text, open)), ";")) {
			const lead = /^(?:\s*\u0001\d+\u0002)+/.exec(part)?.[0] ?? "";
			const raw = part.slice(lead.length).replace(mark, "").trim();
			const s = /^((?:(?:public|static|readonly|abstract|private|protected|get|set|async)\s+)*)([\w$]+)\??([^]*)$/.exec(raw);
			if (!s || /\b(?:private|protected|get|set)\b/.test(s[1]!) || s[2]!.startsWith("_")) continue;
			const ctor = s[2] === "constructor";
			const member = signature(ctor ? type.name : s[2]!, s[3]!, raw, { ...(ctor ? { ctor: true } : {}), ...(/\bstatic\b/.test(s[1]!) ? { static: true } : {}), ...docIn(lead) });
			if (member) type.members.push(member);
		}
		out.set(type.name, type);
	}
	for (const m of text.matchAll(/^[ \t]*(?:\u0001\d+\u0002[ \t]*)?(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:function\s+([\w$]+)|const\s+([\w$]+)\s*:)/gm)) {
		const name = m[1] ?? m[2]!;
		const from = m.index + m[0].length;
		let line = (split(text.slice(from, from + 4000).replace(mark, ""), ";")[0] ?? "");
		// `const f: (a: A) => B` is a function too.
		if (m[2]) line = line.replace(/^(\s*(?:<[^]*?>)?\([^]*\))\s*=>\s*/, "$1: ");
		const member = signature(name, line, `${name}${line}`, { free: true, ...docIn(m[0]), ...docBefore(m.index) });
		if (!member) continue;
		const type = out.get(name) ?? { name, short: name, supers: [], members: [] };
		type.members.push(member);
		out.set(name, type);
	}
	return [...out.values()];
}

/** The declarations a package's entry gives out, and those of the files it passes on. */
function declarations(entry: string): { types: Map<string, GuideType>; exported: string[] } {
	const types = new Map<string, GuideType>();
	const exported = new Set<string>();
	/** Files whose every export the entry passes on. */
	const stars = new Set([entry]);
	const queue = [entry];
	const seen = new Set<string>();
	while (queue.length && seen.size < 80) {
		const f = queue.shift()!;
		if (seen.has(f)) continue;
		seen.add(f);
		const text = read(f);
		if (text === undefined) continue;
		for (const t of declarationsIn(text)) if (!types.has(t.name)) types.set(t.name, t);
			for (const m of text.matchAll(/^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:class|interface|function|const)\s+([\w$]+)/gm)) if (stars.has(f)) exported.add(m[1]!);
			for (const m of text.matchAll(/^\s*export\s+(?:type\s+)?\{([^}]*)\}/gm)) if (stars.has(f)) for (const n of m[1]!.split(",")) { const as = n.trim().split(/\s+as\s+/).pop()!.replace(/^type\s+/, ""); if (as) exported.add(as); }
			for (const m of text.matchAll(/^\s*(export|import)\b([^;'"]*)\bfrom\s*["'](\.[^"']*)["']/gm)) {
				const at = path.resolve(path.dirname(f), m[3]!);
				const next = [at, at.replace(/\.([cm]?)js$/, ".d.$1ts"), `${at}.d.ts`, `${at}.d.mts`, `${at}.d.cts`, path.join(at, "index.d.ts")].find((x) => /\.d\.[cm]?ts$/.test(x) && existsSync(x));
				if (!next) continue;
				if (m[1] === "export" && m[2]!.trim() === "*" && (stars.has(f))) stars.add(next);
				queue.push(next);
			}
	}
	return { types, exported: [...exported] };
}
function typesOf(root: string, name: string): { at: string; about: Record<string, unknown>; entry?: string } | undefined {
	for (let dir = root; ; dir = path.dirname(dir)) {
		const at = path.join(dir, "node_modules", name);
		if (existsSync(path.join(at, "package.json"))) {
			const about = json(path.join(at, "package.json"));
			const typed = path.join(dir, "node_modules", "@types", name.replace(/^@/, "").replace("/", "__"));
			const main = [about.types, about.typings].filter((t): t is string => typeof t === "string").map((t) => path.join(at, t));
			const beside = typeof about.main === "string" ? path.join(at, about.main).replace(/\.([cm]?)js$/, ".d.$1ts") : "";
			const entry = [...main, beside, path.join(at, "index.d.ts"), path.join(typed, "index.d.ts")].find((f) => f && read(f) !== undefined);
			return { at, about, ...(entry ? { entry } : {}) };
		}
		if (dir === path.dirname(dir)) return undefined;
	}
}

/** Undefined when the text needs nothing of an installed package that the project does not use already. */
export function nodeGuide(root: string, text: string, sources: readonly string[], done: ReadonlySet<string>, beside = false): Guide | undefined {
	const j = json(path.join(root, "package.json"));
	const deps = Object.keys({ ...(j.dependencies as object), ...(j.devDependencies as object) });
	const all = sources.join("\n");
	for (const pack of deps) {
		const q = pack.replace(/[^\w]/g, "\\$&");
		if (pack.startsWith("@types/") || (!beside && !new RegExp(`(?<![\\w@/-])${q}(?![\\w/-])`, "i").test(text))) continue;
		const imported = new RegExp(`["']${q}(?:/[^"']*)?["']`).test(all);
		if (beside && !imported) continue;
		const asked = [
			...[...text.matchAll(new RegExp(`(?<![\\w@/.-])${q}\\.([A-Za-z_$][\\w$]*)`, "g"))].map((m) => m[1]!).filter((n) => !/^(?:[cm]?[jt]sx?|json|md|d|config)$/.test(n)),
			...[...text.matchAll(new RegExp(`\\{([\\w$\\s,]+)\\}\\s*(?:from\\s*|=\\s*require\\(\\s*)["'\`]${q}["'\`]`, "g"))].flatMap((m) => m[1]!.split(",").map((n) => n.trim().split(/\s+as\s+/)[0]!)).filter(Boolean),
		].filter((n) => !new RegExp(`\\b${n.replace(/\$/g, "\\$")}\\b`).test(all));
		if (imported && !asked.length && !beside) continue;
		const p = typesOf(root, pack);
		if (!p) continue;
		const { types, exported } = p.entry ? declarations(p.entry) : { types: new Map<string, GuideType>(), exported: [] };
		const known = exported.filter((n) => types.get(n)?.members.length);
		const said = text.replace(new RegExp(q, "gi"), " ").match(/[A-Za-z]{3,}/g) ?? [];
		const direct = asked.flatMap((n) => (known.includes(n) ? [n] : sharingWords(n, known).slice(0, 2)));
		// No name was written: the exports whose every word the text says, the plainest first.
		// One plain word ("input") is a name only as a class is written, or in code marks.
		const coded = [...(text.match(/`[^`\n]+`/g) ?? []), ...(text.match(/(?<=[a-z,] )[A-Z]\w+/g) ?? [])].join(" ");
		const words = new Set(said.flatMap((w) => [w.toLowerCase(), ...wordsOf(w)]));
		const guessed = direct.length ? [] : beside ? sharedNames(text, known.filter((n) => !done.has(n) && !new RegExp(`\\b${n.replace(/\$/g, "\\$")}\\b`).test(all))) : known.filter((n) => wordsOf(n).length && wordsOf(n).every((w) => words.has(w)) && (wordsOf(n).length > 1 || new RegExp(`\\b${n.replace(/\$/g, "\\$")}\\b`).test(coded))).sort((a, b) => a.length - b.length).slice(0, 2);
		const wanted = [...new Set([...direct, ...guessed])].slice(0, 3).filter((n) => !done.has(n));
		if (!wanted.length && (beside || done.has(pack))) continue;
		const readme = ["README.md", "readme.md", "Readme.md"].map((f) => read(path.join(p.at, f))).find(Boolean);
		const example = readme && readmeExample(readme, wanted, pack);
		const guide = renderGuide({ wanted, types, shown: done, ...(wanted.length ? { beside: { of: pack, names: known } } : {}), library: `${pack} ${String(p.about.version ?? "")}`.trim(), ...(example ? { example: { from: `the readme of ${pack}`, text: example } } : {}) });
		if (guide) return guide;
	}
	return undefined;
}

/** What the package a file imports `want` from does with a value of type `have`. */
export function nodeUse(root: string, source: string, have: string, want: string): string | undefined {
	for (const m of source.matchAll(/\bimport\b([^;'"]*)\bfrom\s*["']([^."'/][^"']*)["']/g)) {
		const entry = typesOf(root, m[2]!)?.entry;
		const { types } = entry ? declarations(entry) : { types: undefined };
		if (types?.has(want)) return useOf(have, want, types);
	}
	return undefined;
}
