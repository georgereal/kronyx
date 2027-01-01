/**
 * A failing test run once more, with every line of the project's code it reached and what its variables held (vscode-free).
 * Each language writes the same record (`FollowedCall`); this is how it is shown. A red assertion says what came out; the
 * lines and values say where it went wrong (tiers-r5: three rounds on a test that handed over an iterator, over the words
 * "Expected values to be strictly deep-equal:").
 */
import { RESENT_LIMIT } from "../../context/ingest/commandOutput";
import type { Followed } from "../types";
import { hidesError, hidingBlock, withoutText, renderHidden, type HiddenError } from "./hidden";

export interface FollowedStep { line: number; set?: Record<string, string>; threw?: string; /** Where the error was caught, when no line of that block ran. */ caughtAt?: number }
export interface FollowedCall {
	/** Workspace-relative. */
	path: string;
	/** Empty for a function without a name. */
	name: string;
	/** Line the function starts on. */
	line: number;
	/** The test's own line this call came from. */
	from?: number;
	args: Record<string, string>;
	steps: FollowedStep[];
	returned?: string;
	threw?: string;
	/** It came to its end; what it gave back is not known. */
	ended?: boolean;
}
/** Said when a recorder stopped before the end of the test. */
export const cutAt = (calls: readonly FollowedCall[], max: { calls: number; steps: number }): string | undefined => {
	const parts = [calls.length >= max.calls ? `only the first ${max.calls} calls are recorded` : "", calls.some((c) => c.steps.length >= max.steps) ? `only the first ${max.steps} lines a call ran are recorded` : ""].filter(Boolean);
	return parts.length ? parts.join(", and ") : undefined;
};
/** The line of the test that failed, and what the test's own variables held there. */
export interface FailedLine { path: string; line: number; values: Record<string, string> }

const values = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `${k} = ${v}`).join(", ");
const ending = (c: FollowedCall) => (c.threw !== undefined ? `threw ${c.threw}` : c.returned !== undefined ? `returned ${c.returned}` : c.ended ? "ran to its end" : "did not finish");

/** The errors these calls caught and said nothing about. */
export function hiddenErrors(calls: readonly FollowedCall[], textOf: (path: string) => string | undefined): HiddenError[] {
	return calls.flatMap((c) => c.steps.flatMap((s, i): HiddenError[] => {
		const next = c.steps.slice(i + 1, i + 6).map((x) => x.line);
		if (!s.threw || (s.caughtAt === undefined && !next.length)) return [];
		const block = hidingBlock(textOf(c.path) ?? "", s.caughtAt === undefined ? next : [s.caughtAt]);
		return block && hidesError(block, s.threw) ? [{ path: c.path, from: block.from, to: block.to, error: s.threw }] : [];
	}));
}

const EMPTY = /^(?:""|''|text ""|\[\]|\{\}|0 elements \[\]|Optional\.empty|None|null|undefined)$/;

/** The project's methods in the files the test reached that did not run, when nothing came out: a callback a library was to
 *  call, a step nobody calls. */
function neverRan(calls: readonly FollowedCall[], textOf: (path: string) => string | undefined, method: RegExp): string | undefined {
	const out: Array<[string, string]> = [];
	for (const path of new Set(calls.map((c) => c.path))) {
		const code = withoutText(textOf(path) ?? "");
		const ran = new Set(calls.filter((c) => c.path === path).map((c) => c.name.replace(/^(?:new |.*\.)/, "")));
		for (const m of code.matchAll(method)) {
			const name = m[1]!;
			const line = code.slice(0, m.index + m[0].lastIndexOf(name)).split("\n").length;
			const rest = code.slice(m.index + m[0].length);
			if (ran.has(name) || /^(?:if|for|while|switch|catch|return|new|else|do|try|synchronized|with|function|constructor|main|__\w+|toString|equals|hashCode|(?:get|set|is)[A-Z]\w*)$/.test(name) || /\b(?:new|return|else)\s+\w+[ \t]*\($/.test(m[0].slice(0, m[0].indexOf(name) + name.length + 1)) || /^[ \t]*\}/.test(rest)) continue;
			out.push([path, `${name} (line ${line})`]);
		}
	}
	const files = [...new Set(out.map(([p]) => p))].slice(0, 3).map((p) => { const own = out.filter(([q]) => q === p).map(([, n]) => n); return `in ${p.split("/").pop()} ${own.slice(0, 12).join(", ")}${own.length > 12 ? `, and ${own.length - 12} more` : ""}`; });
	return out.length ? `Written and never run by this test: ${files.join("; ")}. If one of them makes the output, find out why nothing calls it.` : undefined;
}

