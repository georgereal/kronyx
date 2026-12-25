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

/** The sentence for the request: the values, and where the wrong ones come from when that is known. */
export function renderMismatch(c: MismatchCause, readers: readonly string[] = []): string {
	const vals = c.diffs.map((d) => `\`${d.got}\` where \`${d.want}\` belongs`).join(", ");
	const head = ` The row prints as \`${c.got}\` where \`${c.want}\` belongs: ${vals}.`;
	if (!c.rightIn || !c.wrongExt) return head;
	const files = readers.length ? ` (${readers.map((r) => r.split("/").pop()).join(", ")})` : "";
	return `${head} The same row prints right from .${c.rightIn.ext} input, so the print code is right; the difference comes from how .${c.wrongExt} rows are read${files}. Fix the value there, not the line that prints it.`;
}
