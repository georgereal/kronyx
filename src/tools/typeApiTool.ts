/**
 * get_type_api (vscode-free): a library class's real API by NAME — constructors and methods with
 * parameter, return and declared-exception types, read with javap from the project's resolved
 * classpath. The answer a developer gets from "go to declaration" on a type they have not used yet.
 *
 * Why it exists (qwen capability audit, 2026-12-17): no model-callable tool answered "what methods
 * does class X have?". search_symbols indexes types only and told the model real methods "may not
 * exist"; get_symbol_context needs a position, so it cannot look up an API before a call to it is
 * written. 2m-r5 spent ~25 turns guessing OPCPackage methods; 2m-r4 ended its API phase in one turn
 * when the model ran javap itself.
 */
import type { AgentTool } from "@cline/shared";
import { type ClasspathIndex, classpathIndex, displaySignature, memberName, memberSimilarity, publicSignatures } from "../languages/java/classpathFacts";
import { cleanJavadoc, docForSignature, sourceDocs, type TypeDocs, withParamNames } from "../languages/java/javadoc";

export const TYPE_API_TOOL = "get_type_api";

const MAX_LINES = 60;
const MAX_CHARS = 7000;
/** One-sentence doc summaries under the first N listed members; the asked-for member gets its full doc. */
const SUMMARY_LINES = 15;
const SUMMARY_CHARS = 110;
const FULL_DOC_CHARS = 600;
/** Full docs for at most this many overloads of the asked-for member; the rest get their first sentence. */
const FULL_DOC_OVERLOADS = 3;

export interface TypeApiDeps {
	index: (root: string) => Promise<ClasspathIndex | undefined>;
	signatures: (classpath: string, fqcn: string, opts: { focus?: readonly string[]; limit?: number }) => Promise<string[]>;
	/** The library's own doc comments (from the sources jar beside `jarPath`); undefined when none is on disk. */
	docs?: (jarPath: string, binaryName: string) => Promise<TypeDocs | undefined>;
}

const defaultDeps: TypeApiDeps = { index: classpathIndex, signatures: publicSignatures, docs: sourceDocs };

const clip = (text: string, cap: number) => (text.length > cap ? `${text.slice(0, cap - 1).trimEnd()}…` : text);

