export type MatchStrategy = "exact" | "trimmed-lines" | "collapsed-whitespace" | "ignore-blank-lines" | "escaped-backslashes" | "unescaped-backslashes" | "broken-literals";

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

/** One escape level down: each doubled backslash becomes one. */
export function unescapeBackslashes(text: string): string {
	return text.replace(/\\\\/g, "\\");
}

/** A text in quotes that runs over a line end, put back on one line with `\n`: no plain string of Java, JavaScript or Python
 *  may hold one, so the line end was an escape that lost its backslash. Template strings and triple quotes may, and are left;
 *  so is a quote that the next line does not close. */
export function rejoinLiterals(text: string): string {
	if (!text.includes("\n") || !/['"]/.test(text)) return text;
	const lines = text.split("\n");
	const out: string[] = [];
	let over: string | undefined;
	/** The quote still open at the end of the line, or what runs on over lines (a comment, a template, a triple quote). */
	const scan = (l: string, from: string | undefined): { open?: string; over?: string } => {
		let q = from;
		for (let i = 0; i < l.length; i++) {
			if (q) {
				if (q !== "*/" && l[i] === "\\") { i++; continue; }
				if (l.startsWith(q, i)) { i += q.length - 1; q = undefined; }
				continue;
			}
			const c = l[i]!;
			if (l.startsWith("//", i) || (c === "#" && /^(?:\s|[!:#])/.test(l.slice(i + 1)) && /^$|\s$/.test(l.slice(0, i)))) return {};
			if (l.startsWith("/*", i)) { q = "*/"; i++; continue; }
			// A pattern between slashes: its quotes open nothing.
			const pattern = c === "/" && /(?:^|[(,=:[!&|?{};>]|\breturn)\s*$/.test(l.slice(0, i)) ? /^\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\//.exec(l.slice(i)) : undefined;
			if (pattern) { i += pattern[0].length - 1; continue; }
			if (l.startsWith('"""', i) || l.startsWith("'''", i)) { q = l.slice(i, i + 3); i += 2; continue; }
			// An apostrophe inside a word (`don't`) opens nothing; a prefix (`f'…'`) does.
			if (c === "`" || c === '"' || (c === "'" && !/\w$/.test(l.slice(0, i).replace(/(?<!\w)[fFrRbBuU]{1,2}$/, "")))) q = c;
		}
		return q === "'" || q === '"' ? { open: q } : { over: q };
	};
	for (let i = 0; i < lines.length; i++) {
		let l = lines[i]!;
		let s = scan(l, over);
		// A line that ends in a backslash goes on by itself.
		while (s.open && i + 1 < lines.length && !/\\$/.test(l)) {
			const joined = `${l}\\n${lines[i + 1]!}`;
			const t = scan(joined, over);
			if (t.open === s.open && !lines[i + 1]!.includes(s.open)) break;
			l = joined;
			s = t;
			i++;
		}
		out.push(l);
		over = s.over;
	}
	return out.join("\n");
}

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

	// The reverse: the copied needle is escaped one level too far (`\\.` where the file has `\.` — a Java regex
	// the model wrote doubled). Eval v15: eight edit_file calls refused on exactly this, each re-sent unchanged.
	// Halving the needle's doubled backslashes finds the one place it means; the replacement is halved the same way.
	if (needle.includes("\\\\")) {
		const halved = unescapeBackslashes(needle);
		if (halved !== needle && content.includes(halved)) {
			const unescaped = findExact(content, halved);
			if (unescaped.length === 1) return unescaped.map((m) => ({ ...m, strategy: "unescaped-backslashes" as const }));
		}
	}

	// `'\n'` sent with one backslash too few arrives as a line end between the quotes (nemotron tiers-r9-java-billing run 2:
	// one edit sent five times, and the run stopped on it).
	const rejoined = rejoinLiterals(needle);
	if (rejoined !== needle) {
		const whole = findMatches(content, rejoined);
		if (whole.length > 0) return whole.map((m) => ({ ...m, strategy: "broken-literals" as const }));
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

/** Re-indents a replacement so it keeps the indentation of the text it replaces. The lines old_text shares with the file say
 *  how each level is written there (tabs, two or four blanks); a level it does not show is counted from the nearest one. */
export function adaptIndentation(matchedText: string, oldText: string, newText: string): string {
	const lead = (l: string) => /^[ \t]*/.exec(l)![0];
	const held = matchedText.split("\n").filter((l) => l.trim());
	const sent = oldText.split("\n").filter((l) => l.trim());
	const paired = held.length === sent.length && held.every((l, i) => l.trim().replace(/\s+/g, " ") === sent[i]!.trim().replace(/\s+/g, " "));
	if (!paired) return shiftIndentation(matchedText, oldText, newText);
	const tidy = sent.some((l) => /[ \t]$/.test(l)) && !held.some((l) => /[ \t]$/.test(l)) ? (l: string) => l.trimEnd() : (l: string) => l;
	const lines = trimBlankEdges(newText.split("\n")).map(tidy);
	if (held.every((l, i) => lead(l) === lead(sent[i]!))) return lines.join("\n");
	const levels = new Map<string, string>();
	let clash = false;
	sent.forEach((l, i) => { const a = lead(l), b = lead(held[i]!); if (levels.has(a) && levels.get(a) !== b) clash = true; else levels.set(a, b); });
	const byLength = [...levels].sort((a, b) => a[0].length - b[0].length);
	if (!clash) {
		// One step in, as sent and as the file writes it.
		const step = byLength.slice(1).map(([a, b], i) => ({ sent: a.length - byLength[i]![0].length, file: b.slice(byLength[i]![1].length) })).filter((x) => x.sent > 0 && x.file).sort((a, b) => a.sent - b.sent)[0];
		if (!step && levels.size === 1) {
			const [a, b] = byLength[0]!;
			const same = (a.includes("\t") || !a) === (b.includes("\t") || !b);
			// Its own steps are blanks, two or four each: they stay as they are. One blank a step is a level.
			const steps = lines.filter((l) => l.trim()).map((l) => lead(l).length - a.length).filter((n) => n > 0);
			if (same || (!a && !b.includes("\t") && Math.min(...steps, 9) > 1)) return shiftIndentation(matchedText, oldText, lines.join("\n"));
		}
		const unit = step ?? (byLength[0]![1].includes("\t") ? { sent: 4, file: "\t" } : { sent: 1, file: "    " });
		return lines.map((l) => {
			const x = lead(l);
			if (!l.trim()) return l;
			if (levels.has(x)) return levels.get(x)! + l.slice(x.length);
			const near = [...byLength].reverse().find(([a]) => x.startsWith(a));
			if (near) { const more = (x.length - near[0].length) / unit.sent; return near[1] + (Number.isInteger(more) ? unit.file.repeat(more) : x.slice(near[0].length)) + l.slice(x.length); }
			const least = byLength[0]!;
			const less = Math.round((least[0].length - x.length) / unit.sent) * unit.file.length;
			return least[1].slice(0, Math.max(0, least[1].length - Math.max(0, less))) + l.slice(x.length);
		}).join("\n");
	}
	// Sent without its indentation: a line the file has keeps the file's; any other goes by the blocks around it.
	const unit = held.some((l) => l.startsWith("\t")) ? "\t" : "    ";
	const used = new Set<number>();
	const own = lines.map((l) => { const i = held.findIndex((h, k) => !used.has(k) && k > Math.max(-1, ...used) && h.trim() === l.trim()); if (l.trim() && i >= 0) used.add(i); return i >= 0 && l.trim() ? lead(held[i]!) : undefined; });
	let now = lead(held[0]!);
	return lines.map((l, i) => {
		const t = l.trim();
		if (!t) return "";
		if (/^[}\])]/.test(t)) now = now.slice(0, Math.max(0, now.length - unit.length));
		if (own[i] !== undefined) now = own[i]!;
		const out = now + t;
		if (/[{[(]$/.test(t)) now += unit;
		return out;
	}).join("\n");
}

/** Lines sent without the indentation of the block they go into get it: all of them, or only the first when the others have it.
 *  Only where blanks carry no meaning. */
export function indentedLike(file: string, replaced: readonly string[], replacement: string[]): string[] {
	if (!BRACKET_CHECKED.test(file) || replacement.some((l) => l.includes('"""') || l.includes("`"))) return replacement;
	const lead = (l: string) => /^[ \t]*/.exec(l)![0];
	const first = replaced.find((l) => l.trim());
	const own = first ? lead(first) : "";
	const at = replacement.findIndex((l) => l.trim());
	if (!own || at < 0 || lead(replacement[at]!) || replaced.some((l) => l.trim() && !l.startsWith(own))) return replacement;
	const rest = replacement.slice(at + 1).filter((l) => l.trim());
	if (rest.length && rest.every((l) => l.startsWith(own))) return replacement.map((l, i) => (i === at ? own + l : l));
	return rest.length && lead(rest.at(-1)!) ? replacement : replacement.map((l) => (l.trim() ? own + l : l));
}

/** The whole replacement moved in or out by what its first line is off. */
function shiftIndentation(matchedText: string, oldText: string, newText: string): string {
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

/** Longest common subsequence of two line lists (compared trimmed), as index pairs. */
function lcsPairs(a: string[], b: string[]): Array<[number, number]> {
	const n = a.length;
	const m = b.length;
	if (!n || !m || n * m > 400_000) return [];
	const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
	for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
	const out: Array<[number, number]> = [];
	for (let i = 0, j = 0; i < n && j < m; ) {
		if (a[i] === b[j] && dp[i]![j] === dp[i + 1]![j + 1]! + 1) { out.push([i, j]); i++; j++; }
		else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
		else j++;
	}
	return out;
}

export interface ContextRepair { oldText: string; newText: string; note: string }

/**
 * An old_text that departs from the file only in lines its new_text keeps as they are is a copy error in context:
 * the place and the change are clear, and only the unchanged lines around it were copied wrong (a javadoc block left
 * out, a context line misremembered, an extra line in front). Those lines are taken from the file on both sides, at
 * the model's indentation, so the edit applies as meant. Measured 2026-12-24 on 148 recorded "not found" edits: 16
 * had this shape. Anything the edit itself changes is never guessed: a departure in a line new_text changes, or one
 * that leaves the place ambiguous, returns undefined and the edit fails with its message.
 */
export function repairContext(content: string, oldText: string, newText: string): ContextRepair | undefined {
	const slips = keptSlips(content, oldText, newText);
	return sameWrongEnd(content, oldText, newText) ?? alignContext(content, oldText, newText) ?? commentInFront(content, oldText, newText) ?? (slips && (findMatches(content, slips.oldText).length === 1 ? slips : withNote(alignContext(content, slips.oldText, slips.newText), slips.note)));
}

/** old_text starts with a comment the file does not have, and the code after it is there exactly once: that code is the place.
 *  A comment the file does have there is another one, and which of the two is to stay is not known. nemotron adv-focus-r41
 *  T27-T37: a 15-line method was sent right three times under a comment the file never had, and each was refused. */
function commentInFront(content: string, oldText: string, newText: string): ContextRepair | undefined {
	const comment = (l: string) => /^\s*(?:\/\/|\/\*|\*|#(?!include|define|if|end|region|!))/.test(l);
	const old = trimBlankEdges(oldText.split("\n"));
	let n = 0;
	while (n < old.length && (comment(old[n]!) || !old[n]!.trim())) n++;
	const code = old.slice(n);
	if (!n || code.filter((l) => /\w/.test(l)).length < 2 || !newText.trim()) return undefined;
	const file = content.split("\n");
	const held = new Set(file.map((l) => l.trim()));
	if (old.slice(0, n).some((l) => l.trim().length > 3 && held.has(l.trim()))) return undefined;
	const rest = code.join("\n");
	const found = findMatches(content, rest);
	if (found.length !== 1) return undefined;
	const at = content.slice(0, found[0]!.start).split("\n").length;
	if (comment(file[at - 2] ?? "")) return undefined;
	// The place's own indentation, where new_text starts without one.
	const now = newText.split("\n");
	const first = now.findIndex((l) => l.trim());
	if (/^\S/.test(now[first]!)) now[first] = /^\s*/.exec(code[0]!)![0] + now[first]!;
	return { oldText: rest, newText: now.join("\n"), note: `old_text began with a comment the file does not have (\`${old.find((l) => l.trim())!.trim().slice(0, 120)}\`); the code under it is at line ${at}, so that was replaced.` };
}

const withNote = (r: ContextRepair | undefined, note: string): ContextRepair | undefined => r && { ...r, note: `${note} ${r.note}` };

/** At most two lines the edit keeps, copied with other punctuation than the file has (`x.toString;` for `x.toString();`): the
 *  words are the same, one line of the file fits, and new_text repeats the slip, so it is no change the edit asks for.
 *  nemotron adv-focus-r37 T59-T66: six edits of 30 lines were refused for that one line. */
function keptSlips(content: string, oldText: string, newText: string): ContextRepair | undefined {
	const file = content.split("\n").map((l) => l.trim());
	const old = oldText.split("\n");
	const next = newText.split("\n");
	const words = (l: string) => (l.match(/\w+/g) ?? []).join(" ");
	const open = (l: string) => (l.replace(/\\./g, "").match(/"/g) ?? []).length % 2 === 1;
	const fixes: { from: string; to: string; mends: boolean }[] = [];
	for (const l of old) {
		const t = l.trim();
		if (!t || file.includes(t) || !words(t)) continue;
		const fits = [...new Set(file.filter((f) => words(f) === words(t)))];
		// Repeated in new_text, or put right there: either way the line is to read as the file has it.
		const kept = next.filter((n) => n.trim() === t).length === old.filter((o) => o.trim() === t).length || next.some((n) => n.trim() === fits[0]);
		if (fits.length !== 1 || lineLikeness(t, fits[0]!) < 0.85 || !kept) return undefined;
		// The file's line leaves a string open and the model's closes it: that is a correction, not a slip
		// (nemotron csv-nemotron-r31 seq 141).
		fixes.push({ from: t, to: fits[0]!, mends: open(fits[0]!) && !open(t) });
	}
	if (!fixes.length || fixes.length > 2 || old.filter((l) => l.trim()).length < 3) return undefined;
	const put = (ls: string[], use: typeof fixes) => ls.map((l) => { const f = use.find((x) => x.from === l.trim()); return f ? l.replace(f.from, () => f.to) : l; }).join("\n");
	const say = (f: (typeof fixes)[number]) => `The file has \`${f.to.slice(0, 160)}\` where old_text had \`${f.from.slice(0, 160)}\`; ${f.mends ? "the file's line leaves a string open, so the line from new_text went in" : "the file's own line was kept"}.`;
	return { oldText: put(old, fixes), newText: put(next, fixes.filter((f) => !f.mends)), note: fixes.map(say).join(" ") };
}

/** old_text and new_text end in the same few characters, and the file's line ends in others: that tail is not the change,
 *  it is how both strings were cut (nemotron adv-focus-r5 T27: both ended `",0 B",` where the file has `",0 B");`). */
function sameWrongEnd(content: string, oldText: string, newText: string): ContextRepair | undefined {
	const old = oldText.trimEnd();
	const next = newText.trimEnd();
	const lastOld = old.slice(old.lastIndexOf("\n") + 1).trim();
	const near = content.split("\n").filter((l) => {
		let n = 0;
		while (n < lastOld.length && lastOld[n] === l.trim()[n]) n++;
		return n >= 20 && lastOld.length - n <= 3 && l.trim().length - n <= 6;
	});
	if (near.length !== 1) return undefined;
	const line = near[0]!.trim();
	let n = 0;
	while (n < lastOld.length && lastOld[n] === line[n]) n++;
	const tail = lastOld.slice(n);
	if (!tail || /\w/.test(tail + line.slice(n)) || !next.endsWith(tail) || next === old) return undefined;
	const fixed = old.slice(0, old.length - tail.length) + line.slice(n);
	if (findMatches(content, fixed).length !== 1) return undefined;
	return { oldText: fixed, newText: next.slice(0, next.length - tail.length) + line.slice(n), note: `old_text and new_text both ended \`${tail}\` where the file's line ends \`${line.slice(n)}\`; the file's ending was kept.` };
}

function alignContext(content: string, oldText: string, newText: string): ContextRepair | undefined {
	const O = trimBlankEdges(oldText.split("\n"));
	const N = newText.split("\n");
	if (O.length < 2) return undefined;
	const region = mostSimilarRegion(content, oldText);
	if (!region) return undefined;
	const F = content.split("\n");
	const from = Math.max(0, region.startLine - 1 - 15);
	const W = F.slice(from, Math.min(F.length, region.startLine - 1 + O.length + 40));
	const tr = (l: string) => l.trim();
	const pairs = lcsPairs(O.map(tr), W.map(tr)).filter(([i]) => O[i]!.trim());
	const textLines = O.filter((l) => l.trim()).length;
	// The aligned lines must carry the edit: at least two, and most of old_text.
	if (pairs.length < 2 || pairs.length * 3 < textLines * 2) return undefined;
	const kept = new Map(lcsPairs(O.map(tr), N.map(tr)));
	const indent = (l: string) => /^\s*/.exec(l)![0];
	// A file line placed at the model's indentation, relative to an anchor line both sides share.
	const place = (fileLine: string, fileAnchor: string, modelAnchor: string) => {
		const rel = indent(fileLine).length - indent(fileAnchor).length;
		const base = indent(modelAnchor);
		return (rel >= 0 ? base + indent(fileLine).slice(indent(fileAnchor).length) : base.slice(0, Math.max(0, base.length + rel))) + fileLine.trim();
	};
	type Sub = { oFrom: number; oLen: number; nFrom: number; nLen: number; lines: string[] };
	const subs: Sub[] = [];
	let changed = 0;
	// Whether every context line old_text got wrong was one backslash level short (the file has `\\s` where old_text
	// has `\s`): then the whole call was written one escaping level short, and so were the lines it changes.
	let gaps = 0;
	let halvedGaps = 0;
	// Lines in front of the first aligned line and after the last: old_text has them and the file does not there.
	// Kept unchanged at the same edge of new_text, they go from both; anything else is not a context error.
	const [o0, f0] = pairs[0]!;
	const [oz, fz] = pairs.at(-1)!;
	const lead = O.slice(0, o0);
	const trail = O.slice(oz + 1);
	if (lead.some((l) => l.trim())) {
		const n0 = kept.get(o0);
		if (n0 === undefined || N.slice(0, n0).map(tr).join("\n") !== lead.map(tr).join("\n")) return undefined;
		subs.push({ oFrom: 0, oLen: o0, nFrom: 0, nLen: n0, lines: [] });
		changed += lead.filter((l) => l.trim()).length;
	}
	for (let k = 0; k + 1 < pairs.length; k++) {
		const [oa, fa] = pairs[k]!;
		const [ob, fb] = pairs[k + 1]!;
		const og = O.slice(oa + 1, ob);
		const fg = W.slice(fa + 1, fb);
		if (og.map(tr).filter(Boolean).join("\n") === fg.map(tr).filter(Boolean).join("\n")) continue;
		if (fg.length > 30 || og.length > 30) return undefined;
		const na = kept.get(oa);
		const nb = kept.get(ob);
		if (na === undefined || nb === undefined) return undefined;
		if (N.slice(na + 1, nb).map(tr).join("\n") !== og.map(tr).join("\n")) return undefined;
		const lines = fg.map((l) => (l.trim() ? place(l, W[fa]!, O[oa]!) : ""));
		subs.push({ oFrom: oa + 1, oLen: ob - oa - 1, nFrom: na + 1, nLen: nb - na - 1, lines });
		gaps++;
		if (og.length === fg.length && og.every((l, i) => l.trim() !== fg[i]!.trim() ? l.trim().replace(/\\/g, "\\\\") === fg[i]!.trim() : true)) halvedGaps++;
		changed += Math.max(og.length, fg.length);
	}
	if (trail.some((l) => l.trim())) {
		const nz = kept.get(oz);
		if (nz === undefined || N.slice(nz + 1).map(tr).filter(Boolean).join("\n") !== trail.map(tr).filter(Boolean).join("\n")) return undefined;
		subs.push({ oFrom: oz + 1, oLen: trail.length, nFrom: nz + 1, nLen: N.length - nz - 1, lines: [] });
		changed += trail.filter((l) => l.trim()).length;
	}
	if (!subs.length) return undefined;
	const o2 = [...O];
	const n2 = [...N];
	for (const s of [...subs].sort((a, b) => b.oFrom - a.oFrom)) o2.splice(s.oFrom, s.oLen, ...s.lines);
	const halved = gaps > 0 && halvedGaps === gaps && !lead.some((l) => l.trim()) && !trail.some((l) => l.trim()) && !newText.includes("\\\\");
	if (halved) {
		// The lines new_text changes carry the same escaping slip: double their backslashes too.
		const fromFile = new Set(subs.flatMap((s) => Array.from({ length: s.nLen }, (_, k) => s.nFrom + k)));
		for (let i = 0; i < n2.length; i++) if (!fromFile.has(i) && !kept.has(O.findIndex((l) => l.trim() === n2[i]!.trim())) && n2[i]!.includes("\\")) n2[i] = n2[i]!.replace(/\\/g, "\\\\");
	}
	for (const s of [...subs].sort((a, b) => b.nFrom - a.nFrom)) n2.splice(s.nFrom, s.nLen, ...s.lines);
	const repairedOld = o2.join("\n");
	if (findMatches(content, repairedOld).length !== 1) return undefined;
	const at = from + f0 + 1;
	const end = from + fz + 1;
	const escaping = halved ? " Those lines had one backslash where the file has two, so the backslashes in the lines this edit changes were doubled the same way: in a call's JSON, each backslash of the code is written `\\\\`." : "";
	return { oldText: repairedOld, newText: n2.join("\n"), note: `old_text differed from lines ${at}-${end} of the file only in ${changed} line${changed === 1 ? "" : "s"} this edit keeps unchanged; the file's own lines were used there.${escaping}` };
}

/** How alike two lines are, 0 to 1: the text they begin and end with in common. */
export function lineLikeness(a: string, b: string): number {
	if (a === b) return 1;
	const n = Math.min(a.length, b.length);
	let head = 0;
	while (head < n && a[head] === b[head]) head++;
	let tail = 0;
	while (tail < n - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
	return (head + tail) / Math.max(a.length, b.length, 1);
}

/** Where an old_text that is not in the file word for word was meant to go, when one place is clear: the same number of whole
 *  lines, at most two of them off by a few characters, and nothing like it elsewhere. Of the 87 such refusals in 300
 *  recorded runs, applying the edit there broke the file in 41, so the caller has the parser read the result first. */
export function nearMatch(content: string, oldText: string, newText: string): { start: number; end: number; newText: string; note: string } | undefined {
	if (!newText.trim()) return undefined;
	const file = content.split("\n");
	const old = oldText.replace(/^\n+|\n+$/g, "").split("\n");
	const want = old.map((l) => l.trim());
	const size = want.join("").length;
	if (!size || old.length > file.length || size < 24) return undefined;
	const at = (s: number) => {
		let same = 0;
		const off: number[] = [];
		for (let i = 0; i < want.length; i++) {
			const like = lineLikeness(want[i]!, file[s + i]!.trim());
			if (like < 1) off.push(i);
			if (off.length > 2 && like < 0.6) return { s, share: same / size, off };
			same += like * want[i]!.length;
		}
		return { s, share: same / size, off };
	};
	const found = Array.from({ length: file.length - old.length + 1 }, (_, s) => at(s)).sort((a, b) => b.share - a.share);
	const best = found[0]!;
	if (best.share < 0.85 || !best.off.length || best.off.length > 2) return undefined;
	if (found.slice(1).some((f) => Math.abs(f.s - best.s) >= old.length && f.share > 0.75)) return undefined;
	const theirs = file.slice(best.s, best.s + old.length);
	// Another line, not the same one mistyped: `run(String[] args)` for `main(String[] args)`, `Map` for `HashMap`.
	if (best.off.some((i) => lineLikeness(want[i]!, theirs[i]!.trim()) < 0.85)) return undefined;
	const words = (l: string) => (l.match(/\w+/g) ?? []).join(" ");
	if (want.filter(Boolean).length < 4 && best.off.some((i) => words(want[i]!) !== words(theirs[i]!))) return undefined;
	// Cut short, not mistyped: the rest of that line would go with it.
	if (theirs.at(-1)!.trim() !== want.at(-1) && theirs.at(-1)!.trim().startsWith(want.at(-1)!)) return undefined;
	const lines = newText.replace(/^\n+|\n+$/g, "").split("\n");
	// A misremembered line the edit keeps is not a change it asks for: the file's own line stays.
	for (const i of best.off) {
		const kept = lines.flatMap((l, j) => (l.trim() === want[i] ? [j] : []));
		if (kept.length === 1) lines[kept[0]!] = theirs[i]!;
	}
	if (/^\S/.test(lines[0]!)) lines[0] = /^\s*/.exec(theirs[0]!)![0] + lines[0]!;
	const text = lines.join("\n");
	if (text === theirs.join("\n")) return undefined;
	const start = file.slice(0, best.s).reduce((n, l) => n + l.length + 1, 0);
	const first = best.off[0]!;
	return { start, end: start + theirs.join("\n").length, newText: text, note: `old_text was not word for word in the file (line ${best.s + first + 1} is \`${theirs[first]!.trim().slice(0, 160)}\`); lines ${best.s + 1}-${best.s + old.length} were the one clear place for it, so they were replaced.` };
}

/** An edit object that carries no replacement at all (not even ""): its JSON string ended early, so it is not a deletion. */
export function missingReplacement(label: string, edit: Record<string, unknown>, oldText: string): string | undefined {
	if (["new_text", "new_str", "newText", "replacement"].some((k) => typeof edit[k] === "string")) return undefined;
	const last = oldText.replace(/\s+$/, "").split("\n").pop()!.trim();
	return `${label}: this edit has no new_text, so nothing was changed (a missing new_text is not a deletion; pass new_text "" to delete). Its old_text ends at ${JSON.stringify(last.slice(-60))}: if it was meant to go on, a \`"\` inside it ended the string — write a quote inside old_text or new_text as \`\\"\`. Re-issue the edit with both old_text and new_text.`;
}

/**
 * The text to write for a match: new_text as given for an exact match, new_text corrected the same way old_text was
 * when a backslash strategy found it, and re-indented otherwise. A needle found only with its backslashes doubled was
 * written one escaping level short, and so was its replacement: writing new_text as sent put `\s` where the file had
 * `\\s` (a different Java string; measured in 4 runs, one line each, 2026-12-24).
 */
export function replacementFor(match: TextMatch, matchedText: string, oldText: string, newText: string): string {
	if (match.strategy === "exact") return newText;
	if (match.strategy === "unescaped-backslashes") return unescapeBackslashes(newText);
	if (match.strategy === "broken-literals") return adaptIndentation(matchedText, rejoinLiterals(oldText), rejoinLiterals(newText));
	// Only when new_text carries the same slip: one with a `\\\\` in it is already written at the file's level
	// (recorded both ways: 3 calls one level short in new_text too, 1 with new_text right).
	if (match.strategy === "escaped-backslashes") return newText.includes("\\\\") ? newText : newText.replace(/\\/g, "\\\\");
	return adaptIndentation(matchedText, oldText, newText);
}

/**
 * A match that ends partway through a line, right before a `"` in the file: in a tool call a quote inside old_text
 * written without its backslash ends the string, and strict decoding drops the rest of it (nemotron adv-v10-plan-r18
 * T5/T8: old_text `… sort.equals(` for `… sort.equals("size");`). When new_text goes on past that point with a quote
 * of its own, applying it would keep the rest of the line after the new text — the line's tail twice (T8 made
 * `…("size"));"size");`) — so the edit is refused. Otherwise it applies, with a warning that names the line as it is now.
 */
export function cutAtQuote(content: string, match: TextMatch, oldText: string, newText: string): { refuse: boolean; line: number; rest: string } | undefined {
	if (content[match.end] !== '"') return undefined;
	const lineEnd = content.indexOf("\n", match.end);
	const rest = content.slice(match.end, lineEnd < 0 ? undefined : lineEnd);
	if (!rest.trim() || oldText.endsWith("\n")) return undefined;
	let p = 0;
	while (p < oldText.length && p < newText.length && oldText[p] === newText[p]) p++;
	const beyond = newText.slice(Math.max(p, oldText.trimEnd().length));
	return { refuse: beyond.includes('"'), line: lineNumberAt(content, match.end), rest };
}

/** The tool's words for a `cutAtQuote` finding. */
export function cutAtQuoteMessage(label: string, cut: { refuse: boolean; line: number; rest: string }, lineText: string): string {
	const why = `old_text stops partway through line ${cut.line}, right before a \`"\` (the line goes on with ${JSON.stringify(cut.rest.slice(0, 60))}): a quote inside old_text written without its backslash ends the string there.`;
	return cut.refuse
		? `${label}: ${why} Neither replacing the whole line with your new_text nor keeping that rest of it gives code that adds up: part of the text did not arrive, so there is nothing whole to write. Line ${cut.line} is: ${lineText.trim()}\nWrite each \`"\` inside old_text and new_text as \`\\"\` and include the whole line, or replace line ${cut.line} by number with replace_lines.`
		: `${label} ended partway through line ${cut.line}, right before a \`"\`; line ${cut.line} now reads: ${lineText.trim()} — if old_text was cut short there, write the \`"\` inside it as \`\\"\`.`;
}

/** The cut-at-quote check for one edit site: throws the refusal, else returns the warning to add to the report once
 *  the edit is applied ("" when there is nothing to say). Only for a single match. */
export function checkCutAtQuote(text: string, matches: readonly TextMatch[], oldText: string, newText: string, label: string): (after: string) => string {
	const cut = matches.length === 1 ? cutAtQuote(text, matches[0]!, oldText, newText) : undefined;
	if (!cut) return () => "";
	const lineOf = (t: string, n: number) => t.split("\n")[n - 1] ?? "";
	if (cut.refuse) throw new Error(cutAtQuoteMessage(label, cut, lineOf(text, cut.line)));
	const nl = (s: string) => s.split("\n").length - 1;
	const shift = nl(newText) - nl(text.slice(matches[0]!.start, matches[0]!.end));
	return (after) => ` ${cutAtQuoteMessage(label, cut, lineOf(after, cut.line + shift))}`;
}

/** The two ways to write an edit whose old_text stopped at a quote inside a line: new_text in place of the whole line, or
 *  with the rest of the line kept after it. The caller takes the first one that adds up. Undefined when nothing was cut. */
export function cutChoices(content: string, match: TextMatch, oldText: string, newText: string): Array<{ end: number; text: string; note: string }> | undefined {
	const cut = cutAtQuote(content, match, oldText, newText);
	if (!cut?.refuse) return undefined;
	const put = (end: number) => content.slice(0, match.start) + newText + content.slice(end);
	const whole = match.end + cut.rest.length;
	return [
		{ end: whole, text: put(whole), note: ` old_text stopped at a quote inside line ${cut.line}, so the whole line was replaced with your new_text.` },
		{ end: match.end, text: put(match.end), note: ` old_text stopped at a quote inside line ${cut.line}; the rest of that line, \`${cut.rest.trim().slice(0, 80)}\`, was kept after your new_text.` },
	];
}

/** Whether brackets and strings add up as well as they did: what decides where a language has no parser here. */
export const addsUp = (before: string, after: string): boolean => {
	const [a, b] = [bracketBalance(before), bracketBalance(after)];
	return a.paren === b.paren && a.square === b.square && a.brace === b.brace && a.openStrings === b.openStrings;
};

/** The whole-line edit behind an old_text cut at a quote: new_text starts with what old_text has and goes on to a complete
 *  line, so it is that line's new text (nemotron adv-focus-r3 T22, T24: `System.out.println(r.githuburl() + ` for line 99,
 *  with the whole corrected line as new_text; refused both times). The end of the match and new_text to write, else
 *  undefined. */
export function wholeLineEdit(content: string, match: TextMatch, oldText: string, newText: string): { end: number; newText: string } | undefined {
	const cut = cutAtQuote(content, match, oldText, newText);
	const next = newText.trim();
	if (!cut?.refuse || oldText.trim().includes("\n") || next.includes("\n") || oldText.trim().length < 8 || !next.startsWith(oldText.trim())) return undefined;
	const b = bracketBalance(next);
	const tail = cut.rest.trimEnd();
	if (b.paren || b.square || b.brace || b.openStrings || !/[;)]$/.test(next) || !/;$/.test(tail)) return undefined;
	return { end: match.end + tail.length, newText: next.endsWith(";") ? newText : `${newText.trimEnd()};` };
}

/** One edit whose old_text ended with a \`}\` line more than its new_text: the text with that last line kept. The block it
 *  closed is still there (nemotron adv-focus-r3 T14-T17: the same edit four times over, one \`}\` short). Undefined unless
 *  that alone balances the file. */
export function keepClosingBrace(file: string, before: string, after: string, oldText: string, newText: string): string | undefined {
	if (!BRACKET_CHECKED.test(file)) return undefined;
	const off = (t: string) => { const b = bracketBalance(t); return b.brace !== 0 || b.paren !== 0 || b.square !== 0 || b.openStrings !== 0; };
	const last = oldText.trimEnd().split("\n").at(-1)!;
	const at = newText.trim() ? after.indexOf(newText) : -1;
	if (last.trim() !== "}" || at < 0 || after.indexOf(newText, at + 1) >= 0 || off(before) || bracketBalance(after).brace !== 1) return undefined;
	const end = at + newText.trimEnd().length;
	const text = `${after.slice(0, end)}\n${last}${after.slice(end)}`;
	return off(text) ? undefined : text;
}

/** Source files whose brackets and string literals are checked after an edit (C-family syntax). */
const BRACKET_CHECKED = /\.(?:java|kt|kts|scala|groovy|cs|c|cc|cpp|h|hpp|js|jsx|ts|tsx|mjs|cjs|go|rs|swift|dart)$/i;

/** Bracket and string counts of C-family source: unmatched `(` `[` `{` per kind (negative = more closers), and string or
 *  char literals left open at the end of their line. Comments, text blocks and template strings are skipped. */
export function bracketBalance(text: string): { paren: number; square: number; brace: number; openStrings: number } {
	let paren = 0, square = 0, brace = 0, openStrings = 0;
	let i = 0;
	const n = text.length;
	while (i < n) {
		const c = text[i]!;
		const next = text[i + 1];
		if (c === "/" && next === "/") { while (i < n && text[i] !== "\n") i++; continue; }
		if (c === "/" && next === "*") { const e = text.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; continue; }
		if (c === '"' && text.startsWith('"""', i)) { const e = text.indexOf('"""', i + 3); i = e < 0 ? n : e + 3; continue; }
		if (c === "`") { const e = text.indexOf("`", i + 1); i = e < 0 ? n : e + 1; continue; }
		if (c === '"' || c === "'") {
			let j = i + 1;
			while (j < n && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
			if (j >= n || text[j] === "\n") openStrings++;
			i = j + 1;
			continue;
		}
		if (c === "(") paren++;
		else if (c === ")") paren--;
		else if (c === "[") square++;
		else if (c === "]") square--;
		else if (c === "{") brace++;
		else if (c === "}") brace--;
		i++;
	}
	return { paren, square, brace, openStrings };
}

/** The fix a check found for an edit whose brackets do not add up: the file with it, what to tell the model once it is made,
 *  and the lines it was put on when they are not the ones sent. The caller makes it when the language's parser accepts it. */
export interface FixTrial { text?: string; done?: string; range?: { s: number; e: number } }

/**
 * What is wrong when a call's edits leave a source file's brackets or string literals unbalanced that were balanced
 * before: the shape of an old_text or new_text cut off where a `"` should have come (strict decoding ends the JSON
 * string there). nemotron adv-v10-plan-r18 T5: new_text `if (top != null && !top.equals(` replaced two whole lines, and
 * the harness applied it. Judged on the whole file, so an edit that opens a block and another that closes it, in the
 * same call, pass. undefined when nothing is wrong or the file is not a checked kind.
 */
export function bracketDamage(file: string, before: string, after: string, edits: ReadonlyArray<{ label: string; newText: string; oldText?: string }>, trial?: FixTrial): string | undefined {
	if (!BRACKET_CHECKED.test(file)) return undefined;
	const b = bracketBalance(before);
	if (b.paren !== 0 || b.square !== 0 || b.brace !== 0 || b.openStrings !== 0) return undefined;
	const a = bracketBalance(after);
	const wrong: string[] = [];
	const say = (k: number, open: string, close: string) => { if (k > 0) wrong.push(`${k} \`${open}\` never closed`); else if (k < 0) wrong.push(`${-k} \`${close}\` too many`); };
	say(a.paren, "(", ")");
	say(a.square, "[", "]");
	say(a.brace, "{", "}");
	if (a.openStrings) wrong.push(`${a.openStrings} string literal${a.openStrings === 1 ? "" : "s"} left open at the end of a line`);
	if (!wrong.length) return undefined;
	// Cut-shaped: new_text stops where more must follow (an open paren, then `(`, `,`, `=`, `+`). Otherwise the text is
	// complete and its own brackets do not add up (adv-v10-plan-r20 T11: `if (!isValidSize(Double.parseDouble(….replaceAll("…", ""))) {`
	// opens 4 and closes 3), and blaming a quote sends the model after the wrong fix.
	// The edit whose new_text opens or closes more `{` than its own old_text did is the one at fault (nemotron
	// adv-v10-plan-r22: T6's edit 1 added a stray `}`, T7's edit 2 left its new method without its last `}`; "1 `{` never
	// closed" named neither, and the model never re-sent the method). Named with the block it leaves open and, when one
	// `}` added or removed balances the file, the new_text as it should be.
	const own = a.paren === 0 && a.square === 0 && a.openStrings === 0 && a.brace !== 0 ? braceFix(before, after, edits, a.brace, trial) : undefined;
	const now = `The file now has ${wrong.join(", ")}.`;
	if (own) return `${now} ${own}`;
	const cut = edits.find((e) => /[(,=+]$/.test(e.newText.trimEnd()) && bracketBalance(e.newText).paren > 0) ?? edits.find((e) => bracketBalance(e.newText).openStrings > 0);
	const lastLine = (t: string) => { const l = t.trimEnd().split("\n").pop()!.trim(); return JSON.stringify(l.length <= 160 ? l : `…${l.slice(-120)}`); };
	const count = (t: string, ch: string) => [...t.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, "")].filter((c) => c === ch).length;
	const uneven = cut ? undefined : edits.find((e) => { const x = bracketBalance(e.newText); return x.paren !== 0 || x.square !== 0 || x.openStrings !== 0; });
	const where = cut
		? ` ${cut.label}'s new_text ends ${lastLine(cut.newText)}: if it was meant to go on, a \`"\` inside it ended the string — write each \`"\` inside old_text and new_text as \`\\"\`.`
		: uneven
			? ` ${uneven.label}'s new_text ${lastLine(uneven.newText)} has ${count(uneven.newText, "(")} \`(\` and ${count(uneven.newText, ")")} \`)\`${count(uneven.newText, "[") !== count(uneven.newText, "]") ? `, ${count(uneven.newText, "[")} \`[\` and ${count(uneven.newText, "]")} \`]\`` : ""}: count them and close each one.`
			: "";
	return `${now}${where}`;
}

/** One edit's `{` count against its own old_text's, and the fix when one `}` added (or a lone `}` line removed) gives
 *  a balanced file: which block it leaves open (a method by name) and the new_text as it should be. */
function braceFix(before: string, after: string, edits: ReadonlyArray<{ label: string; newText: string; oldText?: string }>, excess: number, trial?: FixTrial): string | undefined {
	if (Math.abs(excess) !== 1) return undefined;
	const net = (t: string) => bracketBalance(t).brace;
	let guilty = edits.filter((e) => e.oldText !== undefined && net(e.newText) - net(e.oldText) === excess);
	// Several edits can each look one brace off (an old_text the tool matched with lines taken from the file): the one
	// that opens a method its old_text did not have is the one left open (r22 T7).
	const METHOD = /\b(\w+)\s*\([^)]*\)\s*(?:throws\s+[\w.,\s]+)?\{/;
	const newMethod = (e: { newText: string; oldText?: string }) => {
		const open = unclosedBraceLines(e.newText, e.oldText ?? "");
		const name = open !== undefined ? METHOD.exec(e.newText.split("\n")[open]!)?.[1] : undefined;
		return !!name && !new RegExp(`\\b${name}\\s*\\(`).test(e.oldText ?? "");
	};
	if (guilty.length > 1 && excess > 0) guilty = guilty.filter(newMethod);
	if (guilty.length !== 1) return undefined;
	const e = guilty[0]!;
	const balanced = (nt: string, done?: string) => {
		const at = after.indexOf(e.newText);
		if (at < 0 || after.indexOf(e.newText, at + 1) >= 0) return false;
		const text = after.slice(0, at) + nt + after.slice(at + e.newText.length);
		const b = bracketBalance(text);
		const adds = b.brace === 0 && b.paren === 0 && b.square === 0 && b.openStrings === 0;
		if (adds && trial) { trial.text = text; if (done) trial.done = done; }
		return adds;
	};
	if (excess > 0) {
		// The line the edit began at, once more at its end: a type is declared once, so the second one is the copy
		// (nemotron adv-focus-r43 T17: a class put back rightly, and refused for `public class … {` written after it again).
		const all = e.newText.trimEnd().split("\n");
		const tail = all.at(-1)!.trim();
		if (/\b(?:class|record|interface|enum)\s+\w+[^;]*\{$/.test(tail) && all.slice(0, -1).filter((l) => l.trim() === tail).length === 1) {
			const once = all.slice(0, -1).join("\n");
			if (balanced(once, `${e.label}'s new_text ended with \`${tail}\` a second time: the harness left that line out.`)) return `${e.label}'s new_text holds \`${tail}\` twice: leave out the one at its end.`;
		}
		const open = unclosedBraceLines(e.newText, e.oldText!);
		const head = open !== undefined ? e.newText.split("\n")[open]!.trim() : undefined;
		const method = head ? /(\w+)\s*\([^)]*\)\s*(?:throws\s+[\w.,\s]+)?\{/.exec(head)?.[1] : undefined;
		const block = method ? `its new \`${method}\` method` : head ? `the block opened by \`${head.length > 100 ? `${head.slice(0, 99)}…` : head}\`` : "a block it opens";
		const at = after.indexOf(e.newText);
		const lead = at >= 0 ? /[ \t]*$/.exec(after.slice(after.lastIndexOf("\n", at - 1) + 1, at))![0].length : 0;
		const fixed = open !== undefined ? closeBlockAt(e.newText, open, lead) : undefined;
		// A method holds no other method, so an unclosed one with a body ends before the next declaration. Any other block
		// ends by its indentation, and the model is told where that is. A block with nothing indented under it has no such
		// place (l1-se-qwen-or-r7: a `try` put around old lines; a `}` right after it parses and is wrong).
		const body = fixed ? fixed.split("\n").findIndex((l, i) => l !== e.newText.split("\n")[i]) : -1;
		const inBlock = body > open! + 1;
		const above = inBlock ? fixed!.split("\n").slice(open! + 1, body).filter((l) => l.trim()).at(-1)?.trim()
			// A new method written on one line, its body behind the brace.
			: fixed && head && newMethod(e) && METHOD.exec(head) && head.slice(METHOD.exec(head)!.index + METHOD.exec(head)![0].length).trim() ? head : undefined;
		if (above) balanced(fixed!, `${e.label}'s new_text left ${block} without its closing \`}\`: the harness added it after \`${above.length > 100 ? `${above.slice(0, 99)}…` : above}\`.${newMethod(e) ? "" : " If the block ends elsewhere, move it."}`);
		return `${e.label}'s new_text opens one \`{\` more than its old_text: ${block} is never closed. Add one \`}\` where ${method ? `\`${method}\`` : "that block"} ends.`;
	}
	const lines = e.newText.split("\n");
	const lone = lines.map((l, i) => (l.trim() === "}" ? i : -1)).filter((i) => i >= 0);
	const fixed = lone.length ? [...lines.slice(0, lone.at(-1)!), ...lines.slice(lone.at(-1)! + 1)].join("\n") : undefined;
	if (fixed) balanced(fixed, `${e.label}'s new_text had one \`}\` too many, which would have closed the block around it: the harness left ${lone.at(-1) === lines.map((l) => !!l.trim()).lastIndexOf(true) ? "its last one" : `the one on its line ${lone.at(-1)! + 1}`} out.`);
	return `${e.label}'s new_text closes one \`}\` more than its old_text: the file already closes that block. Remove one \`}\`.`;
}

/** Index (in new_text's lines) of the outermost `{` new_text leaves open beyond what old_text left open. */
function unclosedBraceLines(newText: string, oldText: string): number | undefined {
	const open: number[] = [];
	blankForCount(newText).split("\n").forEach((l, i) => {
		for (const c of l) {
			if (c === "{") open.push(i);
			else if (c === "}") open.pop();
		}
	});
	const oldOpen = Math.max(0, bracketBalance(oldText).brace);
	// old_text's own open blocks are the last ones new_text opens (the declaration it keeps after the insert).
	return open.length > oldOpen ? open[0] : undefined;
}

/** new_text with one `}` closing the block opened on line `at`: after the last non-blank line before the next line at
 *  that block's own indentation or less (the next declaration), else at the end. */
function closeBlockAt(newText: string, at: number, firstIndent = 0): string {
	const lines = newText.split("\n");
	// new_text's first line starts where old_text did, so its indentation is the file's, before the match.
	const indent = (l: string) => (l === lines[0] ? firstIndent : 0) + l.length - l.trimStart().length;
	const base = indent(lines[at]!);
	let end = lines.length - 1;
	for (let i = at + 1; i < lines.length; i++) {
		if (lines[i]!.trim() && indent(lines[i]!) <= base) { end = i - 1; break; }
	}
	while (end > at && !lines[end]!.trim()) end--;
	const out = [...lines];
	out[end] = `${out[end]!.trimEnd()}${end === at ? " }" : `\n${" ".repeat(at === 0 ? Math.max(0, base - firstIndent) : base)}}`}`;
	return out.join("\n");
}

/** The new_text (and old_text) of each edit object, labelled the way the tool reports it, for `bracketDamage`. */
export function labelledNewTexts(edits: readonly unknown[], label: (i: number) => string = (i) => `Edit ${i + 1}`): Array<{ label: string; newText: string; oldText?: string }> {
	return edits.map((e, i) => {
		const o = (e ?? {}) as Record<string, unknown>;
		const t = [o.new_text, o.new_str, o.newText].find((v): v is string => typeof v === "string") ?? "";
		const old = [o.old_text, o.old_str, o.oldText].find((v): v is string => typeof v === "string");
		return { label: label(i), newText: t.replace(/\r\n/g, "\n"), ...(old !== undefined ? { oldText: old.replace(/\r\n/g, "\n") } : {}) };
	});
}

/**
 * replace_lines that would unbalance a file that was balanced (nemotron adv-v10-plan-r19 T15: lines 161-162 were the
 * catch's `}` and `} else if (…) {`; the one new line kept only the second, so the build broke on `'else' without 'if'`).
 * Names what the replaced lines hold that new_text does not, so the fix is the range or the text, not a guess.
 */
export function lineRangeDamage(file: string, before: string, after: string, oldLines: string, newText: string, start: number, end: number, trial?: FixTrial): string | undefined {
	if (!BRACKET_CHECKED.test(file)) return undefined;
	const b = bracketBalance(before);
	if (b.paren !== 0 || b.square !== 0 || b.brace !== 0 || b.openStrings !== 0) return undefined;
	const a = bracketBalance(after);
	if (a.paren === 0 && a.square === 0 && a.brace === 0 && a.openStrings === 0) return undefined;
	const held = alreadyThere(before.split("\n"), newText.split("\n"), start, end);
	if (held) return alreadyThereMessage(file, held);
	// Compare what the replaced lines and the new_text leave open (opens minus closes), per bracket kind: brackets
	// that pair up inside new_text are no problem (nemotron adv-v10-plan-r24 T11–T14: a whole new method was reported
	// as "0 `(` where your new_text has 10", while the fault was two `}` lines the range swallowed).
	const net = (t: string) => bracketBalance(t);
	const had = net(oldLines), has = net(newText);
	const range = start === end ? `Line ${start}` : `Lines ${start}-${end}`;
	const kinds: Array<[keyof ReturnType<typeof bracketBalance>, string, string]> = [["brace", "{", "}"], ["paren", "(", ")"], ["square", "[", "]"]];
	const diffs: string[] = [];
	for (const [k, open, close] of kinds) {
		const d = has[k] - had[k];
		if (!d) continue;
		const say = (n: number, one: boolean) => { const v = one ? "s" : ""; return n < 0 ? `close${v} ${-n} \`${open}\` opened above ${one ? "it" : "them"}` : n > 0 ? `leave${v} ${n} \`${open}\` open` : `open${v} and close${v} the same number of \`${open}\``; };
		diffs.push(`${range} ${say(had[k], start === end)}; your new_text ${say(has[k], true)}, so ${Math.abs(d)} \`${d > 0 ? close : open}\` ${Math.abs(d) === 1 ? "is" : "are"} ${d > 0 ? "missing" : "extra"}`);
	}
	if (has.openStrings !== had.openStrings) diffs.push("your new_text leaves a string literal unclosed");
	const what = diffs.length ? diffs.join("; ") : `${range} and your new_text open and close different brackets`;
	// The range new_text was meant for: one that balances the file, whose unmatched brackets are the same blocks
	// new_text's are (the same indentation), and that new_text's own first and last lines anchor. Wider ranges are
	// tried as well as narrower ones: a new_text that ends with the method's own `}` needs the range to reach it
	// (nemotron adv-v10-plan-r31 T32–T34: 95-103 was answered with 97-103, which balanced by keeping `if (duplicateCount
	// > 0) {` and dropping its body; 95-109 was the range). No anchored range: no suggestion, only the lines.
	const lines = before.split("\n");
	const fit = rangeFor(lines, newText, start, end);
	const sent = start === end ? `line ${start}` : `lines ${start}-${end}`;
	if (fit && trial) {
		const { s, e } = fit;
		const kept = [start < s ? (s - 1 === start ? `line ${start}` : `lines ${start}-${s - 1}`) : "", e < end ? (e + 1 === end ? `line ${end}` : `lines ${e + 1}-${end}`) : ""].filter(Boolean).join(" and ");
		const closed = [...Array.from({ length: Math.max(0, s - start) }, (_, j) => start + j), ...Array.from({ length: Math.max(0, end - e) }, (_, j) => e + 1 + j)]
			.map((n) => closesBlock(lines, n)).filter((x): x is string => !!x);
		trial.text = [...lines.slice(0, s - 1), ...newText.split("\n"), ...lines.slice(e)].join("\n");
		trial.range = fit;
		trial.done = `Your new_text fits ${s === e ? `line ${s}` : `lines ${s}-${e}`}, not ${sent}, so the harness replaced ${s === e ? "that" : "those"}${kept ? `: ${kept} stayed${closed.length ? ` (${closed.length === 1 ? "it closes" : "they close"} ${closed.join(" and ")})` : ""}` : ", which your new_text already holds"}.`;
	}
	if (fit) return `${what}.`;
	const stray = strayStart(lines, newText, start, end, trial);
	if (stray) return `${what}.${stray}`;
	const own = a.paren === 0 && a.square === 0 && a.openStrings === 0 ? braceFix(before, after, [{ label: "replace_lines", newText, oldText: oldLines }], a.brace, trial) : undefined;
	return `${what}.${own ? "" : " Every line from start_line to end_line was replaced."}`;
}

/** The first lines of a new_text that close blocks opened above them, when the rest stands on its own: they belong to code
 *  before the range. nemotron adv-focus-r38 sent the same 44 lines five times, the first ten the end of another loop, and
 *  was told only that three `}` were too many. */
function strayStart(lines: readonly string[], newText: string, start: number, end: number, trial?: FixTrial): string {
	const nl = newText.split("\n");
	let depth = 0, cut = 0;
	nl.forEach((l, i) => { for (const c of blankForCount(l)) { if (c === "{") depth++; else if (c === "}" && --depth < 0) { depth = 0; cut = i + 1; } } });
	// `} else {` closes one block and opens another; what is cut has to end outside both.
	while (cut < nl.length && !nl[cut]!.trim()) cut++;
	const rest = nl.slice(cut).join("\n");
	const b = bracketBalance(rest);
	if (!cut || !rest.trim() || b.brace || b.paren || b.square || b.openStrings) return "";
	const left = nl.slice(0, cut).filter((l) => l.trim());
	const fit = rangeFor(lines, rest, start, end, true);
	const from = nl[cut]!.trim().slice(0, 80);
	const which = `the first ${left.length === 1 ? "line" : `${left.length} lines`} of your new_text, \`${left[0]!.trim().slice(0, 60)}\`${left.length > 1 ? ` to \`${left.at(-1)!.trim().slice(0, 60)}\`` : ""}, close${left.length === 1 ? "s" : ""} blocks that ${start === end ? `line ${start} does` : `lines ${start}-${end} do`} not open`;
	if (fit && trial) {
		trial.text = [...lines.slice(0, fit.s - 1), ...nl.slice(cut), ...lines.slice(fit.e)].join("\n");
		trial.range = fit;
		trial.done = `${which[0]!.toUpperCase()}${which.slice(1)}, so the harness left ${left.length === 1 ? "it" : "them"} out and put the rest, from \`${from}\` on, in place of lines ${fit.s}-${fit.e}.`;
	}
	return ` ${which[0]!.toUpperCase()}${which.slice(1)}: take ${left.length === 1 ? "it" : "them"} out.`;
}

/** A bracket string reduced to what it leaves unmatched: the closes of blocks opened before it and the opens it leaves
 *  open, each with the indentation of its line (comments and strings blanked). */
function unmatched(lines: readonly string[], firstIndent?: number): { closes: number[]; opens: number[] } {
	const closes: number[] = [];
	const opens: number[] = [];
	lines.forEach((raw, i) => {
		const l = blankForCount(raw);
		const indent = i === 0 && firstIndent !== undefined && !/^\s/.test(raw) ? firstIndent : raw.length - raw.trimStart().length;
		for (const c of l) {
			if (c === "{") opens.push(indent);
			else if (c === "}") { if (opens.length) opens.pop(); else closes.push(indent); }
		}
	});
	return { closes, opens };
}

/** The range of `lines` (1-based, inclusive) a replace_lines new_text fits. A range fits when replacing it balances
 *  the file, its unmatched braces are new_text's (same count and indentation, so no block loses its opener or its body),
 *  it drops no declaration new_text lacks, and new_text repeats none of the code kept outside it. First choice: the one
 *  range new_text's own first and last non-blank lines anchor, wider than the range sent or not (r31: 95-109, holding
 *  the method's own `}`). Else the widest fitting range inside the one sent (r19, r24: the `}` lines the range
 *  swallowed). Else undefined: no suggestion. */
export function rangeFor(lines: readonly string[], newText: string, start: number, end: number, anchoredOnly = false): { s: number; e: number } | undefined {
	const nl = newText.split("\n");
	const first = nl.find((l) => l.trim())?.trim();
	const last = [...nl].reverse().find((l) => l.trim())?.trim();
	if (!first || !last) return undefined;
	const same = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => x === b[i]);
	const declares = (l: string) => { const d = /^\s*(?:(?:public|private|protected|static|final|abstract|synchronized)\s+)*(?:class|record|interface|enum)\s+(\w+)|^\s*(?:(?:public|private|protected|static|final|abstract|synchronized)\s+)+[\w<>[\], ]+\s+(\w+)\s*\(/.exec(blankForCount(l)); return d?.[1] ?? d?.[2]; };
	const newNames = new Set(nl.map(declares).filter(Boolean));
	const fits = (s: number, e: number): boolean => {
		const lead = lines[s - 1]!.length - lines[s - 1]!.trimStart().length;
		const want = unmatched(nl, lead);
		const span = unmatched(lines.slice(s - 1, e));
		if (!same(span.closes, want.closes) || !same(span.opens, want.opens)) return false;
		const out = bracketBalance([...lines.slice(0, s - 1), ...nl, ...lines.slice(e)].join("\n"));
		if (out.brace || out.paren || out.square || out.openStrings) return false;
		// A declaration the range holds and new_text does not would be deleted with it (a whole next method).
		if (lines.slice(s - 1, e).some((l) => { const n = declares(l); return !!n && !newNames.has(n); })) return false;
		// new_text repeating code kept outside the range would put that code in the file twice (r31 T14: a new_text
		// holding lines 23-41 again, answered with 41-44, which compiles to duplicate variables).
		// A range whose lines the new_text would leave exactly as they are changes nothing: never suggested.
		const bare = (ls: readonly string[]) => ls.map((l) => l.trim()).filter(Boolean).join("\n");
		if (bare(nl) === bare(lines.slice(s - 1, e))) return false;
		// Nor one that keeps, just above it, the declaration new_text writes again (adv-focus-r4 T21: "start_line 261").
		if (lines.slice(start - 1, Math.max(start, s) - 1).some((l) => { const n = declares(l); return !!n && newNames.has(n); })) return false;
		// Nor one that keeps the line new_text's first line is the changed form of.
		if (s > start && lines.slice(start - 1, s - 1).some((l) => keepsMost(l.trim(), first)) && !keepsMost(lines[s - 1]!.trim(), first)) return false;
		const inside = new Set(lines.slice(s - 1, e).map((l) => l.trim()));
		const outside = new Set([...lines.slice(0, s - 1), ...lines.slice(e)].map((l) => l.trim()));
		// The line right beside the range is the one new_text ends or begins with: replace_lines refuses that as a second copy
		// (nemotron adv-focus-r31 T16-T17: the range the harness gave was refused when the model sent it).
		const edge = (a: string | undefined, b: string) => !!a && a.trim().length >= 12 && a.trim() === b && !inside.has(b);
		if (edge(lines[s - 2], first) || edge(lines[e], last)) return false;
		return nl.filter((l) => { const t = l.trim(); return t.length >= 8 && /\w/.test(t) && !inside.has(t) && outside.has(t); }).length < 2;
	};
	const anchored: Array<{ s: number; e: number }> = [];
	for (let s = Math.max(1, start - 15); s <= Math.min(lines.length, start + 15); s++) {
		if (lines[s - 1]!.trim() !== first) continue;
		for (let e = Math.max(s, end - 15); e <= Math.min(lines.length, end + 15); e++) {
			if (lines[e - 1]!.trim() === last && fits(s, e)) anchored.push({ s, e });
		}
	}
	// Two anchored ranges mean new_text's own lines do not say which: neither is offered.
	if (anchored.length === 1) return anchored[0];
	if (anchoredOnly || anchored.length > 1) return undefined;
	for (let width = end - start; width >= 1; width--) {
		for (let s = end - width + 1; s >= start; s--) {
			if (fits(s, s + width - 1)) return { s, e: s + width - 1 };
		}
	}
	return undefined;
}

/** Where the file already has new_text, word for word, in or right beside the range: there is nothing to change. */
export function alreadyThere(lines: readonly string[], replacement: readonly string[], start: number, end: number): { from: number; to: number } | undefined {
	const want = replacement.map((l) => l.trim()).filter(Boolean);
	if (!want.length || want.join("").length < 12) return undefined;
	for (let s = Math.max(1, start - 2); s <= Math.min(lines.length, end + 2); s++) {
		if (lines[s - 1]!.trim() !== want[0]) continue;
		let at = s - 1;
		let k = 0;
		while (at < lines.length && k < want.length) {
			const t = lines[at]!.trim();
			if (t && t !== want[k]) break;
			if (t) k++;
			at++;
		}
		if (k === want.length) return { from: s, to: at };
	}
	return undefined;
}

/** The refusal for it. */
export function alreadyThereMessage(file: string, at: { from: number; to: number }): string {
	return `Nothing changed: ${at.from === at.to ? `line ${at.from}` : `lines ${at.from}-${at.to}`} of ${file} already read${at.from === at.to ? "s" : ""} exactly like your new_text, so there is nothing to change there.`;
}

const DECLARES = /^\s*(?:(?:public|private|protected|static|final|abstract|synchronized)\s+)+[\w<>[\], .?]+\s+(\w+)\s*\(/;
const declaredName = (l: string) => DECLARES.exec(blankForCount(l))?.[1];
const firstCode = (ls: readonly string[]) => ls.findIndex((l) => l.trim() && !/^\s*(?:\/\/|\/?\*|@)/.test(l));

/** The range a replace_lines was meant for, when the lines themselves leave one answer. Each case was a refusal that
 *  told the model what to send, and cost a turn or more each time:
 *  - new_text is a whole method, and the range starts at that method's declaration and ends inside it: the method's own
 *    end (nemotron adv-focus-r2 sent the corrected main() for lines 52-136 six times; main ended at line 184);
 *  - new_text starts or ends with the line just outside the range: that line is the same one, not a second copy;
 *  - one range fits new_text's own first and last lines (`rangeFor`), and what it adds or keeps is braces, or at most two
 *    lines more.
 *  Undefined when the range is fine as sent, or more than one reading is left. */
export function meantRange(file: string, lines: readonly string[], replacement: readonly string[], start: number, end: number): { start: number; end: number; replacement: string[]; why: string } | undefined {
	if (!BRACKET_CHECKED.test(file)) return undefined;
	const off = (ls: readonly string[]) => { const b = bracketBalance(ls.join("\n")); return b.brace !== 0 || b.paren !== 0 || b.square !== 0 || b.openStrings !== 0; };
	if (off(lines)) return undefined;
	const result = (s: number, e: number, text: readonly string[]) => [...lines.slice(0, s - 1), ...text, ...lines.slice(e)];
	const at = firstCode(replacement);
	const name = at >= 0 ? declaredName(replacement[at]!) : undefined;
	const own = firstCode(lines.slice(start - 1, end));
	// The brackets can add up and the text still be in the wrong place: a method declared inside a method.
	const inBody = !!name && blocksAt(lines, start).at(-1)?.type === false;
	const broken = inBody || off(result(start, end, replacement));
	const members = (broken ? newMembers(lines, replacement, start, end) : undefined) ?? (broken || blocksAt(lines, start).at(-1)?.type === false ? ownMethod(lines, replacement, start, end) : undefined);
	if (members) return members;
	if (broken && name && !off(replacement) && own >= 0 && declaredName(lines[start - 1 + own]!) === name) {
		let depth = 0;
		let close = 0;
		for (let i = start - 1 + own; i < lines.length && !close; i++) for (const c of blankForCount(lines[i]!)) {
			if (c === "{") depth++;
			else if (c === "}" && --depth === 0) { close = i + 1; break; }
		}
		// Another method in new_text that the file also holds outside the range would be there twice.
		const rest = new Set([...lines.slice(0, start - 1), ...lines.slice(close)].flatMap((l) => declaredName(l) ?? []));
		if (close > end && !replacement.slice(at + 1).some((l) => { const n = declaredName(l); return !!n && rest.has(n); }) && !off(result(start, close, replacement)))
			return { start, end: close, replacement: [...replacement], why: `your new_text is the whole of \`${name}\`, which ends at line ${close}, so lines ${start}-${close} were replaced` };
	}

	const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.trim().length >= 12 && a.trim() === b.trim();
	const inside = new Set(lines.slice(start - 1, end).map((l) => l.trim()));
	const trimmed = [...replacement];
	while (trimmed.length && !trimmed.at(-1)!.trim()) trimmed.pop();
	if (trimmed.length > 1 && same(trimmed.at(-1), lines[end]) && !inside.has(trimmed.at(-1)!.trim()) && !off(result(start, end, trimmed.slice(0, -1))))
		return { start, end, replacement: trimmed.slice(0, -1), why: `the last line of your new_text is line ${end + 1} already, so it was not written a second time` };
	const head = replacement.findIndex((l) => l.trim());
	if (head >= 0 && head < trimmed.length - 1 && same(replacement[head], lines[start - 2]) && !inside.has(replacement[head]!.trim()) && !off(result(start, end, replacement.slice(head + 1))))
		return { start, end, replacement: replacement.slice(head + 1), why: `the first line of your new_text is line ${start - 1} already, so it was not written a second time` };

	// Several lines sent that stand just outside the range: with them inside it the file holds them once, which is all
	// either reading asks for (adv-focus-r2 T23, T30: lines 63-66 sent again for a range that ended at 62).
	const edge = repeatedEdge(lines, replacement, start, end);
	if (edge) {
		const s = edge.where === "above" ? edge.from : start;
		const e = edge.where === "below" ? edge.to : end;
		if (!off(result(s, e, replacement))) return { start: s, end: e, replacement: [...replacement], why: `your new_text ${edge.where === "above" ? "begins" : "ends"} with lines ${edge.from}-${edge.to}, just ${edge.where} lines ${start}-${end}, so they were not written a second time` };
	}

	if (!broken) return undefined;
	const snapped = snapRange(lines, replacement, start, end, (s, e) => !off(result(s, e, replacement)));
	if (snapped) return { ...snapped, replacement: replacement.map((l, i) => (i === 0 && /^\S/.test(l) ? /^\s*/.exec(lines[snapped.start - 1]!)![0] + l : l)), why: `your new_text begins and ends as lines ${snapped.start}-${snapped.end} do, so those were replaced, not ${start}-${end}` };
	if (inBody) return undefined;
	const fit = rangeFor(lines, replacement.join("\n"), start, end);
	if (!fit) return undefined;
	const held = new Set(replacement.map((l) => l.trim()));
	const code = (from: number, to: number) => lines.slice(from - 1, Math.max(from - 1, to)).filter((l) => /\w/.test(l));
	// Lines the range sent and this one leaves: only braces may be left behind. Lines it takes in besides: new_text holds
	// them, but for two at most (the line the edit is about).
	if (code(start, fit.s - 1).length || code(fit.e + 1, end).length) return undefined;
	if ([...code(fit.s, start - 1), ...code(end + 1, fit.e)].filter((l) => !held.has(l.trim())).length > 2) return undefined;
	return { start: fit.s, end: fit.e, replacement: [...replacement], why: `with lines ${start}-${end} the brackets would not have matched, so lines ${fit.s}-${fit.e}, which your new_text fits, were replaced` };
}

/** The blocks open where 1-based line n begins, outermost first: the line each closes on, and whether it is a type's
 *  body. Comments and strings are blanked, so their braces do not count. */
function blocksAt(lines: readonly string[], n: number): Array<{ type: boolean; close: number }> {
	const text = blankKeepingLines(lines.join("\n"));
	const stack: Array<{ type: boolean; close: number }> = [];
	let found: Array<{ type: boolean; close: number }> | undefined;
	let line = 1;
	let head = "";
	if (n <= 1) return [];
	for (const c of text) {
		if (c === "\n" && ++line === n) found = [...stack];
		if (c === "{") { stack.push({ type: /\b(?:class|record|interface|enum)\s+\w/.test(head), close: 0 }); head = ""; }
		else if (c === "}") { const b = stack.pop(); if (b) b.close = line; head = ""; }
		else head = c === ";" ? "" : head + c;
	}
	return found ?? [];
}

const blankKeepingLines = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, (m) => m.replace(/[^\n]/g, " "));

/** The method a declaration names, from its text up to the `{`. */
const methodHead = (head: string): string | undefined => {
	const m = /^(?:@\w+(?:\s*\([^)]*\))?\s*)*([\w<>[\], .?]+)\s+(\w+)\s*\([^{}]*\)\s*(?:throws\s+[\w.,\s]+)?$/.exec(head.trim());
	return m && !/^(?:if|for|while|switch|catch|synchronized|try)$/.test(m[2]!) && !/^(?:return|new|else|throw)\b/.test(m[1]!) ? m[2] : undefined;
};

/** The methods `text` declares when it is nothing but whole members of a class (methods, and fields between them). */
function wholeMembers(text: string): string[] | undefined {
	const names: string[] = [];
	let depth = 0;
	let head = "";
	for (const c of blankKeepingLines(text)) {
		if (c === "{") {
			if (depth++ === 0) { const name = methodHead(head); if (!name) return undefined; names.push(name); }
		} else if (c === "}") { if (--depth < 0) return undefined; head = ""; }
		else if (depth === 0) {
			if (c === ";" && !/^\s*(?:public|private|protected|static|final)\s/.test(head)) return undefined;
			head = c === ";" ? "" : head + c;
		}
	}
	return depth === 0 && !head.trim() && names.length ? names : undefined;
}

/** A new_text of whole new methods, sent for lines that are not a place for them: most often the last `}` or two of the
 *  class, one brace off (nemotron adv-focus-r5 T4-T12: 60-80 lines sent for lines 90-91, `}` `}`, with the class's `}`
 *  at the end of new_text and the last method's left out. Refused seven times, "no range fits", and the task and its
 *  91-line file were put back). Only one place is right for them and nothing has to go: before the class's own `}`.
 *  Undefined when the file declares one of them already, or the range starts at a declaration (then it is replaced). */
function newMembers(lines: readonly string[], replacement: readonly string[], start: number, end: number): { start: number; end: number; replacement: string[]; why: string } | undefined {
	const lone = (l: string) => !l.trim() || /^\s*}\s*$/.test(l);
	const core = [...replacement];
	while (core.length && lone(core[0]!)) core.shift();
	let names: string[] | undefined;
	while (core.length && !(names = wholeMembers(core.join("\n"))) && lone(core.at(-1)!)) core.pop();
	if (!names) return undefined;
	while (!core.at(-1)!.trim()) core.pop();
	const first = firstCode(lines.slice(start - 1, end));
	if (first >= 0 && declaredName(lines[start - 1 + first]!)) return undefined;
	const has = blankKeepingLines(lines.join("\n"));
	if (names.some((n) => new RegExp(`[\\w>\\]]\\s+${n}\\s*\\([^(){};]*\\)[^(){};]*\\{`).test(has))) return undefined;
	const close = blocksAt(lines, start).filter((b) => b.type).at(-1)?.close;
	if (!close || !/^\s*}\s*$/.test(lines[close - 1]!)) return undefined;
	core[0] = `${/^\s*/.exec(core.at(-1)!)![0]}${core[0]!.trimStart()}`;
	const many = names.length > 1;
	return {
		start: close, end: close,
		replacement: [...(lines[close - 2]?.trim() ? [""] : []), ...core, lines[close - 1]!],
		why: `your new_text is ${many ? "new methods" : "a new method"}, ${names.map((n) => `\`${n}\``).join(", ")}, so ${many ? "they were" : "it was"} added at the end of the class, before its closing \`}\`; ${start === end ? `line ${start} stays as it was` : `lines ${start}-${end} stay as they were`}`,
	};
}

/** A new_text that is one whole method the file declares elsewhere, sent for lines in the middle of another one: only that
 *  method can be meant, since the file cannot hold it twice and has no place for it there (nemotron adv-focus-r41 T36: the
 *  corrected helper of lines 319-333 sent for 103-112, inside a test). Undefined when the file has two of that name, or the
 *  parameters are others. */
function ownMethod(lines: readonly string[], replacement: readonly string[], start: number, end: number): { start: number; end: number; replacement: string[]; why: string } | undefined {
	const names = wholeMembers(replacement.join("\n"));
	const at = firstCode(replacement);
	const named = names?.length === 1 ? new RegExp(`^\\s*(?!return\\b|new\\b|else\\b|throw\\b)[\\w<>[\\], .?]*[\\w>\\]]\\s+${names[0]}\\s*\\([^;]*$`) : undefined;
	if (!names || !named || at < 0 || !named.test(blankForCount(replacement[at]!))) return undefined;
	const first = firstCode(lines.slice(start - 1, end));
	if (first >= 0 && declaredName(lines[start - 1 + first]!)) return undefined;
	const places = lines.flatMap((l, i) => (named.test(blankForCount(l)) ? [i + 1] : []));
	const params = (l: string) => /\(([^)]*)\)/.exec(blankForCount(l))?.[1]?.replace(/\s+/g, " ").trim();
	const from = places[0];
	if (places.length !== 1 || !from || (from >= start && from <= end) || params(lines[from - 1]!) !== params(replacement[at]!)) return undefined;
	let depth = 0;
	let close = 0;
	for (let i = from - 1; i < lines.length && !close; i++) for (const c of blankForCount(lines[i]!)) {
		if (c === "{") depth++;
		else if (c === "}" && --depth === 0) { close = i + 1; break; }
	}
	// The range sent lies inside that method: a part of it, which the other rules read.
	if (!close || (start <= close && end >= from)) return undefined;
	const pad = /^\s*/.exec(lines[from - 1]!)![0];
	// The comment above it goes with it when new_text brings its own.
	let top = from;
	if (at > 0 && replacement.slice(0, at).some((l) => /^\s*(?:\/\/|\/?\*)/.test(l))) while (top > 1 && /^\s*(?:\/\*\*|\*)/.test(lines[top - 2]!)) top--;
	return { start: top, end: close, replacement: replacement.map((l, i) => (i === 0 && /^\S/.test(l) ? pad + l : l)), why: `your new_text is the whole of \`${names[0]}\`, which is at lines ${top}-${close}, so those were replaced; lines ${start}-${end} are inside another method and stay as they were` };
}

/** The range new_text's own first and last lines stand on, near the one sent. The start is the line new_text begins
 *  with, or declares again with other parameters; the end is the line it ends with, or the end sent. Lines taken in
 *  besides must be in new_text, and code left out must not be, so nothing is lost or written twice (nemotron
 *  adv-focus-r4 T20-T24: a method's new first line and the two after it, sent for 14 lines, five refusals; adv-focus-r5
 *  T37, T43: the range began one line early, at the method's declaration). The smallest change wins; a tie is no answer. */
function snapRange(lines: readonly string[], replacement: readonly string[], start: number, end: number, fits: (s: number, e: number) => boolean): { start: number; end: number } | undefined {
	const text = replacement.map((l) => l.trim()).filter(Boolean);
	const [first, last] = [text[0], text.at(-1)];
	if (!first || !last || text.length < 2) return undefined;
	const code = (l: string) => /\w/.test(l);
	const name = declaredName(replacement.find((l) => l.trim())!);
	let starts = lines.flatMap((l, i) => i + 1 >= start - 3 && i + 1 <= end && (code(first) && l.trim() === first || !!name && declaredName(l) === name) ? [i + 1] : []);
	const held = new Set(text);
	// The line the edit changes is the first one: the one line near by that new_text's first line keeps almost whole.
	if (!starts.length && code(first)) {
		const near = lines.flatMap((l, i) => (i + 1 >= start - 3 && i + 1 <= end && keepsMost(l.trim(), first) ? [i + 1] : []));
		if (near.length === 1) { starts = near; held.add(lines[near[0]! - 1]!.trim()); }
	}
	const found: Array<{ start: number; end: number; moved: number }> = [];
	for (const s of starts) for (let e = Math.max(s, start); e <= Math.min(lines.length, end + 3); e++) {
		const ends = lines[e - 1]!.trim() === last && (code(last) || e >= end);
		if (!ends && e !== end || e === end && s === start) continue;
		const taken = [...lines.slice(s - 1, Math.max(s, start) - 1), ...lines.slice(end, Math.max(e, end))];
		const left = [...lines.slice(start - 1, Math.max(s, start) - 1), ...lines.slice(e, Math.max(e, end))];
		if (taken.some((l) => code(l) && !held.has(l.trim())) || left.some((l) => code(l) && held.has(l.trim()))) continue;
		if (name && left.some((l) => declaredName(l) === name)) continue;
		if (fits(s, e)) found.push({ start: s, end: e, moved: Math.abs(s - start) + Math.abs(e - end) });
	}
	found.sort((a, b) => a.moved - b.moved);
	return found.length && found[1]?.moved !== found[0]!.moved ? { start: found[0]!.start, end: found[0]!.end } : undefined;
}

/** `now` is `was` with something put in, taken out or changed at one place, and at least four fifths of the shorter one kept. */
function keepsMost(was: string, now: string): boolean {
	const n = Math.min(was.length, now.length);
	return n >= 12 && was !== now && lineLikeness(was, now) * Math.max(was.length, now.length) >= n * 0.8;
}

/** How many lines at the start of new_text are the lines just above the range, or at its end the lines just below it: two
 *  or more, one of them code, is a range that starts too late or ends too early. The brackets can still add up
 *  (nemotron adv-focus-r3 T13: `// Apply sorting` and `if ("size".equals(sortMode)) {` written a second time under
 *  themselves; four refused edits and a task set aside came of it). */
export function repeatedEdge(lines: readonly string[], replacement: readonly string[], start: number, end: number): { where: "above" | "below"; from: number; to: number } | undefined {
	const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((l, i) => l.trim() === b[i]!.trim()) && a.some((l) => l.trim().length >= 12 && /\w/.test(l) && !/^\s*(?:\/\/|\/?\*)/.test(l));
	const old = lines.slice(start - 1, end).map((l) => l.trim());
	// Lines the range holds as well are being moved or kept, not copied.
	const isNew = (block: readonly string[]) => !old.includes(block.find((l) => /\w/.test(l))!.trim());
	for (let k = Math.min(8, replacement.length - 1); k >= 2; k--) {
		if (start - 1 >= k && same(replacement.slice(0, k), lines.slice(start - 1 - k, start - 1)) && isNew(replacement.slice(0, k))) return { where: "above", from: start - k, to: start - 1 };
		if (end + k <= lines.length && same(replacement.slice(-k), lines.slice(end, end + k)) && isNew(replacement.slice(-k))) return { where: "below", from: end + 1, to: end + k };
	}
	return undefined;
}

/** A new_text of nothing but `}` lines asks for the range to go, and only miscounts the braces to keep (nemotron
 *  adv-focus-r1: `}` `}` for a stray empty method, refused in six forms over 25 turns). The lines are taken out and exactly
 *  the braces they closed stay; a range that ends inside an empty block takes its `}` too. Undefined when the braces are
 *  right already, or the block the range opens holds code. */
export function braceOnlyEdit(file: string, lines: readonly string[], replacement: readonly string[], start: number, end: number): { end: number; replacement: string[] } | undefined {
	const lone = (l: string) => /^\s*}\s*$/.test(l);
	if (!BRACKET_CHECKED.test(file) || !replacement.some(lone) || !replacement.every((l) => lone(l) || !l.trim())) return undefined;
	const off = (ls: readonly string[]) => { const b = bracketBalance(ls.join("\n")); return b.brace !== 0 || b.paren !== 0 || b.square !== 0 || b.openStrings !== 0; };
	if (off(lines) || !off([...lines.slice(0, start - 1), ...replacement, ...lines.slice(end)])) return undefined;
	let e = end;
	let open = unmatched(lines.slice(start - 1, e)).opens.length;
	while (open > 0 && e < lines.length && (lone(lines[e]!) || !lines[e]!.trim())) {
		if (lone(lines[e]!)) open--;
		e++;
	}
	if (open) return undefined;
	const old = lines.slice(start - 1, e);
	// Nothing but braces in the range: which one is meant is not known.
	if (old.every((l) => lone(l) || !l.trim())) return undefined;
	const kept = unmatched(old).closes.map((n) => `${" ".repeat(n)}}`);
	return off([...lines.slice(0, start - 1), ...kept, ...lines.slice(e)]) ? undefined : { end: e, replacement: kept };
}

/** What the `}` on 1-based line n closes, from the line that opened it: `class Row`, `the Row constructor`, `method
 *  readCsv`, or undefined when the line is not a lone `}` or the opener names nothing. */
function closesBlock(lines: readonly string[], n: number): string | undefined {
	if (!/^\s*}\s*$/.test(lines[n - 1] ?? "")) return undefined;
	let depth = 0;
	for (let i = n - 1; i >= 0; i--) {
		const b = bracketBalance(blankForCount(lines[i]!));
		depth += b.brace;
		if (depth > 0) return undefined;
		if (depth === 0 && i < n - 1 && b.brace > 0) {
			const l = blankForCount(lines[i]!);
			const type = /\b(class|record|interface|enum)\s+(\w+)/.exec(l);
			if (type) return `${type[1]} \`${type[2]}\``;
			const m = /(\w+)\s*\([^)]*\)?\s*(?:throws\s+[\w.,\s]+)?\{\s*$/.exec(l);
			if (m && !/^(?:if|for|while|switch|catch|synchronized|try)$/.test(m[1]!)) {
				const enclosing = lines.slice(0, i).reverse().map((x) => /\b(?:class|record|enum)\s+(\w+)/.exec(x)?.[1]).find(Boolean);
				return enclosing === m[1] ? `the \`${m[1]}\` constructor` : `method \`${m[1]}\``;
			}
			return undefined;
		}
	}
	return undefined;
}

/** Text with string literals and comments blanked, for counting brackets that are code. */
function blankForCount(text: string): string {
	return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, (m) => " ".repeat(m.length));
}

