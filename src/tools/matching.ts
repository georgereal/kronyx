export type MatchStrategy = "exact" | "trimmed-lines" | "collapsed-whitespace" | "ignore-blank-lines" | "escaped-backslashes";

export interface TextMatch {
	start: number;
	end: number;
	strategy: MatchStrategy;
}

export interface SimilarRegion {
	startLine: number;
	text: string;
	score: number;
}

type LineNormalizer = (line: string) => string;

/** Removes `123| ` / `123|` read_file-style prefixes — only when most lines
 *  carry them, so genuine content starting with digits is left alone. */
function stripLineNumberPrefixes(needle: string): string {
	const lines = needle.split("\n");
	const numbered = lines.filter((l) => /^\s*\d+\|\s?/.test(l));
	if (numbered.length < Math.max(2, Math.ceil(lines.length * 0.6))) return needle;
	return lines.map((l) => l.replace(/^\s*\d+\|\s?/, "")).join("\n");
}

const LINE_STRATEGIES: [MatchStrategy, LineNormalizer][] = [
	["trimmed-lines", (l) => l.trim()],
	["collapsed-whitespace", (l) => l.replace(/\s+/g, " ").trim()],
];

/**
 * Finds `needle` in `content`, first exactly, then line by line while
 * ignoring indentation and whitespace differences.
 */
export function findMatches(content: string, needle: string): TextMatch[] {
	if (needle.length === 0) return [];
	const exact = findExact(content, needle);
	if (exact.length > 0) return exact;

	// Models copy numbered read_file/view output verbatim — strip `123| ` line
	// prefixes and retry the whole pipeline once. Without this every line fails
	// even the whitespace-tolerant strategies, and the edit loop never converges.
	const stripped = stripLineNumberPrefixes(needle);
	if (stripped !== needle) {
		const reprefixed = findMatches(content, stripped);
		if (reprefixed.length > 0) return reprefixed;
	}

	// Source code escapes backslashes ("[A-Za-z\\s]" in Java) but the copied text often has one. The file
	// is the authority: a needle whose backslashes match the file's doubled form, at one unique place, is
	// that place. Measured nemotron r28 T6 and r30 T30: rejected, then the whole file was rewritten.
	if (needle.includes("\\")) {
		const doubled = needle.replace(/\\/g, "\\\\");
		if (doubled !== needle && content.includes(doubled)) {
			const escaped = findExact(content, doubled);
			if (escaped.length === 1) return escaped.map((m) => ({ ...m, strategy: "escaped-backslashes" as const }));
		}
	}

	const needleLines = trimBlankEdges(needle.split("\n"));
	if (needleLines.length === 0) return [];
	const lineStarts = computeLineStarts(content);
	const lines = content.split("\n");

	for (const [strategy, normalize] of LINE_STRATEGIES) {
		const target = needleLines.map(normalize);
		const matches: TextMatch[] = [];
		for (let i = 0; i + target.length <= lines.length; i++) {
			let ok = true;
			for (let j = 0; j < target.length; j++) {
				if (normalize(lines[i + j]) !== target[j]) {
					ok = false;
					break;
				}
			}
			if (ok) {
				const last = i + target.length - 1;
				matches.push({ start: lineStarts[i], end: lineStarts[last] + lines[last].length, strategy });
				i = last;
			}
		}
		if (matches.length > 0) return matches;
	}

	// Last line-level pass: blank lines are not content. A copy that adds or drops an empty line
	// between declarations fails every strategy above, although nothing in the code differs.
	const target = needleLines.map((l) => l.trim()).filter((l) => l.length > 0);
	if (target.length === 0) return [];
	const trimmed = lines.map((l) => l.trim());
	const blankMatches: TextMatch[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (trimmed[i] !== target[0]) continue;
		let j = i;
		let k = 0;
		while (j < lines.length && k < target.length) {
			if (trimmed[j] === "") {
				j++;
				continue;
			}
			if (trimmed[j] !== target[k]) break;
			j++;
			k++;
		}
		if (k === target.length) {
			const last = j - 1;
			blankMatches.push({ start: lineStarts[i], end: lineStarts[last] + lines[last].length, strategy: "ignore-blank-lines" });
			i = last;
		}
	}
	return blankMatches;
}

