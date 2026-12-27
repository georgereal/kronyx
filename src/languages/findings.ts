/** What a language's findings say to the model, and which requirement they are about (vscode-free). The same words for
 *  every language. */
import type { CodeFinding } from "./types";

const lineList = (lines: readonly number[]): string => `line${lines.length === 1 ? "" : "s"} ${lines.slice(0, 5).join(", ")}${lines.length > 5 ? ", …" : ""}`;

/** The finding in plain words, with its lines. */
export function renderFinding(f: CodeFinding): string {
	if (f.kind === "no-method") return `Line ${f.line}: \`${f.type}\` has no method \`${f.name}\`.${f.members?.length ? ` It has: ${f.members.map((m) => `\`${m}\``).join(", ")}.` : ""}`;
	const base = f.path.split("/").pop();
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
	return findings.filter((f) => f.kind !== "no-method" && f.name.split(/(?=[A-Z])|_/).map((w) => w.toLowerCase()).some((w) => w.length >= 4 && !COMMON.has(w) && new RegExp(`\\b${w.replace(/(?:es|s|d|ed)$/, "")}`).test(text)));
}
