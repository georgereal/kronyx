/**
 * Trace corpus: every wrong printed value the recorded runs hit, kept with the file as it was at that check and the
 * change that later made the check stop lacking that row. The value trace (`traceValue` + `renderTrace` in
 * src/harness/tools/valueMismatch.ts) is judged offline against it, the way compile hints are judged against the hint
 * corpus: does the trace name the lines the fix changed, stop honestly, or point at a method the fix never touched?
 * nemotron adv-v10-plan-r30 T14–T27: "It is made by `formatSize(row.filesizeBytes)`", a method that was right, for 14
 * turns, while the fix was line 198.
 *
 *   npm run trace-corpus -- harvest [--results=results/ide-matrix]   rebuild eval/trace-corpus/cases.json
 *   npm run trace-corpus -- score [--update-baseline] [--list]       score the stored cases
 *
 * The method probe (`value.probe`) runs Java, so the corpus scores the unmeasured trace: what Next says before the
 * harness has called the method. A misled case there is one the probe has to rescue.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { SessionEvent } from "../src/harness/core/contracts";
import { project } from "../src/harness/core/projections";
import { heldFileLines, toolInputsByCallId, valueTraceForCheck } from "../src/context/adapters/harnessProjection";
import { closestLine, renderTrace, traceValue } from "../src/harness/tools/valueMismatch";
import { computeHunks } from "../src/diff/hunks";

export const CORPUS_DIR = path.join("eval", "trace-corpus");
export const CASES = path.join(CORPUS_DIR, "cases.json");
export const BASELINE = path.join(CORPUS_DIR, "baseline.json");
/** Fixes a person found for runs that never made them (r30's line 198), by run, file and the wrong line's text. */
export const KNOWN = path.join(CORPUS_DIR, "known.json");

export interface KnownFix {
	run: string;
	/** The file's name (its last path segment). */
	file: string;
	/** The text of the line that is wrong, trimmed. */
	line: string;
	note: string;
}

export interface TraceCase {
	id: string;
	run: string;
	/** The failing check.result's seq. */
	seq: number;
	command: string;
	path: string;
	/** The file as the request held it at the failing check. */
	lines: string[];
	printLine: number;
	row: string;
	got: string;
	want: string;
	prefer?: string;
	raw?: { value: string; where: string };
	right: Array<{ raw: string; printed: string }>;
	/** The same file when the check stopped lacking the row, and that check's seq. Absent: never fixed in the run. */
	fixed?: { seq: number; lines: string[] };
}

/** A failing check that lacked a row and got no trace at all: what Next said nothing about. */
export interface Untraced {
	id: string;
	command: string;
	lacks: string;
	/** The printed line nearest the lacked one (a wrong value the trace should have followed), when there is one. */
	near?: string;
}

export type Outcome = "hit" | "honest-stop" | "misled" | "miss" | "broad" | "no-trace" | "unfixed";

export interface Scored {
	id: string;
	outcome: Outcome;
	kind: "complete" | "stopped" | "none";
	named: number[];
	blamed?: { method: string; from: number; to: number };
	fixLines: number[];
	text: string;
}

export interface TraceSummary {
	cases: number;
	fixed: number;
	hit: number;
	honestStop: number;
	misled: number;
	miss: number;
	broad: number;
	noTrace: number;
}

// ---- harvest -------------------------------------------------------------------------------------------------------

function sessions(dir: string): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const name of readdirSync(d)) {
			const p = path.join(d, name);
			const st = statSync(p);
			if (st.isDirectory()) walk(p);
			// Only the run's event log: job files carry provider settings and are never read.
			else if (name === "session.jsonl") out.push(p);
		}
	};
	if (existsSync(dir)) walk(dir);
	return out.sort();
}

function readEvents(file: string): SessionEvent[] {
	return readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => {
		try { return [JSON.parse(l) as SessionEvent]; } catch { return []; }
	});
}

type CheckEvent = SessionEvent & { type: "check.result"; command: string; ok: boolean; detail: string };

