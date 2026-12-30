/**
 * What the assertion at a line of a test asks for, read from the test's text (vscode-free): a text the program's output
 * has to hold, or a number of lines. A failure's message has the output, and the assertion has what was looked for; only
 * the two together say what is wrong (nemotron adv-focus-r36 T38-T55: `[gamma](…)` looked for where `[Gamma Utils](…)`
 * was printed, and a summary line counted as a row). Any other form gives nothing.
 */
import type { TestAssertion } from "../types";
import { blockEnd } from "./javaSource";
import { argsAt } from "./testExits";

const unescape = (s: string): string => s.replace(/\\(["'\\])/g, "$1").replace(/\\t/g, "\t").replace(/\\n/g, "\n");
const LITERAL = /^"((?:\\.|[^"\\\n])*)"/;

export function testAssertion(source: string, test: string, line: number): TestAssertion | undefined {
	const lines = source.split("\n");
	const head = lines.findIndex((l) => new RegExp(`\\bvoid\\s+${test}\\s*\\(`).test(l));
	if (head < 0 || line <= head + 1 || line > lines.length) return undefined;
	const offset = lines.slice(0, head).join("\n").length + (head ? 1 : 0);
	const open = source.indexOf("{", offset);
	if (open < 0) return undefined;
	const to = source.slice(0, blockEnd(source, open + 1)).split("\n").length;
	if (line > to) return undefined;
	const from = head + 1;
	const names = [...new Set([...lines.slice(head, to).join("\n").matchAll(/"([\w./-]+\.[a-z]{2,5})"/g)].map((m) => m[1]!))];
	const range = { from, to, files: names };
	const at = lines.slice(line - 1, to).join("\n");
	const call = /^\s*(?:Assertions\s*\.\s*)?assert(True|False|Equals)\s*\(/.exec(at);
	if (!call) return range;
	const { args } = argsAt(at, call[0].length);
	const last = args.length > (call[1] === "Equals" ? 2 : 1) ? args.at(-1)!.replace(/^\(\s*\)\s*->\s*/, "") : "";
	const said = LITERAL.exec(last)?.[1];
	const more = said === undefined ? {} : { said: unescape(said) };
	if (call[1] === "Equals") {
		const n = args.findIndex((a) => /^\d+$/.test(a));
		const counted = n === 0 || n === 1 ? args[1 - n] : undefined;
		return counted && /(?:\.\s*length|\.\s*(?:size|count|length)\s*\(\s*\))$/.test(counted) ? { ...range, ...more, count: Number(args[n]) } : { ...range, ...more };
	}
	// `boolean found = err.contains("…"); … assertTrue(found, …)`
	let what = args[0]!;
	let not = call[1] === "False";
	const strip = () => { while (/^!\s*/.test(what)) { what = what.replace(/^!\s*/, ""); not = !not; } };
	strip();
	if (/^\w+$/.test(what)) {
		const set = lines.slice(head, line - 1).join("\n").match(new RegExp(`(?<![\\w.])${what}\\s*=(?!=)\\s*([^;]*);`, "g"));
		if (set?.length !== 1) return { ...range, ...more };
		what = set[0].slice(set[0].indexOf("=") + 1, -1).trim();
		strip();
	}
	const [, on, text] = /^([\w.]+(?:\(\s*\))?)\s*\.\s*contains\s*\(\s*("(?:\\.|[^"\\\n])*")\s*\)$/.exec(what) ?? [];
	const shown = !!on && last.replace(/"(?:\\.|[^"\\])*"/g, "").split(/[+\s]+/).includes(on);
	return text ? { ...range, ...more, text: unescape(text.slice(1, -1)), ...(shown ? { shown } : {}), ...(not ? { not: true } : {}) } : { ...range, ...more };
}
