/**
 * Library contracts of the code the run wrote (vscode-free). The behaviour-failure rung of the
 * positive-guidance ladder: when the build is green but the tests keep failing on assertions, the
 * harness reads the run's own source files, finds the library calls in them, and states each call's
 * documented contract next to the line that makes it — the lookup a stuck model does not think to do.
 *
 * Measured (qwen 2m-r2, rebuilt with step-replay): 7 output assertions failed for ~900k tokens because
 * `CellReference.convertColStringToIndex(cellRef)` was handed "A1" where its javadoc says it takes the
 * column letters only. The code compiled, so no compile-error rung could see it; the model never looked
 * the method up. Both facts were on disk: the call in the file, the contract in the sources jar.
 *
 * Deterministic and cheap: regex call-site extraction over the written files, the classpath index, and
 * the sources-jar reader. Ranked toward subtle contracts (static utilities, overridden callbacks) over
 * constructors and getters, and calls inside private helpers nothing calls are skipped — dead code is
 * not where the behaviour comes from.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { type ClasspathIndex, classpathIndex } from "../../languages/java/classpathFacts";
import { cleanJavadoc, type MemberDoc, sourceDocs, type TypeDocs } from "../../languages/java/javadoc";

export interface ContractSite {
	file: string;
	line: number;
	fqcn: string;
	member: string;
	kind: "static" | "override" | "instance" | "constructor";
}

const KIND_RANK: Record<ContractSite["kind"], number> = { static: 0, override: 1, instance: 2, constructor: 3 };
const MAX_ENTRIES = 10;
const MAX_CHARS = 1800;
const DOC_CHARS = 230;

/** Pure: line ranges (1-based, inclusive) of private methods no other code in the file calls. */
export function deadPrivateMethodRanges(source: string): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	for (const m of source.matchAll(/\bprivate\s+(?:static\s+)?(?:final\s+)?[\w<>[\],.?\s]+?\s+(\w+)\s*\([^)]*\)\s*(?:throws[\w\s,.]+)?\{/g)) {
		const name = m[1]!;
		const calls = [...source.matchAll(new RegExp(`\\b${name}\\s*\\(`, "g"))].length;
		if (calls > 1) continue; // the declaration itself is one match
		const open = m.index! + m[0].length - 1;
		let depth = 0;
		let end = open;
		for (let i = open; i < source.length; i++) {
			if (source[i] === "{") depth++;
			else if (source[i] === "}" && --depth === 0) {
				end = i;
				break;
			}
		}
		const lineOf = (i: number) => source.slice(0, i).split("\n").length;
		ranges.push([lineOf(m.index!), lineOf(end)]);
	}
	return ranges;
}

/** Pure: library call sites in one Java source, resolved against the classpath index. */
export function contractSites(file: string, source: string, index: Pick<ClasspathIndex, "classes" | "bySimple">): ContractSite[] {
	// Simple name → fqcn: explicit imports, then wildcard imports resolved through the index.
	const simple = new Map<string, string>();
	for (const m of source.matchAll(/^\s*import\s+(static\s+)?([\w.]+)(\.\*)?\s*;/gm)) {
		if (m[1]) continue;
		if (m[3]) {
			for (const [name, fqs] of index.bySimple) for (const fq of fqs) if (fq === `${m[2]}.${name}`) simple.set(name, fq);
		} else if (index.classes.has(m[2]!)) simple.set(m[2]!.split(".").pop()!, m[2]!);
	}
	if (!simple.size) return [];
	// Nested library types written Outer.Inner resolve through the outer import.
	const resolveType = (name: string): string | undefined => {
		const [head, ...rest] = name.split(".");
		const outer = simple.get(head!);
		if (!outer) return undefined;
		const fq = rest.length ? `${outer}.${rest.join(".")}` : outer;
		return index.classes.has(fq) ? fq : undefined;
	};
	const dead = deadPrivateMethodRanges(source);
	const lines = source.split("\n");
	const sites: ContractSite[] = [];
	const seen = new Set<string>();
	const add = (lineNo: number, fqcn: string, member: string, kind: ContractSite["kind"]) => {
		if (dead.some(([a, b]) => lineNo >= a && lineNo <= b)) return;
		const key = `${fqcn}#${member}`;
		if (seen.has(key)) return;
		seen.add(key);
		sites.push({ file, line: lineNo, fqcn, member, kind });
	};
	// Variables and parameters declared with a library type: `CellReference ref =`, `(Cell cell)`.
	const typeName = "([A-Z][\\w]*(?:\\.[A-Z][\\w]*)*)";
	const vars = new Map<string, string>();
	for (const m of source.matchAll(new RegExp(`\\b${typeName}(?:<[^<>()]*>)?\\s+([a-z_$][\\w$]*)\\s*[=;,)]`, "g"))) {
		const fq = resolveType(m[1]!);
		if (fq) vars.set(m[2]!, fq);
	}
	// Overridden callbacks of an implemented/extended library type.
	const supers = [...source.matchAll(/\b(?:implements|extends)\s+([\w.,\s<>]+?)\s*\{/g)].flatMap((m) => m[1]!.split(",").map((s) => s.replace(/<.*$/, "").trim()));
	const superTypes = supers.map(resolveType).filter((fq): fq is string => !!fq);
	lines.forEach((text, i) => {
		const lineNo = i + 1;
		if (/^\s*(?:import|package)\b/.test(text) || /^\s*(?:\/\/|\*|\/\*)/.test(text)) return;
		for (const m of text.matchAll(new RegExp(`\\bnew\\s+${typeName}\\s*(?:<[^<>()]*>)?\\(`, "g"))) {
			const fq = resolveType(m[1]!);
			if (fq) add(lineNo, fq, fq.split(".").pop()!, "constructor");
		}
		for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*(?:\.[A-Z][\w$]*)*)\.([a-z_$][\w$]*)\s*\(/g)) {
			const owner = m[1]!;
			const viaType = /^[A-Z]/.test(owner) ? resolveType(owner) : undefined;
			if (viaType) add(lineNo, viaType, m[2]!, "static");
			else if (vars.has(owner)) add(lineNo, vars.get(owner)!, m[2]!, "instance");
		}
		if (superTypes.length && /@Override/.test(lines[i - 1] ?? "") || superTypes.length && /@Override/.test(text)) {
			const decl = /\b(?:public|protected)\s+[\w<>[\],.\s]+?\s+([a-z_$][\w$]*)\s*\(/.exec(/@Override/.test(text) ? lines[i + 1] ?? "" : text);
			if (decl) for (const fq of superTypes) add(/@Override/.test(text) ? lineNo + 1 : lineNo, fq, decl[1]!, "override");
		}
	});
	return sites.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || a.line - b.line);
}

