/**
 * Failure distillation: the lines of a failed build/test that ARE the diagnosis, in the order a
 * developer reads them — never the tool's exit banner, harness annotations, [INFO] noise or stack
 * frames. Shared by the answer tier (normalizeToolResult), the Current state block and Build
 * memory so every surface quotes the same facts.
 *
 * Measured (qwen 2m-r2): a 7.7k surefire log was head/tail-elided and the `[ERROR] Failures:`
 * summary — seven test names with their assertion messages — was exactly what got cut. The model
 * then wrote "it doesn't show the specific failure messages" and spent turns trying to recover it.
 */

const NOISE = /^\s*(?:tool error:\s*exit\b|exit\s+-?\d+\s*$|\[harness:|\[INFO\]|at\s+[\w$.<>/]+\(|\.\.\.\s*\d+\s+more\b|\[ERROR\]\s*(?:->|Re-run|To see the full|For more information|Failed to execute goal|\s*$)|\[ERROR\]\s+\[Help)/;

export interface FailureDigest {
	/** Test totals line, when the runner printed one ("Tests run: 11, Failures: 7, …"). */
	totals?: string;
	/** Distinct diagnosis lines, most specific first, capped. */
	lines: string[];
}

const clean = (line: string): string =>
	line
		.replace(/\/\S*?\/(src|test|lib|app)\//g, "$1/")
		.replace(/\s+\[× \d+ occurrences in output\]$/, "")
		.trimEnd();

/** Distill a failed command's output. Returns no lines when nothing recognizable failed. */
export function failureDigest(output: string, maxLines = 12): FailureDigest {
	const all = output.split("\n");
	const lines: string[] = [];
	const push = (line: string) => {
		const c = clean(line).slice(0, 260);
		if (c.trim() && !lines.includes(c) && lines.length < maxLines) lines.push(c);
	};
	// Totals: the LAST "Tests run:" line is the run summary (per-class lines precede it).
	// Only the counts — collapsed/annotated lines can carry other text around them.
	const totalsMatches = output.match(/Tests run:\s*\d+,\s*Failures:\s*\d+,\s*Errors:\s*\d+(?:,\s*Skipped:\s*\d+)?/g);
	const totals = totalsMatches?.at(-1);

	// 1. Surefire/failsafe summary block: "[ERROR] Failures:" / "[ERROR] Errors:" followed by
	//    indented "[ERROR]   Class.method:line message" entries — the whole diagnosis in a few lines.
	for (let i = 0; i < all.length; i++) {
		if (!/^\[ERROR\]\s+(?:Failures|Errors):\s*$/.test(all[i]!.trim())) continue;
		for (let j = i + 1; j < all.length; j++) {
			const l = all[j]!;
			if (/^\[ERROR\]\s{2,}\S/.test(l)) push(l.replace(/^\[ERROR\]\s+/, ""));
			else if (/^\[ERROR\]\s+(?:Failures|Errors):/.test(l.trim()) || /^\[INFO\]/.test(l) || /Tests run:/.test(l)) break;
		}
	}
	// 2. Compiler errors: "[ERROR] path:[l,c] message" plus javac's symbol/location continuation.
	for (let i = 0; i < all.length; i++) {
		const l = all[i]!;
		if (!/\[ERROR\]\s+\S+\.\w+:\[\d+,\d+\]/.test(l)) continue;
		const next = all[i + 1]?.trim() ?? "";
		push(/^(?:symbol|location):/.test(next) ? `${l.replace(/^\[ERROR\]\s+/, "")} — ${next}` : l.replace(/^\[ERROR\]\s+/, ""));
	}
	if (lines.length) return { ...(totals ? { totals: clean(totals) } : {}), lines };

	// 3. Per-test failure headers with their message line (surefire detail, JUnit, generic runners).
	for (let i = 0; i < all.length; i++) {
		const l = all[i]!;
		if (/<<<\s*(?:FAILURE|ERROR)!/.test(l)) {
			const msg = all.slice(i + 1, i + 4).find((m) => m.trim() && !NOISE.test(m));
			push(`${l.replace(/^\[ERROR\]\s+/, "").replace(/\s+--\s+Time elapsed:.*$/, "")}${msg ? ` — ${msg.trim()}` : ""}`);
		}
	}
	if (lines.length) return { ...(totals ? { totals: clean(totals) } : {}), lines };

	// 4. Generic: lines that name an error/failure/assertion, skipping banners, noise and frames.
	for (const l of all) {
		if (NOISE.test(l)) continue;
		if (/\b(?:error|exception|failed|failure|assert(?:ion)?|cannot find|undefined is not|TS\d{4}|✕|×|FAIL)\b/i.test(l) && !/^\s*at\s/.test(l)) push(l.trim());
	}
	return { ...(totals ? { totals: clean(totals) } : {}), lines };
}

/** Rendered digest: totals line then diagnosis lines. Empty string when nothing was found. */
export function renderFailureDigest(output: string, maxLines = 12): string {
	const d = failureDigest(output, maxLines);
	return [d.totals, ...d.lines].filter(Boolean).join("\n");
}