/** The lines a check says it lacks, from its "output lacks …" first line. */
function lacks(detail: string): string[] {
	const first = /^output lacks (.*)$/.exec(detail.split("\n")[0] ?? "")?.[1] ?? "";
	return [...first.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
}

export function harvestLog(file: string, run: string, untraced: Untraced[] = []): TraceCase[] {
	const events = readEvents(file);
	const checks = events.filter((e): e is CheckEvent => e.type === "check.result");
	const out: TraceCase[] = [];
	const seen = new Set<string>();
	for (const c of checks) {
		if (c.ok || !lacks(c.detail).length) continue;
		const state = project(events.filter((e) => e.seq <= c.seq));
		const data = valueTraceForCheck(state, toolInputsByCallId(state), { command: c.command, detail: c.detail });
		if (!data) {
			const want = lacks(c.detail)[0]!;
			const near = closestLine(want, c.detail.split("\n").slice(1).map((l) => l.trim()).filter(Boolean));
			if (!untraced.some((u) => u.id.startsWith(`${run}@`) && u.command === c.command && u.lacks === want)) untraced.push({ id: `${run}@${c.seq}`, command: c.command, lacks: want, ...(near ? { near } : {}) });
			continue;
		}
		const lines = [...data.file.lines];
		const key = `${c.command}|${data.file.path}|${data.row}|${createHash("sha1").update(lines.join("\n")).digest("hex")}`;
		if (seen.has(key)) continue;
		seen.add(key);
		// The first later run of the same check that no longer lacks this row.
		const later = checks.find((x) => x.seq > c.seq && x.command === c.command && (x.ok || !lacks(x.detail).includes(data.wantRow)));
		let fixed: TraceCase["fixed"];
		if (later) {
			const after = heldFileLines(project(events.filter((e) => e.seq <= later.seq)), data.file.path);
			if (after && after.join("\n") !== lines.join("\n")) fixed = { seq: later.seq, lines: [...after] };
		}
		out.push({
			id: `${run}@${c.seq}`,
			run,
			seq: c.seq,
			command: c.command,
			path: data.file.path,
			lines,
			printLine: data.printLine,
			row: data.row,
			got: data.d.got,
			want: data.d.want,
			...(data.prefer ? { prefer: data.prefer } : {}),
			...(data.raw ? { raw: data.raw } : {}),
			right: data.right,
			...(fixed ? { fixed } : {}),
		});
	}
	return out;
}

export function harvest(resultsDir: string, untraced: Untraced[] = []): TraceCase[] {
	const out: TraceCase[] = [];
	for (const file of sessions(resultsDir)) {
		const run = path.relative(resultsDir, path.dirname(file)).split(path.sep)[0] ?? file;
		out.push(...harvestLog(file, run, untraced));
	}
	return out;
}

// ---- score ---------------------------------------------------------------------------------------------------------

/** Old-file line numbers (1-based) a change touches; a pure insertion touches the lines on both sides of it. */
export function changedLines(before: readonly string[], after: readonly string[]): number[] {
	const set = new Set<number>();
	for (const h of computeHunks(before.join("\n") + "\n", after.join("\n") + "\n")) {
		if (h.oldLines.length) for (let i = 0; i < h.oldLines.length; i++) set.add(h.beforeStart + i + 1);
		else { set.add(h.beforeStart); set.add(h.beforeStart + 1); }
	}
	return [...set].filter((n) => n > 0).sort((a, b) => a - b);
}

/** The last line of the method declared at `declared` (brace matching from its line). */
function bodyEnd(lines: readonly string[], declared: number): number {
	let depth = 0;
	let opened = false;
	for (let i = declared - 1; i < lines.length; i++) {
		for (const ch of lines[i]!.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\/\/.*$/g, "")) {
			if (ch === "{") { depth++; opened = true; }
			else if (ch === "}") depth--;
		}
		if (opened && depth <= 0) return i + 1;
	}
	return declared;
}

/** A fix this large is a rewrite: every trace "hits" it, so it measures nothing. */
const BROAD_FIX = 40;

export function loadKnown(): KnownFix[] {
	return existsSync(KNOWN) ? (JSON.parse(readFileSync(KNOWN, "utf8")) as KnownFix[]) : [];
}

/** The fix lines of a case: its run's own later fix, else a known fix's line, wherever it is in this file state. */
function fixLinesOf(c: TraceCase, known: readonly KnownFix[]): number[] | undefined {
	if (c.fixed) return changedLines(c.lines, c.fixed.lines);
	const file = c.path.split("/").pop();
	const k = known.filter((x) => x.run === c.run && x.file === file);
	const at = c.lines.flatMap((l, i) => (k.some((x) => l.trim() === x.line) ? [i + 1] : []));
	return at.length ? at : undefined;
}

