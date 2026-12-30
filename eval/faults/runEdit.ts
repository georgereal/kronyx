/** One tool call as the loop runs it: raw arguments parsed, the call put under the right tool, its file found, paths made relative. */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { parserOf } from "../../src/languages";
import { parseArguments } from "../../src/harness/adapters/openai/chat/args";
import { normalizeCallInputPaths } from "../../src/harness/core/canonical";
import { inToolForm } from "../../src/tools/callForm";
import { createFileTools, noteShownLines } from "../../src/tools/fileTools";
import { guessPath } from "../../src/tools/missingPath";

type Tool = { name: string; execute(input: unknown, ctx: unknown): Promise<unknown> };

export async function runEditCall(root: string, name: string, sent: unknown): Promise<string> {
	const read = (f: string) => { try { return readFileSync(path.join(root, f), "utf8"); } catch { return undefined; } };
	const tools = new Map(createFileTools({ root, syntax: parserOf }).map((t) => [t.name, t as unknown as Tool]));
	noteShownLines(root, "src/Rows.java", 1, read("src/Rows.java")!.split("\n").length);
	let input = typeof sent === "string" ? parseArguments(sent) : sent;
	if (typeof input === "string") return `arguments are not JSON: ${input.slice(0, 80)}`;
	const form = inToolForm(name, input, { root, files: ["src/Rows.java", "src/Main.java"], read });
	const notes = form?.notes.length ? `${form.notes.join(" ")} ` : "";
	if (form) { name = form.name; input = form.input; }
	const guess = guessPath(name, input, ["src/Rows.java", "src/Main.java"], read);
	if (guess?.path) input = { ...(input as object), path: guess.path };
	try { return notes + String(await tools.get(name)!.execute(normalizeCallInputPaths(input, root), {})); }
	catch (e) { return `${notes}${guess && !guess.path ? `${guess.note} ` : ""}${(e as Error).message}`; }
}
