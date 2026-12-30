/**
 * What a failing output check's printed line has wrong, value by value, and where that value comes from (vscode-free).
 *
 * adv-solar-v10-plan-r1: the no-argument run printed `[alpha]](https://github.com/acme/alpha),alpha],512.00 KB` where
 * `[alpha](https://github.com/acme/alpha),alpha,512.00 KB` belongs. The next move said "change the code so it does
 * what r1 says", and solar rewrote the (correct) print line five times, the last time with a placeholder URL. The bug
 * was in the new `.xlsx` path, which parsed ExcelReader's printed lines and kept a `]` in the name; the same rows
 * printed right from `.csv`. Both facts were in the harness's own check results.
 */
import { programStartedBy } from "../../languages";

/** The most similar printed line to an expected one, when they are close enough to be the same row. */
export function closestLine(want: string, printed: readonly string[]): string | undefined {
	let best: { l: string; d: number } | undefined;
	for (const l of printed) {
		if (Math.abs(l.length - want.length) > Math.max(8, want.length * 0.3)) continue;
		const d = distance(want, l);
		if (!best || d < best.d) best = { l, d };
	}
	return best && best.d > 0 && best.d <= Math.max(3, want.length * 0.25) ? best.l : undefined;
}

function distance(a: string, b: string): number {
	const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		let diag = prev[0]!;
		prev[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const tmp = prev[j]!;
			prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
			diag = tmp;
		}
	}
	return prev[b.length]!;
}

const WORD = /[\w .@:/-]/;

/** The values that differ between an expected and a printed line, as `{got, want}` pairs: the word around each
 *  differing run of characters, in each line (`alpha]` for `alpha`). */
export function valueDiffs(want: string, got: string): Array<{ got: string; want: string }> {
	// Character LCS, then the differing runs.
	const n = want.length;
	const m = got.length;
	const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
	for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = want[i] === got[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
	const runs: Array<{ wi: number; we: number; gi: number; ge: number }> = [];
	let i = 0;
	let j = 0;
	let cur: { wi: number; we: number; gi: number; ge: number } | undefined;
	while (i < n || j < m) {
		if (i < n && j < m && want[i] === got[j]) {
			if (cur) {
				runs.push(cur);
				cur = undefined;
			}
			i++;
			j++;
		} else if (j < m && (i >= n || dp[i]![j + 1]! >= dp[i + 1]![j]!)) {
			cur ??= { wi: i, we: i, gi: j, ge: j };
			cur.ge = ++j;
		} else {
			cur ??= { wi: i, we: i, gi: j, ge: j };
			cur.we = ++i;
		}
	}
	if (cur) runs.push(cur);
	// Grow each run to the word around it, in both lines.
	const grow = (s: string, a: number, b: number, back = false) => {
		// A run of punctuation alone (an extra `]`) takes the word before it, so both sides name something.
		if (back) while (a > 0 && !WORD.test(s[a - 1]!)) a--;
		while (a > 0 && WORD.test(s[a - 1]!)) a--;
		while (b < s.length && WORD.test(s[b]!)) b++;
		return s.slice(a, b).trim();
	};
	const wordy = (x: string) => /\w/.test(x);
	const out: Array<{ got: string; want: string }> = [];
	for (const r of runs) {
		let pair = { got: grow(got, r.gi, r.ge), want: grow(want, r.wi, r.we) };
		if (!wordy(pair.got) || !wordy(pair.want)) pair = { got: grow(got, r.gi, r.ge, true), want: grow(want, r.wi, r.we, true) };
		if (pair.got !== pair.want && !out.some((x) => x.got === pair.got && x.want === pair.want)) out.push(pair);
	}
	return out.slice(0, 4);
}

/** The data files a run command passes after its main class, else the default input when it passes none. */
export function inputsOf(command: string, defaultInput?: string): string[] {
	const last = command.split(/\s+&&\s+/).pop() ?? command;
	const jar = /\s-jar\s+\S+\s*(.*)$/.exec(last)?.[1];
	// Whatever package the program is in: only `com.…` was read, so any other project had no input kinds to compare.
	const name = jar === undefined ? programStartedBy(last)?.name : undefined;
	const args = (jar ?? (name ? new RegExp(`(?:^|[\\s.])${name}(?=\\s|$)(.*)$`).exec(last)?.[1] : undefined) ?? "").split(/\s+/).filter((a) => a && !a.startsWith("-") && /\.\w{2,5}$/.test(a));
	return args.length ? args : defaultInput ? [defaultInput] : [];
}

const ext = (p: string) => p.split(".").pop()!.toLowerCase();

export interface MismatchCause {
	/** The expected line, the printed line, and what differs. */
	want: string;
	got: string;
	diffs: Array<{ got: string; want: string }>;
	/** Another check that printed the expected line exactly, from inputs of another file type. */
	rightIn?: { command: string; ext: string };
	wrongExt?: string;
}

/** For a failing output check: the first expected line the output has a near copy of, what differs in it, and, when
 *  another check printed that line right from another input type, the two input types. */
export function mismatchCause(
	failing: { command: string; missing: readonly string[]; printed: readonly string[] },
	others: ReadonlyArray<{ command: string; output: string }>,
	defaultInput?: string,
): MismatchCause | undefined {
	for (const want of failing.missing) {
		const got = closestLine(want, failing.printed);
		if (!got) continue;
		const diffs = valueDiffs(want, got);
		if (!diffs.length) continue;
		const mine = [...new Set(inputsOf(failing.command, defaultInput).map(ext))];
		// A run on another kind of input tells the most: the no-argument run reads the default file, the same kind as the
		// failing one, and hid that every .csv run printed these rows right (nemotron adv-focus-r3).
		const printedRight = others.filter((o) => o.output.split("\n").some((l) => l.trim() === want.trim()));
		const right = printedRight.find((o) => { const e = inputsOf(o.command, defaultInput).map(ext); return e.length > 0 && !e.some((x) => mine.includes(x)); }) ?? printedRight[0];
		const theirs = right ? [...new Set(inputsOf(right.command, defaultInput).map(ext))] : [];
		const differ = mine.length === 1 && theirs.length >= 1 && !theirs.includes(mine[0]!);
		return { want, got, diffs, ...(right && differ ? { rightIn: { command: right.command, ext: theirs.join("/") }, wrongExt: mine[0] } : {}) };
	}
	return undefined;
}

/** A line of source that prints rows: a print call whose string literal starts the way the expected row starts. */
export interface RowPrinter {
	file: string;
	line: number;
	text: string;
	/** The run wrote this file (its own code), as opposed to a file it kept unchanged. */
	own: boolean;
}

/** The print calls in these files whose leading literal matches how `row` starts (`[%s](%s)…` for `[alpha](…)`). */
export function rowPrinters(row: string, files: ReadonlyArray<{ path: string; lines: readonly string[]; own: boolean }>): RowPrinter[] {
	const lead = /^[^\w]+/.exec(row)?.[0] ?? "";
	const markdown = row.includes("](");
	const out: RowPrinter[] = [];
	const loose: RowPrinter[] = [];
	for (const f of files) {
		f.lines.forEach((l, i) => {
			if (!/\b(?:printf|println|print|format)\s*\(/.test(l) || /^\s*(?:\/\/|\*)/.test(l)) return;
			const lit = /"((?:[^"\\]|\\.)*)"/.exec(l)?.[1];
			const byLead = lit !== undefined && (markdown ? lit.includes("](") : !!lead && lit.startsWith(lead));
			// A print whose whole statement, read as a pattern, prints this row: a concatenation
			// (`println(row.githuburl + "," + row.reponame + "," + row.filesizeBytes)`, nemotron adv-v10-plan-r27, whose
			// csv row has no leading literal) or a printf continued on the next line.
			const byPattern = !byLead && /^\s*System\.out\./.test(l) && (() => {
				const p = printPattern(statementAt(f.lines, i + 1));
				return !!p && p.args.length >= 2 && p.literal.length >= 2 && p.pattern.test(row);
			})();
			if (byLead) out.push({ file: f.path, line: i + 1, text: l.trim(), own: f.own });
			else if (byPattern) loose.push({ file: f.path, line: i + 1, text: l.trim(), own: f.own });
		});
	}
	// A pattern match is loose (`a + "," + b + "," + c` matches any three-field line, a markdown row too): it counts
	// only where no print's literal names the row's shape.
	return out.length ? out : loose;
}

