/**
 * Library javadoc as facts (vscode-free). javap gives a member's signature; the library's own doc
 * comment gives its contract — and a signature alone cannot show a semantic misuse.
 *
 * Measured (qwen 2m-r2, step-replay rebuild): `CellReference.convertColStringToIndex(cellRef)` was
 * fed a full reference ("A1") by a SAX handler. The signature `static int (String)` is satisfied, so
 * the code compiled; every row was silently skipped and 7 output tests failed for ~900k tokens. The
 * method's javadoc — "takes in a column reference portion of a CellRef … 'A' -> 0" — states the
 * contract it broke, and Maven had already put `poi-5.2.5-sources.jar` beside the binary jar.
 *
 * Source: the `-sources.jar` next to the dependency jar (local only — never a network fetch). The
 * parser is a light Java scanner: doc comments attach to the next member declaration at the body
 * depth of the requested (possibly nested) type; overloads match javap lines by name + erased
 * parameter simple types.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { memberName } from "./classpathFacts";

const run = promisify(execFile);
const UNZIP_TIMEOUT_MS = 20_000;

export interface MemberDoc {
	name: string;
	/** Erased simple parameter types (String, int, List, byte[]); undefined for fields. */
	params?: string[];
	/** Source parameter names — javap drops them, and a name like `cellReference` is itself a contract. */
	paramNames?: string[];
	/** Raw doc comment; empty for an undocumented member (recorded so overload matching stays exact). */
	doc: string;
}

export interface TypeDocs {
	classDoc?: string;
	members: MemberDoc[];
	/** Basename of the sources jar the docs came from. */
	source: string;
}

/** `List<Map<String, X>>` → `List`; `java.lang.String...` → `String[]`; `final @Nullable Foo` → `Foo`. */
export function simpleType(type: string): string {
	let t = type.replace(/@[\w.]+(?:\s*\([^)]*\))?/g, " ").replace(/\bfinal\b/g, " ").trim();
	// Drop generic arguments, however deeply nested.
	let prev = "";
	while (prev !== t) {
		prev = t;
		t = t.replace(/<[^<>]*>/g, "");
	}
	t = t.replace(/\.\.\.$/, "[]").replace(/\s+/g, "");
	const dims = (t.match(/\[\]/g) ?? []).length;
	const base = t.replace(/\[\]/g, "");
	return base.slice(base.lastIndexOf(".") + 1) + "[]".repeat(dims);
}

/** Split a parameter list on top-level commas (generic arguments carry commas too). */
function splitParams(list: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let cur = "";
	for (const ch of list) {
		if (ch === "<") depth++;
		else if (ch === ">") depth--;
		if (ch === "," && depth === 0) {
			out.push(cur);
			cur = "";
		} else cur += ch;
	}
	if (cur.trim()) out.push(cur);
	return out.map((p) => p.trim()).filter(Boolean);
}

/** javap line → erased simple parameter types; undefined for a field. */
export function javapParamTypes(line: string): string[] | undefined {
	const open = line.indexOf("(");
	if (open < 0) return undefined;
	const close = line.lastIndexOf(")");
	return splitParams(line.slice(open + 1, close)).map(simpleType);
}

/** Source declaration parameters (`final Map<K, V> map, String... names`) → erased simple types + names. */
function sourceParams(list: string): { types: string[]; names: string[] } {
	const types: string[] = [];
	const names: string[] = [];
	for (const p of splitParams(list)) {
		const cleaned = p.replace(/@[\w.]+(?:\s*\([^)]*\))?/g, " ").replace(/\bfinal\b/g, " ").trim();
		// The type is everything but the trailing parameter name (varargs dots stay with the type).
		const m = /^(.*?)\s*\b([A-Za-z_$][\w$]*)\s*((?:\[\])*)$/.exec(cleaned);
		types.push(simpleType(m ? `${m[1]}${m[3] ?? ""}` : cleaned));
		names.push(m?.[2] ?? "");
	}
	return { types, names };
}

