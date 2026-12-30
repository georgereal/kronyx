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

import { testRunDied } from "../../languages";

const NOISE = /StatusLogger|SLF4J|Picked up JAVA_TOOL_OPTIONS|^\s*(?:tool error:\s*exit\b|exit\s+-?\d+\s*$|\[harness:|\[INFO\]|at\s+[\w$.<>/]+\(|\.\.\.\s*\d+\s+more\b|\[ERROR\]\s*(?:->|Re-run|To see the full|For more information|Failed to execute goal|\s*$)|\[ERROR\]\s+\[Help)/;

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

const MAX_TEST_LINES = 24;
const CAUSE = /not found|no such file|cannot (?:open|read|find)|could not|Exception\b|Please check|No such/i;

interface TestFailure {
	name: string;
	/** The whole first message line, with the JUnit class prefix removed. Never truncated. */
	message: string;
	/** The cause named in the test's own failure block, when one is. */
	cause?: string;
}

/** Each failing test (`… -- Time elapsed … <<< FAILURE!`) with its message and any cause line in its block. */
function perTestFailures(all: string[]): TestFailure[] {
	const out: TestFailure[] = [];
	for (let i = 0; i < all.length; i++) {
		const head = /([\w$]+)\s+--\s+Time elapsed.*<<<\s*(?:FAILURE|ERROR)!/.exec(all[i]!);
		if (!head) continue;
		const block: string[] = [];
		for (let j = i + 1; j < all.length && j <= i + 14; j++) {
			const l = all[j]!;
			if (/<<<\s*(?:FAILURE|ERROR)!|Tests run:/.test(l)) break;
			if (/^\s*at\s|\(\w+\.java:\d+\)|\s+\[× \d+ occurrences/.test(l) || !l.trim() || /^\[ERROR\]\s*$/.test(l.trim())) continue;
			block.push(l);
		}
		const first = block[0]?.trim() ?? "";
		const message = clean(first.replace(/^org\.opentest4j\.AssertionFailedError:\s*/, "").replace(/^\[ERROR\]\s+/, ""));
		const cause = block.map((l) => clean(l.trim().replace(/^org\.opentest4j\.AssertionFailedError:\s*/, ""))).find((l) => CAUSE.test(l) && !/^\s*at\s/.test(l));
		out.push({ name: head[1]!, message: message || "(no message)", ...(cause ? { cause } : {}) });
	}
	return out;
}

interface FailureGroup {
	label: string;
	cause: boolean;
	names: string[];
}

/** Groups by named cause first, then by the assertion shape ("expected: <true> but was: <false>"). */
function groupFailures(tests: TestFailure[]): FailureGroup[] {
	const map = new Map<string, FailureGroup>();
	for (const t of tests) {
		const shape = /expected: <[^>]*> but was: <[^>]*>/.exec(t.message)?.[0];
		const key = t.cause ? `cause:${t.cause}` : `shape:${shape ?? t.message.replace(/\d+/g, "#")}`;
		const g = map.get(key) ?? { label: t.cause ?? shape ?? t.message, cause: !!t.cause, names: [] };
		g.names.push(t.name);
		map.set(key, g);
	}
	return [...map.values()].sort((a, b) => Number(b.cause) - Number(a.cause) || b.names.length - a.names.length);
}

/** Surefire summary entries ("Class.method:line message") with a group line in front for each shared
 *  cause or assertion shape. Entries stay whole and in order. */
function withCauseGroups(entries: string[]): string[] {
	const tests: TestFailure[] = [];
	for (const e of entries) {
		const m = /^(?:[\w$]+\.)*([\w$]+)(?::\d+)?\s+(.*)$/.exec(e);
		if (!m) return entries;
		const message = m[2]!;
		const cause = CAUSE.test(message) ? message : undefined;
		tests.push({ name: m[1]!, message, ...(cause ? { cause } : {}) });
	}
	if (tests.length < 2) return entries;
	const groups = groupFailures(tests).filter((g) => g.names.length >= 2 || g.cause);
	if (!groups.length) return entries;
	return [...groups.map((g) => `${g.names.length} test${g.names.length === 1 ? "" : "s"}: ${g.label} — ${g.names.slice(0, 6).join(", ")}${g.names.length > 6 ? `, and ${g.names.length - 6} more` : ""}`), ...entries];
}

/**
 * javac's report for a qualified constructor call written without `new`. `org.apache.poi.xssf.usermodel.XSSFWorkbook(fis)`
 * parses as a method call whose qualifier must be a type, so javac says `symbol: class usermodel, location: package
 * org.apache.poi.xssf` — a package segment named as a missing class. Nothing is missing from the classpath; the text reads
 * as an import or API problem, and nemotron adv-v7-r1 edited imports five times and rewrote the file (~900k tokens) on it.
 * Returns the one-line explanation, or undefined when the error is any other shape.
 */
export function packageUsedAsClass(symbolLine: string, locationLine: string): string | undefined {
	const bare = (l: string) => l.trim().replace(/^\[ERROR\]\s*/, "");
	const sym = /^symbol:\s+class\s+([a-z][\w$]*)\s*$/.exec(bare(symbolLine));
	const loc = /^location:\s+package\s+([\w.]+)\s*$/.exec(bare(locationLine));
	if (!sym || !loc) return undefined;
	const pkg = `${loc[1]}.${sym[1]}`;
	return `${pkg} is a package, not a class: javac reports this for \`${pkg}.SomeClass(...)\` written without \`new\`. A constructor call needs \`new ${pkg}.SomeClass(...)\`; nothing is missing from the classpath or the imports.`;
}

/** Distill a failed command's output. Returns no lines when nothing recognizable failed. */
export function failureDigest(output: string, maxLines = 12): FailureDigest {
	const all = output.split("\n");
	const lines: string[] = [];
	const push = (line: string) => {
		// Whole messages: a failing test's line is its evidence; cutting it hides the cause (solar v20-r1).
		const c = clean(line).slice(0, 600);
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
			if (/^\[ERROR\]\s{2,}\S/.test(l)) {
				// A message with the program's output in it goes on below; its end says what was expected.
				let k = j + 1;
				while (k < all.length && !/^\[(?:ERROR|INFO|WARNING)\]/.test(all[k]!)) k++;
				const end = k > j + 1 && !/expected: </.test(l) ? /(?:==>\s*)?(expected: <.*> but was: <.*>)\s*$/.exec(all.slice(j + 1, k).join("\n").trimEnd().split("\n").at(-1)!)?.[1] : undefined;
				push(`${l.replace(/^\[ERROR\]\s+/, "").slice(0, end ? 500 : undefined)}${end ? ` ==> ${end}` : ""}`);
			}
			else if (/^\[ERROR\]\s+(?:Failures|Errors):/.test(l.trim()) || /^\[INFO\]/.test(l) || /Tests run:/.test(l)) break;
		}
	}
	const surefire = lines.length;
	// The test process ended before it reported: say why, or the first line with "error" in it is a logger's banner.
	const died = lines.length ? undefined : testRunDied(output);
	if (died) return { ...(totals ? { totals: clean(totals) } : {}), lines: [died] };
	// 2. Compiler errors: "[ERROR] path:[l,c] message" plus javac's symbol/location continuation. Maven prints each
	//    error twice (with its symbol, then bare in the "Compilation failure" summary): one line per place and message.
	const placed = new Set<string>();
	for (let i = 0; i < all.length; i++) {
		const l = all[i]!;
		if (!/\[ERROR\]\s+\S+\.\w+:\[\d+,\d+\]/.test(l)) continue;
		const place = l.replace(/^\[ERROR\]\s+/, "").trim();
		if (placed.has(place)) continue;
		// The summary's repeat with its message cut short ("…(java.lang.String,java..") is the same error (r23).
		const cut = place.replace(/\.{2,}$|…$/, "");
		if (cut !== place && [...placed].some((p) => p.startsWith(cut))) continue;
		placed.add(place);
		const next = all[i + 1]?.trim() ?? "";
		const hint = packageUsedAsClass(next, all[i + 2]?.trim() ?? "");
		const base = /^(?:symbol|location):/.test(next) ? `${l.replace(/^\[ERROR\]\s+/, "")} — ${next}` : l.replace(/^\[ERROR\]\s+/, "");
		push(hint ? `${base} — ${hint}` : base);
	}
	if (lines.length) return { ...(totals ? { totals: clean(totals) } : {}), lines: surefire && surefire === lines.length ? withCauseGroups(lines) : lines };

	// 3. Per-test failures: one whole line per failing test, grouped by cause. Measured (solar v20-r1): seven
	//    tests failed; five assertion messages were blank and the cause (`Input file not found: g.csv`) sat in
	//    one test's output. Shown one by one with the causes buried, the model re-read the test file for 15 turns.
	const tests = perTestFailures(all);
	if (tests.length) {
		const groups = groupFailures(tests);
		const out: string[] = [];
		if (groups.length < tests.length) {
			for (const g of groups) if (g.names.length >= 2 || g.cause) out.push(`${g.names.length} test${g.names.length === 1 ? "" : "s"}: ${g.label} — ${g.names.slice(0, 6).join(", ")}${g.names.length > 6 ? `, and ${g.names.length - 6} more` : ""}`);
		}
		for (const t of tests.slice(0, MAX_TEST_LINES)) out.push(`${t.name}: ${t.message}`);
		if (tests.length > MAX_TEST_LINES) out.push(`… ${tests.length - MAX_TEST_LINES} more failing tests (log_slice shows the full output)`);
		return { ...(totals ? { totals: clean(totals) } : {}), lines: out };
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