export function scoreCase(c: TraceCase, known: readonly KnownFix[] = []): Scored {
	const t = traceValue(c.lines, c.printLine, c.row, c.got, c.prefer ? new RegExp(c.prefer, "i") : undefined);
	const text = t ? renderTrace(c.path, t, c.got, c.want, c.raw, c.right) : "";
	const kind: Scored["kind"] = !t ? "none" : t.stopped ? "stopped" : "complete";
	const named = t ? [...new Set([c.printLine, ...t.steps.map((s) => s.line), ...(t.source ? [t.source.line] : []), ...(t.stopped ? [t.stopped.line] : [])])].sort((a, b) => a - b) : [];
	// A method the text points at as where the value is made or goes wrong.
	const blamed = t?.source && /(?<!Either.*)gives the wrong value|It is made by/.test(text)
		? { method: t.source.method, from: t.source.declared, to: bodyEnd(c.lines, t.source.declared) }
		: undefined;
	const fix = fixLinesOf(c, known);
	const fixLines = fix ?? [];
	const base = { id: c.id, kind, named, ...(blamed ? { blamed } : {}), fixLines, text };
	if (!fix) return { ...base, outcome: "unfixed" };
	if (!t) return { ...base, outcome: "no-trace" };
	if (fixLines.length > BROAD_FIX) return { ...base, outcome: "broad" };
	const near = fixLines.some((f) => named.some((n) => Math.abs(n - f) <= 1) || (blamed && f >= blamed.from && f <= blamed.to));
	if (near) return { ...base, outcome: "hit" };
	if (blamed) return { ...base, outcome: "misled" };
	return { ...base, outcome: t.stopped ? "honest-stop" : "miss" };
}

export function summarize(scored: readonly Scored[]): TraceSummary {
	const n = (o: Outcome) => scored.filter((s) => s.outcome === o).length;
	return { cases: scored.length, fixed: scored.length - n("unfixed"), hit: n("hit"), honestStop: n("honest-stop"), misled: n("misled"), miss: n("miss"), broad: n("broad"), noTrace: n("no-trace") };
}

export function loadCases(): TraceCase[] {
	return existsSync(CASES) ? (JSON.parse(readFileSync(CASES, "utf8")) as TraceCase[]) : [];
}

// ---- cli -----------------------------------------------------------------------------------------------------------

function main(): void {
	const [cmd = "score", ...rest] = process.argv.slice(2);
	const arg = (k: string) => rest.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
	if (cmd === "harvest") {
		const untraced: Untraced[] = [];
		const cases = harvest(arg("results") ?? path.join("results", "ide-matrix"), untraced);
		mkdirSync(CORPUS_DIR, { recursive: true });
		writeFileSync(CASES, JSON.stringify(cases, null, 1));
		writeFileSync(path.join(CORPUS_DIR, "untraced.json"), JSON.stringify(untraced, null, 1));
		console.log(`${cases.length} cases (${cases.filter((c) => c.fixed).length} with a fix) → ${CASES}; ${untraced.length} lacking checks with no trace (${untraced.filter((u) => u.near).length} with a near printed row) → untraced.json`);
		return;
	}
	const known = loadKnown();
	const scored = loadCases().map((c) => scoreCase(c, known));
	const sum = summarize(scored);
	if (rest.includes("--list")) {
		for (const s of scored) {
			console.log(`${s.outcome.padEnd(11)} ${s.kind.padEnd(8)} ${s.id}  named ${s.named.join(",")}${s.blamed ? `  blames ${s.blamed.method} ${s.blamed.from}-${s.blamed.to}` : ""}  fix ${s.fixLines.slice(0, 8).join(",")}${s.fixLines.length > 8 ? "…" : ""}`);
			if (rest.includes("--text")) console.log(`            ${s.text.trim()}`);
		}
	}
	console.log(JSON.stringify(sum));
	if (rest.includes("--update-baseline")) {
		writeFileSync(BASELINE, JSON.stringify(sum, null, 1));
		console.log(`baseline → ${BASELINE}`);
	}
}

if (process.argv[1] && /traceCorpus\.(m?js|ts)$/.test(process.argv[1])) main();
