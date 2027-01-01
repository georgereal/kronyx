/**
 * How to use a library feature the project does not use yet (vscode-free): what each part needs, where that comes from, and
 * the library's own example. A list of methods does not say how the parts connect, and a model fills that gap from memory
 * (nemotron excel-focus-r1). A language gives the declarations it read; nothing here knows a language or a library.
 */
import { wordsOf } from "./near";

export interface GuideMember { name: string; /** Types of the parameters that must be given. */ params: string[]; returns?: string; static?: boolean; ctor?: boolean; /** A function of its own, not a member. */ free?: boolean; /** As shown. */ line: string; /** How it is called, without what stands in front of it. */ call: string; /** What the library's own documentation says of it, whole. */ doc?: string }
export interface GuideType { /** Full name: what types refer to. */ name: string; /** As shown. */ short: string; interface?: boolean; abstract?: boolean; supers: string[]; members: GuideMember[]; doc?: string }
/** `then`: what the example hands the work to, in the same file. Without it the example stops where the work begins. */
export interface Example { from: string; text: string; then?: string }
export interface Guide { names: string[]; text: string }

const code = (s: string) => `\`${s}\``;
/** How much is shown: members per type, characters of documentation per member. The first step that fits is taken, and what
 *  it leaves out is named. */
const MAX = 10_000;
const STEPS = [{ members: 40, doc: 700 }, { members: 24, doc: 420 }, { members: 14, doc: 300 }, { members: 8, doc: 240 }, { members: 4, doc: 200 }] as const;