/** The statement that starts at line `n` (1-based), joined across lines until its parentheses close at a `;` (at most
 *  8 lines): a printf whose arguments continue on the next line (nemotron adv-v10-plan-r30 line 114). */
export function statementAt(lines: readonly string[], n: number): string {
	let text = "";
	let depth = 0;
	for (let i = n - 1; i < Math.min(lines.length, n + 7); i++) {
		const l = lines[i]!;
		text += (text ? " " : "") + l.trim();
		for (const ch of l.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, "")) {
			if (ch === "(") depth++;
			else if (ch === ")") depth--;
		}
		if (depth <= 0 && /;\s*(?:\/\/.*)?$/.test(l)) break;
	}
	return text;
}

/** A print statement read as the line it prints: a regex with one group per argument, the argument expressions, and the
 *  literal text. Covers `printf("fmt", args)`, `println(String.format("fmt", args))` and concatenation
 *  (`println(a + "," + b)`). Undefined for anything else. */
export function printPattern(stmt: string): { pattern: RegExp; args: string[]; literal: string } | undefined {
	const call = /\bSystem\.(?:out|err)\.(printf|println|print)\s*\(/.exec(stmt);
	if (!call) return undefined;
	const inner = argumentText(stmt, call.index + call[0].length);
	return inner === undefined ? undefined : textPattern(inner, call[1] === "printf");
}

/** The same for the text itself, whatever takes it: a concatenation, a `String.format(…)`, or (`format`) the arguments
 *  of a formatting call. */
export function textPattern(inner: string, format = false): { pattern: RegExp; args: string[]; literal: string } | undefined {
	const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const unq = (s: string) => s.replace(/\\n|%n/g, "").replace(/\\(.)/g, "$1");
	const fromFormat = (args: string[]): { pattern: RegExp; args: string[]; literal: string } | undefined => {
		const fmt = /^"((?:[^"\\]|\\.)*)"$/.exec(args[0]?.trim() ?? "")?.[1];
		if (fmt === undefined) return undefined;
		const parts = fmt.replace(/\\n|%n/g, "").split(/(%[-#+ 0,(]*\d*(?:\.\d+)?[sdfxXeEgGcb])/);
		const literal = parts.filter((_, i) => i % 2 === 0).map(unq).join("");
		return { pattern: new RegExp(`^${parts.map((p, i) => (i % 2 ? "(.*?)" : esc(unq(p)))).join("")}$`), args: args.slice(1).map((a) => a.trim()), literal };
	};
	if (format) return fromFormat(splitTopLevel(inner));
	const fmt = /^String\.format\s*\(/.exec(inner.trim());
	if (fmt) {
		const f = argumentText(inner.trim(), fmt[0].length);
		return f === undefined ? undefined : fromFormat(splitTopLevel(f));
	}
	const pieces = splitTopLevel(inner, "+").map((p) => p.trim()).filter(Boolean);
	if (pieces.length < 2) return undefined;
	const args: string[] = [];
	let pattern = "";
	let literal = "";
	for (const p of pieces) {
		const lit = /^"((?:[^"\\]|\\.)*)"$/.exec(p)?.[1];
		if (lit !== undefined) { pattern += esc(unq(lit)); literal += unq(lit); }
		else { pattern += "(.*?)"; args.push(p); }
	}
	return { pattern: new RegExp(`^${pattern}$`), args, literal };
}