/** What the failing assertion looked at: its variables, with their values. */
function lookedAt(at: FailedLine | undefined, textOf: (path: string) => string | undefined): string | undefined {
	const line = at && textOf(at.path)?.split("\n")[at.line - 1];
	if (!line) return undefined;
	const bare = line.replace(/"(?:\\.|[^"\\])*"/g, '""');
	const used = Object.entries(at.values).filter(([k]) => new RegExp(`(?<![\\w$.])${k.replace(/\$/g, "\\$")}(?![\\w$])`).test(bare));
	return used.length ? `At line ${at.line} of the test, ${used.map(([k, v]) => `${k} = ${v}${EMPTY.test(v) ? " (empty: nothing came out)" : ""}`).join(", ")}.` : undefined;
}

/** How much of the record is shown: calls in the list, and values per line. The first step that fits is taken, and whatever
 *  a step leaves out is counted and named. */
const STEPS = [{ calls: 400, each: 12 }, { calls: 120, each: 8 }, { calls: 60, each: 5 }, { calls: 30, each: 3 }, { calls: 14, each: 2 }] as const;
type Step = (typeof STEPS)[number];

/** Of `n` items the ones to show: the first ones, the last ones, and those that must be there. */
function chosen(n: number, max: number, must: (i: number) => boolean): Set<number> {
	if (n <= max) return new Set(Array.from({ length: n }, (_, i) => i));
	const keep = new Set<number>();
	for (let i = 0; i < n && keep.size < Math.ceil(max / 4); i++) if (must(i)) keep.add(i);
	const last = Math.max(1, Math.floor(max / 4));
	for (let i = n - last; i < n; i++) keep.add(i);
	for (let i = 0; i < n && keep.size < max; i++) keep.add(i);
	return keep;
}
const span = (a: number, b: number) => (a === b ? `#${a}` : `#${a}-#${b}`);
const callName = (c: FollowedCall) => c.name || `a function without a name (line ${c.line})`;

const TO_ITS_END = "ran to its end";
/** In a long record, calls that take nothing and run one line (a getter) say nothing by their place in it: they are counted
 *  once instead (nemotron tiers-r9-java-billing-2: 48 of 80 calls, around the 30 that showed the fault). */
function plainCalls(ran: readonly FollowedCall[], own: readonly FollowedCall[]): Set<FollowedCall> {
	return new Set(ran.length <= 24 ? [] : ran.filter((c) => c.name && !/^new /.test(c.name) && !(Array.isArray(c.args) ? c.args.length : Object.keys(c.args ?? {}).length) && c.steps.length === 1 && !c.steps[0]!.set && !c.steps[0]!.threw && c.threw === undefined && ending(c) === TO_ITS_END && !own.includes(c)));
}

