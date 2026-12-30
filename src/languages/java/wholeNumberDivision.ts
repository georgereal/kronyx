/**
 * Why a method that turns a number into text loses its decimals (vscode-free): it divides a whole number.
 *
 * nemotron adv-focus-r31: `formatSize(long bytes)` ended in `size /= 1024` on a `long`, so 1.5 MB printed `1.00 MB`.
 * The rows with whole sizes printed right, and about 380k tokens went to the parser, which was right all along.
 */
import { blankStringsAndComments } from "../../harness/tools/requirementCheck";

const WHOLE = "(?:long|int|short|Long|Integer)";

/** The first line of the method declared at `declared` (1-based) that divides a whole number by a whole number. */
export function wholeNumberDivision(lines: readonly string[], declared: number): { line: number; text: string; name: string; type: string } | undefined {
	const code = blankStringsAndComments(lines.join("\n")).split("\n");
	let depth = 0;
	let opened = false;
	let end = declared - 1;
	for (let i = declared - 1; i < code.length; i++) {
		for (const ch of code[i]!) if (ch === "{") { depth++; opened = true; } else if (ch === "}") depth--;
		end = i;
		if (opened && depth <= 0) break;
	}
	const types = new Map<string, string>();
	const collect = (text: string) => { for (const m of text.matchAll(new RegExp(`\\b(${WHOLE})\\s+(\\w+)\\s*(?=[=;,)])`, "g"))) types.set(m[2]!, m[1]!); };
	// Constants of the class first, then what the method itself declares.
	code.forEach((l) => { if (/\bstatic\b/.test(l) && !/\(/.test(l.split("=")[0]!)) collect(l); });
	const body = code.slice(declared - 1, end + 1);
	body.forEach(collect);
	for (const m of body.join("\n").matchAll(/\b(?:double|float|Double|Float|BigDecimal)\s+(\w+)/g)) types.delete(m[1]!);
	const whole = (x: string) => /^\d[\d_]*[lL]?$/.test(x) || types.has(x);
	for (let i = declared - 1; i <= end; i++) {
		const l = code[i]!;
		// A decimal number or a cast on the line makes the division a decimal one, or may.
		if (/\d\.\d|\d[dDfF]\b|\(\s*(?:double|float)\s*\)/.test(l)) continue;
		for (const m of l.matchAll(/\b([A-Za-z_]\w*)\s*\/=?\s*([\w]+)/g)) {
			if (types.has(m[1]!) && whole(m[2]!)) return { line: i + 1, text: lines[i]!.trim(), name: m[1]!, type: types.get(m[1]!)! };
		}
	}
	return undefined;
}

/** The sentence for a measured wrong answer, only when the answer is the right one with its decimals cut off. */
export function lostDecimals(lines: readonly string[], declared: number, returned: string, expected: string): string | undefined {
	const num = (s: string) => /^\s*(-?\d+(?:\.\d+)?)\s*(.*)$/.exec(s);
	const got = num(returned);
	const want = num(expected);
	if (!got || !want || got[2]!.trim() !== want[2]!.trim()) return undefined;
	if (Number.isInteger(Number(want[1])) || Number(got[1]) !== Math.trunc(Number(want[1]))) return undefined;
	const d = wholeNumberDivision(lines, declared);
	return d ? `Line ${d.line} \`${d.text}\` divides a whole number (\`${d.name}\` is a \`${d.type}\`), which cuts off the decimals: make \`${d.name}\` a \`double\` for the division.` : undefined;
}
