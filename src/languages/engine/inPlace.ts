/** Lines that change a value in place which the code around them did not make (vscode-free). Facts of the text, for a test
 *  that passes alone and fails after the others: whether such a change is meant is for the model to say. */
import { withoutText } from "./hidden";

export interface Change { line: number; of: string }

/** Values made here: `const x = [`, `x = [...y]`, `x = list(y)`, `x = new Map()`, `x = y.slice()`. */
const FRESH = (name: string) => new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}\\s*(?::[^=\\n]+)?=(?!=)\\s*(?:\\[|\\{|new\\b|(?:list|dict|set|sorted|defaultdict|Counter|OrderedDict|deque|copy|deepcopy|structuredClone)\\b|[^\\n]*\\.(?:slice|concat|map|filter|copy|toSorted|deepcopy|from|split)\\()`);

export function changedInPlace(source: string, methods: readonly string[]): Change[] {
	// A value said to be of another type is the same value: `(rows as Row[]).sort()`.
	const code = withoutText(source).replace(/\(([\w$.]+) as [^()\n]+\)(?=\.)/g, "$1").replace(/!(?=\.)/g, "");
	const call = new RegExp(`(?<![\\w$.)\\]])([A-Za-z_$][\\w$]*(?:\\.[\\w$]+)*)\\.(?:${methods.join("|")})\\(`, "g");
	return code.split("\n").flatMap((l, i): Change[] => {
		const m = [...l.matchAll(call)].find((x) => {
			const of = x[1]!;
			return !/^(?:this|self)\b/.test(of) && !/^[A-Z]/.test(of) && !FRESH(of.split(".")[0]!).test(code);
		});
		return m ? [{ line: i + 1, of: m[1]! }] : [];
	});
}