/** Re-indents a replacement so it keeps the indentation of the text it replaces. */
export function adaptIndentation(matchedText: string, oldText: string, newText: string): string {
	const matchedIndent = firstIndent(matchedText);
	const oldIndent = firstIndent(trimBlankEdges(oldText.split("\n")).join("\n"));
	const lines = trimBlankEdges(newText.split("\n"));
	if (matchedIndent === oldIndent) return lines.join("\n");
	if (matchedIndent.startsWith(oldIndent)) {
		const extra = matchedIndent.slice(oldIndent.length);
		return lines.map((line) => (line.trim() === "" ? line : extra + line)).join("\n");
	}
	if (oldIndent.startsWith(matchedIndent)) {
		const surplus = oldIndent.length - matchedIndent.length;
		return lines
			.map((line) => {
				const leading = line.length - line.trimStart().length;
				return line.slice(Math.min(surplus, leading));
			})
			.join("\n");
	}
	return lines
		.map((line) => {
			if (line.trim() === "") return line;
			const rest = line.startsWith(oldIndent) ? line.slice(oldIndent.length) : line.trimStart();
			return matchedIndent + rest;
		})
		.join("\n");
}

export function lineNumberAt(content: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset && i < content.length; i++) {
		if (content.charCodeAt(i) === 10) line++;
	}
	return line;
}

/** Returns the region of `content` most similar to `needle`, for error hints. */
export function mostSimilarRegion(content: string, needle: string): SimilarRegion | undefined {
	const needleLines = trimBlankEdges(needle.split("\n")).map((l) => l.trim());
	const lines = content.split("\n");
	if (needleLines.length === 0 || lines.length === 0) return undefined;
	if (lines.length > 20000 || needleLines.length > 200) return undefined;

	let best: SimilarRegion | undefined;
	const window = Math.min(needleLines.length, lines.length);
	for (let i = 0; i + window <= lines.length; i++) {
		let total = 0;
		for (let j = 0; j < window; j++) total += similarity(lines[i + j].trim(), needleLines[j]);
		const score = total / needleLines.length;
		if (!best || score > best.score) {
			best = { startLine: i + 1, text: lines.slice(i, i + window).join("\n"), score };
		}
	}
	return best;
}

function findExact(content: string, needle: string): TextMatch[] {
	const matches: TextMatch[] = [];
	let from = 0;
	while (true) {
		const index = content.indexOf(needle, from);
		if (index === -1) break;
		matches.push({ start: index, end: index + needle.length, strategy: "exact" });
		from = index + needle.length;
	}
	return matches;
}

function computeLineStarts(content: string): number[] {
	const starts = [0];
	for (let i = 0; i < content.length; i++) {
		if (content.charCodeAt(i) === 10) starts.push(i + 1);
	}
	return starts;
}

function trimBlankEdges(lines: string[]): string[] {
	let start = 0;
	let end = lines.length;
	while (start < end && lines[start].trim() === "") start++;
	while (end > start && lines[end - 1].trim() === "") end--;
	return lines.slice(start, end);
}

function firstIndent(text: string): string {
	const line = text.split("\n").find((l) => l.trim() !== "") ?? "";
	return line.slice(0, line.length - line.trimStart().length);
}

function similarity(a: string, b: string): number {
	if (a === b) return 1;
	if (a.length < 2 || b.length < 2) return 0;
	const grams = new Map<string, number>();
	for (let i = 0; i < a.length - 1; i++) {
		const g = a.slice(i, i + 2);
		grams.set(g, (grams.get(g) ?? 0) + 1);
	}
	let overlap = 0;
	for (let i = 0; i < b.length - 1; i++) {
		const g = b.slice(i, i + 2);
		const count = grams.get(g) ?? 0;
		if (count > 0) {
			grams.set(g, count - 1);
			overlap++;
		}
	}
	return (2 * overlap) / (a.length + b.length - 2);
}
