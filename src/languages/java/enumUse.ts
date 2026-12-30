/**
 * An enum constant written without its enum, or as if it were a type (vscode-free).
 *
 * nemotron adv-focus-r31: `case "size" -> SortSize;` where `SortSize` is a constant of `SortSpec` was answered with
 * "declare `SortSize` first", and then `SortSpec.SortSize sortSize = sortSpec.sortSize;` with "needs a type that exists".
 */
import { blankStringsAndComments } from "../../harness/tools/requirementCheck";

export interface EnumConstant { name: string; owner: string; line: number }

/** The constants of every enum this source declares, with the line of each. */
export function enumConstants(text: string): EnumConstant[] {
	const code = blankStringsAndComments(text);
	const out: EnumConstant[] = [];
	for (const m of code.matchAll(/\benum\s+(\w+)[^{;]*\{/g)) {
		let depth = 0;
		let start = true;
		for (let i = m.index! + m[0].length; i < code.length; i++) {
			const ch = code[i]!;
			if (depth === 0 && (ch === ";" || ch === "}")) break;
			if ("({[".includes(ch)) depth++;
			else if (")}]".includes(ch)) depth--;
			else if (depth === 0 && ch === ",") start = true;
			else if (depth === 0 && start) {
				const name = /^[A-Za-z_]\w*/.exec(code.slice(i))?.[0];
				if (!name) continue;
				out.push({ name, owner: m[1]!, line: code.slice(0, i).split("\n").length });
				i += name.length - 1;
				start = false;
			}
		}
	}
	return out;
}

/** The hint for a missing `symbol` on `src` that is a constant of one of this file's enums. `variableType` is the type of
 *  the variable it was asked of (`sortSpec.sortSize`). */
export function enumUseHint(symbol: string, src: string, text: string, at: string, variableType?: string): string | undefined {
	const kind = /^(variable|class) (\w+)$/.exec(symbol);
	if (!kind) return undefined;
	const all = enumConstants(text);
	const name = kind[2]!;
	const same = (a: string, b: string) => a.replace(/_/g, "").toLowerCase() === b.replace(/_/g, "").toLowerCase();
	const hits = all.filter((c) => (variableType ? c.owner === variableType && same(c.name, name) : c.name === name));
	if (hits.length !== 1) return undefined;
	const c = hits[0]!;
	const full = `${c.owner}.${c.name}`;
	const value = (s: string) => variableType || kind[1] === "class"
		// Asked of a variable of the enum: a constant belongs to the enum itself.
		? s.replace(/\b([a-z]\w*)\.([A-Za-z_]\w*)\b(?!\s*\()/g, (w, v: string, n: string) => same(n, c.name) && new RegExp(`\\b${c.owner}\\s+${v}\\b`).test(text) ? full : w)
		: s.replace(new RegExp(`(?<![\\w.])${name}\\b(?!\\s*(?:->|[({]))`, "g"), full);
	// A constant where a type stands: `SortSpec.SortSize x = …`.
	const typed = src.replace(new RegExp(`(?<![\\w.])(?:${c.owner}\\.)?${c.name}(?=\\s+[a-z]\\w*\\s*[=;,)])`, "g"), c.owner);
	const fixed = value(typed);
	if (fixed === src) return undefined;
	const why = kind[1] === "class"
		? `\`${c.name}\` is a constant of the enum \`${c.owner}\` (line ${c.line}), a value and not a type: a variable that holds it is a \`${c.owner}\``
		: `\`${c.name}\` is a constant of the enum \`${c.owner}\` (line ${c.line}), so it is written \`${full}\``;
	return `${why}. ${at.replace(/^l/, "L")} becomes \`${fixed.trim()}\`.`;
}
