/** The hint corpus's data and its offline scoring (no Maven, no eval engine): shared by `npm run hint-corpus` and the
 *  regression test. See eval/hintCorpus.ts. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { BuildError as CompileError } from "../src/languages";
import { compileFixHints } from "../src/languages/java/compileHints";

export const CORPUS_DIR = path.resolve("eval/hint-corpus");
export const CASES = path.join(CORPUS_DIR, "cases");
export const BLOBS = path.join(CORPUS_DIR, "blobs");
export const FIXES = path.join(CORPUS_DIR, "fixes.json");
export const BASELINE = path.join(CORPUS_DIR, "baseline.json");
/** The project's dependency classes by simple name, as `classpathIndex` gives them to the loop (`classpath` command). */
export const CLASSPATH = path.join(CORPUS_DIR, "classpath.json");

export interface LibrarySnapshot {
	bySimple: ReadonlyMap<string, readonly string[]>;
	complete: boolean;
}
export function loadLibrary(): LibrarySnapshot | undefined {
	if (!existsSync(CLASSPATH)) return undefined;
	const raw = JSON.parse(readFileSync(CLASSPATH, "utf8")) as { complete: boolean; classes: string[] };
	const bySimple = new Map<string, string[]>();
	for (const fq of raw.classes) {
		const simple = fq.slice(fq.lastIndexOf(".") + 1);
		bySimple.set(simple, [...(bySimple.get(simple) ?? []), fq]);
	}
	return { bySimple, complete: raw.complete };
}

export interface CorpusCase {
	id: string;
	/** The session log, relative to the repo. */
	run: string;
	seq: number;
	/** Whose build it was: the harness's post-edit check or a command the model ran. */
	by: "harness" | "model";
	command: string;
	/** The build output, cut to its error lines' neighbourhood (≤ 20k chars). */
	output: string;
	errors: CompileError[];
	/** Every file the run had written by then, path → blob hash; the error files are among them. */
	files: Record<string, string>;
}

export interface CorpusFix {
	id: string;
	caseId: string;
	/** Which error of the case, by its place and message. */
	error: { path: string; line: number; message: string; symbol?: string };
	/** The lines at the error before and after, from the case's file and the first green build's file. */
	at: number;
	before: string[];
	after: string[];
	/** `here`: the change is at the error's line; `elsewhere`: the error line kept, the fix is another hunk. */
	where: "here" | "elsewhere";
	origin: "run" | "author";
	status: "candidate" | "approved" | "rejected";
	/** Why a person should look twice: code that computes nothing, a large change, many edits to green. */
	flags: string[];
	note?: string;
	/** Edits between the failing build and the green one. */
	editsToGreen?: number;
}

const blobPath = (h: string) => path.join(BLOBS, `${h.slice(0, 2)}/${h}.txt`);
export const sha = (s: string) => createHash("sha1").update(s).digest("hex");
export function putBlob(text: string): string {
	const h = sha(text);
	const p = blobPath(h);
	if (!existsSync(p)) {
		mkdirSync(path.dirname(p), { recursive: true });
		writeFileSync(p, text);
	}
	return h;
}
export const blob = (h: string): string => readFileSync(blobPath(h), "utf8");

export function loadCases(): CorpusCase[] {
	if (!existsSync(CASES)) return [];
	return readdirSync(CASES).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(path.join(CASES, f), "utf8")) as CorpusCase);
}
export function loadFixes(): CorpusFix[] {
	return existsSync(FIXES) ? (JSON.parse(readFileSync(FIXES, "utf8")) as CorpusFix[]) : [];
}
export const saveFixes = (fixes: CorpusFix[]) => writeFileSync(FIXES, `${JSON.stringify(fixes, null, 1)}\n`);

/** Whether a change bears on an error: names from the error (its symbol, the names its message gives) appear in the
 *  changed lines, or the change is the kind the error asks for (braces for a parse error, try/catch/throws for an
 *  unreported exception, the missing keyword for "'X' without 'Y'"). A change to the error's own line always does.
 *  Without this the finder took "the only small change" anywhere in the file, and 5 of the first 17 rejected fixes
 *  were changes unrelated to their error (an import added for a constructor error). */
