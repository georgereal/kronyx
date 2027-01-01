/**
 * What a request states about the code itself, held against the code (vscode-free, pure, in any language): "`Totals.sum`
 * returns a `List<Money>`", "`TaxRule.tax(long net)` becomes `tax(long net, LocalDate date)`", "a new record `Money(…)`".
 * A green test run says nothing about such a sentence: in nemotron tiers-r9-java-billing the old tests passed on a
 * `Totals.sum` that still returned a `long`, and the run ended as completed with four of six points never written.
 *
 * Only a plain contradiction is said. A return type the code does not state, a type nobody declares as the owner, and a name
 * that stands for something else in the request are left alone.
 */
import type { Declares } from "./doubles";
import { offers, type Offered, type Source } from "./callers";

export interface Shape { owner?: string; name: string; /** The type it has to return. */ returns?: string; /** The parameters it has to take. */ takes?: string; /** It is a type of the program's own that has to be there. */ type?: string; /** The name that takes its place: this one has to go. */ gone?: string }

const PLAIN = new Set(["int", "long", "double", "float", "boolean", "char", "byte", "short", "void", "string", "number", "str", "bool", "list", "dict", "tuple", "set", "float32"]);
const TYPE = /^(?!(?:null|true|false|None|True|False|undefined|NaN)$)[A-Za-z_$][\w$.]*(?:\s*(?:<.*>|\[.*\]))?\s*(?:\(.*\)|\{.*\})?$/;
const typeLike = (t: string): boolean => TYPE.test(t) && (/^[A-Z]/.test(t.split(".").pop()!) || PLAIN.has(t.replace(/\W.*$/, "")));
/** The name that counts: `List<Money>` is about `Money`, `Money(long cents)` too. */
const core = (t: string): string => (t.replace(/\(.*$|\{.*$/, "").match(/[A-Za-z_$][\w$]*/g) ?? []).at(-1) ?? t;
const count = (params: string): number => { let d = 0, n = params.trim() ? 1 : 0; for (const c of params) { if ("<([{".includes(c)) d++; else if (">)]}".includes(c)) d--; else if (c === "," && !d) n++; } return n; };

export function statedShapes(text: string): Shape[] {
	const out: Shape[] = [];
	for (const s of text.match(/(?:`[^`]*`|[^.!?\n]|[.!?](?!\s|$))+/g) ?? []) {
		for (const m of s.matchAll(/`(?:([\w$]+)\.)?([\w$]+)(?:\([^`]*\))?` (?:(?:now|then|has to|must|should|shall|will) )?returns? (?:(?:a|an|the|one|new|its?|record|class|type) )*`([^`]+)`/g)) {
			if (!typeLike(m[3]!.trim())) continue;
			out.push({ ...(m[1] ? { owner: m[1] } : {}), name: m[2]!, returns: m[3]!.trim() });
		}
		for (const m of s.matchAll(/`(?:([\w$]+)\.)?([\w$]+)\(([^`]*)\)` (?:becomes|turns into|changes to|is now|gets replaced by|is replaced by) `(?:([\w$]+)\.)?([\w$]+)\(([^`]*)\)`/g)) {
			const owner = m[4] ?? m[1];
			if (count(m[3]!) !== count(m[6]!)) out.push({ ...(owner ? { owner } : {}), name: m[5]!, takes: m[6]!.trim() });
		}
		for (const m of s.matchAll(/\b[Rr]enam(?:e|es|ed|ing)\s+(?:(?:the|a|method|function|class|type|field|record)\s+)*`(?:([\w$]+)\.)?([\w$]+)(?:\([^`]*\))?` (?:to|into|as) `(?:([\w$]+)\.)?([\w$]+)(?:\([^`]*\))?`/g)) if (m[2] !== m[4]) out.push({ ...(m[1] ? { owner: m[1] } : {}), name: m[2]!, gone: m[4]! });
		for (const m of s.matchAll(/\b(?:a|an|one|the) new (?:\w+ )?(record|class|interface|enum|exception|error)(?: called| named)? `([A-Z][\w$]*)[^`]*`/g)) out.push({ name: m[2]!, type: m[1]! });
	}
	return out.filter((x, i) => out.findIndex((y) => JSON.stringify(y) === JSON.stringify(x)) === i);
}

/** One name for a statement, to know it again. */
export const shapeKey = (x: Shape): string => `${x.owner ? `${x.owner}.` : ""}${x.name}${x.returns ? ` returns ${x.returns}` : x.takes !== undefined ? `(${x.takes})` : x.gone ? ` gone for ${x.gone}` : ` ${x.type}`}`;

/** What the code says otherwise, each as one sentence with its place. Type names nobody has come first: the rest needs them. */
export function notAsStated(shapes: readonly Shape[], project: readonly Source[], how: Declares): Array<{ shape: Shape; said: string }> {
	if (!shapes.length || !project.length) return [];
	const all = project.flatMap((f) => offers(f.text, how).map((o) => ({ ...o, path: f.path })));
	const types = new Set([...all.filter((o) => o.kind === "type").map((o) => o.name), ...project.flatMap((f) => [...f.text.matchAll(/\b(?:type|struct|const|class|record|interface|enum)\s+([A-Z][\w$]*)/g)].map((m) => m[1]!))]);
	const at = (o: Offered & { path: string }) => `${o.path.split("/").pop()} line ${o.line}`;
	const out: Array<{ shape: Shape; said: string }> = [];
	for (const x of shapes) {
		if (x.type) { if (!types.has(x.name)) out.push({ shape: x, said: `no file declares \`${x.name}\` yet` }); continue; }
		if (x.gone) {
			const still = all.find((o) => o.name === x.name && (x.owner ? o.owner === x.owner : true));
			if (still) out.push({ shape: x, said: `${still.owner ? `\`${still.owner}\`` : still.path.split("/").pop()} still has \`${x.name}\` (${at(still)}), and the request renames it to \`${x.gone}\`` });
			continue;
		}
		const label = `${x.owner ? `${x.owner}.` : ""}${x.name}`;
		const same = all.filter((o) => o.kind === "function" && o.name === x.name && (x.owner ? o.owner === x.owner : true));
		if (!same.length) {
			if (x.owner && types.has(x.owner)) out.push({ shape: x, said: `\`${x.owner}\` has no \`${x.name}\`` });
			continue;
		}
		// Without its owner a name may be any of several.
		if (!x.owner && same.length > 1) continue;
		const o = same[0]!;
		if (x.returns && o.returns && !new RegExp(`(?<![\\w$])${core(x.returns).replace(/[$]/g, "\\$&")}(?![\\w$])`).test(o.returns)) out.push({ shape: x, said: `\`${label}\` returns \`${o.returns}\` (${at(o)}), and the request says \`${x.returns}\`` });
		if (x.takes !== undefined) {
			const n = count(x.takes);
			if (o.takes.length && !o.takes.some((a) => n >= a.min && n <= a.max)) out.push({ shape: x, said: `\`${label}\` takes \`(${o.params[0]})\` (${at(o)}), and the request says \`(${x.takes})\`` });
		}
	}
	return out.sort((a, b) => Number(!!b.shape.type) - Number(!!a.shape.type));
}

/** Whether a file holds something the request states, in the form it states: taking an edit of it back would undo that. */
export function hasStated(shapes: readonly Shape[], file: Source, how: Declares): boolean {
	const here = offers(file.text, how);
	return shapes.some((x) => !x.gone && here.some((o) => o.name === x.name && (o.kind === "type") === !!x.type && (x.owner ? o.owner === x.owner : true)) && !notAsStated([x], [file], how).length);
}
