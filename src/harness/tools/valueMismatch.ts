/**
 * What a failing output check's printed line has wrong, value by value, and where that value comes from (vscode-free).
 *
 * adv-solar-v10-plan-r1: the no-argument run printed `[alpha]](https://github.com/acme/alpha),alpha],512.00 KB` where
 * `[alpha](https://github.com/acme/alpha),alpha,512.00 KB` belongs. The next move said "change the code so it does
 * what r1 says", and solar rewrote the (correct) print line five times, the last time with a placeholder URL. The bug
 * was in the new `.xlsx` path, which parsed ExcelReader's printed lines and kept a `]` in the name; the same rows
 * printed right from `.csv`. Both facts were in the harness's own check results.
 */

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
	const tail = /\bcom\.[\w.]+\s*(.*)$|\s-jar\s+\S+\s*(.*)$/.exec(command.split(/\s+&&\s+/).pop() ?? command);
	const args = (tail?.[1] ?? tail?.[2] ?? "").split(/\s+/).filter((a) => a && !a.startsWith("-") && /\.\w{2,5}$/.test(a));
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
		const right = others.find((o) => o.output.split("\n").some((l) => l.trim() === want.trim()));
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
	for (const f of files) {
		f.lines.forEach((l, i) => {
			if (!/\b(?:printf|println|print|format)\s*\(/.test(l) || /^\s*(?:\/\/|\*)/.test(l)) return;
			const lit = /"((?:[^"\\]|\\.)*)"/.exec(l)?.[1];
			if (lit === undefined) return;
			if (markdown ? !lit.includes("](") : !lead || !lit.startsWith(lead)) return;
			out.push({ file: f.path, line: i + 1, text: l.trim(), own: f.own });
		});
	}
	return out;
}

const PLACEHOLDER = /\/\/.*\b(?:for now|simplified|placeholder|todo|stub|temporary|hack)\b/i;

/** Bytes of a size as printed (`1536.00 KB`, `1.50 MB`, `524288`), base 1024; undefined when it is not one. */
export function sizeBytes(text: string): number | undefined {
	const m = /^(\d+(?:\.\d+)?)\s*([KMGT]?B)?$/i.exec(text.trim());
	if (!m) return undefined;
	return Number(m[1]) * 1024 ** ({ B: 0, KB: 1, MB: 2, GB: 3, TB: 4 }[(m[2] ?? "B").toUpperCase() as "B"] ?? 0);
}

/** Two printed sizes that are the same number of bytes, to the precision printed (two decimals of the larger unit). */
export function sameSize(a: string, b: string): number | undefined {
	const x = sizeBytes(a);
	const y = sizeBytes(b);
	if (x === undefined || y === undefined || a.trim() === b.trim()) return undefined;
	return Math.abs(x - y) <= Math.max(x, y) * 0.005 ? Math.round(Math.max(x, y)) : undefined;
}

/** The sentence for the request: what the harness measured, and a cause only where it is certain.
 *  - The values that differ; two sizes that are the same number of bytes are named as the unit only.
 *  - The run's own print call for these rows, quoted, leading when it is marked as a placeholder.
 *  - "The print code is right" only when the row printed right through the run's own print call: nemotron
 *    adv-v10-plan-r26's .xlsx rows were printed by ExcelReader itself (unchanged) and its .csv rows by the run's
 *    `printf(..., filesize / 1024, "KB"); // simplified for now`, and twelve turns went to the CSV reader on that claim. */
