/** A library feature the project does not use yet, read from the jars on its classpath and their sources (vscode-free). */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { partsOf, renderGuide, sharedNames, type Example, type Guide, type GuideMember, type GuideType } from "../engine/guide";
import { camelTokens, classLikeIdentifiers, type ClasspathIndex } from "./classpathFacts";
import { jdkClassFq } from "./jdkImports";
import { docForSignature, sourceDocs, sourcesJarFor, wholeJavadoc, withParamNames } from "./javadoc";
import { nearClasses, writtenAs } from "./libraryNames";

const run = promisify(execFile);
const simpleOf = (fq: string) => fq.slice(fq.lastIndexOf(".") + 1);
const packageOf = (fq: string) => fq.split(".").filter((p) => !/^[A-Z]/.test(p)).join(".");
const short = (s: string) => s.replace(/\b(?:[a-z_]\w*\.)+(?=[A-Z])/g, "");

/** Splits at commas outside angle brackets. */
const split = (list: string): string[] => { const out: string[] = []; let depth = 0, at = 0; for (let i = 0; i <= list.length; i++) { const c = list[i]; if (c === "<") depth++; else if (c === ">") depth--; else if ((c === "," && !depth) || i === list.length) { out.push(list.slice(at, i).trim()); at = i + 1; } } return out.filter(Boolean); };

