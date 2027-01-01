/**
 * What the project's libraries have in place of a class that does not exist (vscode-free). "No dependency declares
 * `XSSFRowHandler`" was said nine requests in a row in excel-focus-r1, and never that the package the file imports from has
 * `XSSFSheetXMLHandler`, whose `SheetContentsHandler` gets the rows. The jars were indexed all along.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BuildError, BuildHint } from "../types";
import { camelTokens, classLikeIdentifiers, type ClasspathIndex } from "./classpathFacts";
import { jdkClassFq } from "./jdkImports";
import { handedOn } from "./libraryGuide";

type Index = Pick<ClasspathIndex, "classes" | "bySimple" | "binaryNames" | "classpath" | "complete">;
const code = (s: string) => `\`${s}\``;
const simpleOf = (fq: string) => fq.slice(fq.lastIndexOf(".") + 1);
const packageOf = (fq: string) => fq.split(".").filter((p) => !/^[A-Z]/.test(p)).join(".");
const topLevel = (fq: string) => fq === `${packageOf(fq)}.${simpleOf(fq)}`;

export interface NearClass { fq: string; shared: number; score: number }

/** The library classes nearest to a name that does not exist: by the words they share, the last one (what kind of thing it
 *  is) counting double, and those of the packages the code already imports from first. */
export function nearClasses(name: string, index: Pick<Index, "bySimple">, packages: ReadonlySet<string> = new Set()): NearClass[] {
	const want = camelTokens(name);
	const out: NearClass[] = [];
	for (const [simple, fqs] of index.bySimple) {
		const has = camelTokens(simple);
		if (!has.some((t) => want.includes(t))) continue;
		const head = has.at(-1) === want.at(-1) ? 1 : 0;
		for (const fq of fqs) {
			// A class inside another is named by both: `XSSFReader.SheetIterator` is what `XSSFSheetIterator` means (excel-focus-r2).
			const outer = topLevel(fq) ? [] : fq.slice(packageOf(fq).length + 1).split(".").slice(0, -1).flatMap(camelTokens);
			const own = new Set(has.filter((t) => want.includes(t))).size;
			const all = new Set([...outer, ...has].filter((t) => want.includes(t))).size;
			const both = head > 0 && own >= 2 && all > own;
			const shared = both ? all : own;
			const first = (both ? outer[0] : has[0]) === want[0] ? 2 : 0;
			out.push({ fq, shared, score: 4 * (shared + head) + first - Math.max(0, has.length - want.length) - (topLevel(fq) || both ? 0 : 4) + (packages.has(packageOf(fq)) ? 3 : 0) });
		}
	}
	return out.sort((a, b) => b.score - a.score || a.fq.length - b.fq.length);
}