export function renderMismatch(c: MismatchCause, readers: readonly string[] = [], printers: readonly RowPrinter[] = [], captured = false, trace?: string): string {
	const units = c.diffs.map((d) => ({ d, bytes: sameSize(d.got, d.want) }));
	const vals = units.map(({ d, bytes }) => (bytes !== undefined ? `\`${d.got}\` where \`${d.want}\` belongs (the same ${bytes} bytes: the value is right, the unit is wrong)` : `\`${d.got}\` where \`${d.want}\` belongs`)).join(", ");
	const head = ` The row prints as \`${c.got}\` where \`${c.want}\` belongs: ${vals}.`;
	const unitOnly = units.length > 0 && units.every((u) => u.bytes !== undefined);
	const own = printers.filter((p) => p.own);
	const kept = printers.filter((p) => !p.own);
	const quote = (p: RowPrinter) => `${p.file.split("/").pop()} line ${p.line}: \`${p.text.slice(0, 200)}\``;
	const flagged = own.filter((p) => PLACEHOLDER.test(p.text));
	const other = c.rightIn && kept.length ? ` The same row prints right from .${c.rightIn.ext} input, but ${[...new Set(kept.map((p) => p.file.split("/").pop()))].join(", ")} prints those rows itself (unchanged), so that says nothing about your code.` : "";
	if (flagged.length) return `${head}${other} Your code prints these rows at ${flagged.slice(0, 2).map(quote).join("; ")}, which is marked as a placeholder. Replace it with the real code${unitOnly ? " that picks the unit" : ""}.`;
	// Where the value is made, when the harness can follow it back from the print call: the print line alone points away
	// from a value that went wrong earlier (r28).
	if (own.length && trace && !unitOnly) return `${head}${other} Your code prints these rows at ${quote(own[0]!)}.${trace}`;
	if (own.length && (kept.length || !c.rightIn || unitOnly)) return `${head}${other} Your code prints these rows at ${own.slice(0, 3).map(quote).join("; ")}.${unitOnly ? " The value reaches it right; that line picks the unit." : ""}`;
	// The rows of both inputs reach the output through the run's code: its own print call, or (when it captures the
	// unchanged reader's System.out) the code that re-prints what it captured.
	if (!c.rightIn || !c.wrongExt || unitOnly || !(own.length || captured)) return head;
	const files = readers.length ? ` (${readers.map((r) => r.split("/").pop()).join(", ")})` : "";
	return `${head} The same row prints right from .${c.rightIn.ext} input through the same code, so the print code is right; the difference comes from how .${c.wrongExt} rows are read${files}. Fix the value there, not the line that prints it.`;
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
export function traceValue(lines: readonly string[], printLine: number, row: string, value: string): { steps: TraceStep[]; source?: { method: string; call: string; line: number; declared: number } } | undefined {
	const text = lines[printLine - 1] ?? "";
	const call = /\bprintf\s*\(\s*"((?:[^"\\]|\\.)*)"\s*,(.*)\)\s*;/.exec(text);
	if (!call) return undefined;
	const args = splitTopLevel(call[2]!);
	const format = call[1]!.replace(/\\n|%n/g, "");
	const parts = format.split(/(%[-#+ 0,(]*\d*(?:\.\d+)?[sdfxXeEgGcb])/);
	const pattern = parts.map((p, i) => (i % 2 ? "(.*?)" : p.replace(/\\(.)/g, "$1").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("");
	const m = new RegExp(`^${pattern}$`).exec(row);
	if (!m) return undefined;
	const index = m.slice(1).findIndex((g) => g === value);
	if (index < 0 || !args[index]) return undefined;
	const declared = (name: string) => lines.findIndex((l) => new RegExp(`^\\s*(?:(?:public|private|protected|static|final)\\s+)*[\\w<>\\[\\], ]+\\s+${name}\\s*\\([^;]*$`).test(l)) + 1;
	const steps: TraceStep[] = [];
	let source: { method: string; call: string; line: number; declared: number } | undefined;
	let expr = args[index]!.trim();
	let at = printLine;
	for (let depth = 0; depth < 4; depth++) {
		const callee = /^(\w+)\s*\((.*)\)$/.exec(expr);
		if (callee && declared(callee[1]!) > 0) {
			source = { method: callee[1]!, call: expr, line: at, declared: declared(callee[1]!) };
			const inner = splitTopLevel(callee[2]!).map((a) => a.trim()).find((a) => /^\w+$/.test(a));
			if (!inner) break;
			expr = inner;
		}
		if (!/^\w+$/.test(expr)) break;
		const name = expr;
		let found = -1;
		for (let i = at - 2; i >= Math.max(0, at - 60); i--) {
			if (new RegExp(`\\b${name}\\s*=(?!=)\\s*(.+?);`).test(lines[i]!)) { found = i; break; }
		}
		if (found < 0) break;
		const rhs = new RegExp(`\\b${name}\\s*=(?!=)\\s*(.+?);`).exec(lines[found]!)![1]!.trim();
		steps.push({ line: found + 1, text: lines[found]!.trim() });
		at = found + 1;
		expr = rhs;
	}
	return { steps, ...(source ? { source } : {}) };
}

/** Commas at the top level of an argument list (not inside brackets or strings). */
function splitTopLevel(s: string): string[] {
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
		if (ch === "," && depth === 0) {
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
export function renderTrace(file: string, t: NonNullable<ReturnType<typeof traceValue>>, got: string, want: string, raw?: { value: string; where: string }, right: ReadonlyArray<{ raw: string; printed: string }> = []): string {
	const name = file.split("/").pop();
	const path = t.steps.length ? ` \`${got}\` comes from ${t.steps.map((s) => `line ${s.line} \`${s.text}\``).join(" ← ")}.` : "";
	const unit = (x: string) => /([KMGT]?B)\s*$/i.exec(x)?.[1]?.toUpperCase();
	const sameUnit = right.find((r) => unit(r.printed) && unit(r.printed) === unit(want));
	const rights = right.length ? ` Through the same lines, ${right.slice(0, 4).map((r) => `\`${r.raw}\` printed \`${r.printed}\``).join(", ")}.` : "";
	const input = raw ? ` This row's input value is \`${raw.value}\` (${raw.where}).` : "";
	const bytes = sizeBytes(want);
	const blame = t.source && raw && sameUnit
		? ` So \`${t.source.method}(${JSON.stringify(raw.value)})\` (declared at ${name} line ${t.source.declared}) gives the wrong value${bytes !== undefined ? `: ${bytes} bytes belong there` : ""}. Fix that method; the lines after it print \`${sameUnit.printed}\` right.`
		: t.source ? ` It is made by \`${t.source.call}\` (${name} line ${t.source.line}; ${t.source.method} is declared at line ${t.source.declared}).` : "";
	return `${input}${rights}${path}${blame}`;
}