/** Every call in the order they ran, one line each. */
function callList(ran: readonly FollowedCall[], own: readonly FollowedCall[], step: Step, plain: ReadonlySet<FollowedCall>, ended: boolean): string[] {
	const keep = chosen(ran.length, step.calls, (i) => ran[i]!.threw !== undefined || own.includes(ran[i]!));
	const said = (c: FollowedCall) => `${callName(c)}(${values(c.args)})${ended && ending(c) === TO_ITS_END ? "" : ` ${ending(c)}`}`;
	const out: string[] = [];
	for (let i = 0; i < ran.length;) {
		let j = i;
		if (plain.has(ran[i]!)) { i++; continue; }
		if (!keep.has(i)) {
			const names = new Map<string, number>();
			for (; j < ran.length && !keep.has(j); j++) if (!plain.has(ran[j]!)) names.set(callName(ran[j]!), (names.get(callName(ran[j]!)) ?? 0) + 1);
			out.push(`  ${span(i + 1, j)} not listed: ${[...names].map(([n, k]) => `${n} ${k} time${k === 1 ? "" : "s"}`).join(", ")}`);
		} else {
			const text = said(ran[i]!);
			while (j < ran.length && keep.has(j) && !plain.has(ran[j]!) && said(ran[j]!) === text) j++;
			out.push(`  ${span(i + 1, j)} ${text}`);
		}
		i = j;
	}
	return out;
}

/** What one line did, over all calls of its method: each value with the call that set it. */
function passes(runs: ReadonlyArray<{ call: number; step: FollowedStep }>, tagged: boolean, max: number): string {
	const each: Array<{ from: number; to: number; text: string; threw: boolean }> = [];
	for (const { call, step } of runs) {
		const text = [step.set ? values(step.set) : "", step.threw ? `threw ${step.threw}` : ""].filter(Boolean).join(", ");
		const last = each.at(-1);
		if (!text) continue;
		if (tagged && last?.text === text) last.to = call;
		else each.push({ from: call, to: call, text, threw: !!step.threw });
	}
	if (!each.length) return runs.length > 1 ? `   (ran ${runs.length} times)` : "";
	const keep = chosen(each.length, max, (i) => each[i]!.threw);
	const shown: string[] = [];
	for (let i = 0, gap = 0; i <= each.length; i++) {
		if (i < each.length && !keep.has(i)) { gap++; continue; }
		if (gap) shown.push(`(${gap} more not listed)`);
		gap = 0;
		if (i < each.length) shown.push(`${tagged ? `${span(each[i]!.from, each[i]!.to)} ` : ""}${each[i]!.text}`);
	}
	return `   → ${shown.join(tagged ? "; " : "; then ")}`;
}

/** The record as text. It is chosen from the whole record, never cut to a length: each call is listed, each line of code is
 *  shown once, and what there is no room for is counted and named. It used to leave calls out without a word (nemotron
 *  excel-focus-r4: of a header row only its last cell was shown, and the model reasoned for 75,000 characters about a method
 *  that had run, thinking it had not). `cut`: what the recorder itself did not keep, in words. */