const TYPE_DECL = /\b(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/;

/** Pure: doc comments of the members declared directly in `typePath` (["Outer", "Inner"]) of a Java source. */
export function parseJavadocs(source: string, typePath: readonly string[]): { classDoc?: string; members: MemberDoc[] } {
	const members: MemberDoc[] = [];
	let classDoc: string | undefined;
	const stack: { name: string; depth: number }[] = [];
	let depth = 0;
	let decl = "";
	let pendingDoc: string | undefined;
	const atTarget = () => stack.length === typePath.length && stack.every((s, i) => s.name === typePath[i]) && depth === stack[stack.length - 1]!.depth + 1;

	const record = (text: string, doc: string | undefined) => {
		if (!atTarget()) return;
		const plain = text.replace(/@[\w.]+(?:\s*\([^)]*\))?/g, " ").replace(/\s+/g, " ").trim();
		const paren = plain.indexOf("(");
		if (paren >= 0) {
			const before = plain.slice(0, paren).trim();
			if (/[=]/.test(before)) return;
			const name = before.split(/\s+/).pop() ?? "";
			const close = plain.indexOf(")", paren);
			if (!/^[A-Za-z_$][\w$]*$/.test(name) || close < 0) return;
			// A call statement or control keyword at body depth cannot occur, but a stray `if (` must not register.
			if (/^(?:if|for|while|switch|catch|synchronized|return|new|throw)$/.test(name)) return;
			const { types, names } = sourceParams(plain.slice(paren + 1, close));
			members.push({ name, params: types, paramNames: names, doc: doc ?? "" });
		} else {
			const head = plain.split("=")[0]!.trim();
			const name = head.split(/\s+/).pop() ?? "";
			if (/^[A-Za-z_$][\w$]*$/.test(name) && head.split(/\s+/).length >= 2) members.push({ name, doc: doc ?? "" });
		}
	};

	for (let i = 0; i < source.length; i++) {
		const ch = source[i]!;
		const next = source[i + 1];
		if (ch === "/" && next === "/") {
			const end = source.indexOf("\n", i);
			i = end < 0 ? source.length : end;
			continue;
		}
		if (ch === "/" && next === "*") {
			const end = source.indexOf("*/", i + 2);
			const stop = end < 0 ? source.length : end + 1;
			if (source[i + 2] === "*" && source[i + 3] !== "/") pendingDoc = source.slice(i + 3, end < 0 ? source.length : end);
			i = stop;
			continue;
		}
		if (ch === '"') {
			if (source.startsWith('"""', i)) {
				const end = source.indexOf('"""', i + 3);
				i = end < 0 ? source.length : end + 2;
			} else {
				let j = i + 1;
				while (j < source.length && source[j] !== '"' && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1;
				i = j;
			}
			decl += '""';
			continue;
		}
		if (ch === "'") {
			let j = i + 1;
			while (j < source.length && source[j] !== "'" && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1;
			i = j;
			decl += "''";
			continue;
		}
		if (ch === "{") {
			const type = TYPE_DECL.exec(decl.replace(/@[\w.]+(?:\s*\([^)]*\))?/g, " "));
			if (type) {
				const parentMatches = stack.length < typePath.length && stack.every((s, k) => s.name === typePath[k]) && (stack.length === 0 || depth === stack[stack.length - 1]!.depth + 1);
				if (parentMatches && type[1] === typePath[stack.length] && stack.length === typePath.length - 1 && pendingDoc) classDoc = pendingDoc;
				stack.push({ name: type[1]!, depth });
			} else record(decl, pendingDoc);
			depth++;
			decl = "";
			pendingDoc = undefined;
			continue;
		}
		if (ch === "}") {
			depth--;
			if (stack.length && stack[stack.length - 1]!.depth === depth) stack.pop();
			decl = "";
			pendingDoc = undefined;
			continue;
		}
		if (ch === ";") {
			record(decl, pendingDoc);
			decl = "";
			pendingDoc = undefined;
			continue;
		}
		decl += ch;
	}
	return { ...(classDoc ? { classDoc } : {}), members };
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " " };

/** Raw doc comment body → plain text: description plus @return/@throws, no HTML, no inline-tag braces. */
export function cleanJavadoc(raw: string): { summary: string; text: string } {
	const body = raw
		.split("\n")
		.map((l) => l.replace(/^\s*\*?\s?/, ""))
		.join("\n")
		.replace(/\{@(?:code|literal)\s+([^}]*)\}/g, "$1")
		.replace(/\{@(?:link|linkplain)\s+([^}\s(]+(?:\([^)}]*\))?)(?:\s+([^}]*))?\}/g, (_m, target: string, label?: string) => label?.trim() || target.replace(/^#/, "").replace(/#/, "."))
		.replace(/\{@inheritDoc\}/g, "")
		.replace(/\{@\w+\s*([^}]*)\}/g, "$1")
		.replace(/<\/?(?:code|b|i|em|strong|tt|var|a)\b[^>]*>/gi, "")
		.replace(/<\/?(?:p|br|ul|ol|li|pre|table|tr|td|th|blockquote|dl|dt|dd|h\d)\b[^>]*>/gi, " ")
		.replace(/<[^>]+>/g, "")
		.replace(/&(#\d+|\w+);/g, (m, e: string) => (e.startsWith("#") ? String.fromCharCode(Number(e.slice(1))) : ENTITIES[e] ?? m));
	const tagAt = body.search(/(?:^|\n)\s*@\w+/);
	const description = (tagAt < 0 ? body : body.slice(0, tagAt)).replace(/\s+/g, " ").trim();
	const tags = tagAt < 0 ? "" : body.slice(tagAt);
	const kept = [...tags.matchAll(/@(return|throws|exception)\s+([\s\S]*?)(?=\n\s*@\w+|$)/g)].map((m) => `@${m[1]} ${m[2]!.replace(/\s+/g, " ").trim()}`);
	const firstSentence = /^(.*?[.!?])(?:\s|$)/.exec(description)?.[1] ?? description;
	return { summary: firstSentence, text: [description, ...kept].filter(Boolean).join(" ") };
}

/** The whole comment as text, what tells most first: what it says, its parameters, what it gives, what it throws. */
export function wholeJavadoc(raw: string): string {
	const params = [...raw.replace(/^\s*\*/gm, "").matchAll(/@param\s+([\w$]+)\s+([^]*?)(?=\n\s*@\w+|$)/g)].map((m) => `${m[1]}: ${cleanJavadoc(m[2]!).text}`).filter((p) => !/:\s*$/.test(p));
	const { text } = cleanJavadoc(raw);
	const [says, ...tags] = text.split(/\s*(?=@(?:return|throws|exception)\b)/);
	const end = (t: string) => (/[.!?;:]$/.test(t.trim()) ? t.trim() : `${t.trim()}.`);
	return [says, params.length ? `Parameters: ${params.join("; ")}` : "", ...tags.sort((a, b) => Number(b.startsWith("@return")) - Number(a.startsWith("@return")))].filter((t): t is string => !!t?.trim()).map(end).join(" ");
}

/** The source member a javap line declares: same name, same erased parameter types (or the only overload of that arity). */
export function docForSignature(docs: readonly MemberDoc[], javapLine: string): MemberDoc | undefined {
	const name = memberName(javapLine);
	const params = javapParamTypes(javapLine);
	const same = docs.filter((d) => d.name === name && (d.params === undefined) === (params === undefined));
	if (!params) return same[0];
	const exact = same.find((d) => d.params!.length === params.length && d.params!.every((p, i) => p === params[i]));
	if (exact) return exact;
	const byCount = same.filter((d) => d.params!.length === params.length);
	return byCount.length === 1 ? byCount[0] : undefined;
}

/** javap line with the source's parameter names put back: `cell(String cellReference, String formattedValue, …)`. */
export function withParamNames(javapLine: string, member: MemberDoc | undefined): string {
	const names = member?.paramNames;
	const open = javapLine.indexOf("(");
	const close = javapLine.lastIndexOf(")");
	if (!names?.length || open < 0 || close < open || names.some((n) => !n)) return javapLine;
	const types = splitParams(javapLine.slice(open + 1, close));
	if (types.length !== names.length) return javapLine;
	return `${javapLine.slice(0, open + 1)}${types.map((t, i) => `${t} ${names[i]}`).join(", ")}${javapLine.slice(close)}`;
}

/** The `-sources.jar` beside a dependency jar, when Maven (or the IDE) has fetched it. */
export function sourcesJarFor(jarPath: string): string | undefined {
	const candidate = jarPath.replace(/\.jar$/, "-sources.jar");
	return candidate !== jarPath && existsSync(candidate) ? candidate : undefined;
}

const docsCache = new Map<string, Promise<TypeDocs | undefined>>();

/** Docs for a class (binary name, nested as Outer$Inner) from the sources jar beside its binary jar. Local only. */
export function sourceDocs(jarPath: string, binaryName: string): Promise<TypeDocs | undefined> {
	const key = `${jarPath}\0${binaryName}`;
	let hit = docsCache.get(key);
	if (!hit) {
		hit = (async () => {
			const sources = sourcesJarFor(jarPath);
			if (!sources) return undefined;
			const pkgEnd = binaryName.lastIndexOf(".");
			const pkg = pkgEnd < 0 ? "" : binaryName.slice(0, pkgEnd);
			const typePath = binaryName.slice(pkgEnd + 1).split("$");
			const entry = `${pkg ? `${pkg.replace(/\./g, "/")}/` : ""}${typePath[0]}.java`;
			try {
				const { stdout } = await run("unzip", ["-p", sources, entry], { encoding: "utf8", timeout: UNZIP_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
				if (!stdout) return undefined;
				const parsed = parseJavadocs(stdout, typePath);
				return { ...parsed, source: sources.split(/[\\/]/).pop() ?? sources };
			} catch {
				return undefined;
			}
		})();
		docsCache.set(key, hit);
	}
	return hit;
}