export function fixRelevant(fix: { before: string[]; after: string[]; where: "here" | "elsewhere" }, error: { message: string; symbol?: string }, source?: string): boolean {
	if (fix.where === "here" && fix.before.length && fix.after.length) return true;
	const text = [...fix.before, ...fix.after].join("\n");
	const msg = error.message;
	const without = /^'(\w+)' without '(\w+)'/.exec(msg);
	if (without) return new RegExp(`\\b${without[2]}\\b|\\}`).test(text);
	if (/^unreported exception/.test(msg)) return /\b(?:try|catch|throws)\b/.test(text);
	if (/expected$|^reached end of file|^illegal start of|^class, interface, enum, or record expected|^implicitly declared class|^invalid method declaration/.test(msg)) return /[{}();]/.test(text);
	const names = new Set<string>();
	// Output normalization can append "[× 5 occurrences in output]" to a repeated line.
	const sym = error.symbol?.replace(/\s*\[[^\]]*\]\s*$/, "").trim().split(/\s+/).pop()?.replace(/\(.*$/, "");
	if (sym) names.add(sym);
	for (const m of msg.matchAll(/\b(?:variable|method|class|constructor|interface|package|symbol)\s+([\w.]+)/g)) names.add(m[1]!.split(".").pop()!);
	for (const m of msg.matchAll(/([\w.]+)\(/g)) names.add(m[1]!.split(".").pop()!);
	// "X cannot be converted to Y": the types are the names (String exit codes become ints).
	const conv = /(\S+) cannot be converted to (\S+)/.exec(msg);
	if (conv) for (const t of [conv[1]!, conv[2]!]) names.add(t.replace(/<.*$/, "").split(".").pop()!);
	// No symbol printed (Maven left the detail lines out): the type names on the error's own line.
	if (!sym && /^cannot find symbol/.test(msg) && source) for (const m of source.matchAll(/\b([A-Z]\w+)\b/g)) names.add(m[1]!);
	names.delete("");
	if (!names.size) return fix.where === "here";
	return [...names].some((n) => new RegExp(`\\b${n.replace(/[$]/g, "\\$")}\\b`).test(text));
}

/** Line diff (LCS) between two versions; the hunk at `line` (1-based in `a`), else the only small hunk. */
export function fixAt(a: string[], b: string[], line: number): { at: number; before: string[]; after: string[]; where: "here" | "elsewhere" } | undefined {
	const n = a.length;
	const m = b.length;
	if (n * m > 4_000_000) return undefined;
	const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
	for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
	const hunks: Array<{ at: number; before: string[]; after: string[] }> = [];
	let i = 0;
	let j = 0;
	let cur: { at: number; before: string[]; after: string[] } | undefined;
	while (i < n || j < m) {
		if (i < n && j < m && a[i] === b[j]) {
			if (cur) hunks.push(cur), (cur = undefined);
			i++, j++;
		} else if (j < m && (i >= n || dp[i]![j + 1]! >= dp[i + 1]![j]!)) {
			cur ??= { at: i + 1, before: [], after: [] };
			cur.after.push(b[j++]!);
		} else {
			cur ??= { at: i + 1, before: [], after: [] };
			cur.before.push(a[i++]!);
		}
	}
	if (cur) hunks.push(cur);
	const here = hunks.find((h) => line >= h.at - (h.before.length ? 0 : 1) && line <= h.at + Math.max(0, h.before.length - 1));
	if (here) return { ...here, where: "here" };
	const small = hunks.filter((h) => h.before.length <= 6 && h.after.length <= 6);
	if (hunks.length === 1 && small.length === 1) return { ...small[0]!, where: "elsewhere" };
	return undefined;
}

// ── Score ───────────────────────────────────────────────────────────────────────────────────────────────────────

export type Verdict = "exact" | "different" | "advice" | "none";

export interface ErrorScore {
	caseId: string;
	error: string;
	message: string;
	hint?: string;
	corrected?: string;
	/** Every line the hint gives in full, with where it goes: often a declaration, not the error's own line. */
	edits?: HintEdit[];
	fix?: CorpusFix;
	verdict: Verdict;
}

export interface HintEdit { file?: string; line: number; text: string; /** Added at that end of the line, whose own text stays. */ add?: "start" | "end" }

/** The lines a hint spells out. "Change Row.java line 4 to `…`" names another file; a bare correction is the error's line. */
export function hintEdits(fix: string, errorLine: number): HintEdit[] {
	const out: HintEdit[] = [];
	for (const m of fix.matchAll(/(?:[Ll]ine (\d+) becomes|[Cc]hange (?:(\w+\.java) )?line (\d+) to|[Rr]eplace the line with:?) `([^`]+)`/g)) {
		if (!m[4]!.endsWith("…")) out.push({ ...(m[2] ? { file: m[2] } : {}), line: Number(m[1] ?? m[3] ?? errorLine), text: m[4]! });
	}
	// A `try` around a method's body, put on the lines it stands between so that no line moves.
	const put = /Put `(try \{)` below line (\d+) and `(\} catch [^`]+)` above line (\d+)/.exec(fix);
	if (put) out.push({ line: Number(put[2]), text: put[1]!, add: "end" }, { line: Number(put[4]), text: put[3]!, add: "start" });
	return out;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();
/** A javac message as a class: names and numbers out (`cannot find symbol`, `incompatible types: … cannot be converted to …`). */
export const messageClass = (m: string) => m.replace(/'[^']*'/g, "'…'").replace(/\b[\w.$]+\.[\w$]+\b/g, "X").replace(/\b(?:variable|method|class)\s+\w+/g, "$&").replace(/\d+/g, "N").replace(/\s+/g, " ").trim().slice(0, 80);

/** Scores today's hints against every error of every case: the hint's corrected line against the fix (approved only
 *  unless `candidates`). */
export function scoreCorpus(cases: CorpusCase[], fixes: CorpusFix[], opts: { candidates?: boolean; library?: LibrarySnapshot } = {}): ErrorScore[] {
	const library = opts.library ?? loadLibrary();
	const usable = fixes.filter((f) => f.status === "approved" || (opts.candidates && f.status === "candidate"));
	const out: ErrorScore[] = [];
	for (const c of cases) {
		const byName = new Map(Object.entries(c.files).map(([p, h]) => [p.split("/").pop()!, h]));
		const hints = compileFixHints(c.output, (p) => {
			const h = byName.get(p.split("/").pop()!);
			return h ? blob(h) : undefined;
		}, 10, Object.keys(c.files), library);
		for (const e of c.errors) {
			const base = e.path.split("/").pop();
			const h = hints.find((x) => (x.line === e.line || x.also?.includes(e.line)) && x.path.split("/").pop() === base);
			const fix = usable.find((f) => f.caseId === c.id && f.error.line === e.line && f.error.message === e.message && f.error.path.split("/").pop() === base);
			const edits = h ? hintEdits(h.fix, h.line) : [];
			const own = edits.find((x) => !x.file && !x.add && x.line === e.line)?.text;
			const line = own ?? edits[0]?.text;
			let verdict: Verdict = h ? (line ? "advice" : "advice") : "none";
			if (own && fix && fix.after.length === 1 && fix.before.length === 1) verdict = norm(own) === norm(fix.after[0]!) ? "exact" : "different";
			out.push({ caseId: c.id, error: `${base}:${e.line}`, message: e.message, ...(h ? { hint: h.fix } : {}), ...(line ? { corrected: line, edits } : {}), ...(fix ? { fix } : {}), verdict });
		}
	}
	return out;
}

export interface CorpusSummary {
	cases: number;
	errors: number;
	hinted: number;
	corrected: number;
	none: number;
	withFix: number;
	exact: number;
	different: number;
	/** Errors with an approved fix that get no hint at all: the rules to write next. */
	fixNone: number;
}

export function summarize(scores: ErrorScore[]): CorpusSummary {
	return {
		cases: new Set(scores.map((s) => s.caseId)).size,
		errors: scores.length,
		hinted: scores.filter((s) => s.hint).length,
		corrected: scores.filter((s) => s.corrected).length,
		none: scores.filter((s) => s.verdict === "none").length,
		withFix: scores.filter((s) => s.fix).length,
		exact: scores.filter((s) => s.verdict === "exact").length,
		different: scores.filter((s) => s.verdict === "different").length,
		fixNone: scores.filter((s) => s.fix && s.verdict === "none").length,
	};
}

