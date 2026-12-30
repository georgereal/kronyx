/** What a language's findings say to the model, and which requirement they are about (vscode-free). The same words for
 *  every language. */
import type { CodeFinding } from "./types";

const lineList = (lines: readonly number[]): string => `line${lines.length === 1 ? "" : "s"} ${lines.slice(0, 5).join(", ")}${lines.length > 5 ? ", …" : ""}`;

/** The finding in plain words, with its lines. */
export function renderFinding(f: CodeFinding): string {
	if (f.kind === "no-method") return `Line ${f.line}: \`${f.type}\` has no method \`${f.name}\`.${f.members?.length ? ` It has: ${f.members.map((m) => `\`${m}\``).join(", ")}.` : ""}`;
	if (f.kind === "no-impl") {
		const owed = f.members ?? [];
		if (owed.length > 6) return `\`${f.name}\` lacks more than six methods its type declares (\`${owed[0]}\`, \`${owed[1]}\`, …). A type that large is not meant to be written by hand: use an object the library makes, or a small class of your own that does not implement it.`;
		const list = owed.map((m) => `\`${m}\``).join(", ");
		const code = owed.map((m) => `@Override ${m} { … }`).join(" ");
		const order = owed.some((m) => /\bComparator<[^(]*\(/.test(m)) ? " A comparator that keeps the order things are in is `(left, right) -> 0`." : "";
		if (f.type === "constant") return `\`${f.name}\` is the constant without a body: each constant has to write ${list} itself, as the ones with \`{ … }\` after their name do. Keep the comma and give it one: \`${f.name} { ${code} },\`, with its own code for \`…\`.${order}`;
		return `\`${f.name}\` does not have ${list}, which it has to: add ${owed.length === 1 ? "it" : "them"} inside its braces, as \`${code}\` with the code for \`…\`.${order}`;
	}
	if (f.kind === "no-override") {
		const has = (f.members ?? []).map((m) => `\`${m}\``).join(", ");
		if (!f.type) return `\`${f.name}\` is marked \`@Override\`, and its class extends and implements nothing that has it: delete the \`@Override\`, or name the type it is meant to implement.`;
		return `\`${f.name}\` is marked \`@Override\`, and ${f.type} has no such method.${has ? ` The closest it has: ${has}. If one of those is meant, use its exact name and parameter types; if not, delete the \`@Override\`.` : " It has none to override: delete the `@Override`."}`;
	}
	const base = f.path.split("/").pop();
	if (f.kind === "result-unread") return `In ${base}, \`${f.name}\` gets what \`${f.type}\` returns at ${lineList(f.lines ?? [])}, and nothing reads it afterwards: what \`${f.type}\` returned is lost there.`;
	if (f.kind === "result-dropped") {
		const [own, made] = (f.type ?? "").split(":");
		return `In ${base}, \`${f.name}\` returns the list it fills, and its call${(f.lines ?? []).length === 1 ? "" : "s"} at ${lineList(f.lines ?? [])} keep${(f.lines ?? []).length === 1 ? "s" : ""} nothing of it: those rows are lost.${own ? ` The list is its own, made on line ${made} under the name of the field \`${own}\`, so the field stays as it was. Put the rows into the field, or use what the call returns.` : " Use what the call returns."}`;
	}
	if (f.kind === "hides-field") {
		const [filled, field, method, how] = (f.type ?? "").split(":");
		const lost = filled === "field";
		const two = `the field on line ${field}, ${lost ? `filled at ${lineList(f.lines ?? [])} and read by nothing` : "which is read and which nothing fills"}, and a variable \`${method}\` makes on line ${f.line}, ${lost ? "which is the one it reads" : `filled at ${lineList(f.lines ?? [])} and read by nothing`}`;
		return `In ${base}, \`${f.name}\` is two variables with one name: ${two}. What goes into the one never comes out of the other. ${how === "apart" ? "Have both places use one of them." : how === "begun" ? `Delete line ${f.line}: the field is made on line ${field} already.` : `Leave the type out on line ${f.line}, so it reads \`${f.name} = …;\` and sets the field, or delete that line if the field already starts out right.`}`;
	}
	if (f.kind === "assigned-unread") return `In ${base}, \`${f.name}\` is set at ${lineList(f.lines ?? [])} and nothing reads it: that value has no effect.${f.members?.length ? ` \`${f.members[0]!.replace(/ at line/, "\` at line")} is there to take it, and nothing in the file calls it.` : ""}`;
	if (f.kind === "param-lost") return `In ${base}, \`${f.type}\` changes its parameter \`${f.name}\` at ${lineList(f.lines ?? [])}, and nothing reads it there: a method gets a copy of the value, so the caller's variable keeps its old value. Return the new value and use it in the caller, or keep it in a field or an object both share.`;
	if (f.kind === "one-match") return `In ${base}, the loop at ${lineList(f.lines ?? [])} goes through the matches of \`${f.name}\` (line ${f.line}) over a text of many lines, and that pattern ends in \`$\`, which matches only at the end of the whole text: the loop finds the last line at most, and every row before it is lost. Compile it as \`${f.type}\`.`;
	if (f.kind === "no-else") return `In ${base}, the branches at lines ${(f.lines ?? []).join("-")} compare \`${f.name}\` with ${(f.members ?? []).map((m) => `"${m}"`).join(" and ")}, and there is no last \`else\`: any other value goes through without a word.`;
	return f.kind === "filled-unread"
		? `In ${base}, \`${f.name}\` (line ${f.line}) is filled at ${lineList(f.lines ?? [])} and never read: nothing it holds is used.`
		: `In ${base}, \`${f.name}\` (line ${f.line}) is updated at ${lineList(f.lines ?? [])} and never read: its value never reaches the output.`;
}

/** Words in a variable's name that say nothing about which requirement it serves. */
const COMMON = new Set(["count", "counter", "total", "list", "rows", "size", "name", "names", "value", "values", "number", "index", "line", "lines", "file", "files", "text", "result", "results", "path", "paths", "args", "data", "item", "items", "input", "output", "temp", "current"]);

/** The unread-variable findings whose name shares a word with a requirement (`duplicateCount`, "the number of dropped
 *  duplicates is reported"): the likely reason its check fails. */
export function findingsForRequirement(findings: readonly CodeFinding[], requirement: string): CodeFinding[] {
	const text = requirement.toLowerCase();
	// An option's own name counts however short it is: `topN` for `--top=N`.
	const options = new Set([...text.matchAll(/--([a-z][\w-]*)/g)].flatMap((m) => m[1]!.split("-")));
	return findings.filter((f) => f.kind !== "no-method" && f.kind !== "one-match" && f.kind !== "no-else" && f.kind !== "no-impl" && f.kind !== "no-override" && f.kind !== "result-dropped" && f.name.split(/(?=[A-Z])|_/).map((w) => w.toLowerCase()).some((w) => options.has(w) || w.length >= 4 && !COMMON.has(w) && new RegExp(`\\b${w.replace(/(?:es|s|d|ed)$/, "")}`).test(text)));
}