/** Whole sentences up to a length; what is missing is said. */
export function docUpTo(doc: string | undefined, max: number): string {
	const text = (doc ?? "").replace(/\s+/g, " ").trim();
	if (text.length <= max) return text;
	const all = text.split(/(?<=[.!?;])\s+(?=[A-Z@"`(])/);
	const kept: string[] = [];
	for (const s of all) { if (kept.length && [...kept, s].join(" ").length > max) break; kept.push(s); }
	const said = kept.join(" ");
	return `${said.length > max * 2 ? `${said.slice(0, said.lastIndexOf(" ", max * 2))} …` : said}${kept.length < all.length ? ` (${all.length - kept.length} more in its documentation)` : ""}`;
}

/** The declared types a type's text names: `Promise<Row[]>` names Row. */
const named = (type: string, types: ReadonlyMap<string, GuideType>): string[] => [...new Set((type.match(/[A-Za-z_$][\w$.]*/g) ?? []).filter((n) => types.has(n)))];
/** What a call gives directly, a promise's value included; a list of it is not it. */
const gives = (returns: string | undefined): string | undefined => { const t = returns?.trim().replace(/^(?:Promise|Awaitable|Coroutine)\s*[<[](.*)[>\]]$/, "$1").trim(); return t && /^[\w$.]+(?:<[^[\]]*>)?$/.test(t) ? t.replace(/<.*/, "") : undefined; };

function isA(type: string, want: string, types: ReadonlyMap<string, GuideType>, seen = new Set<string>()): boolean {
	if (type === want) return true;
	if (seen.has(type)) return false;
	seen.add(type);
	return (types.get(type)?.supers ?? []).some((s) => isA(s.replace(/<.*/, ""), want, types, seen));
}

/** Ways to get a value of a type, the nearest to hand first: its own factory, a constructor that takes plain values, a method
 *  of a part already in use, then the rest. */
export function waysTo(want: string, types: ReadonlyMap<string, GuideType>, inUse: ReadonlySet<string>): Array<{ owner: GuideType; member: GuideMember }> {
	const out: Array<{ owner: GuideType; member: GuideMember; cost: number }> = [];
	for (const owner of types.values()) for (const member of owner.members) {
		const made = member.ctor ? (owner.abstract || owner.interface ? undefined : owner.name) : gives(member.returns);
		if (!made || !isA(made, want, types)) continue;
		const needs = member.params.flatMap((p) => named(p, types)).filter((n) => !inUse.has(n));
		if (needs.includes(want) || (!member.ctor && !member.static && owner.name === want)) continue;
		const free = member.ctor || member.static || member.free;
		if (!free && !inUse.has(owner.name)) continue;
		out.push({ owner, member, cost: 4 * needs.length + (owner.name === want ? 0 : inUse.has(owner.name) ? 1 : 3) + member.params.length / 4 });
	}
	return out.sort((a, b) => a.cost - b.cost);
}

const calling = ({ owner, member }: { owner: GuideType; member: GuideMember }) => (member.ctor || member.free ? member.call : `${owner.short}.${member.call}`);

/** One part a feature needs: how the library gives it, or that the project writes it. */
export interface Part { type: GuideType; ways: Array<{ owner: GuideType; member: GuideMember }>; implement?: boolean }

/** What the wanted types are made with, and where each of those comes from. */
export function partsOf(wanted: readonly string[], types: ReadonlyMap<string, GuideType>, shown: ReadonlySet<string> = new Set()): Part[] {
	// A part shown before is at hand: what it gives need not be made anew.
	const inUse = new Set([...wanted, ...[...types.values()].filter((t) => shown.has(t.short)).map((t) => t.name)]);
	const parts: Part[] = [];
	const done = new Set<string>();
	const queue = wanted.map((name) => ({ name, depth: 0 }));
	while (queue.length && parts.length < 12) {
		const { name, depth } = queue.shift()!;
		const t = types.get(name);
		if (!t || done.has(name)) continue;
		done.add(name);
		let needs: string[] = [];
		if (depth === 0) {
			const made = t.members.filter((m) => m.ctor);
			const ctors = (made.length ? made : t.members.filter((m) => m.free)).sort((a, b) => a.params.length - b.params.length);
			needs = [...new Set((ctors[0]?.params ?? []).flatMap((p) => named(p, types)))];
		} else {
			const ways = waysTo(name, types, inUse);
			if (t.interface && !ways.some((w) => w.owner.name !== name && w.member.ctor === undefined)) parts.push({ type: t, ways, implement: true });
			else if (ways.length) {
				parts.push({ type: t, ways });
				needs = [...new Set(ways[0]!.member.params.flatMap((p) => named(p, types)))];
			}
			inUse.add(name);
		}
		if (depth < 3) for (const n of needs) if (!done.has(n)) queue.push({ name: n, depth: depth + 1 });
	}
	return parts;
}

/** The guide as the model reads it, chosen from what was read: each call with the library's own note on it. Undefined when
 *  nothing about the feature could be read. */
export function renderGuide(o: { wanted: readonly string[]; types: ReadonlyMap<string, GuideType>; library: string; example?: Example; /** What else the same part of the library has. */ beside?: { of: string; names: readonly string[] }; /** Interfaces the example takes. */ implement?: readonly GuideType[]; read?: string; /** Names shown before. */ shown?: ReadonlySet<string> }): Guide | undefined {
	const found = o.wanted.map((w) => o.types.get(w)).filter((t): t is GuideType => !!t);
	if (!found.length && !o.example) return undefined;
	const names = found.map((t) => t.short);
	const example = o.example && `An example of its use (${o.example.from}); take the calls and their order from it, not its names:\n${o.example.text}${o.example.then ? `\nWhat it calls there:\n${o.example.then}` : ""}`;
	const links = partsOf(o.wanted, o.types, o.shown);
	const implement = (o.implement ?? []).filter((t) => !links.some((l) => l.implement && l.type === t));
	const others = (o.beside?.names ?? []).filter((n) => !names.includes(n));
	const taken = (m: GuideMember) => new RegExp(`(?<![\\w$])${m.name.replace(/[^\w]/g, "\\$&")}\\s*\\(`).test(`${o.example?.text ?? ""}\n${o.example?.then ?? ""}`);

	const build = (step: (typeof STEPS)[number]): string => {
		const said = new Set<string>();
		// The same note on several calls is given once.
		const note = (doc: string | undefined, pad: string) => { const d = docUpTo(doc, step.doc); if (!d || said.has(d)) return ""; said.add(d); return `\n${pad}${d}`; };
		const list = (t: GuideType, max: number) => {
			// How it is made and what the example calls come before the rest, and all of it stays in the type's own order.
			const first = [...t.members.filter((m) => m.ctor), ...t.members.filter((m) => !m.ctor && taken(m)), ...t.members.filter((m) => !m.ctor && !taken(m))].slice(0, max);
			const left = [...new Set(t.members.filter((m) => !first.includes(m)).map((m) => m.name))];
			return `${t.members.filter((m) => first.includes(m)).map((m) => `  ${m.line}${note(m.doc, "      ")}`).join("\n")}${left.length ? `\n  … ${t.members.length - first.length} more: ${left.slice(0, 40).join(", ")}${left.length > 40 ? " and others" : ""}` : ""}`;
		};
		const own = (t: GuideType) => `${t.members.map((m) => `  ${code(m.line)}${note(m.doc, "      ")}`).join("\n")}`;
		const connect = links.map((l) => {
			if (l.implement) return `- ${code(l.type.short)} is an interface${l.ways.length ? `; the library has ${l.ways.slice(0, 3).map((w) => code(calling(w))).join(", ")}` : " that you implement"}:${note(l.type.doc, "    ")}\n${own(l.type)}`;
			const ways = l.ways.slice(0, 4);
			return `- ${code(l.type.short)} comes from ${ways.map((w) => code(calling(w))).join(" or ")}${l.ways.length > ways.length ? ` (${l.ways.length - ways.length} more ways)` : ""}.${ways.map((w) => { const d = note(w.member.doc, ""); return d ? `\n    ${code(calling(w))}: ${d.trim()}` : ""; }).join("")}`;
		});
		return [
			`New to this project: ${names.length ? `${names.map(code).join(", ")} from ` : ""}${o.library}. ${o.read ?? "Read from the installed version."}`,
			...(connect.length ? [`How the parts connect:\n${connect.join("\n")}`] : []),
			...implement.map((t) => `${code(t.short)} is an interface that you implement:${note(t.doc, "    ")}\n${own(t)}`),
			...found.map((t) => `${t.short}${t.supers.length ? ` (a ${t.supers.map((s) => o.types.get(s)?.short ?? s.replace(/\b(?:[a-z_]\w*\.)+(?=[A-Z])/g, "")).join(", ")})` : ""}:${note(t.doc, "    ")}\n${list(t, step.members)}`),
			...(o.beside && others.length ? [`${code(o.beside.of)} also has ${others.slice(0, 20).map(code).join(", ")}${others.length > 20 ? ` and ${others.length - 20} more` : ""}.`] : []),
			...(example ? [example] : []),
		].join("\n");
	};
	let text = "";
	for (const step of STEPS) { text = build(step); if (text.length <= MAX) break; }
	return { names, text };
}

/** The code block of a readme that shows a name best: it has the name, loads the library, and is short. */
export function readmeExample(readme: string, names: readonly string[], library: string): string | undefined {
	const blocks = [...readme.matchAll(/^```[ \t]*(\w*)[^\n]*\n([^]*?)^```/gm)].filter((m) => !/^(?:sh|bash|shell|console|text|json|diff|yaml|yml|html)$/i.test(m[1]!)).map((m) => m[2]!.trimEnd()).filter((b) => { const n = b.split("\n").length; return n <= 45 && b.length <= 1800; });
	// Loading it is not using it.
	const body = (b: string) => b.replace(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["'][^"']+["'];?|^\s*(?:from\s+\S+\s+)?import\b.*$/gm, "");
	const score = (b: string) => 3 * names.filter((n) => new RegExp(`\\b${n.replace(/\W/g, "\\$&")}\\b`).test(body(b))).length + (new RegExp(`(?:import|require|from)[^\\n]*\\b${library.replace(/\W/g, "\\$&")}\\b`).test(b) ? 2 : 0);
	const size = (b: string) => Math.min(12, b.split("\n").length);
	const best = blocks.filter((b) => body(b).replace(/^\s*(?:\/\/|#).*$/gm, "").trim()).map((b) => [b, score(b)] as const).sort((a, b) => b[1] - a[1] || size(b[0]) - size(a[0]) || a[0].length - b[0].length)[0];
	// One that shows other calls of the library only distracts.
	return best && best[1] >= (names.length ? 3 : 2) ? best[0] : undefined;
}

/** Names of a library that share words with a text, the most first. For what is there and has not been thought of. */
export function sharedNames(text: string, names: readonly string[], max = 2): string[] {
	const stem = (w: string) => w.toLowerCase().replace(/(?:ing|ers?|es|s|e)$/, "");
	const said = new Set((text.match(/[A-Za-z]{3,}/g) ?? []).flatMap((w) => [w, ...wordsOf(w)]).map(stem).filter((w) => w.length > 2));
	return names.map((n) => [n, new Set(wordsOf(n).map(stem).filter((w) => said.has(w))).size] as const).filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1] || a[0].length - b[0].length).slice(0, max).map(([n]) => n);
}

/** What a library does with a value of a type: what is made of it, and what takes it. For a value given where another type
 *  is needed and nothing turns the one into the other. */
export function useOf(have: string, want: string, types: ReadonlyMap<string, GuideType>): string | undefined {
	const short = (n: string) => types.get(n)?.short ?? n;
	const takes = [...types.values()].flatMap((owner) => owner.members.filter((m) => m.params.some((p) => named(p, types).includes(have) || p === have)).map((member) => ({ owner, member })));
	const makes = takes.filter(({ owner, member }) => isA(member.ctor ? owner.name : gives(member.returns) ?? "", want, types));
	if (makes.length) return `A ${code(short(want))} is made of a ${code(short(have))} by ${makes.slice(0, 3).map((w) => code(calling(w))).join(" or ")}.`;
	const others = takes.filter(({ owner }) => owner.name !== have);
	return others.length && types.has(have) ? `Nothing in the library makes a ${code(short(want))} of a ${code(short(have))}. What takes a ${code(short(have))}: ${others.slice(0, 4).map((w) => code(calling(w))).join(", ")}.` : undefined;
}
