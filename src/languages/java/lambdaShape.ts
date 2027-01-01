/**
 * A lambda whose parameters do not fit its interface (vscode-free, pure). javac says only "incompatible parameter types in
 * lambda expression": not which interface, nor what its method takes. It comes up whenever such a method gets another
 * parameter (nemotron tiers-r9-java-billing-1 and 3: `TaxRule half = net -> net / 2;` after `tax` took a date as well).
 */
import { offers, type Offered } from "../engine/callers";

const nameOf = (param: string) => /(\w+)\s*$/.exec(param)?.[1];
/** Split at the commas between parameters, not those inside `<…>`. */
const split = (params: string) => params.split(/,(?![^<]*>)/).map((p) => p.trim()).filter(Boolean);

/** The one abstract method of an interface the project declares. */
function soleMethod(text: string, type: string): Offered | undefined {
	const lines = text.split(/\r?\n/);
	const all = offers(text, { overloads: true });
	if (!all.some((o) => o.kind === "type" && o.name === type && /\binterface\b/.test(lines[o.line - 1] ?? ""))) return undefined;
	const open = all.filter((o) => o.kind === "function" && o.owner === type && !/\b(?:default|static|private)\b/.test(lines[o.line - 1] ?? ""));
	return open.length === 1 && open[0]!.params.length === 1 ? open[0] : undefined;
}

export function lambdaShapeHint(message: string, line: number, src: string, files: ReadonlyArray<{ path: string; text: string }>): string | undefined {
	if (!/^incompatible types: incompatible parameter types in lambda expression$/.test(message)) return undefined;
	const lambda = /(\(([^()]*)\)|\b(\w+))\s*->/.exec(src);
	const type = /\b([A-Z]\w*)(?:<[^=]*>)?\s+\w+\s*=\s*(?:\(|\w+\s*->)/.exec(src)?.[1];
	if (!lambda || !type) return undefined;
	const at = files.map((f) => ({ f, m: soleMethod(f.text, type) })).filter((x) => x.m);
	if (at.length !== 1) return undefined;
	const { f, m } = at[0]!;
	const wanted = split(m!.params[0]!);
	const has = split(lambda[2] ?? lambda[3] ?? "");
	if (wanted.length === has.length) return undefined;
	// The names the lambda has stay, since its body uses them.
	const names = wanted.map((p, i) => (i < has.length ? nameOf(has[i]!) : nameOf(p)));
	const where = `\`${type}.${m!.name}(${m!.params[0]})\` (${f.path.split("/").pop()} line ${m!.line}) takes ${wanted.length} parameter${wanted.length === 1 ? "" : "s"}, and the lambda on line ${line} has ${has.length}.`;
	if (has.length > wanted.length || names.some((n) => !n) || new Set(names).size < names.length) return `${where} Give the lambda the same number of parameters, in that order.`;
	const list = names.length === 1 ? names[0]! : `(${names.join(", ")})`;
	return `${where} Change line ${line} to \`${src.trim().replace(lambda[1]!, () => list)}\`, and use the new parameter in its body where the request asks for it.`;
}
