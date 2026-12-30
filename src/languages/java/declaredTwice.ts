/**
 * A variable declared twice in one method (vscode-free): which of the two lines is new. nemotron adv-focus-r44 T8: the edit
 * before had declared `inputs` again, below the old lines, with the options left out of it. The message called that line
 * "left over from before" and had it taken out, so the old value stayed and the same check failed again five turns later.
 */
import type { BuildError, SourcePast } from "../types";
import { blankStringsAndComments } from "../../harness/tools/requirementCheck";

const norm = (l: string) => l.replace(/\s+/g, " ").trim();
const declares = (name: string) => new RegExp(`^\\s*(?:final\\s+)?(\\w[\\w.<>\\[\\], ?]*?)\\s+${name}\\s*(?:=(?!=)|;)`);
const typeOf = (l: string, name: string): string | undefined => { const t = declares(name).exec(l)?.[1]; return t && !/^(?:return|throw|new|else|import|package)\b/.test(t) ? norm(t).replace(/^final /, "") : undefined; };

/** What to do about the second line, or undefined when the past does not say which is new. The code after it keeps the value
 *  the model wrote last. */
export function declaredTwice(e: BuildError, text: string | undefined, past: SourcePast | undefined): string | undefined {
	const name = /^variable (\w+) is already defined in /.exec(e.message)?.[1];
	const before = name && text ? past?.green?.(e.path) : undefined;
	if (!name || !text || before === undefined) return undefined;
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const code = blankStringsAndComments(lines.join("\n")).split("\n");
	const type = typeOf(code[e.line - 1] ?? "", name);
	// javac names the second one; the first is the nearest above it that stands in a block around it.
	let depth = 0;
	let first = -1;
	for (let i = e.line - 2; i >= 0 && first < 0; i--) {
		if (depth >= 0 && depth <= 0 && typeOf(code[i]!, name)) { first = i; break; }
		for (const c of code[i]!) depth += c === "}" ? 1 : c === "{" ? -1 : 0;
		if (depth < 0) depth = 0;
	}
	if (!type || first < 0) return undefined;
	const old = before.replace(/\r\n/g, "\n").split("\n").map(norm);
	const was = (i: number) => old.includes(norm(lines[i]!));
	const src = lines[e.line - 1]!.trim();
	if (norm(lines[first]!) === norm(src) || was(first) === was(e.line - 1)) return undefined;
	if (was(e.line - 1)) return `\`${name}\` is declared on line ${first + 1}, which is new, and line ${e.line} is the older one. Take line ${e.line} out (\`${src}\`) with any line below it that only sets it the old way; the code after it then uses the new value.`;
	const same = typeOf(code[first]!, name) === type;
	const value = new RegExp(`\\b${name}\\s*=(?!=)[\\s\\S]*;\\s*$`).exec(src)?.[0].trim();
	const older = `Line ${e.line} is the one you just wrote, and line ${first + 1} (\`${lines[first]!.trim()}\`) is from before.`;
	return same && value
		? `${older} To keep the new value, change line ${e.line} to \`${value}\`: it is the same variable, and the code after it then uses what you wrote.`
		: `${older} Keep the new one: take the old line and what sets it out, or give the new one a name of its own and use that name below it.`;
}