/** The text between the `(` that ends at `from` and its matching `)`. */
export function argumentText(s: string, from: number): string | undefined {
	let depth = 1;
	let quote: string | undefined;
	for (let i = from; i < s.length; i++) {
		const ch = s[i]!;
		if (quote) {
			if (ch === "\\") i++;
			else if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === "(") depth++;
		else if (ch === ")" && --depth === 0) return s.slice(from, i);
	}
	return undefined;
}

const PLACEHOLDER = /\/\/.*\b(?:for now|simplified|placeholder|todo|stub|temporary|hack)\b/i;

/** Bytes of a size as printed (`1536.00 KB`, `1.50 MB`, `524288`), base 1024; undefined when it is not one. */
export function sizeBytes(text: string): number | undefined {
	const m = /^(\d+(?:\.\d+)?)\s*([KMGT]?B)?$/i.exec(text.trim());
	if (!m) return undefined;
	return Number(m[1]) * 1024 ** ({ B: 0, KB: 1, MB: 2, GB: 3, TB: 4 }[(m[2] ?? "B").toUpperCase() as "B"] ?? 0);
}

/** Only report equivalent units when both spellings resolve to exactly the same safe integer byte count. */
export function sameSize(a: string, b: string): number | undefined {
	const x = sizeBytes(a);
	const y = sizeBytes(b);
	if (x === undefined || y === undefined || a.trim() === b.trim()) return undefined;
	const unit = (s: string) => /[kmgt]?b$/i.exec(s.trim())?.[0]?.toUpperCase() ?? "B";
	return x === y && Number.isSafeInteger(x) && unit(a) !== unit(b) ? x : undefined;
}

const UNITS = ["B", "KB", "MB", "GB", "TB"];

/** What the wrong sizes of several rows have in common, when one number explains them all: the same factor, or a number
 *  that is always in one unit beside a unit that varies. nemotron adv-focus-r25 T24-T31: `0.50 B`, `1.50 KB` and
 *  `2048.00 MB` for `512.00 KB`, `1.50 MB` and `2.00 GB` were each named, not that every number was the size in MB, and
 *  eight turns went to the parser. Rows are paired by the text before their size, so nothing is guessed. */
export function sizeScale(missing: readonly string[], printed: readonly string[]): string {
	const size = (l: string) => /^(.*?)(?<![\w.])(\d+(?:\.\d+)?)\s*([KMGT]?B)$/.exec(l.trim());
	const rows = [...new Set(missing)].flatMap((want) => {
		const w = size(want);
		if (!w || !/\w/.test(w[1]!)) return [];
		const g = printed.map(size).find((x) => x && x[1] === w[1] && x[0] !== w[0]);
		// Two decimals: a number this small says nothing about its scale.
		return g && Number(g[2]) >= 0.1 ? [{ bytes: sizeBytes(`${w[2]} ${w[3]}`)!, n: Number(g[2]), unit: g[3]!, got: sizeBytes(`${g[2]} ${g[3]}`)! }] : [];
	});
	if (rows.length < 2) return "";
	const near = (x: number, y: number) => Math.abs(x / y - 1) < 0.01;
	const same = (xs: number[]) => xs.every((x) => near(x, xs[0]!));
	const factor = rows.map((r) => r.bytes / r.got);
	const text = (f: number) => (near(f, Math.round(f)) ? Math.round(f).toLocaleString("en-US") : f.toFixed(2));
	if (same(factor)) return near(factor[0]!, 1) ? "" : ` All ${rows.length} of these sizes are ${factor[0]! > 1 ? `${text(factor[0]!)} times too small` : `${text(1 / factor[0]!)} times too large`}: one conversion is missing or done twice, for every row.`;
	const scale = rows.map((r) => r.bytes / r.n);
	const unit = same(scale) ? UNITS.findIndex((_, i) => near(scale[0]!, 1024 ** i)) : -1;
	return unit < 0 ? "" : ` In all ${rows.length} of these rows the number is the size in ${unit ? UNITS[unit] : "bytes"}, while the unit printed after it says ${[...new Set(rows.map((r) => r.unit))].join(", ")}: the code that divides the number and the code that picks its unit do not agree. Divide and pick the unit in the same loop.`;
}

