/** How many letters have to change to make one word the other. */
export function edits(a: string, b: string): number {
	let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const cur = [i];
		for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
		prev = cur;
	}
	return prev[b.length]!;
}

/** The words a name is made of: `load_workbook`, `loadWorkbook` and `LoadWorkbook` have the same two. */
export const wordsOf = (name: string): string[] => name.split(/_|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/).map((w) => w.toLowerCase()).filter((w) => w.length > 1);

/** The names that share the most words with one that does not exist, best first. An invented name is seldom a misspelt one:
 *  it is made of the right words. */
export function sharingWords(name: string, names: readonly string[]): string[] {
	const one = (n: string) => wordsOf(n).map((w) => w.replace(/(?<=\w{3})s$/, ""));
	const want = one(name);
	const score = (n: string) => { const has = one(n); const shared = new Set(has.filter((w) => want.includes(w))).size; return shared && 4 * shared + (has.at(-1) === want.at(-1) ? 2 : 0) - Math.max(0, has.length - want.length); };
	return names.map((n) => [n, score(n)] as const).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1] || a[0].length - b[0].length).map(([n]) => n);
}
