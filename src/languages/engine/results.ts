/**
 * What a test run printed, in one form whatever the runner (vscode-free). Each runner's file says how its output is read
 * (`reads.tests`). The summary added below the output is Maven's, which the harness's own readers know: which tests failed,
 * where, and how many ran. Nothing a runner printed is changed.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { everywhere, pattern } from "./messages";
import type { TestReader, Tool } from "./tools";

export interface TestFailure { cls: string; name: string; line?: number; /** The file of that line, as the runner names it. */ path?: string; message: string; expected?: string; was?: string; threw?: boolean; /** The project's own line an exception came from, when that is not the test's. */ raised?: { path: string; line: number }; /** What the runner prints below its message and the message lacks: a value's origin, the parts that differ. */ also?: string[] }
export interface TestRun { ran: number; failed: number; errors: number; skipped: number; failures: TestFailure[] }

/** Code that is not the project's: installed packages and the runtime's own files. */
export const LIBRARY_PATH = /(?:^|\/)(?:node_modules|site-packages|dist-packages|\.gradle|\.m2)\/|\/lib\/python[\d.]+\/|^node:|^<|^internal\//;
const stem = (p: string): string => p.split("/").pop()!.replace(/\.\w+$/, "");
const dedent = (t: string): string => { const lines = t.split("\n"); const by = Math.min(...lines.slice(1).filter((l) => l.trim()).map((l) => /^\s*/.exec(l)![0].length)); return [lines[0]!.trim(), ...lines.slice(1).map((l) => l.slice(Number.isFinite(by) ? by : 0).trimEnd())].join("\n").trim(); };
const count = (source: string | undefined, output: string): number | undefined => { const all = source ? [...output.matchAll(everywhere(source))] : []; return all.length ? all.reduce((n, m) => n + Number(m[1]), 0) : undefined; };
/** A value printed as an indented block, on one line: `0: 'a'` below `1: 'b'` is `['a', 'b']`. */
export function compact(value: string): string {
	const lines = value.split("\n").filter((l) => l.trim());
	if (/^[|>]-?$/.test(lines[0]?.trim() ?? "")) return dedent(`\n${lines.slice(1).join("\n")}`).replace(/\n/g, "\\n");
	if (lines.length < 2 && !/^\s+\S/.test(value)) return value.trim();
	const depth = (l: string) => /^ */.exec(l)![0].length;
	const read = (from: number, to: number): string => {
		const parts: Array<[string, string]> = [];
		for (let i = from; i < to;) {
			let end = i + 1;
			while (end < to && depth(lines[end]!) > depth(lines[i]!)) end++;
			const m = /^\s*(.+?):(?: (.*))?$/.exec(lines[i]!);
			if (!m) return lines.slice(from, to).map((l) => l.trim()).join(" ");
			parts.push([m[1]!, end > i + 1 ? read(i + 1, end) : m[2] ?? ""]);
			i = end;
		}
		return parts.every(([k], i) => k === String(i)) ? `[${parts.map(([, v]) => v).join(", ")}]` : `{${parts.map(([k, v]) => `${k}: ${v}`).join(", ")}}`;
	};
	return read(0, lines.length);
}
const ASSERTS = /^(?:[\w.]*Assertion\w*|[\w.]*ComparisonFailure|Failed)\b|^(?:assert |expect\()|^Failed: /;

function blocks(r: TestReader, output: string): Array<{ at: RegExpMatchArray; body: string }> {
	const starts = [...output.matchAll(everywhere(r.start))];
	const bodyOf = (i: number): string => { const b = output.slice(starts[i]!.index! + starts[i]![0].length, starts[i + 1]?.index); if (!b.trim() && starts[i + 1]) return bodyOf(i + 1); const stop = r.stop ? pattern(r.stop).exec(b) : null; return stop ? b.slice(0, stop.index) : b; };
	return starts.flatMap((at, i) => {
		const body = output.slice(at.index! + at[0].length, starts[i + 1]?.index);
		const stop = r.stop ? pattern(r.stop).exec(body) : null;
		const part = stop ? body.slice(0, stop.index) : body;
		// One error under several names: it is said once, below the last of them.
		if (r.grouped && !body.trim() && starts[i + 1]) return [{ at, body: bodyOf(i + 1) }];
		return r.skip && pattern(r.skip).test(part) ? [] : [{ at, body: part }];
	});
}

export function readFailure(r: TestReader, at: RegExpMatchArray, body: string, file: string | undefined): TestFailure {
	const g = at.groups ?? {};
	// A file that could not be read stands in the place of a test.
	const own = g.path ?? file ?? (/\/.*\.\w+$/.test(g.name ?? "") ? g.name : undefined);
	const ways = [r.place ?? []].flat().map((w) => [...body.matchAll(everywhere(w))].map((m) => ({ path: m.groups!.path!, line: Number(m.groups!.line) })).filter((p) => !LIBRARY_PATH.test(p.path)));
	// A place in another file than the test's, which the runner named itself, is where the error came up, not the test's line.
	const place = own && (g.path || file) ? ways.flat().find((p) => stem(p.path) === stem(own)) : (own && ways.flat().find((p) => stem(p.path) === stem(own))) || ways.flat()[0];
	const found = r.message ? pattern(r.message).exec(body)?.groups : undefined;
	const said = r.lines ? [...body.matchAll(everywhere(r.lines))].map((m) => m.groups!.message!).join("\n") : found?.message ?? found?.said;
	const kind = r.kind ? pattern(r.kind).exec(body)?.groups?.kind : undefined;
	const text = dedent(said ?? g.message ?? "");
	const message = kind && !text.startsWith(kind) ? `${kind}: ${text}` : text;
	const compared = r.values ? pattern(r.values).exec(body)?.groups : undefined;
	// Both empty: the runner had no values to name.
	const values = compared?.expected?.trim() || compared?.was?.trim() ? compared : undefined;
	const also = r.also ? [...body.matchAll(everywhere(r.also))].map((m) => m.groups!.message!.replace(/\s*\n\s*/g, " ").trim()).filter((l) => !text.split("\n")[0]!.includes(l.replace(/^[-+] /, ""))) : [];
	const frames = r.raised ? [...body.matchAll(everywhere(r.raised.at))].map((m) => ({ path: m.groups!.path!, line: Number(m.groups!.line) })).filter((p) => !LIBRARY_PATH.test(p.path)) : [];
	const raised = r.raised?.last ? frames.at(-1) : frames[0];
	const threw = !!message && !ASSERTS.test(message) && /^(?:[\w.]*(?:Error|Exception|Exit|Iteration)\b|(?:[a-z_]\w*\.)+[A-Z]\w*(?::|$))/.test(message);
	// `TestRows.test_it` names its class; a function's class is its file.
	const parts = /^([A-Z]\w*)\.(\w.*)$/.exec(g.name ?? "");
	return {
		cls: g.cls?.split(".").filter((p, i, all) => i < all.length - 1 || p !== g.name).pop() ?? parts?.[1] ?? stem(own ?? place?.path ?? "tests"),
		name: (parts?.[2] ?? g.name ?? "tests").trim(),
		...(place ?? (g.line ? { line: Number(g.line) } : undefined) ? { line: place?.line ?? Number(g.line), ...(place ?? own ? { path: place?.path ?? own } : {}) } : own ? { path: own } : {}),
		message,
		...(values?.expected !== undefined && values.was !== undefined ? { expected: compact(values.expected), was: compact(values.was) } : {}),
		...(also.length ? { also: also.slice(0, 4) } : {}),
		...(threw ? { threw } : {}),
		...(threw && raised && stem(raised.path) !== stem(place?.path ?? own ?? "") ? { raised } : {}),
	};
}

/** The groups a test stands in are no part of the name its file gives it. They stay where two tests have one name. */
export function withoutGroups(failures: readonly TestFailure[]): void {
	const short = failures.map((f) => f.name.split(/ [>›] /).at(-1)!);
	failures.forEach((f, i) => { if (!failures.some((g, k) => k !== i && g.cls === f.cls && short[k] === short[i])) f.name = short[i]!; });
}

/** The run a reader sees in this output, or undefined when it is not its runner's. */
export function readTests(r: TestReader, output: string): TestRun | undefined {
	if (!pattern(r.seen).test(output)) return undefined;
	const seen = new Set<string>();
	const failures = blocks(r, output).map(({ at, body }) => readFailure(r, at, body, r.file ? [...output.slice(0, at.index).matchAll(everywhere(r.file))].at(-1)?.groups?.path : undefined))
		// Jest lists every failure again at the end of a long run.
		.filter((f) => { const key = `${f.cls}.${f.name}`; return !seen.has(key) && !!seen.add(key); });
	withoutGroups(failures);
	const errors = count(r.counts.errors, output) ?? 0;
	const failed = count(r.counts.failed, output) ?? Math.max(0, failures.length - errors);
	const skipped = count(r.counts.skipped, output) ?? 0;
	return { ran: count(r.counts.ran, output) ?? (count(r.counts.passed, output) ?? 0) + failed + errors + skipped, failed, errors, skipped, failures };
}

export const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#(?:10|xa);/gi, "\n").replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))).replace(/&apos;/g, "'").replace(/&amp;/g, "&");
export const attribute = (tag: string, name: string) => { const v = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag)?.[1]; return v === undefined ? undefined : unescape(v); };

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
/** The same, when the runner's own report was read and not what it printed. */
export const REPORT_MARK = "[harness: this run's tests, from the runner's own report]";
/** A failing test in Maven's form. A name that is a sentence is written as a word, and given whole behind it. */
function entry(f: TestFailure): string {
	const all = f.message.split("\n").map((l) => l.trim()).filter(Boolean);
	// "Expected values to be strictly equal:" says the values on the lines below it.
	const first = all[0]?.endsWith(":") && f.expected === undefined && !f.also?.length ? all.slice(0, 4).join(" ") : all[0] ?? "";
	const name = f.name.replace(/[^\w$]+/g, "_").replace(/^_+|_+$/g, "") || "test";
	const said = `${f.threw ? "» " : ""}${first}${f.also?.length && f.expected === undefined ? ` (${f.also.join("; ").slice(0, 400)})` : ""}`;
	const values = f.expected !== undefined && !/expected: </.test(said) ? `${said ? " ==> " : ""}expected: <${f.expected.slice(0, 300)}> but was: <${f.was!.slice(0, 300)}>` : "";
	return `[ERROR]   ${f.cls}.${name}:${f.line ?? 0} ${NAME.test(f.name) ? "" : `"${f.name}": `}${said.slice(0, 900)}${values}${f.raised ? ` [raised at ${f.raised.path.split("/").pop()}:${f.raised.line}]` : ""}`.trimEnd();
}
export const summaryOf = (run: TestRun, mark = MARK): string => {
	const totals = `Tests run: ${run.ran}, Failures: ${run.failed}, Errors: ${run.errors}, Skipped: ${run.skipped}`;
	return run.failures.length ? [mark, "[ERROR] Failures:", ...run.failures.slice(0, 60).map(entry), `[ERROR] ${totals}`].join("\n") : mark === MARK ? totals : `${mark}\n${totals}`;
};

