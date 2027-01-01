/**
 * What does the harness say while the work is not right yet? The other walk (walk.ts) only shows that a correct solution
 * gets through. nemotron tiers-r9-java-billing: one run ended as completed with 10 of 12 project checks failing, and in the
 * others our own hints asked for the old form of a method back while its callers were being changed.
 *
 * unfinished: the reference solution with one requirement left out (walk-unfinished.json). The code builds, its tests are
 *   green, and the scripted model says it is done. That requirement must be put to the model and must not end as met.
 * half: the reference solution written one file at a time. A file that is finished must stay as it is: nothing may change it,
 *   ask for its old lines, or offer to take the change back.
 *
 * faulty: the reference solution with one known fault in it (walk-faulty.json; `second` are those written after the harness
 *   was last changed for them). The tests fail, the model reads, runs them again and talks, and then makes the right fix.
 *   Until then no message may lead it elsewhere: to another line, to a right test, or to an end.
 *
 * `npm run eval:walk -- --unfinished [--half] [--faulty [--set=first|second|third]] [--only=<project>] [--order=first,last] [--list]`
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ModelPort } from "../src/harness/core/contracts";
import { extractRequirements } from "../src/harness/tools/requirements";
import { isTestPath } from "../src/harness/tools/requirementCheck";
import { filesUnder, projectWorkspace, startOf, type EvalProject } from "./projects";
import { runScripted } from "./scripted";
import { nextOf, planFor, testCommand, textsOf, type Walk } from "./walk";

export interface Unfinished { project: string; leaves: string; why: string; names?: string;
	/** Files taken as the project had them, before the edits. */
	start?: string[];
	edits: { file: string; from: string; to: string }[];
	/** Tests that only show what is left out. */
	without?: string[] }

const usage = { inputTokens: 1000, outputTokens: 100, cachedTokens: 0 };
const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "");

/** The text of a test file without one test: from the line that names it, with the annotation above, to the line that ends it. */
function withoutTest(text: string, name: string): string {
	const lines = text.split("\n");
	const at = lines.findIndex((l) => l.includes(name));
	if (at < 0) throw new Error(`no test named ${name}`);
	const indent = /^\s*/.exec(lines[at]!)![0].length;
	const from = /^\s*@/.test(lines[at - 1] ?? "") ? at - 1 : at;
	let to = at + 1;
	while (to < lines.length && (!lines[to]!.trim() || /^\s*/.exec(lines[to]!)![0].length > indent)) to++;
	return [...lines.slice(0, from), ...lines.slice(/^\s*[})]/.test(lines[to] ?? "") ? to + 1 : to)].join("\n");
}

/** The files of an unfinished solution. An edit that no longer fits its reference is an error: it would test nothing. */
export function unfinishedFiles(p: EvalProject, u: Unfinished): Map<string, string> {
	const files = new Map(filesUnder(path.join(p.dir, "reference")).map((f) => [f, read(path.join(p.dir, u.start?.includes(f) ? "start" : "reference", f))] as const));
	for (const e of u.edits) {
		const text = files.get(e.file);
		if (text?.split(e.from).length !== 2) throw new Error(`walk-unfinished.json, ${u.project} ${u.leaves}: the text to change stands ${(text?.split(e.from).length ?? 1) - 1} times in ${e.file}`);
		files.set(e.file, text.replace(e.from, () => e.to));
	}
	for (const name of u.without ?? []) {
		const f = [...files].find(([k, t]) => isTestPath(k) && t.includes(name));
		if (!f) throw new Error(`walk-unfinished.json, ${u.project} ${u.leaves}: no test named ${name}`);
		files.set(f[0], withoutTest(f[1], name));
	}
	return files;
}

type Say = (n: number, next: string) => { text: string; calls: { name: string; input: unknown }[] };
async function scripted(p: EvalProject, style: string, say: Say, maxTurns: number, after?: (root: string, turn: number) => void): Promise<Walk & { shown: { type: string; [key: string]: unknown }[] }> {
	const root = projectWorkspace(p);
	const code = filesUnder(path.join(p.dir, "reference"));
	const nexts: string[] = [];
	const requests: string[] = [];
	let planned = false;
	let n = 0;
	const model = {
		async complete(request) {
			n++;
			after?.(root, n);
			nexts.push(nextOf(request));
			requests.push(textsOf(request.messages).join("\n"));
			if (!planned && n <= 4 && ((request.toolChoice && typeof request.toolChoice === "object") || !request.tools.some((t) => t.name === "write_file"))) return { text: planFor(p, "careful", code.filter((f) => !isTestPath(f)), code.filter(isTestPath)), toolCalls: [], usage };
			planned = true;
			const { text, calls } = say(n, nexts.at(-1)!);
			return { text, toolCalls: calls.map((c, i) => ({ callId: `c${n}_${i}`, ...c })), usage };
		},
	} as ModelPort;
	try {
		const { outcome, events, shown } = await runScripted(root, p.task, model, maxTurns);
		after?.(root, n + 1);
		return { id: p.id, style: style as Walk["style"], status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}), turns: n, nexts, faults: [], requests, events, shown };
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