/** Pure: javap's output as declarations. */
export function javapTypes(stdout: string): Map<string, GuideType> {
	const out = new Map<string, GuideType>();
	for (const m of stdout.replace(/\$(?=[A-Z])/g, ".").matchAll(/^(public [^\n{]*?\b(class|interface|enum) ([\w.$]+)(?:<[^{]*?>)?((?: extends| implements)[^\n{]*)?) \{\n([^]*?)^\}/gm)) {
		const name = m[3]!;
		const members: GuideMember[] = [];
		for (const raw of m[5]!.split("\n")) {
			const l = raw.trim().replace(/;$/, "");
			const at = /^public ((?:(?:static|final|abstract|default|synchronized|native|strictfp) )*)(?:<.*?> )?(?:(\S.*?) )?([\w.$]+)\((.*)\)(?: throws .*)?$/.exec(l);
			if (!at) continue;
			const ctor = !at[2] && at[3] === name;
			members.push({ name: simpleOf(at[3]!), params: split(at[4]!), ...(ctor ? { ctor: true } : { returns: at[2]! }), ...(/\bstatic\b/.test(at[1]!) ? { static: true } : {}), call: `${ctor ? `new ${short(name)}` : simpleOf(at[3]!)}(${short(at[4]!)})`, line: short(l).replace(/^public (?:(?:abstract|final|synchronized|native) )*/, "").replace(/ throws .*/, "") });
		}
		out.set(name, { name, short: short(name), ...(m[2] === "interface" ? { interface: true } : {}), ...(/\babstract\b/.test(m[1]!) ? { abstract: true } : {}), supers: split((m[4] ?? "").replace(/^ (?:extends|implements) /, "").replace(/ implements /, ",")), members });
	}
	return out;
}

async function read(index: ClasspathIndex, packages: ReadonlySet<string>, have: Map<string, GuideType>, first: readonly string[]): Promise<void> {
	const all = [...index.classes.keys()].filter((fq) => packages.has(packageOf(fq)));
	const due = [...new Set([...first, ...all.slice(0, 260)])].filter((fq) => index.classes.has(fq) && !have.has(fq)).map((fq) => index.binaryNames.get(fq) ?? fq);
	if (!due.length) return;
	// A class javap cannot read makes it exit 1 with the others printed all the same.
	const stdout = await run("javap", ["-cp", index.classpath, "-public", ...due], { encoding: "utf8", timeout: 15_000, maxBuffer: 32 * 1024 * 1024 }).then((r) => r.stdout, (e: { stdout?: string }) => e.stdout ?? "");
	for (const [k, v] of javapTypes(stdout)) have.set(k, v);
}

/** Library classes a request means without writing their names: its words stand together in the text and one of them is an
 *  abbreviation there ("XSSF event reader" is `XSSFReader`). */
export function meantClasses(text: string, index: Pick<ClasspathIndex, "bySimple">): string[] {
	const short = new Set((text.match(/\b[A-Z][A-Z0-9]{2,}\b/g) ?? []).map((w) => w.toLowerCase()));
	if (!short.size) return [];
	// Close together and in this order: a request that says XSSF once and "rows" later does not mean `XSSFRow`.
	const words = [...(text.match(/[A-Za-z]+/g) ?? [])].map((w) => w.toLowerCase().replace(/s$/, ""));
	const together = (t: readonly string[]) => words.some((w, i) => { if (w !== t[0]) return false; let k = 1; for (let j = i + 1; j < Math.min(words.length, i + t.length + 1) && k < t.length; j++) if (words[j] === t[k]) k++; return k === t.length; });
	return [...index.bySimple].flatMap(([simple, fqs]) => { const t = camelTokens(simple); return fqs.length === 1 && t.length >= 2 && t.some((w) => short.has(w)) && together(t) ? [fqs[0]!] : []; }).sort((a, b) => camelTokens(simpleOf(b)).length - camelTokens(simpleOf(a)).length || a.length - b.length).slice(0, 2);
}

/** The classes the text is about that no source of the project uses yet. An invented name stands for the nearest real ones. */
export function newClasses(text: string, index: ClasspathIndex, sources: readonly string[]): string[] {
	const all = sources.join("\n");
	const used = new Set([...all.matchAll(/^\s*import\s+(?:static\s+)?([\w.]+?)(?:\.\*)?\s*;/gm)].map((m) => packageOf(m[1]!)).filter((p) => p && !/^javax?\b/.test(p)));
	const family = (fq: string) => [...used].some((p) => { const a = p.split("."), b = packageOf(fq).split("."); const n = Math.min(3, a.length, b.length); return n > 1 && a.slice(0, n).join(".") === b.slice(0, n).join("."); });
	const own = new Set([...all.matchAll(/\b(?:class|interface|enum|record)\s+(\w+)/g)].map((m) => camelTokens(m[1]!)[0]));
	const out: string[] = [];
	for (const n of classLikeIdentifiers(text)) {
		if (jdkClassFq(n)) continue;
		const fqs = index.bySimple.get(n);
		if (fqs) { const one = fqs.length === 1 ? fqs : fqs.filter(family); if (one.length === 1) out.push(one[0]!); continue; }
		if (own.has(camelTokens(n)[0])) continue;
		// A file the plan writes is the project's own, not a library name remembered wrongly: for the plan's file
		// LotsAndOrdersTest.java JUnit's `TestClassOrder` was given as what to write (eval:walk, java-warehouse).
		if (writtenAs(n, text)) continue;
		const near = nearClasses(n, index, used).filter((c) => c.shared >= 2 && family(c.fq));
		out.push(...near.slice(0, 2).filter((c) => near[0]!.score - c.score <= 1).map((c) => c.fq));
	}
	out.push(...meantClasses(text, index));
	return [...new Set(out)].filter((fq) => !new RegExp(`\\b${simpleOf(fq)}\\b`).test(all)).slice(0, 5);
}

const blank = (s: string) => s.replace(/\/\*[^]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])+'/g, (m) => m.replace(/[^\n]/g, " "));

/** Pure: the method around a position, when it is short enough to show. */
export function methodAround(source: string, pos: number): string | undefined {
	const t = blank(source);
	let depth = 0;
	for (let i = pos; i >= 0; i--) {
		if (t[i] === "}") depth++;
		else if (t[i] === "{" && depth-- === 0) {
			depth = 0;
			const from = Math.max(t.lastIndexOf(";", i), t.lastIndexOf("}", i), t.lastIndexOf("{", i - 1)) + 1;
			const head = t.slice(from, i).replace(/@\w+(?:\([^)]*\))?/g, "").trim();
			if (!/^[\w<>[\],.?\s]*\b(\w+)\s*\([^()]*\)\s*(?:throws[\w.,\s]+)?$/.test(head) || /^(?:if|for|while|switch|catch|try|synchronized|else|new|return)\b/.test(head) || !/\s/.test(head.split("(")[0]!.trim())) continue;
			let end = i, d = 0;
			for (; end < t.length; end++) { if (t[end] === "{") d++; else if (t[end] === "}" && --d === 0) break; }
			const text = source.slice(from, end + 1).replace(/\/\*[^]*?\*\//g, "").replace(/^\s*\n/gm, "");
			const pad = Math.min(...text.split("\n").filter((l) => l.trim()).map((l) => /^\s*/.exec(l)![0].length));
			return text.split("\n").length <= 45 && text.length <= 1900 ? text.split("\n").map((l) => l.slice(pad)).join("\n").trim() : undefined;
		}
	}
	return undefined;
}

/** The files of a library's sources. Read once: an error can stay for many builds. */
const sourceFiles = new Map<string, Promise<string[]>>();
const filesOf = (jar: string): Promise<string[]> => {
	const sources = sourcesJarFor(jar);
	if (!sources) return Promise.resolve([]);
	let files = sourceFiles.get(sources);
	if (!files) {
		// Kept for one library at a time: a large one is tens of megabytes.
		sourceFiles.clear();
		files = run("unzip", ["-c", sources, "*.java"], { encoding: "utf8", timeout: 15_000, maxBuffer: 96 * 1024 * 1024 }).then((r) => r.stdout.split(/^ {1,2}(?:inflating|extracting): /m).slice(1), () => []);
		sourceFiles.set(sources, files);
	}
	return files;
};

/** The method of the same file an example hands its work to, and one more when both are short. Of several, the ones that
 *  use most of the library. */
function handedTo(example: string, file: string, index: Pick<ClasspathIndex, "bySimple">, value?: string, only = false): string | undefined {
	const text = blank(file);
	const own = /\b(\w+)\s*\([^()]*\)\s*(?:throws[\w.,\s]+)?\{/.exec(blank(example))?.[1];
	const found = new Map<string, { text: string; score: number }>();
	const code = blank(example);
	for (const c of [...code.matchAll(/(?<![.\w])(?:this\.)?([a-z]\w*)\s*\(/g)].map((m) => { let end = m.index + m[0].length, d = 1; const from = end; for (; end < code.length && d; end++) d += code[end] === "(" ? 1 : code[end] === ")" ? -1 : 0; return [m[0], m[1]!, code.slice(from, end - 1)] as const; })) {
		if ((only && !new RegExp(`\\b${value}\\b`).test(c[2]!)) || c[1] === own || !c[2]!.trim() || /^(?:if|for|while|switch|catch|return|new|super|this|synchronized)$/.test(c[1]!)) continue;
		const count = c[2]!.replace(/\([^()]*\)/g, "").split(",").length;
		for (const d of text.matchAll(new RegExp(`\\b${c[1]}\\s*\\(([^()]*)\\)\\s*(?:throws[\\w.,\\s]+)?\\{`, "g"))) {
			if (split(d[1]!).length !== count) continue;
			const body = methodAround(file, d.index + d[0].length);
			if (!body || body === example) continue;
			const uses = new Set((blank(body).match(/\b[A-Z]\w+/g) ?? []).filter((n) => index.bySimple.has(n))).size;
			found.set(c[1]!, { text: body, score: uses + (value && new RegExp(`\\b${value}\\b`).test(c[2]!) ? 10 : 0) });
			break;
		}
	}
	const [first, second] = [...found.values()].filter((f) => f.score > 0).sort((a, b) => b.score - a.score);
	return first && (second && first.text.length + second.text.length < 1500 ? `${first.text}\n${second.text}` : first.text);
}

/** The library's own use of these classes: from its documentation, else a method of its source that makes one. With
 *  `passes`, a method that gets a value of that type while it uses them and hands it on. */
async function exampleOf(index: ClasspathIndex, wanted: readonly string[], passes?: string): Promise<Example | undefined> {
	const names = wanted.map(simpleOf);
	const best: Array<Example & { score: number }> = [];
	for (const jar of [...new Set(wanted.map((w) => index.classes.get(w)).filter((j): j is string => !!j))].slice(0, 2)) {
		for (const file of await filesOf(jar)) {
			if (!names.some((n) => file.includes(n))) continue;
			const name = /([\w$]+\.java)/.exec(file)?.[1] ?? "";
			const add = (text: string | undefined, plus: number, value?: string) => {
				if (!text) return;
				const then = handedTo(text, file, index, value);
				best.push({ from: `the library's own ${name}`, text, ...(then ? { then } : {}), score: plus + 3 * names.filter((n) => new RegExp(`\\b${n}\\b`).test(text)).length - text.length / 1000 });
			};
			if (passes) {
				for (const m of blank(file).matchAll(new RegExp(`\\b${passes}\\s+(\\w+)\\s*=([^;\\n]*)`, "g"))) {
					const text = methodAround(file, m.index);
					// It has to come from one of these classes: a stream of something else goes elsewhere.
					const from = text && [...names, ...[...blank(text).matchAll(new RegExp(`\\b(?:${names.join("|")})(?:\\.\\w+)*\\s+(\\w+)\\b`, "g"))].map((v) => v[1]!)];
					if (text && from && from.some((n) => new RegExp(`\\b${n}\\b`).test(m[2]!)) && new RegExp(`[(,]\\s*${m[1]}\\s*[,)]`).test(blank(text))) {
						// What the value goes into says it all; around it only where it comes from.
						const then = handedTo(text, file, index, m[1], true);
						if (then) best.push({ from: `the library's own ${name}`, text: text.split("\n").filter((l) => new RegExp(`\\b${m[1]}\\b`).test(l)).map((l) => l.trim()).join("\n"), then, score: 1 + 3 * names.filter((n) => new RegExp(`\\b${n}\\b`).test(text)).length - text.length / 1000 });
						else add(text, 0, m[1]);
					}
				}
				continue;
			}
			for (const m of file.matchAll(/<pre>([^]*?)<\/pre>/g)) { const text = m[1]!.replace(/^\s*\* ?/gm, "").replace(/\{@code\s?|<\/?[a-z][^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim(); if (/[;{]/.test(text) && names.some((n) => text.includes(n)) && text.length < 1800) add(text, 2); }
			for (const n of names) for (const m of blank(file).matchAll(new RegExp(`\\bnew\\s+${n}\\s*\\(|\\b${n}\\.\\w+\\(`, "g"))) add(methodAround(file, m.index), name === `${n}.java` ? -3 : 0);
		}
	}
	const top = best.sort((a, b) => b.score - a.score)[0];
	return top && { from: top.from, text: top.text, ...(top.then ? { then: top.then } : {}) };
}

/** What the library itself does with a value of this type that it gets from the classes a file uses. */
export async function handedOn(type: string, source: string, index: ClasspathIndex): Promise<Example | undefined> {
	const imported = [...source.matchAll(/^\s*import\s+([\w.]+)\s*;/gm)].map((m) => m[1]!).filter((fq) => index.classes.has(fq));
	return imported.length ? exampleOf(index, imported, type) : undefined;
}

/** Classes of the packages the sources use that share words with the text and stand in no source. One the text names is known already, and
 *  may be what it wants gone. */
function besideUsed(text: string, index: ClasspathIndex, sources: readonly string[]): string[] {
	const all = sources.join("\n");
	const used = new Set([...all.matchAll(/^\s*import\s+(?:static\s+)?([\w.]+?)(?:\.\*)?\s*;/gm)].map((m) => packageOf(m[1]!)).filter((p) => p && !/^javax?\b/.test(p)));
	const there = [...index.classes.keys()].filter((fq) => used.has(packageOf(fq)) && fq === `${packageOf(fq)}.${simpleOf(fq)}` && !new RegExp(`\\b${simpleOf(fq)}\\b`).test(`${all}\n${text}`));
	return sharedNames(text, there.map(simpleOf), 6).map((n) => there.find((fq) => simpleOf(fq) === n)!);
}

/** Puts the parameter names and the documentation of the library's sources beside what javap says: a signature alone does
 *  not tell what a value is (nemotron excel-focus-r4 took `cell(String, String, XSSFComment)`'s first value, the cell's
 *  reference, for a kind of cell, and counted cells instead). */
async function document(t: GuideType, index: ClasspathIndex): Promise<void> {
	const jar = index.classes.get(t.name);
	const docs = jar && await sourceDocs(jar, index.binaryNames.get(t.name) ?? t.name);
	if (!docs) return;
	if (docs.classDoc) t.doc = wholeJavadoc(docs.classDoc.replace(/<pre>[^]*?<\/pre>/g, ""));
	t.members = t.members.map((m) => {
		const d = docForSignature(docs.members, m.line);
		const doc = d?.doc && wholeJavadoc(d.doc);
		return { ...m, line: withParamNames(m.line, d), call: withParamNames(m.call, d), ...(doc ? { doc } : {}) };
	});
}

/** Undefined when the text needs nothing of a library that the project does not use already. */
export async function javaGuide(text: string, index: ClasspathIndex | undefined, sources: readonly string[], done: ReadonlySet<string>, beside = false): Promise<Guide | undefined> {
	if (!index?.complete) return undefined;
	let wanted = newClasses(text, index, sources).filter((w) => !done.has(short(w)));
	if (!wanted.length && beside) wanted = besideUsed(text, index, sources).filter((w) => !done.has(short(w)));
	if (!wanted.length) return undefined;
	const types = new Map<string, GuideType>();
	const before = [...done].flatMap((d) => (index.bySimple.get(simpleOf(d)) ?? []).filter((fq) => short(fq) === d));
	await read(index, new Set(wanted.map(packageOf)), types, [...wanted, ...(before.length <= 6 ? before : [])]);
	// One without a public member says nothing: its place is for the others.
	const said = wanted.filter((w) => types.get(w)?.members.length).slice(0, beside ? 2 : 3);
	if (beside && !said.length) return undefined;
	if (said.length) wanted = said;
	// The packages of what they take, then of what those take.
	let seen = new Set(wanted.map(packageOf));
	for (let round = 0, from: Iterable<GuideType> = wanted.map((w) => types.get(w)).filter((t): t is GuideType => !!t); round < 2; round++) {
		const need = [...new Set([...from].flatMap((t) => t.members.filter((m) => m.ctor || round === 0).flatMap((m) => m.params)).flatMap((p) => p.match(/[\w.]+/g) ?? []).filter((n) => index.classes.has(n)))];
		await read(index, new Set(need.map(packageOf).filter((p) => !seen.has(p)).slice(0, 4)), types, need);
		seen = new Set([...seen, ...need.map(packageOf)]);
		from = need.map((n) => types.get(n)).filter((t): t is GuideType => !!t);
	}
	const jar = index.classes.get(wanted[0]!)?.split(/[\\/]/).pop()?.replace(/\.jar$/, "") ?? "a library";
	const example = await exampleOf(index, wanted);
	const pack = packageOf(wanted[0]!);
	const others = [...types.values()].filter((t) => packageOf(t.name) === pack && t.name === `${pack}.${t.short}` && !wanted.includes(t.name)).map((t) => t.short);
	// What the example takes and leaves to the caller: an interface to implement.
	const code = `${example?.text ?? ""}\n${example?.then ?? ""}`;
	const implement = [...types.values()].filter((t) => t.interface && t.members.length && t.members.length <= 12 && packageOf(t.name) === pack && new RegExp(`\\b${simpleOf(t.name)}\\b`).test(code)).slice(0, 2);
	const parts = partsOf(wanted, types, done);
	await Promise.all([...new Set([...wanted.map((w) => types.get(w)!), ...implement, ...parts.flatMap((p) => [p.type, ...p.ways.slice(0, 4).map((w) => w.owner)])])].filter(Boolean).map((t) => document(t, index)));
	return renderGuide({ wanted, types, implement, library: jar, shown: done, beside: { of: pack, names: others }, ...(example ? { example } : {}) });
}