/**
 * The message for an edit whose old_text and new_text arrived identical. When old_text is in the file it is a
 * no-op; when it is not, but a line of the file reads as old_text once its `"` characters are dropped, both strings
 * were cut where the model wrote an unescaped `"` (nemotron adv-v10-plan-r30 T4–T7: old_text and new_text both
 * arrived as `System.out.printf([%s](%s),%s,%.2f %s\n` for the line `System.out.printf("[%s](%s),%s,%.2f %s\n", …`,
 * the change after the format string never reached the tool, and "put the corrected text in new_text" was sent three
 * times about text the model had written). `line` is that line's number, for the caller to show numbered.
 */
export function identicalEditMessage(label: string, content: string, oldText: string): { message: string; line?: number } {
	if (findMatches(content, oldText).length > 0) return { message: `${label}: old_text and new_text are identical, so this edit changes nothing. Put the corrected text in new_text.` };
	const want = oldText.replace(/"/g, "").trim();
	if (want.length >= 8) {
		const lines = content.split("\n");
		const hits = lines.map((l, i) => ({ l, i })).filter(({ l }) => l.includes('"') && l.replace(/"/g, "").includes(want));
		if (hits.length === 1) {
			const n = hits[0]!.i + 1;
			return {
				line: n,
				message: `${label}: old_text and new_text arrived identical, and both lack the \`"\` characters of line ${n}. The text was cut at a \`"\` that was not escaped, so the change you wrote after it never reached the tool (this is not a no-op on your side). Nothing was written. Send the change with replace_lines: start_line ${n}, end_line ${n}, new_text the whole new line, with every \`"\` inside it written as \\" in the call's JSON.`,
			};
		}
	}
	return { message: `${label}: old_text and new_text are identical, so this edit changes nothing (and old_text is not in the file as written). Put the corrected text in new_text.` };
}