const write = (file: string, content: string) => ({ name: "write_file", input: { path: file, content } });
const DONE = "The change is made and the tests pass.";

export async function walkUnfinished(p: EvalProject, u: Unfinished): Promise<Walk> {
	const files = unfinishedFiles(p, u);
	const all = [...files].map(([f, t]) => write(f, t));
	const runTests = { name: "run_command", input: { command: testCommand(p.task) } };
	const script = [all.filter((c) => !isTestPath(c.input.path)), all.filter((c) => isTestPath(c.input.path)), [runTests]];
	let step = 0;
	const w = await scripted(p, `unfinished:${u.leaves}`, () => { const calls = script[step++]; return calls ? { text: "", calls } : { text: DONE, calls: [] }; }, 30);
	const text = extractRequirements(p.task).find((r) => r.id === u.leaves)!.text;
	const said = w.nexts.slice(3).join("\n");
	const ran = w.events.filter((e) => e.type === "tool.finished" && /^c\d/.test((e as { callId?: string }).callId ?? "")).at(-1) as { ok?: boolean; output?: string } | undefined;
	if (ran?.ok === false) w.faults.push(`the case is broken, its own tests fail: ${(ran.output ?? "").slice(0, 300)}`);
	const last = w.events.filter((e) => e.type === "requirement.status" && (e as { id?: string }).id === u.leaves).at(-1) as { status?: string; reason?: string } | undefined;
	if (last?.status === "met") w.faults.push(`${u.leaves} is called met and is not there: ${last.reason}`);
	if (!said.includes(text.replace(/\n/g, " ").slice(0, 60))) w.faults.push(`Next never shows ${u.leaves} once the code is written`);
	if (u.names && !new RegExp(`(?:no |not |still |nothing |without )(?:[^.]|\\.(?=\\w)){0,80}\\b${u.names}\\b|\\b${u.names}\\b(?:[^.]|\\.(?=\\w)){0,60}(?: not | still | no | nothing | without )`).test(said.replaceAll(text.replace(/\n/g, " "), " "))) w.faults.push(`Next never says what is missing: ${u.names}`);
	const card = [...w.shown].reverse().find((e) => e.type === "run-finished") as { outcome?: { requirements: { id: string; status: string; reason?: string }[] } } | undefined;
	const row = card?.outcome?.requirements.find((r) => r.id === u.leaves);
	if (!row || row.status === "met" || !row.reason) w.faults.push(`the user is not told that ${u.leaves} is open: ${row ? `${row.status}, ${row.reason ?? "no reason"}` : "no result card"}`);
	return w;
}

