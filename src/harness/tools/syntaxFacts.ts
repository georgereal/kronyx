/**
 * Cheap syntax facts after an edit (vscode-free). A string literal left open at the end of a line is
 * a fact about the text itself — no compiler run needed to know the file no longer parses.
 *
 * Measured nemotron r31 T12: the model's successful edit wrote `String csvContent = "githuburl,reponame,filesize\\n`
 * with no closing quote. The echo showed the line; nothing said it was invalid. The compiler reported it
 * only at turn 17, and the model's later edits quoted the intended text, not the line on disk.
 *
 * Scope: Java, Kotlin, C#, C and C++ — string literals there cannot span a line break (text blocks, raw
 * strings and verbatim strings are skipped). JS/TS are left out: regex literals would make false positives.
 */

const C_LIKE = /\.(java|kt|cs|c|cc|cpp|h|hpp)$/i;

export function unclosedStringLines(text: string, max = 3): number[] {
	const out: number[] = [];
	let inBlockComment = false;
	let inTextBlock = false;
	const lines = text.split("\n");
	for (let n = 0; n < lines.length && out.length < max; n++) {
		const line = lines[n]!;
		// Java text blocks span lines by design: skip their contents, and the lines that open and close them.
		if (inTextBlock || line.includes('"""')) {
			if (line.split('"""').length % 2 === 0) inTextBlock = !inTextBlock;
			continue;
		}
		let i = 0;
		let quote: string | undefined;
		let escaped = false;
		while (i < line.length) {
			const c = line[i]!;
			const next = line[i + 1];
			if (inBlockComment) {
				if (c === "*" && next === "/") {
					inBlockComment = false;
					i += 2;
					continue;
				}
				i++;
				continue;
			}
			if (quote) {
				if (escaped) escaped = false;
				else if (c === "\\") escaped = true;
				else if (c === quote) quote = undefined;
				i++;
				continue;
			}
			if (c === "/" && next === "/") break;
			if (c === "/" && next === "*") {
				inBlockComment = true;
				i += 2;
				continue;
			}
			if (c === '"' || c === "'") quote = c;
			i++;
		}
		// A double- or single-quoted literal still open at end of line never closes on a later line.
		if (quote !== undefined) out.push(n + 1);
	}
	return out;
}

/** Fact lines for a just-written file, or none when it is not a C-family source or every literal closes. */
export function syntaxFactsFor(relPath: string, text: string): string[] {
	if (!C_LIKE.test(relPath)) return [];
	const bad = unclosedStringLines(text);
	if (!bad.length) return [];
	return bad.map((l) => `${relPath}:${l} has an unclosed string literal — the line does not parse. Fix this line before any other edit.`);
}
