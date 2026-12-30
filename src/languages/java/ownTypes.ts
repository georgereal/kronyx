/**
 * A class of the project that is gone from its files, and a library class of the same name taken for it (vscode-free).
 * nemotron adv-focus-r43 T14: an edit took the program's own `Row` out, the harness imported the library's `Row` in its
 * place, and for six turns every message was about what that other class lacks. The class itself was in the edit before.
 */
import type { BuildError, SourcePast } from "../types";
import { blankStringsAndComments } from "../../harness/tools/requirementCheck";

const DECLARED = /^(\s*)(?:@\w+\s+)*(?:(?:public|private|protected|static|final|abstract|sealed)\s+)*(?:class|record|enum|interface)\s+([A-Z]\w*)\b/;
const MAX_SHOWN = 60;

/** The types a source declares, each with its own lines. `nested`: inside another type. */
export function typesIn(text: string): Array<{ name: string; source: string; line: number; nested: boolean }> {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const code = blankStringsAndComments(lines.join("\n")).split("\n");
	const out: Array<{ name: string; source: string; line: number; nested: boolean; to: number }> = [];
	code.forEach((l, i) => {
		const m = DECLARED.exec(l);
		if (!m) return;
		let depth = 0;
		let opened = false;
		for (let n = i; n < code.length; n++) {
			for (const c of code[n]!) { if (c === "{") { depth++; opened = true; } else if (c === "}") depth--; }
			if (!opened || depth > 0) continue;
			out.push({ name: m[2]!, source: lines.slice(i, n + 1).join("\n"), line: i + 1, nested: out.some((o) => o.line <= i && i < o.to), to: n + 1 });
			return;
		}
	});
	return out.map(({ to: _to, ...t }) => t);
}

/** What the code reads of the variables it declares with type `name`: `row.size` of `Row row`. */
function fieldsRead(text: string, name: string): string[] {
	const code = blankStringsAndComments(text);
	const vars = new Set([...code.matchAll(new RegExp(`(?<![\\w.])${name}\\s+(\\w+)\\s*(?=[=;:,)])`, "g"))].map((m) => m[1]!));
	return [...new Set([...vars].flatMap((v) => [...code.matchAll(new RegExp(`(?<![\\w.])${v}\\.(\\w+)\\b(?!\\s*\\()`, "g"))].map((m) => m[1]!)))];
}

/** Calls of its constructor, as written. */
function made(text: string, name: string): string[] {
	const code = blankStringsAndComments(text).split("\n");
	const lines = text.split("\n");
	return code.flatMap((l, i) => { const at = l.search(new RegExp(`\\bnew\\s+${name}\\s*\\(`)); return at < 0 ? [] : [`\`${lines[i]!.slice(at).replace(/[;)]*\s*$/, "")})\` on line ${i + 1}`]; }).slice(0, 2);
}

/** The class a field was looked for on: with its package from Maven, without it from javac itself. */
const askedOf = (e: BuildError): string | undefined => (/^variable \w+$/.test(e.detail.symbol ?? "") ? /^variable \w+ of type ([\w.]*[A-Z]\w*)$/.exec(e.detail.location ?? "")?.[1] : undefined);
const same = (type: string | undefined, fq: string) => !!type && (type === fq || type === fq.split(".").pop());

/** Whether the build shows that an import names another class than the one the code uses: fields the code reads are not there. */
export const foreignImport = (errors: readonly BuildError[], statement: string): boolean => {
	const fq = /^import\s+([\w.]+);?$/.exec(statement.trim())?.[1];
	return !!fq && errors.some((e) => same(askedOf(e), fq));
};

/** What to say of an error about a type that was, or has to be, the project's own. `declared`: a source of the project has it. */
export function ownTypeHint(e: BuildError, text: string | undefined, all: readonly BuildError[], past: SourcePast | undefined, declared: (name: string) => boolean): string | undefined {
	if (!text) return undefined;
	const lines = text.split("\n");
	const file = e.path.split("/").pop()!;
	const src = lines[e.line - 1] ?? "";
	// The import that brings the class in: without one the class is no library's, or was not mistaken for another.
	const asked = askedOf(e) ?? /^([\w.]*[A-Z]\w*) is abstract; cannot be instantiated$/.exec(e.message)?.[1];
	const wrong = asked ? lines.findIndex((l) => same(asked, /^\s*import\s+([\w.]+)\s*;/.exec(l)?.[1] ?? "")) + 1 : 0;
	const foreign = wrong ? /^\s*import\s+([\w.]+)/.exec(lines[wrong - 1]!)![1]! : undefined;
	if (asked && !foreign) return undefined;
	const bare = /^cannot find symbol$/.test(e.message) && !/^package /.test(e.detail.location ?? "") ? /^class ([A-Z]\w*)$/.exec(e.detail.symbol ?? "")?.[1] ?? (/^variable ([A-Z]\w*)$/.exec(e.detail.symbol ?? "")?.[1]) : undefined;
	const name = foreign?.split(".").pop() ?? bare;
	if (!name || (bare && !new RegExp(`(?<![\\w.])${name}\\b`).test(blankStringsAndComments(src))) || declared(name)) return undefined;
	const lost = past?.types.find((t) => t.name === name);
	// Misuse that says nothing of a class of its own.
	if (foreign && !lost && !all.some((x) => x.path === e.path && same(askedOf(x), foreign))) return undefined;
	const refused = past?.refused.map((s) => /([\w.]+);?$/.exec(s)![1]!).find((fq) => fq.split(".").pop() === name);
	if (!foreign && !lost && !refused) return undefined;
	const reads = fieldsRead(text, name);
	const says = reads.length ? `the code reads ${reads.slice(0, 6).map((f) => `\`${f}\``).join(", ")} of its own \`${name}\`` : `the code means its own \`${name}\``;
	const start = foreign ? `Line ${wrong} imports \`${foreign}\`, a library's class of the same name, and ${says}. ` : "";
	const undo = foreign ? `Delete line ${wrong} and ` : "";
	const up = (s: string) => (undo ? undo + s : s.charAt(0).toUpperCase() + s.slice(1));
	if (lost) {
		const outer = lines.findIndex((l) => DECLARED.test(l));
		const inside = lost.path === e.path;
		const where = inside && outer >= 0 && lost.nested ? `below line ${outer + 1} (\`${lines[outer]!.trim()}\`)` : `in ${lost.path}`;
		const rows = lost.source.split("\n");
		return `${start}The project's own \`${name}\` was taken out of ${inside ? file : lost.path} by an earlier edit, and no file declares it now. ${up(`put it back ${where}:`)}\n${rows.slice(0, MAX_SHOWN).join("\n")}${rows.length > MAX_SHOWN ? `\n… (${rows.length - MAX_SHOWN} more lines)` : ""}`;
	}
	const calls = made(text, name);
	return `${start || `No file of the project declares \`${name}\`, and the library's \`${refused}\` is another class: ${says}. `}${up(`declare it in ${file}${reads.length ? `, with the fields ${reads.slice(0, 8).map((f) => `\`${f}\``).join(", ")}` : ""}`)}${calls.length ? `; the code makes one with ${calls.join(" and ")}` : ""}.`;
}
