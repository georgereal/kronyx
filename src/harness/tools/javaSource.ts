/**
 * Java source helpers (vscode-free): comments stripped with literals kept whole, and methods found by brace
 * matching that skips string and char literals. Used by the harness's `test` completion check (does the
 * named test exist?) and by the eval's functional checks (does a new test assert on project code?).
 */

/** Java source with comments removed; string and char literals are kept whole (a "//" in a URL is not a comment). */
export function stripComments(source: string): string {
	return source.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (all, literal: string | undefined) => literal ?? "");
}

/** The index just past the brace that closes the block opened before `from`, skipping string and char literals. */
function blockEnd(source: string, from: number): number {
	let depth = 1;
	let i = from;
	while (i < source.length && depth > 0) {
		const ch = source[i]!;
		if (ch === '"' || ch === "'") {
			i++;
			while (i < source.length && source[i] !== ch && source[i] !== "\n") i += source[i] === "\\" ? 2 : 1;
		} else if (ch === "{") depth++;
		else if (ch === "}") depth--;
		i++;
	}
	return i;
}

/** The methods of a Java source: name, body text, and whether it is a @Test. Pass it comment-free source. */
export function methodsOf(source: string): { name: string; body: string; test: boolean }[] {
	const out: { name: string; body: string; test: boolean }[] = [];
	const re = /((?:@\w+(?:\([^)]*\))?\s+)*)(?:(?:public|protected|private|static|final|synchronized)\s+)*[\w<>\[\],.?\s]*?\b(\w+)\s*\([^)]*\)\s*(?:throws\s+[\w.,\s]+)?\{/g;
	for (let m = re.exec(source); m; m = re.exec(source)) {
		const name = m[2]!;
		if (/^(if|for|while|switch|catch|synchronized|try|return|new)$/.test(name)) continue;
		const i = blockEnd(source, re.lastIndex);
		out.push({ name, body: source.slice(re.lastIndex, i), test: /@Test\b/.test(m[1] ?? "") });
		re.lastIndex = i;
	}
	return out;
}

/** The @Test methods of a Java test source: name and body text. */
export function testMethods(source: string): { name: string; body: string }[] {
	return methodsOf(source).filter((m) => m.test).map(({ name, body }) => ({ name, body }));
}