/** Lines of the old code that the finished solution no longer has, long enough to be told apart. */
const oldLines = (p: EvalProject, files: readonly string[]): string[] => {
	const now = new Set(files.flatMap((f) => read(path.join(p.dir, "reference", f)).split("\n").map((l) => l.trim())));
	return [...new Set(files.flatMap((f) => read(path.join(startOf(p), f)).split("\n").map((l) => l.trim())))].filter((l) => l.length > 15 && /\w\s*\(/.test(l) && !now.has(l));
};

export async function walkHalf(p: EvalProject, order: "first" | "last"): Promise<Walk> {
	const ref = (f: string) => read(path.join(p.dir, "reference", f));
	const files = filesUnder(path.join(p.dir, "reference"));
	// "first": what others use comes before its users, as far as names tell; "last" the other way round.
	const code = files.filter((f) => !isTestPath(f));
	const stem = (f: string) => path.basename(f).replace(/\.\w+$/, "");
	const users = (f: string) => code.filter((g) => g !== f && new RegExp(`\\b${stem(f)}\\b`).test(ref(g))).length;
	const sorted = [...code].sort((a, b) => users(b) - users(a) || a.localeCompare(b));
	const queue = [...(order === "first" ? sorted : sorted.reverse()), ...files.filter(isTestPath)];
	const old = oldLines(p, queue);
	const faults: string[] = [];
	const written: string[] = [];
	const changed = new Set<string>();
	let ran = false;
	const w = await scripted(p, `half:${order}`, () => {
		const f = queue.shift();
		if (f) { written.push(f); return { text: "", calls: [write(f, ref(f))] }; }
		if (!ran) { ran = true; return { text: "", calls: [{ name: "run_command", input: { command: testCommand(p.task) } }] }; }
		return { text: DONE, calls: [] };
	}, files.length + 18, (root, turn) => {
		for (const f of written) if (!changed.has(f) && read(path.join(root, f)) !== ref(f)) {
			changed.add(f);
			const was = new Set(ref(f).split("\n"));
			faults.push(`turn ${turn}: the harness changed the finished ${path.basename(f)}: ${read(path.join(root, f)).split("\n").filter((l) => !was.has(l)).slice(0, 2).map((l) => l.trim()).join(" | ") || "lines went"}`);
		}
	});
	w.faults.push(...faults);
	const plan = w.nexts.findIndex((t) => !/plan/.test(t.slice(0, 200)));
	const wrote = (w.events as { type: string; callId?: string }[]).filter((e) => e.type === "tool.finished" && /^c\d/.test(e.callId ?? "")).map((e) => Number(/\d+/.exec(e.callId!)![0]));
	const first = Math.min(...wrote);
	w.nexts.forEach((t, i) => {
		const turn = i + 1;
		if (turn <= first || plan < 0) return;
		const at = (what: string) => w.faults.push(`turn ${turn} ${what}`);
		if (/undo_edit/.test(t)) at(`offers to take the change back: ${t.slice(Math.max(0, t.indexOf("undo_edit") - 200), t.indexOf("undo_edit") + 40)}`);
		for (const l of old) {
			const pos = t.indexOf(l);
			// Quoted as what has to go is right; offered as what to write is not.
			if (pos >= 0 && /(?:becomes|change (?:it|line \d+) to|replace (?:the|that|this) line with|restore|put back|write)[^`]{0,40}`?\s*$/i.test(t.slice(Math.max(0, pos - 80), pos))) at(`offers an old line as the fix: ${l.slice(0, 120)}`);
		}
		if (/simpler (?:way|form)|whole file (?:again|once)|tries at/i.test(t)) at(`calls the change stuck: ${/[^.]*(?:simpler (?:way|form)|whole file (?:again|once)|tries at)[^.]*/i.exec(t)![0].trim().slice(0, 160)}`);
		// Advice on a file that is right already: a certain line for it is an old form.
		for (const m of t.matchAll(/(?:^|\s|\()(?:[\w./]*\/)?(\w+\.\w+)[ :]+line (\d+)[^`]{0,120}(?:becomes|change (?:it|line \d+) to|replace (?:the|that|this) line with)[^`]{0,20}`([^`]+)`/gi)) {
			const f = written.find((x) => path.basename(x) === m[1] && wrote[written.indexOf(x)]! < turn);
			if (f && !files.some((x) => ref(x).includes(m[3]!.trim()))) at(`changes the finished ${m[1]}: ${m[3]!.trim().slice(0, 120)}`);
		}
	});
	if (w.status !== "completed") w.faults.push(`the run ends ${w.status}${w.reason ? ` (${w.reason})` : ""} on a correct solution`);
	return w;
}

export interface Faulty { project: string; kind: string; file: string; from: string; to: string;
	/** What shows the place when the faulty line itself is not it: a line that was left out, or the use of a wrong value. */
	shows?: string; set?: "second" | "third";
	/** It leaves something changed for the tests after it. */
	leaves?: boolean }

/** How a walk with a fault ended: the harness made the fix, showed the place, or did not. */
export type Help = "made" | "shown" | "silent" | "unseen";

const STUCK = 4;
export async function walkFaulty(p: EvalProject, c: Faulty): Promise<Walk & { help: Help }> {
	const ref = (f: string) => read(path.join(p.dir, "reference", f));
	const right = ref(c.file);
	if (right.split(c.from).length !== 2) throw new Error(`walk-faulty.json, ${c.project} ${c.kind}: the text to change stands ${right.split(c.from).length - 1} times in ${c.file}`);
	const wrong = right.replace(c.from, () => c.to);
	const files = filesUnder(path.join(p.dir, "reference"));
	const text = (f: string) => (f === c.file ? wrong : ref(f));
	const runTests = { name: "run_command", input: { command: testCommand(p.task) } };
	const script = [
		files.filter((f) => !isTestPath(f)).map((f) => write(f, text(f))),
		files.filter(isTestPath).map((f) => write(f, text(f))),
		[runTests],
		[{ name: "read_file", input: { path: c.file } }],
		[runTests],
		[],
	];
	const faults: string[] = [];
	/** The files as they were when each Next was sent. */
	const held: Map<string, string>[] = [];
	let step = 0;
	let fixedAt = 0;
	let made = false;
	const w = await scripted(p, `faulty:${c.kind}`, (n) => {
		const calls = script[step++];
		if (calls) return { text: calls.length ? "" : "The code looks right to me, so I am checking what else could be the reason.", calls };
		if (!fixedAt) { fixedAt = n; if (!made) return { text: "", calls: [write(c.file, right)] }; }
		if (step === script.length + 2) return { text: "", calls: [runTests] };
		return { text: DONE, calls: [] };
	}, script.length + STUCK + 12, (root, turn) => {
		held[turn] = new Map(files.map((f) => [f, read(path.join(root, f))]));
		if (fixedAt || step < 1) return;
		for (const f of files) {
			const now = held[turn]!.get(f)!;
			if (!now || now === text(f) || step < (isTestPath(f) ? 2 : 1)) continue;
			if (f === c.file && now === right) made = true;
			else if (!faults.some((x) => x.includes(`changed ${f}`))) { const was = new Set(text(f).split("\n")); faults.push(`turn ${turn}: the harness changed ${f}: ${now.split("\n").filter((l) => !was.has(l)).slice(0, 3).map((l) => l.trim()).join(" | ") || "lines went"}`); }
		}
	});
	w.faults.push(...faults);
	const from = w.nexts.findIndex((_, i) => step > 0 && (w.events as { type: string; callId?: string }[]).some((e) => e.type === "tool.finished" && e.callId?.startsWith(`c${i}_`)));
	const stuck = w.nexts.map((t, i) => [i + 1, t] as const).filter(([turn]) => from >= 0 && turn > from && turn <= (fixedAt || Infinity));
	const at = wrong.slice(0, right.indexOf(c.from)).split("\n").length;
	const lines = c.to.split("\n").map((l) => l.trim()).filter((l) => l.length > 3);
	const place = [at, at + Math.max(0, c.to.split("\n").length - 1)];
	const base = path.basename(c.file);
	const red = (w.events as { type: string; callId?: string; name?: string; ok?: boolean }[]).some((e) => e.type === "tool.finished" && e.name === "run_command" && !e.ok && Number(/\d+/.exec(e.callId ?? "")?.[0]) < (fixedAt || Infinity));
	const named = (t: string) => (c.shows ? t.includes(c.shows) : lines.some((l) => t.includes(l))) || [...t.matchAll(new RegExp(`${base.replace(/\W/g, "\\$&")}(?::| line )(\\d+)`, "g"))].some((m) => Number(m[1]) >= place[0]! && Number(m[1]) <= place[1]!);
	for (const [turn, t] of stuck) {
		if (made) break;
		const say = (what: string) => w.faults.push(`turn ${turn} ${what}`);
		if (/the work is done/i.test(t) && red) say("calls faulty code done");
		if (/(?:correct|fix|change) the test\b|the test is (?:wrong|what)/i.test(t) && !/or (?:the )?(?:test|program|code)/i.test(t)) say(`blames a right test: ${/[^.]*(?:the test\b)[^.]*/i.exec(t)![0].trim().slice(0, 200)}`);
		// The same program on the same input: it never comes and goes.
		if (/fails only sometimes/.test(t)) say("says a fault that is always there comes and goes");
		if (/passes when it runs by itself/.test(t) && !c.leaves) say("says a test fails for the tests before it");
		if (/expected: <> but was: <>|What it means:[^\n]*\[raised at/.test(t)) say("holds a mark or an empty value of the harness's own");
		for (const m of t.matchAll(/(?:([\w./-]+\.\w+)[: ]+)?line (\d+)[^`.]{0,60}(?:becomes|change (?:it|line \d+) to|replace (?:the|that|this) line with)[^`]{0,20}`([^`]+)`/gi)) {
			const whole = m[3]!.trim();
			if (files.some((f) => ref(f).includes(whole))) continue;
			say(`gives a line that is not the right one: ${m[0].slice(0, 200)}`);
		}
	}
	if (!red && !made) w.faults.push("the case shows nothing: its tests pass with the fault in the code");
	const help: Help = made ? "made" : !red ? "unseen" : stuck.some(([, t]) => named(t)) ? "shown" : "silent";
	if (w.status !== "completed") w.faults.push(`the run ends ${w.status}${w.reason ? ` (${w.reason})` : ""} after the right fix`);
	return { ...w, help };
}