/** Where a test stands by its name, when one line of its file has it: what there is when the runner gives no line of it. */
function testLine(root: string, file: string, name: string): number | undefined {
	let text: string;
	try { text = readFileSync(path.resolve(root, file), "utf8"); } catch { return undefined; }
	const last = name.split(" > ").at(-1)!.replace(/\[.*\]$/, "");
	const at = text.split("\n").flatMap((l, i) => (["\"", "'", "`"].some((q) => l.includes(q + last + q)) || new RegExp(`\\bdef ${last.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\(`).test(l) ? [i + 1] : []));
	return at.length === 1 ? at[0] : undefined;
}

/** The output with that summary below it. As it is when no reader knows it, or it is in that form already. */
export function withTestSummary(tools: readonly Tool[], output: string, at?: { root: string; since: number; run?: TestRun }, written?: (root: string, path: string, line: number) => { path: string; line: number } | undefined): string {
	if (/^(?:\[(?:ERROR|INFO|WARNING)\] )?Tests run: \d+/m.test(output)) return output;
	// A compiled test's line is that of the file it was written in.
	const own = (run: TestRun) => {
		if (at) for (const f of run.failures) if (!f.line && f.path) f.line = testLine(at.root, f.path, f.name);
		if (at && written) for (const f of run.failures) {
			const p = f.path && f.line ? written(at.root, f.path, f.line) : undefined;
			if (p) f.line = p.line;
		}
		return run;
	};
	if (at?.run) {
		// A command may run the tests more than once and leave the report of one run: what it printed knows more then.
		const printed = tools.flatMap((t) => (t.reads?.tests ? readTests(t.reads.tests, output) ?? [] : [])).some((r) => r.failures.length > at.run!.failures.length || r.ran > at.run!.ran);
		if (!printed) return `${output}\n\n${summaryOf(own(at.run), REPORT_MARK)}`.trimStart();
	}
	for (const t of tools) {
		const r = t.reads?.tests;
		if (!r || !pattern(r.seen).test(output)) continue;
		const xml = r.reports && at ? reportsSince(at.root, r.reports, at.since) : "";
		const run = xml ? readReports(xml) : readTests(r, output);
		if (run && (run.ran || run.failures.length)) return `${output}\n\n${summaryOf(own(run))}`;
	}
	return output;
}
