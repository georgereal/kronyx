/**
 * The helper of a test file that writes one of a test's input files (vscode-free). A record of the program shows what the
 * file held; the helper's lines are what to correct when that is not what the test gave it.
 *
 * nemotron adv-focus-r41 T27-T38: `writeCsv(csv, "githuburl", "reponame", "filesize", "https://…", "alpha", "512KB")` wrote
 * `githuburl` and `reponame,filesize,https://…`. The files were shown for twelve turns, the loop that starts at 1 was not.
 */
import type { InputWriter } from "../types";
import { blockEnd } from "./javaSource";
import { argsAt } from "./testExits";

const WRITES = /\bFiles\s*\.\s*(?:write|writeString|newBufferedWriter)\s*\(|\bnew\s+(?:FileWriter|PrintWriter|PrintStream|BufferedWriter|FileOutputStream)\s*\(|\.\s*(?:write|println|append)\s*\(/;
const LITERAL = /^"((?:\\.|[^"\\\n])*)"$/;

export function inputWriter(source: string, test: string, file: string): InputWriter | undefined {
	const body = (name: string) => {
		const heads = [...source.matchAll(new RegExp(`^[^\\n;={}]*[\\w>\\]]\\s+${name}\\s*\\([^)]*\\)[^;{}]*\\{`, "gm"))];
		if (heads.length !== 1) return undefined;
		const open = heads[0]!.index + heads[0]![0].length;
		const end = blockEnd(source, open);
		return { head: heads[0]!.index, open, end, text: source.slice(open, end) };
	};
	const at = body(test);
	const base = file.split(/[\\/]/).pop()!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	if (!at) return undefined;
	const line = (i: number) => source.slice(0, i).split("\n").length;
	const holders = [...at.text.matchAll(new RegExp(`(?<![\\w.])(\\w+)\\s*=(?!=)[^;]*"(?:[^"\\n]*/)?${base}"[^;]*;`, "g"))].map((m) => m[1]!);
	if (new Set(holders).size !== 1) return undefined;
	// Every call of a method of this file that is given the path, and writes.
	const calls = [...at.text.matchAll(/(?<![\w.])([a-z]\w*)\s*\(/g)].flatMap((m) => {
		if (/^(?:if|for|while|switch|catch|try|return|new|synchronized)$/.test(m[1]!)) return [];
		const { args, end } = argsAt(at.text, m.index + m[0].length);
		const own = args.some((a) => a === holders[0]) ? body(m[1]!) : undefined;
		return own && WRITES.test(own.text) ? [{ name: m[1]!, own, args, line: line(at.open + m.index), text: at.text.slice(m.index, end).replace(/\s+/g, " ") }] : [];
	});
	if (calls.length !== 1) return undefined;
	const c = calls[0]!;
	const rest = c.args.filter((a) => a !== holders[0]);
	const given = rest.map((a) => LITERAL.exec(a)?.[1]);
	return { method: c.name, from: line(c.own.head), to: line(c.own.end - 1), line: c.line, call: c.text, ...(rest.length > 2 && given.every((g) => g !== undefined && !g.includes("\\")) ? { given: given as string[] } : {}) };
}