export function renderFollowed(calls: readonly FollowedCall[], failingLine: number, textOf: (path: string) => string | undefined, at?: FailedLine, method?: RegExp, cut?: string, room = RESENT_LIMIT): Followed | undefined {
	const ran = calls.filter((c) => c.steps.length);
	if (!ran.length) return undefined;
	// What the failing statement called itself comes first among the methods.
	const own = ran.filter((c) => c.from === failingLine);
	const source = (path: string, n: number) => (textOf(path)?.split("\n")[n - 1] ?? "").replace(/\t/g, "  ").trimEnd();
	const hidden = hiddenErrors(calls, textOf);
	const seenThere = lookedAt(at, textOf);
	// Nothing came out: what was written to make it and never ran is where the run did not get to.
	// An error that came through this line says itself what went wrong.
	const nothing = !own.some((c) => c.threw !== undefined) && (seenThere?.includes("nothing came out") || calls.some((c) => c.from === failingLine && c.threw === undefined && EMPTY.test(c.returned ?? "-") && !/^(?:None|null|undefined)$/.test(c.returned!)));
	const lead = [seenThere, renderHidden(hidden, textOf), nothing && method ? neverRan(ran, textOf, method) : undefined].filter((x): x is string => !!x);

	const plain = plainCalls(ran, own);
	const ended = ran.filter((c) => ending(c) === TO_ITS_END).length > 8;
	const counts = (of: ReadonlySet<FollowedCall>) => { const n = new Map<string, number>(); for (const c of of) n.set(c.name, (n.get(c.name) ?? 0) + 1); return n; };

	const methods = new Map<string, Array<{ call: number; c: FollowedCall }>>();
	ran.forEach((c, i) => { const k = `${c.path}:${c.line}:${c.name}`; methods.set(k, [...(methods.get(k) ?? []), { call: i + 1, c }]); });
	const rank = (g: Array<{ c: FollowedCall }>) => (g.some((x) => own.includes(x.c)) ? 0 : g.some((x) => x.c.threw !== undefined) ? 1 : 2);
	const groups = [...methods.values()].sort((a, b) => rank(a) - rank(b));

	const section = (g: Array<{ call: number; c: FollowedCall }>, step: Step) => {
		const { path } = g[0]!.c;
		const reached = [...new Set(g.flatMap((x) => x.c.steps.map((s) => s.line)))].sort((a, b) => a - b);
		const body = reached.map((l) => `    ${l}: ${source(path, l)}${passes(g.flatMap((x) => x.c.steps.filter((s) => s.line === l).map((s) => ({ call: x.call, step: s }))), g.length > 1, step.each)}`);
		return { path, reached, title: `${callName(g[0]!.c)} in ${path}${g.length > 1 ? ` (${g.length} calls)` : ""}:`, body };
	};
	/** Constants of the file that the shown lines use: they are set before any test runs. */
	const constants = (lines: Record<string, number[]>) => Object.entries(lines).flatMap(([path, ns]) => {
		const all = textOf(path)?.split("\n") ?? [];
		const shown = ns.map((n) => all[n - 1] ?? "").join("\n");
		const at = all.flatMap((l, i) => { const name = /^(?:export\s+)?(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)(?:\s*:[^=]+)?\s*=(?![=>])/.exec(l)?.[1]; return name && !ns.includes(i + 1) && new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(shown) ? [i + 1] : []; }).slice(0, 12);
		return at.length ? [{ path, at, text: `Set at the top of ${path}:\n${at.map((n) => `    ${n}: ${source(path, n).slice(0, 200)}`).join("\n")}` }] : [];
	});

	const build = (step: Step, left: number): Followed => {
		const sections = groups.map((g) => section(g, step));
		const shown = sections.slice(0, sections.length - left);
		const lines: Record<string, number[]> = {};
		for (const s of shown) (lines[s.path] ??= []).push(...s.reached);
		const consts = constants(lines);
		for (const c of consts) lines[c.path]!.push(...c.at);
		for (const h of hidden) (lines[h.path] ??= []).push(...Array.from({ length: h.to - h.from + 1 }, (_, i) => h.from + i));
		const gone = sections.slice(sections.length - left);
		const text = [
			...lead,
			`The calls of the project's code, in the order they ran (${ran.length}${ended ? "; each ran to its end unless it says otherwise" : ""}${cut ? `; ${cut}` : ""}):`,
			...callList(ran, own, step, plain, ended),
			...(plain.size ? [`  Left out of this list, since they take nothing and run one line: ${[...counts(plain)].map(([n, k]) => `${n}() ${k} time${k === 1 ? "" : "s"}`).join(", ")}.`] : []),
			`The lines that ran, each once, with what it set${groups.some((g) => g.length > 1) ? " (#: in which call)" : ""}:`,
			...shown.flatMap((s) => [s.title, ...s.body]),
			...(gone.length ? [`Ran too, lines not shown here: ${gone.map((s) => `${s.title.slice(0, -1)}, lines ${s.reached[0]}-${s.reached.at(-1)}`).join("; ")}.`] : []),
			...consts.map((c) => c.text),
		].join("\n");
		return { text, lines, calls: [...calls] };
	};
	for (const step of STEPS) { const r = build(step, 0); if (r.text.length <= room) return r; }
	const least = STEPS.at(-1)!;
	for (let left = 1; left < groups.length; left++) { const r = build(least, left); if (r.text.length <= room) return r; }
	return build(least, groups.length - 1);
}