const signatureOf = (cls: string, member: MemberDoc): string =>
	`${cls}.${member.name}(${(member.params ?? []).map((t, i) => `${t}${member.paramNames?.[i] ? ` ${member.paramNames[i]}` : ""}`).join(", ")})`;

/** Pure: the note text from sites and their docs; undefined when no site has a documented contract. */
export function renderContractFacts(sites: readonly ContractSite[], docsOf: (fqcn: string) => TypeDocs | undefined): string | undefined {
	const entries: string[] = [];
	let size = 0;
	for (const site of sites) {
		if (entries.length >= MAX_ENTRIES) break;
		const docs = docsOf(site.fqcn);
		// An override documents the interface member of that name; a call documents every overload of it.
		const members = (docs?.members ?? []).filter((m) => m.name === site.member && m.doc);
		if (!members.length) continue;
		const owner = site.fqcn.split(".").slice(-2).filter((p) => /^[A-Z]/.test(p)).join(".");
		const shown = members.slice(0, 2).map((m) => {
			const { summary, text } = cleanJavadoc(m.doc);
			const body = text.length <= DOC_CHARS ? text : summary.length <= DOC_CHARS ? summary : `${summary.slice(0, DOC_CHARS - 1)}…`;
			return `${signatureOf(owner, m)} — ${body}`;
		});
		const where = `${path.basename(site.file)}:${site.line}${site.kind === "override" ? " (your override)" : ""}`;
		const entry = `- ${where} ${shown.join("\n  ")}`;
		if (size + entry.length > MAX_CHARS) break;
		entries.push(entry);
		size += entry.length;
	}
	return entries.length ? entries.join("\n") : undefined;
}

/** The documented contracts of library calls in `files` (workspace-relative), from local sources jars. */
export async function libraryContractFacts(root: string, files: readonly string[], deps: { index?: (root: string) => Promise<ClasspathIndex | undefined>; docs?: (jar: string, binary: string) => Promise<TypeDocs | undefined> } = {}): Promise<string | undefined> {
	const javaFiles = files.filter((f) => f.endsWith(".java") && !/(?:^|\/)src\/test\//.test(f));
	if (!javaFiles.length) return undefined;
	const index = await (deps.index ?? classpathIndex)(root);
	if (!index) return undefined;
	const sites: ContractSite[] = [];
	for (const file of javaFiles) {
		let source: string;
		try {
			source = readFileSync(path.resolve(root, file), "utf8");
		} catch {
			continue;
		}
		sites.push(...contractSites(file, source, index));
	}
	sites.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || a.line - b.line);
	const docs = new Map<string, TypeDocs | undefined>();
	for (const fq of new Set(sites.map((s) => s.fqcn))) {
		const jar = index.classes.get(fq);
		docs.set(fq, jar ? await (deps.docs ?? sourceDocs)(jar, index.binaryNames.get(fq) ?? fq).catch(() => undefined) : undefined);
	}
	return renderContractFacts(sites, (fq) => docs.get(fq));
}