/** The public members of these classes, each under its own declaration, short names only. */
export async function classApis(index: Index, fqs: readonly string[], members = 12): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	const names = fqs.map((fq) => index.binaryNames.get(fq) ?? fq);
	if (!names.length) return out;
	try {
		const { stdout } = await promisify(execFile)("javap", ["-cp", index.classpath, "-public", ...names], { encoding: "utf8", timeout: 15_000, maxBuffer: 8 * 1024 * 1024 });
		for (const m of stdout.matchAll(/^(public [^\n{]*?(?:class|interface|enum) ([\w.$]+)[^\n{]*)\{\n([^]*?)^\}/gm)) {
			const short = (s: string) => s.replace(/\b(?:[a-z_]\w*\.)+(?=[A-Z])/g, "").replace(/\$/g, ".");
			const lines = m[3]!.split("\n").map((l) => l.trim()).filter((l) => l.endsWith(";") && l !== "static {};");
			// Older forms of a method are noise beside the one the library wants used; javap does not mark them, so only the count is limited.
			const shown = lines.slice(0, members).map((l) => `  ${short(l).replace(/^public (?:abstract )?/, "")}`);
			out.set(m[2]!.replace(/\$/g, "."), `${short(m[1]!).trim()}\n${shown.join("\n")}${lines.length > members ? `\n  … ${lines.length - members} more: get_type_api ${simpleOf(m[2]!.replace(/\$/g, "."))}` : ""}`);
		}
	} catch { /* no JDK on the path: the names alone are said */ }
	return out;
}

/** What to use for `name`: the nearest classes, what else its package has, and the members of the nearest one. */
export async function insteadOf(name: string, index: Index, imported: readonly string[], shown = new Set<string>()): Promise<string | undefined> {
	const packages = new Set(imported.map(packageOf).filter((p) => p && !/^javax?\b/.test(p)));
	const near = nearClasses(name, index, packages).filter((n) => n.shared >= 2 || (packages.has(packageOf(n.fq)) && camelTokens(name).length === 2 && camelTokens(simpleOf(n.fq)).at(-1) === camelTokens(name)[1]));
	// One the library keeps to itself cannot be used.
	const open = near.some((n) => !topLevel(n.fq)) ? await classApis(index, near.slice(0, 5).map((n) => n.fq), 1) : undefined;
	if (open?.size) near.splice(0, Math.min(5, near.length), ...near.slice(0, 5).filter((n) => topLevel(n.fq) || open.has(n.fq)));
	const best = near[0];
	// The package the missing class was imported from, else that of the nearest class, when the code imports from it.
	const from = imported.find((fq) => simpleOf(fq) === name);
	const pack = [from && packageOf(from), best && (packages.has(packageOf(best.fq)) || [...index.classes.keys()].filter((fq) => packageOf(fq) === packageOf(best.fq) && topLevel(fq)).length <= 20) ? packageOf(best.fq) : undefined].find((p) => p && [...index.classes.keys()].some((fq) => packageOf(fq) === p));
	const has = pack ? [...index.classes.keys()].filter((fq) => packageOf(fq) === pack && topLevel(fq)) : [];
	if (!best && !has.length) return undefined;
	const ranked = has.length > 20 ? nearClasses(name, index).filter((n) => has.includes(n.fq)).slice(0, 12).map((n) => n.fq) : has;
	// Two that are equally near are both shown, each with the interfaces and types of its own that using it takes.
	const apis = new Map<string, string>();
	for (const c of best ? near.slice(0, 2).filter((n) => best.score - n.score <= 1 && !shown.has(n.fq)) : []) {
		shown.add(c.fq);
		const nested = [...index.classes.keys()].filter((fq) => fq.startsWith(`${c.fq}.`) && !fq.slice(c.fq.length + 1).includes(".")).slice(0, 8);
		const all = await classApis(index, [c.fq, ...nested]);
		const own = all.get(c.fq) ?? "";
		for (const [k, v] of all) if (k === c.fq || /^public (?:static )?(?:abstract )?interface /.test(v) || own.includes(`.${simpleOf(k)}`)) apis.set(k, v);
	}
	const others = near.slice(1, 4).filter((n) => n.score >= best!.score - 4 && !n.fq.startsWith(`${best!.fq}.`)).map((n) => code(n.fq));
	return [
		best ? `The nearest the libraries have is ${code(best.fq)}${others.length ? `, then ${others.join(", ")}` : ""}.` : "",
		ranked.length ? `${code(pack!)} has ${ranked.map((fq) => code(simpleOf(fq))).join(", ")}${ranked.length < has.length ? ` and ${has.length - ranked.length} more` : ""}.` : "",
		apis.size ? `What ${apis.size > 1 ? "they offer" : "it offers"}, read from the library:\n${[...apis.values()].join("\n")}` : "",
	].filter(Boolean).join(" ");
}

/** The class a build error says does not exist. */
export function missingClass(e: BuildError): string | undefined {
	return /^class (\w+)$/.exec(e.detail.symbol ?? "")?.[1] ?? /^package (?:[\w.]+\.)?([A-Z]\w*) does not exist$/.exec(e.message)?.[1];
}

/** The hints with what the libraries do have, once for each class that is in none of them. */
export async function withLibrary(hints: BuildHint[], errors: readonly BuildError[], index: Index | undefined, readText: (path: string) => string | undefined): Promise<BuildHint[]> {
	if (!index?.complete) return hints;
	const said = new Map<string, number>();
	for (const h of hints) {
		const e = errors.find((x) => x.path === h.path && x.line === h.line && x.message.split("\n")[0] === h.error.split("\n")[0] && missingClass(x) && h.fix.includes(code(missingClass(x)!)));
		const name = e && missingClass(e);
		if (!name || index.bySimple.has(name) || !/\btype that exists|does not exist|no dependency has|[Nn]o dependency of this build/.test(h.fix)) continue;
		const at = said.get(name);
		if (at !== undefined) { h.fix = `${code(name)} does not exist: see line ${at} for what the libraries have in its place.`; continue; }
		const imported = [...(readText(h.path) ?? "").matchAll(/^\s*import\s+(?:static\s+)?([\w.]+?)(?:\.\*)?\s*;/gm)].map((m) => (/\.[A-Z]/.test(m[1]!) ? m[1]! : `${m[1]}.X`));
		const instead = await insteadOf(name, index, imported);
		if (!instead) continue;
		said.set(name, h.line);
		h.fix = `There is no class ${code(name)} in this project or its libraries. ${instead}`;
		delete h.general;
	}
	return hints;
}

/** An `@Override` in a class whose parent does not exist says nothing of its own: the root is the parent's name. In
 *  excel-focus-r1 it lasted longest of all errors, so ten turns went on it. */
export function followsFromMissing(hints: BuildHint[], errors: readonly BuildError[], readText: (path: string) => string | undefined): BuildHint[] {
	const missing = errors.filter((e) => missingClass(e));
	for (const h of missing.length ? hints : []) {
		if (!/^method does not override/.test(h.error)) continue;
		const lines = readText(h.path)?.split(/\r?\n/) ?? [];
		let depth = 0;
		for (let i = h.line - 2; i >= 0; i--) {
			const l = lines[i]!.replace(/"(?:\\.|[^"\\])*"|\/\/.*$/g, "");
			for (const c of [...l].reverse()) depth += c === "}" ? 1 : c === "{" ? -1 : 0;
			if (depth >= 0) continue;
			const root = missing.find((e) => e.path === h.path && new RegExp(`(?:\\bnew\\s+(?:\\w+\\.)*|\\b(?:extends|implements)\\b[^{]*\\b)${missingClass(e)}\\b`).test(l));
			if (root) { h.fix = `This follows from line ${i + 1}: ${code(missingClass(root)!)} does not exist, so nothing can be said about its methods. Name a real type there first.`; delete h.general; }
			break;
		}
	}
	return hints;
}

