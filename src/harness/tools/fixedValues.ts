/**
 * A value of an input file written into the program (vscode-free). A check that expects the value passes, and the program
 * prints the same for any other input. nemotron adv-focus-r41 T21: `badVal = … : "not-a-size"` met the check for the bad
 * row's message to the end of the run; a file with `lots` in that place was reported as `not-a-size` too.
 *
 * The text alone only raises the question: a program may name a value it tests for. The answer is a run on a copy of the
 * file with the value changed. Only output that stays exactly the same counts.
 */
export interface FixedValue { value: string; changed: string; path: string; line: number; text: string; /** The input with the value changed. */ copy: string }

const cells = (l: string) => l.split(/[,;\t|]/).map((c) => c.trim().replace(/^"(.*)"$/, "$1"));
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const word = (s: string, flags = "") => new RegExp(`(?<![\\w-])${escaped(s)}(?![\\w-])`, flags);

/** Values below the input's first line (its header) that the check looks for and a text of the program holds. Not one the
 *  request or the command names, nor one with a digit in it: changing a number changes what is worked out from it. */
export function fixedValues(expected: readonly string[], input: string, given: string, sources: ReadonlyArray<{ path: string; text: string }>): FixedValue[] {
	const [head, ...rows] = input.split("\n");
	const values = [...new Set(rows.flatMap(cells))].filter((v) => v.length >= 3 && /[a-z]/i.test(v) && !/[\d\n]/.test(v) && !word(v, "i").test(given) && !word(v, "i").test(head ?? "") && expected.some((e) => word(v, "i").test(e)));
	return values.flatMap((value) => {
		for (const s of sources) {
			const lines = s.text.split("\n");
			const at = lines.findIndex((l) => !/^\s*(?:\/\/|\/?\*|#)/.test(l) && [...l.matchAll(/"((?:[^"\\]|\\.)*)"/g)].some((m) => word(value).test(m[1]!)));
			if (at < 0) continue;
			const changed = `${value}x`;
			return [{ value, changed, path: s.path, line: at + 1, text: lines[at]!.trim(), copy: [head, ...rows.map((r) => r.replace(word(value, "g"), () => changed))].join("\n") }];
		}
		return [];
	});
}

/** What the two runs show. Undefined when the output follows the input. */
export function fixedValueReason(v: FixedValue, file: string, before: string, after: string): string | undefined {
	const line = before.split("\n").find((l) => word(v.value, "i").test(l));
	if (!line || before.trim() !== after.trim()) return undefined;
	return `"${v.value}" is written into the program instead of read from ${file}: with "${v.changed}" in its place in a copy of the file, it still printed "${line.trim().slice(0, 300)}". ${v.path.split("/").pop()} line ${v.line} is \`${v.text.slice(0, 200)}\`. Keep the text as it was read from the file and use it there`;
}