/** "OPCPackage.getPartsByName" / "org.x.OPCPackage#open" → type + member; plain names pass through. */
export function splitTypeAndMember(type: string, member?: string): { type: string; member?: string } {
	const t = type.trim().replace(/\(\)$/, "");
	if (member?.trim()) return { type: t.replace(/#.*$/, ""), member: member.trim().replace(/\(\)$/, "") };
	const hash = t.indexOf("#");
	if (hash > 0) return { type: t.slice(0, hash), member: t.slice(hash + 1) };
	const parts = t.split(".");
	const last = parts.at(-1) ?? "";
	// A trailing lowerCamel segment after a capitalised one is a member: OPCPackage.getPart, a.b.C.open.
	if (parts.length >= 2 && /^[a-z_]/.test(last) && /^[A-Z]/.test(parts.at(-2) ?? "")) return { type: parts.slice(0, -1).join("."), member: last };
	return { type: t };
}

export function resolveType(index: ClasspathIndex, type: string): { fqcn?: string; candidates: string[] } {
	const dotted = type.replace(/\$/g, ".");
	if (index.classes.has(dotted)) return { fqcn: dotted, candidates: [] };
	const simple = dotted.slice(dotted.lastIndexOf(".") + 1);
	const hits = index.bySimple.get(simple) ?? [];
	// A partially qualified name narrows the simple-name hits (xssf.model.SharedStringsTable).
	const narrowed = dotted.includes(".") ? hits.filter((fq) => fq.endsWith(`.${dotted}`) || fq === dotted) : hits;
	if (narrowed.length === 1) return { fqcn: narrowed[0], candidates: [] };
	if (narrowed.length > 1) return { candidates: narrowed };
	// Nothing by that name: the nearest simple names, so a misremembered class is one call from the real one.
	const near = [...index.bySimple.keys()]
		.map((n) => ({ n, s: memberSimilarity(n, simple) }))
		.filter((x) => x.s > 0)
		.sort((a, b) => b.s - a.s)
		.slice(0, 8)
		.flatMap((x) => index.bySimple.get(x.n) ?? []);
	return { candidates: near.slice(0, 8) };
}

export function createTypeApiTool(root: string, deps: TypeApiDeps = defaultDeps): AgentTool<{ type: string; member?: string }, string> {
	return {
		name: TYPE_API_TOOL,
		description:
			"Look up a library class's real API by name: its constructors and methods with parameter, return and thrown-exception types, read from the project's dependency jars (javap). " +
			"Use it before writing calls to an unfamiliar API, and whenever a compile error says a method or symbol does not exist — pass `member` (the name you tried) to list the closest real members first. " +
				"When the library's sources are available, each member also carries its documented contract — check it when code compiles but behaves wrongly around a library call. " +
			"Accepts a simple name (OPCPackage), a qualified name, or Class.member.",
		inputSchema: {
			type: "object",
			properties: {
				type: { type: "string", description: "Class name: simple (XSSFReader), qualified (org.apache.poi.xssf.eventusermodel.XSSFReader), or Class.member." },
				member: { type: "string", description: "Optional method/field name you are looking for or tried; the closest real members are listed first." },
			},
			required: ["type"],
		},
		async execute(input) {
			const { type, member } = splitTypeAndMember(String(input?.type ?? ""), typeof input?.member === "string" ? input.member : undefined);
			if (!type) return `${TYPE_API_TOOL}: pass the class name in "type".`;
			const index = await deps.index(root);
			if (!index)
				return `${TYPE_API_TOOL}: no resolved dependency classpath for this workspace (it reads Maven projects via \`mvn dependency:build-classpath\`, offline). For a type already used in code, use get_symbol_context at a usage site.`;
			const { fqcn, candidates } = resolveType(index, type);
			if (!fqcn) {
				if (candidates.length && (index.bySimple.get(type.slice(type.lastIndexOf(".") + 1))?.length ?? 0) > 1)
					return `Several classes are named ${type} — call again with one of these qualified names:\n${candidates.map((c) => `  ${c}`).join("\n")}`;
				const near = candidates.length ? ` Closest class names on the classpath:\n${candidates.map((c) => `  ${c}`).join("\n")}` : "";
				return `No class named ${type} on the project's dependency classpath (project source classes: read the file instead).${near}`;
			}
			const binary = index.binaryNames.get(fqcn) ?? fqcn;
			const lines = await deps.signatures(index.classpath, binary, { focus: member ? [member] : [], limit: Number.POSITIVE_INFINITY });
			if (!lines.length) return `${fqcn}: javap returned no public members (is a JDK on PATH?).`;
			const jarPath = index.classes.get(fqcn) ?? "";
			const jar = jarPath.split(/[\\/]/).pop() ?? "";
			const docs = jarPath && deps.docs ? await deps.docs(jarPath, binary).catch(() => undefined) : undefined;
			const header = `${fqcn}${jar ? ` (${jar})` : ""} — ${lines.length} public member(s)`;
			let lead = "";
			if (member) {
				const exact = lines.filter((l) => memberName(l) === member);
				lead = exact.length
					? `\n${member} exists — ${exact.length} overload(s), listed first.`
					: `\nNo member named ${member}. Closest real members first:`;
			}
			const nested = [...index.classes.keys()].filter((k) => k.startsWith(`${fqcn}.`) && !k.slice(fqcn.length + 1).includes("."));
			// Docs sit on 4-space lines under their signature: the Facts block lifts only 2-space signature lines.
			let fullDocs = 0;
			const shown = lines.slice(0, MAX_LINES).flatMap((l, i) => {
				const doc = docs && docForSignature(docs.members, l);
				const sig = `  ${displaySignature(withParamNames(l, doc))}`;
				if (!doc?.doc) return [sig];
				const { summary, text } = cleanJavadoc(doc.doc);
				const asked = !!member && memberName(l) === member;
				if (asked && text && fullDocs < FULL_DOC_OVERLOADS) {
					fullDocs++;
					return [sig, `    /** ${clip(text, FULL_DOC_CHARS)} */`];
				}
				return (i < SUMMARY_LINES || asked) && summary ? [sig, `    // ${clip(summary, SUMMARY_CHARS)}`] : [sig];
			});
			const classSummary = docs?.classDoc ? cleanJavadoc(docs.classDoc).summary : "";
			const docLine = docs ? `\n${classSummary ? `${clip(classSummary, 200)} ` : ""}(docs: ${docs.source})` : "";
			const more = lines.length > MAX_LINES ? `\n  … ${lines.length - MAX_LINES} more (pass member to rank a name first)` : "";
			const nestedLine = nested.length ? `\nNested types: ${nested.map((n) => n.slice(fqcn.length + 1)).join(", ")}` : "";
			let out = `${header}${docLine}${lead}\n${shown.join("\n")}${more}${nestedLine}`;
			// Over budget, one-line summaries go before any signature does; the asked-for member's full doc stays.
			if (out.length > MAX_CHARS) out = `${header}${docLine}${lead}\n${shown.filter((l) => !l.startsWith("    // ")).join("\n")}${more}${nestedLine}`;
			return out.length > MAX_CHARS ? `${out.slice(0, MAX_CHARS)}\n  … [truncated — pass member to rank a name first]` : out;
		},
	};
}
