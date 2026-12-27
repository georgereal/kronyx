/**
 * The request's own example as a command (vscode-free). A request that says what done looks like ("running the
 * program on repos.csv, repos_dupes.csv and repos_more.csv together with --sort=size --top=3 prints …") names the
 * inputs and flags of a run the harness can make itself once the build passes. Its output is a fact the model
 * otherwise has to go and get, or never sees: nemotron adv-v10-plan-r5 printed every size as 0 and picked the wrong
 * --top=3 rows with a green build, and nothing showed it the program's output.
 */
import path from "node:path";
import { runProgramCommand } from "../../languages";

/** Data inputs a request names, in order: files of the workspace matched by name (`repos.csv`, `data/x.tsv`). */
function namedInputs(text: string, files: readonly string[]): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(/[\w./-]+\.(?:csv|tsv|xlsx|json|txt)\b/gi)) {
		const name = m[0].replace(/^\.\//, "");
		const hit = files.find((f) => f === name) ?? files.find((f) => path.basename(f) === path.basename(name) && !f.includes("/target/"));
		if (hit && !out.includes(hit)) out.push(hit);
	}
	return out;
}

/** Flags a request names, in order: `--sort=size`, `--top=3`, `--format=csv`. */
function namedFlags(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(/(?:^|[\s(`"'])(--[a-z][\w-]*(?:=[^\s,;`"')]+)?)/gi)) {
		const flag = m[1]!.replace(/[.:]+$/, "");
		if (!out.includes(flag)) out.push(flag);
	}
	return out;
}

/** The command that runs the program on the example a requirement describes, or undefined when the text names
 *  no input file of the workspace or the project has no runnable main. Prefers a "done means" requirement. */
export function exampleCommand(root: string, files: readonly string[], requirements: ReadonlyArray<{ id: string; text: string }>): string | undefined {
	return exampleRun(root, files, requirements)?.command;
}

/** The request's own example: its command, the workspace input files it names, its flags, and the requirement it
 *  comes from. */
export function exampleRun(root: string, files: readonly string[], requirements: ReadonlyArray<{ id: string; text: string }>): { command: string; inputs: string[]; flags: string[]; requirement: string } | undefined {
	const ordered = [...requirements.filter((r) => r.id === "done"), ...requirements.filter((r) => r.id !== "done")];
	for (const r of ordered) {
		if (!/\b(?:run(?:ning)?|invok\w*|execut\w*)\b[^.]{0,40}\b(?:program|it|main|tool|app|cli)\b|\bprogram\b[^.]{0,20}\bon\b/i.test(r.text)) continue;
		const inputs = namedInputs(r.text, files);
		if (!inputs.length) continue;
		const run = runProgramCommand(root, files);
		if (!run) return undefined;
		const quote = (s: string) => (/^[\w./=-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
		const flags = namedFlags(r.text);
		return { command: `${run} ${[...inputs, ...flags].map(quote).join(" ")}`, inputs, flags, requirement: r.id };
	}
	return undefined;
}