/** The sentence for the request: what the harness measured, and a cause only where it is certain.
 *  - The values that differ; two sizes that are the same number of bytes are named as the unit only.
 *  - The run's own print call for these rows, quoted, leading when it is marked as a placeholder.
 *  - "The print code is right" only when the row printed right through the run's own print call: nemotron
 *    adv-v10-plan-r26's .xlsx rows were printed by ExcelReader itself (unchanged) and its .csv rows by the run's
 *    `printf(..., filesize / 1024, "KB"); // simplified for now`, and twelve turns went to the CSV reader on that claim. */
export function renderMismatch(c: MismatchCause, readers: readonly string[] = [], printers: readonly RowPrinter[] = [], captured = false, trace?: string): string {
	const units = c.diffs.map((d) => ({ d, bytes: sameSize(d.got, d.want), double: printedAsDouble(d.got, d.want) }));
	const vals = units.map(({ d, bytes, double }) => (double
		? `\`${d.got}\` where \`${d.want}\` belongs (the same number printed as a Java double: the value is right; print it as a whole number, with \`%.0f\` while it is a \`double\`)`
		: bytes !== undefined ? `\`${d.got}\` where \`${d.want}\` belongs (the same ${bytes} bytes: the value is right, the unit is wrong)` : `\`${d.got}\` where \`${d.want}\` belongs`)).join(", ");
	const limit = c.diffs.some(({ got, want }) => got.trim() === "2147483647" && /^\d+$/.test(want.trim()) && Number(want) > 2147483647)
		? " The printed value is the signed 32-bit maximum. Check for narrowing casts and 32-bit return types before printing. Keep the calculation and return value in 64 bits." : "";
	const head = ` The row prints as \`${c.got}\` where \`${c.want}\` belongs: ${vals}.${limit}`;
	// Every difference is the right value in the wrong form: the line that prints it picks the form.
	const unitOnly = units.length > 0 && units.every((u) => u.bytes !== undefined || u.double);
	const own = printers.filter((p) => p.own);
	const kept = printers.filter((p) => !p.own);
	const quote = (p: RowPrinter) => `${p.file.split("/").pop()} line ${p.line}: \`${p.text.slice(0, 200)}\``;
	const flagged = own.filter((p) => PLACEHOLDER.test(p.text));
	const other = c.rightIn && kept.length ? ` The same row prints right from .${c.rightIn.ext} input, but ${[...new Set(kept.map((p) => p.file.split("/").pop()))].join(", ")} prints those rows itself (unchanged), so that says nothing about your code.` : "";
	if (flagged.length) return `${head}${other} Your code prints these rows at ${flagged.slice(0, 2).map(quote).join("; ")}, which is marked as a placeholder. Replace it with the real code${unitOnly ? " that picks the unit" : ""}.`;
	// Where the value is made, when the harness can follow it back from the print call: the print line alone points away
	// from a value that went wrong earlier (r28).
	// The same row printed right from another input type through the run's own code: the print code is right, and
	// that fact leads, before the trace (r30: the trace branch dropped it, and the model kept testing repos.csv).
	const cross = c.rightIn && c.wrongExt && !unitOnly && (own.length || captured) && !kept.length
		? ` \`${shortCmd(c.rightIn.command)}\` prints this row right from .${c.rightIn.ext} input; the failure is with .${c.wrongExt} input, so the value goes wrong where .${c.wrongExt} rows are read, not in the lines both share.`
		: "";
	if (own.length && trace && !unitOnly) return `${head}${other}${cross} Your code prints these rows at ${quote(own[0]!)}.${trace}`;
	if (own.length && (kept.length || !c.rightIn || unitOnly)) return `${head}${other} Your code prints these rows at ${own.slice(0, 3).map(quote).join("; ")}.${unitOnly ? ` The value reaches it right; that line picks the ${units.some((u) => u.double) ? "form" : "unit"}.` : ""}`;
	// The rows of both inputs reach the output through the run's code: its own print call, or (when it captures the
	// unchanged reader's System.out) the code that re-prints what it captured.
	if (!c.rightIn || !c.wrongExt || unitOnly || !(own.length || captured)) return head;
	const files = readers.length ? ` (${readers.map((r) => r.split("/").pop()).join(", ")})` : "";
	return `${head} The same row prints right from .${c.rightIn.ext} input through the same code, so the print code is right; the difference comes from how .${c.wrongExt} rows are read${files}. Fix the value there, not the line that prints it.`;
}

/** A whole number printed as a Java double (`2.147483648E9`, `524288.0` for `2147483648`, `524288`): nemotron
 *  adv-v10-plan-r27's csv rows concatenated a double field. */