/** The text names a file for this class: the project writes it, so it is no library name. */
export const writtenAs = (name: string, text: string): boolean => new RegExp(`\\b${name}\\.(?:java|kt)\\b`).test(text);

/** Names of a plan that read like a library's classes and are in none. A class of the project's own to be written is not
 *  one: it has to begin with the word a library's classes in use begin with, and share another. */
export async function plannedNames(text: string, index: Index | undefined, sources: ReadonlyArray<string>): Promise<string[]> {
	if (!index?.complete) return [];
	const imported = [...new Set(sources.flatMap((s) => [...s.matchAll(/^\s*import\s+(?:static\s+)?([\w.]+?)(?:\.\*)?\s*;/gm)].map((m) => (/\.[A-Z]/.test(m[1]!) ? m[1]! : `${m[1]}.X`))))];
	const own = new Set(sources.flatMap((s) => [...s.matchAll(/\b(?:class|interface|enum|record)\s+(\w+)/g)].map((m) => m[1]!)));
	const ownFirst = new Set([...own].map((n) => camelTokens(n)[0]));
	const used = new Set(imported.map(packageOf).filter((p) => p && !/^javax?\b/.test(p)));
	const libraryFirst = new Set([...index.classes.keys()].filter((fq) => [...used].some((p) => packageOf(fq) === p)).map((fq) => camelTokens(simpleOf(fq))[0]));
	const out: string[] = [];
	const shown = new Set<string>();
	for (const name of classLikeIdentifiers(text)) {
		const first = camelTokens(name)[0]!;
		if (own.has(name) || index.bySimple.has(name) || jdkClassFq(name) || first.length < 3 || ownFirst.has(first) || !libraryFirst.has(first) || writtenAs(name, text)) continue;
		const instead = await insteadOf(name, index, imported, shown);
		if (instead && nearClasses(name, index, used)[0]!.shared >= 2) out.push(`${code(name)} is in no library of this project. ${instead}`);
		if (out.length === 2) break;
	}
	return out;
}

/** A library's type is needed, something else is given, and nothing that was tried turns the one into the other: what the
 *  library does with such a value, in its own code. excel-focus-r3 had "gives a `InputStream` where `XSSFSheet` is needed"
 *  for fifteen turns, and never where such a stream goes. */
export async function withUse(hints: BuildHint[], errors: readonly BuildError[], index: ClasspathIndex | undefined, readText: (path: string) => string | undefined): Promise<BuildHint[]> {
	if (!index?.complete) return hints;
	const short = (t: string) => t.replace(/<.*$/, "").split(".").pop()!;
	const said = new Map<string, number>();
	for (const h of hints) {
		const m = / gives a `([^`]+)` where `([^`]+)` is needed\..* Change the value it passes, or the type it is stored in\.$/s.exec(h.fix);
		if (!m || !errors.some((e) => e.path === h.path && e.line === h.line)) continue;
		const [have, want] = [short(m[1]!), short(m[2]!)];
		if (!index.bySimple.has(want) || !/^[A-Z]\w+$/.test(have) || /^(?:String|Object|Integer|Long|Double|Boolean|List|Map|Set)$/.test(have)) continue;
		const at = said.get(have);
		if (at !== undefined) { h.fix += ` See line ${at} for what the library does with \`${have}\`.`; continue; }
		const use = await handedOn(have, readText(h.path) ?? "", index).catch(() => undefined);
		if (!use) continue;
		said.set(have, h.line);
		// "Nothing makes one" is said only when its own constructors and factories were read and none takes such a value.
		const fq = index.bySimple.get(want)!;
		const own = (await classApis(index, fq, 400)).get(fq[0]!);
		const none = fq.length === 1 && own !== undefined && !own.split("\n").some((l) => new RegExp(`^\\s+(?:static (?:[\\w.]*\\.)?${want} \\w+|(?:[\\w.]*\\.)?${want})\\([^)]*\\b${have}\\b`).test(l));
		h.fix = `${h.fix.replace(/ Change the value it passes, or the type it is stored in\.$/, "")} ${none ? `No constructor of \`${want}\` takes one, and nothing else the harness tried makes one of it. ` : ""}What the library itself does with such a \`${have}\` (${use.from}):\n${use.text}${use.then ? `\n${use.then}` : ""}`;
	}
	return hints;
}
