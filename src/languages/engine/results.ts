/**
 * What a test run printed, in one form whatever the runner (vscode-free). Each runner's file says how its output is read
 * (`reads.tests`). The summary added below the output is Maven's, which the harness's own readers know: which tests failed,
 * where, and how many ran. Nothing a runner printed is changed.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { everywhere, pattern } from "./messages";
import type { TestReader, Tool } from "./tools";

export interface TestFailure { cls: string; name: string; line?: number; message: string; expected?: string; was?: string; threw?: boolean }
export interface TestRun { ran: number; failed: number; errors: number; skipped: number; failures: TestFailure[] }

/** Code that is not the project's: installed packages and the runtime's own files. */
export const LIBRARY_PATH = /(?:^|\/)(?:node_modules|site-packages|dist-packages|\.gradle|\.m2)\/|\/lib\/python[\d.]+\/|^node:|^<|^internal\//;
const stem = (p: string): string => p.split("/").pop()!.replace(/\.\w+$/, "");
const dedent = (t: string): string => { const lines = t.split("\n"); const by = Math.min(...lines.slice(1).filter((l) => l.trim()).map((l) => /^\s*/.exec(l)![0].length)); return [lines[0]!.trim(), ...lines.slice(1).map((l) => l.slice(Number.isFinite(by) ? by : 0).trimEnd())].join("\n").trim(); };
const count = (source: string | undefined, output: string): number | undefined => { const all = source ? [...output.matchAll(everywhere(source))] : []; return all.length ? all.reduce((n, m) => n + Number(m[1]), 0) : undefined; };
const ASSERTS = /^(?:[\w.]*Assertion\w*|[\w.]*ComparisonFailure|Failed)\b|^(?:assert |expect\()|^Failed: /;

function blocks(r: TestReader, output: string): Array<{ at: RegExpMatchArray; body: string }> {
	const starts = [...output.matchAll(everywhere(r.start))];
	return starts.flatMap((at, i) => {
		const body = output.slice(at.index! + at[0].length, starts[i + 1]?.index);
		const stop = r.stop ? pattern(r.stop).exec(body) : null;
		const part = stop ? body.slice(0, stop.index) : body;
		return r.skip && pattern(r.skip).test(part) ? [] : [{ at, body: part }];
	});
}

function readFailure(r: TestReader, at: RegExpMatchArray, body: string, file: string | undefined): TestFailure {
	const g = at.groups ?? {};
	// A file that could not be read stands in the place of a test.
	const own = g.path ?? file ?? (/\/.*\.\w+$/.test(g.name ?? "") ? g.name : undefined);
	const places = r.place ? [...body.matchAll(everywhere(r.place))].map((m) => ({ path: m.groups!.path!, line: Number(m.groups!.line) })).filter((p) => !LIBRARY_PATH.test(p.path)) : [];
	const place = (own && places.find((p) => stem(p.path) === stem(own))) || places[0];
	const found = r.message ? pattern(r.message).exec(body)?.groups : undefined;
	const said = r.lines ? [...body.matchAll(everywhere(r.lines))].map((m) => m.groups!.message!).join("\n") : found?.message ?? found?.said;
	const kind = r.kind ? pattern(r.kind).exec(body)?.groups?.kind : undefined;
	const text = dedent(said ?? g.message ?? "");
	const message = kind && !text.startsWith(kind) ? `${kind}: ${text}` : text;
	const values = r.values ? pattern(r.values).exec(body)?.groups : undefined;
	// `TestRows.test_it` names its class; a function's class is its file.
	const parts = /^([A-Z]\w*)\.(\w.*)$/.exec(g.name ?? "");
	return {
		cls: g.cls?.split(".").filter((p, i, all) => i < all.length - 1 || p !== g.name).pop() ?? parts?.[1] ?? stem(own ?? place?.path ?? "tests"),
		name: (parts?.[2] ?? g.name ?? "tests").trim(),
		...(place ?? (g.line ? { line: Number(g.line) } : undefined) ? { line: place?.line ?? Number(g.line) } : {}),
		message,
		...(values?.expected !== undefined && values.was !== undefined ? { expected: values.expected, was: values.was } : {}),
		...(message && !ASSERTS.test(message) && /^[\w.]*(?:Error|Exception|Exit|Iteration)\b/.test(message) ? { threw: true } : {}),
	};
}

/** The run a reader sees in this output, or undefined when it is not its runner's. */
export function readTests(r: TestReader, output: string): TestRun | undefined {
	if (!pattern(r.seen).test(output)) return undefined;
	const seen = new Set<string>();
	const failures = blocks(r, output).map(({ at, body }) => readFailure(r, at, body, r.file ? [...output.slice(0, at.index).matchAll(everywhere(r.file))].at(-1)?.groups?.path : undefined))
		// Jest lists every failure again at the end of a long run.
		.filter((f) => { const key = `${f.cls}.${f.name}`; return !seen.has(key) && !!seen.add(key); });
	const errors = count(r.counts.errors, output) ?? 0;
	const failed = count(r.counts.failed, output) ?? Math.max(0, failures.length - errors);
	const skipped = count(r.counts.skipped, output) ?? 0;
	return { ran: count(r.counts.ran, output) ?? (count(r.counts.passed, output) ?? 0) + failed + errors + skipped, failed, errors, skipped, failures };
}

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#(?:10|xa);/gi, "\n").replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))).replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const attribute = (tag: string, name: string) => { const v = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag)?.[1]; return v === undefined ? undefined : unescape(v); };

/** A run from its report files, JUnit's XML form. */
export function readReports(xml: string): TestRun {
	const run: TestRun = { ran: 0, failed: 0, errors: 0, skipped: 0, failures: [] };
	for (const m of xml.matchAll(/<testcase\b((?:[^>"]|"[^"]*")*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
		run.ran++;
		const body = m[2] ?? "";
		if (/<skipped\b/.test(body)) { run.skipped++; continue; }
		const bad = /<(failure|error)\b((?:[^>"]|"[^"]*")*)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
		if (!bad) continue;
		const cls = (attribute(m[1]!, "classname") ?? "Tests").split(/[.$]/).pop()!;
		const trace = unescape((bad[3] ?? "").replace(/^<!\[CDATA\[|\]\]>$/g, ""));
		const type = attribute(bad[2]!, "type") ?? "";
		const threw = !/Assertion|ComparisonFailure|MultipleFailures/.test(type);
		if (threw) run.errors++; else run.failed++;
		const whole = attribute(bad[2]!, "message") ?? trace.split("\n")[0] ?? "";
		const message = whole.startsWith(`${type}: `) ? whole.slice(type.length + 2) : whole;
		const values = /\s*(?:==>\s*)?expected: <([\s\S]*?)> but was: <([\s\S]*?)>\s*$/.exec(message);
		const line = new RegExp(`\\(${cls}\\.\\w+:(\\d+)\\)`).exec(trace)?.[1];
		run.failures.push({
			cls, name: (attribute(m[1]!, "name") ?? "test").replace(/\(.*\)$/s, ""), message: `${threw && type ? `${type.split(".").pop()}: ` : ""}${values ? message.slice(0, values.index) : message}`,
			...(line ? { line: Number(line) } : {}), ...(values ? { expected: values[1]!, was: values[2]! } : {}), ...(threw ? { threw } : {}),
		});
	}
	return run;
}

/** The reports a run wrote since it began. */
function reportsSince(root: string, where: string, since: number): string {
	const dir = path.join(root, path.posix.dirname(where));
	try {
		return readdirSync(dir).filter((f) => f.endsWith(".xml")).map((f) => path.join(dir, f)).filter((f) => statSync(f).mtimeMs >= since - 1000).slice(0, 200).map((f) => readFileSync(f, "utf8")).join("\n");
	} catch { return ""; }
}

const NAME = /^[\w$]+$/;
const MARK = "[harness: this run's tests in one form]";
/** A failing test in Maven's form. A name that is a sentence is written as a word, and given whole behind it. */
function entry(f: TestFailure): string {
	const first = f.message.split("\n")[0]!.trim();
	const name = f.name.replace(/[^\w$]+/g, "_").replace(/^_+|_+$/g, "") || "test";
	const kind = f.threw ? /^([\w.]+?)(?:Error|Exception)?(?:: |$)/.exec(first) : null;
	const said = kind ? `» ${kind[1]!.split(".").pop()} ${first.slice(kind[0].length)}` : first;
	const values = f.expected !== undefined && !/expected: </.test(said) ? `${said ? " ==> " : ""}expected: <${f.expected}> but was: <${f.was}>` : "";
	return `[ERROR]   ${f.cls}.${name}:${f.line ?? 0} ${NAME.test(f.name) ? "" : `"${f.name}": `}${said.slice(0, 500)}${values}`.trimEnd();
}
export const summaryOf = (run: TestRun): string => {
	const totals = `Tests run: ${run.ran}, Failures: ${run.failed}, Errors: ${run.errors}, Skipped: ${run.skipped}`;
	return run.failures.length ? [MARK, "[ERROR] Failures:", ...run.failures.slice(0, 60).map(entry), `[ERROR] ${totals}`].join("\n") : totals;
};

/** The output with that summary below it. As it is when no reader knows it, or it is in that form already. */
export function withTestSummary(tools: readonly Tool[], output: string, at?: { root: string; since: number }): string {
	if (/^(?:\[(?:ERROR|INFO|WARNING)\] )?Tests run: \d+/m.test(output)) return output;
	for (const t of tools) {
		const r = t.reads?.tests;
		if (!r || !pattern(r.seen).test(output)) continue;
		const xml = r.reports && at ? reportsSince(at.root, r.reports, at.since) : "";
		const run = xml ? readReports(xml) : readTests(r, output);
		if (run && (run.ran || run.failures.length)) return `${output}\n\n${summaryOf(run)}`;
	}
	return output;
}