export function printedAsDouble(got: string, want: string): boolean {
	if (!/^-?\d+$/.test(want.trim()) || !/^-?\d+(?:\.\d+)?(?:E[+-]?\d+|\.0)$/i.test(got.trim())) return false;
	return Number(got) === Number(want);
}

/** A command's last segment without its classpath argument, for quoting. */
function shortCmd(command: string): string {
	const last = command.split(/\s+&&\s+/).pop() ?? command;
	return last.replace(/\s+-(?:cp|classpath)\s+("[^"]*"|'[^']*'|\S+)/, "").replace(/\s+2>&1\s*$/, "").trim().slice(0, 90);
}

/** One assignment on the path from a print call's argument back to where the value was made. */
export interface TraceStep {
	line: number;
	text: string;
}

/** The path of one printed value back through the file: the print call's argument that printed `value` (a printf
 *  placeholder matched against the printed `row`), then each assignment of the variable it names (`formatted` ←
 *  `formatSize(size)` ← `size = parseSizeToBytes(row[2])`), up to 4 steps. `source` is the deepest call of a method the
 *  file declares, with that method's declaration line. Undefined when the print call is not a printf the row matches.
 *  nemotron adv-v10-plan-r28 T17-T24: Next quoted only the print line, the value went wrong two calls earlier, and the
 *  model read the print site three times. */
export interface TraceStop {
	/** The expression the trace could not follow. */
	expr: string;
	/** The line it was on. */
	line: number;
	/** Why, in words: what the model would have to look at. */
	reason: string;
}

export interface ValueTrace {
	steps: TraceStep[];
	/** The deepest call of a method the file declares, with that method's declaration line. */
	source?: { method: string; call: string; line: number; declared: number };
	/** Every method of the file the value passed through, from the print call back; the last one is `source`. */
	calls: Array<{ method: string; call: string; line: number; declared: number }>;
	/** Set when the trace could not reach where the value is made: then `source` is only the last call it passed. */
	stopped?: TraceStop;
}

export function traceValue(lines: readonly string[], printLine: number, row: string, value: string, prefer?: RegExp): ValueTrace | undefined {
	// The print statement, joined across its lines, read as the row it prints (printf, String.format, concatenation).
	const print = printPattern(statementAt(lines, printLine));
	if (!print) return undefined;
	const args = print.args;
	const m = print.pattern.exec(row);
	if (!m) return undefined;
	// The argument that printed the value; a size printed through `%.2f %s` is traced through its number (`0.50` of
	// `0.50 KB`, nemotron adv-v10-plan-r30 line 114).
	let index = m.slice(1).findIndex((g) => g === value);
	if (index < 0) {
		const num = /^-?\d+(?:\.\d+)?(?:E\d+)?/i.exec(value.trim())?.[0];
		index = num ? m.slice(1).findIndex((g) => g === num) : -1;
	}
	if (index < 0 || !args[index]) return undefined;
	// A declaration line: its parameter list open to the end of the line, or closed and followed by the body's `{`
	// (one-line methods, `static String fmt(long b) { return …; }`).
	const declared = (name: string) => lines.findIndex((l) => new RegExp(`^\\s*(?:(?:public|private|protected|static|final|synchronized)\\s+)*[\\w<>\\[\\], ]+\\s+${name}\\s*\\((?:[^;]*$|[^)]*\\)\\s*(?:throws[^{]*)?\\{)`).test(l)) + 1;
	// The method whose body holds line `n` (1-based): its declaration line and parameter names.
	const enclosing = (n: number): { line: number; name: string; params: string[] } | undefined => {
		for (let i = n - 2; i >= 0; i--) {
			const d = /^\s*(?:(?:public|private|protected|static|final|synchronized)\s+)*[\w<>\[\], ]+\s+(\w+)\s*\(([^)]*)\)\s*(?:throws[^{]*)?\{?\s*$/.exec(lines[i]!);
			if (d && !/^(if|for|while|switch|catch|return|new)$/.test(d[1]!)) return { line: i + 1, name: d[1]!, params: d[2]!.split(",").map((p) => p.trim().split(/\s+/).pop()!).filter(Boolean) };
		}
		return undefined;
	};
	// The branch the failing input's rows go through: the method is named for its type (`parseCSV`), or is called right
	// below a line that names it (`case ".csv":`).
	const inBranch = (n: number): boolean => {
		const home = enclosing(n);
		if (!home || !prefer) return false;
		if (home.name.split(/(?<=[a-z0-9])(?=[A-Z])|_/).some((w) => prefer.test(w) || prefer.test(`.${w}`))) return true;
		return lines.some((l, i) => prefer.test(l) && lines.slice(i, i + 3).some((x) => new RegExp(`\\b${home.name}\\s*\\(`).test(x)));
	};
	/** The one call that passes this row's argument `index` to a method or constructor of the file. */
	const passedBy = (name: string, index: number): { line: number; text: string; arg: string } | undefined => {
		const decl = declared(name);
		const calls = lines.flatMap((l, i) => {
			if (i + 1 === decl || /^\s*(?:\/\/|\*|\/\*)/.test(l)) return [];
			const hit = new RegExp(`(new\\s+)?(?<![\\w.])${name}\\s*\\(`).exec(l);
			if (!hit) return [];
			// `RowData(String url, …) {` is the constructor itself.
			if (!hit[1] && /^[A-Z]/.test(name)) return [];
			const stmt = statementAt(lines, i + 1);
			const inner = argumentText(stmt, stmt.indexOf("(", stmt.search(new RegExp(`(?<![\\w.])${name}\\s*\\(`))) + 1);
			const arg = inner === undefined ? undefined : splitTopLevel(inner)[index]?.trim();
			return arg ? [{ line: i + 1, text: l.trim(), arg }] : [];
		});
		if (calls.length <= 1) return calls[0];
		const mine = calls.filter((c) => inBranch(c.line));
		return mine.length === 1 ? mine[0] : undefined;
	};
	/** The record of this file that has a component of this name, and its place. */
	const component = (name: string): { name: string; index: number } | undefined => {
		for (let i = 0; i < lines.length; i++) {
			const r = /^\s*(?:(?:public|private|protected|static|final)\s+)*record\s+(\w+)\s*(?:<[^>]*>)?\s*\(/.exec(lines[i]!);
			if (!r) continue;
			const text = lines.slice(i, i + 12).join(" ");
			const index = splitTopLevel((argumentText(text, text.indexOf("(") + 1) ?? "").replace(/<[^<>()]*>/g, "")).findIndex((p) => p.trim().split(/\s+/).pop() === name);
			if (index >= 0) return { name: r[1]!, index };
		}
		return undefined;
	};
	const steps: TraceStep[] = [];
	let source: ValueTrace["source"];
	const calls: ValueTrace["calls"] = [];
	let stopped: TraceStop | undefined;
	let expr = args[index]!.trim();
	let at = printLine;
	const stop = (reason: string) => { stopped = { expr, line: at, reason }; };
	for (let depth = 0; ; depth++) {
		if (depth >= 9) { stop("the trace stops after 9 steps"); break; }
		const callee = /^(\w+)\s*\((.*)\)$/.exec(expr);
		if (callee && declared(callee[1]!) > 0) {
			source = { method: callee[1]!, call: expr, line: at, declared: declared(callee[1]!) };
			calls.push(source);
			const callArgs = splitTopLevel(callee[2]!).map((a) => a.trim()).filter(Boolean);
			const inner = callArgs.find((a) => /^\w+(?:\.\w+)?$/.test(a) && !/^\d/.test(a));
			if (!inner) {
				// A call on literals or input elements (`row[2]`, the split input row): the value is made here, by this
				// method on those arguments. An argument that is itself a call (`s.trim()`) is not followed: say so.
				const computed = callArgs.find((a) => /\w\s*\(/.test(a));
				if (computed) stop(`its argument \`${computed}\` is not followed further`);
				break;
			}
			expr = inner;
		}
		// A field (`row.filesizeBytes`): its assignments anywhere in the file. With several, the one in the branch for
		// the failing input's type (`prefer`: ExcelReader/.xlsx above it), else the trace stops and says so
		// (nemotron adv-v10-plan-r30 T14–T27: the trace stopped at `formatSize(row.filesizeBytes)`, right for .csv rows,
		// while the .xlsx branch set the field from `rest.substring(commaIdx + 1)`, which kept `alpha,512.00 KB`).
		const field = /^\w+\.(\w+)(?:\(\))?$/.exec(expr);
		if (field) {
			// A record's component is whatever the code that made the record passed.
			const made = component(field[1]!);
			if (made) {
				const from = passedBy(made.name, made.index);
				if (!from) { stop(`\`${field[1]}\` is given to \`new ${made.name}(…)\`, and the trace cannot tell which call made this row`); break; }
				steps.push({ line: from.line, text: from.text });
				at = from.line;
				expr = from.arg;
				continue;
			}
			if (expr.endsWith("()")) break;
			const assign = new RegExp(`\\.${field[1]}\\s*=(?!=)\\s*(.+?);`);
			const sites = lines.map((l, i) => ({ l, i })).filter(({ l }) => assign.test(l) && !/^\s*(?:\/\/|\*)/.test(l));
			const ctor = lines.findIndex((l) => new RegExp(`\\bthis\\.${field[1]}\\s*=`).test(l));
			// With several sites, the one nearest below a line naming the failing input's type (within 40 lines): the
			// branch that type's rows go through. The last site with any such line above it picked the .csv branch
			// below an .xlsx one.
			const near = (i: number) => { for (let k = i - 1; k >= Math.max(0, i - 40); k--) if (prefer!.test(lines[k]!)) return i - k; return Infinity; };
			const pick = sites.length === 1 ? sites[0] : prefer ? sites.map((s) => ({ s, d: near(s.i) })).filter((x) => x.d < Infinity).sort((a, b) => a.d - b.d)[0]?.s : undefined;
			if (!pick) {
				stop(sites.length > 1
					? `\`${field[1]}\` is set at lines ${sites.slice(0, 4).map((x) => x.i + 1).join(", ")}, and the trace cannot tell which one this row went through`
					: ctor >= 0 ? `\`${field[1]}\` is set by a constructor (line ${ctor + 1}) from its callers' arguments` : `\`${field[1]}\` is not set in this file`);
				break;
			}
			steps.push({ line: pick.i + 1, text: pick.l.trim() });
			at = pick.i + 1;
			expr = assign.exec(pick.l)![1]!.trim();
			continue;
		}
		// Arithmetic on one variable (`(double) row.filesizeBytes / 1024.0`, r30 line 115): the value comes from that
		// operand, so the trace follows it.
		const operand = soleOperand(expr);
		if (operand && operand !== expr) { expr = operand; continue; }
		// Anything else that is not a plain name is where the value is made (a library call, a literal).
		if (!/^\w+$/.test(expr) || /^\d/.test(expr)) break;
		const name = expr;
		let found = -1;
		const home = enclosing(at);
		for (let i = at - 2; i >= (home ? home.line - 1 : Math.max(0, at - 60)); i--) {
			if (new RegExp(`\\b${name}\\s*=(?!=)\\s*(.+?);`).test(lines[i]!)) { found = i; break; }
		}
		// A parameter: what the caller passes there (nemotron adv-focus-r27 T30-T36: the trace ended at `RowData`'s constructor,
		// one call short of the parser that returned 0 for `1024`).
		const from = found < 0 && home?.params.includes(name) ? passedBy(home.name, home.params.indexOf(name)) : undefined;
		if (from) {
			steps.push({ line: from.line, text: from.text });
			at = from.line;
			expr = from.arg;
			continue;
		}
		if (found < 0) {
			stop(home?.params.includes(name)
				? `\`${name}\` is a parameter of \`${home.name}\` (line ${home.line}), so its value comes from the callers of \`${home.name}\``
				: `\`${name}\` is not assigned in \`${home?.name ?? "this method"}\` above line ${at}`);
			break;
		}
		const rhs = new RegExp(`\\b${name}\\s*=(?!=)\\s*(.+?);`).exec(lines[found]!)![1]!.trim();
		steps.push({ line: found + 1, text: lines[found]!.trim() });
		at = found + 1;
		expr = rhs;
	}
	return { steps, calls, ...(source ? { source } : {}), ...(stopped ? { stopped } : {}) };
}

/** The one variable an arithmetic expression is made from (casts, numeric literals and operators around it), or
 *  undefined when it has calls, strings or several variables. */
export function soleOperand(expr: string): string | undefined {
	if (/["'(]\s*\w[\w.]*\s*\(|\w\s*\(/.test(expr.replace(/\(\s*(?:double|float|long|int|short|byte)\s*\)/g, ""))) return undefined;
	const bare = expr.replace(/\(\s*(?:double|float|long|int|short|byte)\s*\)/g, " ").replace(/\b\d+(?:\.\d+)?[dDfFlL]?\b/g, " ");
	if (/["']/.test(bare) || !/^[\s\w.()+\-*/%]*$/.test(bare)) return undefined;
	const names = [...new Set(bare.match(/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?/g) ?? [])];
	return names.length === 1 ? names[0] : undefined;
}

/** Splits at `sep` (a comma, or `+` for a concatenation) at the top level (not inside brackets or strings). */
export function splitTopLevel(s: string, sep = ","): string[] {
	const out: string[] = [];
	let depth = 0;
	let cur = "";
	let quote: string | undefined;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i]!;
		if (quote) {
			cur += ch;
			if (ch === "\\") cur += s[++i] ?? "";
			else if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if ("([{".includes(ch)) depth++;
		else if (")]}".includes(ch)) depth--;
		if (ch === sep && depth === 0) {
			out.push(cur);
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) out.push(cur);
	return out;
}

/** The trace in words. `raw` is the wrong row's input value; `rightRaw` the input values of rows the same output printed
 *  right. The method that made the value is named as where it goes wrong only when a right row came through the same
 *  lines in the same unit as the expected value (so the steps after it are shown to work for that unit). */
/** What the harness got calling the trace's method on the right value (`value.probe`). */
export interface MethodCheck {
	method: string;
	/** The argument as Java source (`524288L`, `"512.00 KB"`). */
	input: string;
	returned: string;
	expected: string;
	/** The method returned the expected value. */
	right: boolean;
	/** Why it is wrong, when the code shows it. */
	why?: string;
}

/** What a measured wrong method says: the call, both answers and, when the code shows it, the reason. */
export function wrongMethod(check: MethodCheck, place: string): string {
	return `The harness called \`${check.method}(${check.input})\` and it returned \`${check.returned}\` where \`${check.expected}\` belongs: \`${check.method}\` (${place}) gives the wrong value. Fix that method.${check.why ? ` ${check.why}` : ""}`;
}

export function renderTrace(file: string, t: ValueTrace, got: string, want: string, raw?: { value: string; where: string }, right: ReadonlyArray<{ raw: string; printed: string }> = [], checks: readonly MethodCheck[] = []): string {
	const name = file.split("/").pop();
	const path = t.steps.length ? ` \`${got}\` comes from ${t.steps.map((s) => `line ${s.line} \`${s.text}\``).join(" ← ")}.` : "";
	const unit = (x: string) => /([KMGT]?B)\s*$/i.exec(x)?.[1]?.toUpperCase();
	const sameUnit = right.find((r) => unit(r.printed) && unit(r.printed) === unit(want));
	const rights = right.length ? ` Through the same lines, ${right.slice(0, 4).map((r) => `\`${r.raw}\` printed \`${r.printed}\``).join(", ")}.` : "";
	const input = raw ? ` This row's input value is \`${raw.value}\` (${raw.where}).` : "";
	const bytes = sizeBytes(want);
	const stopped = t.stopped ? ` The trace stops at \`${t.stopped.expr}\` (line ${t.stopped.line}): ${t.stopped.reason}.` : "";
	// Measured: the harness ran the methods on the way, each on the right value. The first wrong answer, from the print
	// call back, is where the value goes wrong. nemotron adv-focus-r31: only the parser was run; it was right, so Next
	// said the wrong value was what reached it, and the formatter after it, which cut 1.5 MB to `1.00 MB`, was not named.
	const measured = t.calls.flatMap((c) => { const k = checks.find((x) => x.method === c.method); return k ? [{ c, k }] : []; });
	const answer = (k: MethodCheck) => `\`${k.method}(${k.input})\` returned \`${k.returned}\``;
	const wrong = measured.find((m) => !m.k.right);
	const good = measured.filter((m) => m.k.right);
	if (wrong) return `${input}${rights}${path} ${wrongMethod(wrong.k, `declared at ${name} line ${wrong.c.declared}`)}${good.length ? ` ${good.map((m) => answer(m.k)).join(" and ")}, which is right: leave ${good.length === 1 ? "that method" : "those methods"} as ${good.length === 1 ? "it is" : "they are"}.` : ""}`;
	if (good.length) {
		const names = good.map((m) => `\`${m.c.method}\``).join(" and ");
		const said = ` The harness ran ${good.length === 1 ? "it" : "them"} on the right value: ${good.map((m) => `${answer(m.k)}, the right value`).join("; ")}. Do not change ${names}.`;
		const open = t.calls.filter((c) => !good.some((m) => m.c.method === c.method));
		const last = good.at(-1)!;
		// Every method after the deepest one measured is right too: the value was wrong before it got there.
		const after = t.calls.slice(0, t.calls.findIndex((c) => c.method === last.c.method));
		const inner = /^\w+\s*\((.*)\)$/.exec(last.c.call)?.[1]?.trim();
		const place = open.length
			? ` Not measured: ${open.map((c) => `\`${c.method}\` (declared at ${name} line ${c.declared}, called on line ${c.line})`).join(", ")}. Look there, and at what line ${last.c.line} passes to \`${last.c.method}\`.`
			: after.every((c) => good.some((m) => m.c.method === c.method)) ? ` So the wrong value is what reaches \`${last.c.method}\`${inner ? `: \`${inner}\` on line ${last.c.line}` : ""}.` : "";
		return `${input}${rights}${path}${said}${place}${stopped}`;
	}
	// Unmeasured: name a method as the cause only when the trace reached where the value is made and rows that printed
	// right show the steps after it work. A trace that stopped early names no culprit (r30: "It is made by
	// `formatSize(row.filesizeBytes)`", where the walk had stopped, for 14 turns, on a method that was right).
	if (t.stopped) return `${input}${rights}${path}${stopped}${t.source ? ` The last call it passed is \`${t.source.call}\` (line ${t.source.line}); that alone does not show \`${t.source.method}\` is wrong.` : ""}`;
	// The method's argument was followed further back (r30: `formatSizeToBytes(filesizePart)` ← line 198
	// `rest.substring(commaIdx + 1)`): either the method or what reaches it is wrong, and nothing measured says which.
	// Steps are in walk order (print line → … → the method's call → what feeds it); `deeper` is the last one past the call.
	const at = t.source ? t.steps.findIndex((s) => s.line === t.source!.line) : -1;
	const deeper = t.source ? t.steps.slice(at + 1).at(-1) : undefined;
	// A wrong value in the right unit (`1.00 MB` for `1.50 MB`) may as well be made by a method after it that rounds.
	const laterToo = t.calls.length > 1 && unit(got) !== undefined && unit(got) === unit(want);
	const blame = t.source && raw && sameUnit && !laterToo
		? ` So \`${t.source.method}(${JSON.stringify(raw.value)})\` (declared at ${name} line ${t.source.declared}) gives the wrong value${bytes !== undefined ? `: ${bytes} bytes belong there` : ""}. Fix that method; the lines after it print \`${sameUnit.printed}\` right.`
		: t.source && deeper
			? ` Either \`${t.source.method}\` (declared at ${name} line ${t.source.declared}) or what line ${deeper.line} passes it gives the wrong value: check what line ${deeper.line} \`${deeper.text}\` gives for this row before changing \`${t.source.method}\`.`
			: t.source && laterToo ? ` One of ${t.calls.map((c) => `\`${c.method}\` (line ${c.declared})`).join(" and ")} gives the wrong value: work out what each returns for this row before changing one.`
			: t.source ? ` It is made by \`${t.source.call}\` (${name} line ${t.source.line}; ${t.source.method} is declared at line ${t.source.declared}).` : "";
	return `${input}${rights}${path}${blame}`;
}
