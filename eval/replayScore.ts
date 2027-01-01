/**
 * Replay score: how TODAY's harness responds to what past runs did. Every recorded log is walked turn by turn and four
 * questions are asked of today's code, so a change is judged on hundreds of real situations instead of on one new run.
 * No model, no API cost, no Maven; `java` (a JDK) is needed for the edit question only.
 *
 *   npm run replay-score                          the runs made since the last time (the newest one when there are none)
 *   npm run replay-score -- --only=adv-focus-r3   runs whose folder contains this text; several with commas
 *   npm run replay-score -- --last=3              the 3 newest runs
 *   npm run replay-score -- --all                 every log under results/ide-matrix, for judging a change to the harness
 *   npm run replay-score -- --all --save          the same, and keep it as the baseline
 *   npm run replay-score -- --latest=10           how many runs to list and pack (default: those scored, at most 5 with --all)
 *   npm run replay-score -- --results=<dir>       another folder, or one session.jsonl
 *
 * The rules (a case is one edit, request or requirement; ungraded cases are counted, never passed):
 *  - edits   today's edit tool writes every edit it can place, leaves no repeated block, and says so when the file no longer
 *            parses. The file is the run's own text just before the edit. Java files only.
 *  - voice   the request holds one instruction: Next. A note or a refused call beside it that also says what to do fails.
 *  - loops   when the same failure is back after 2 or more further builds, Next says something it did not say last time.
 *  - tools   every failed tool call (an edit refused, a write or a run that errored) reaches the next request with its
 *            opening words, and the model does not send the same call again unchanged. Ungraded when the run ends first.
 *  - calls   every past call in the request is the call the model sent, whole and with its result. The model copies what it
 *            sees, so harness words in a call come back as a call the tool refuses (adv-focus-r39).
 *  - checks  a requirement has a check of its own (made for it, or on a task that covers it alone), and every check runs
 *            a class the project has. Checks worked out from the input rows need the project the run worked on: a copy of
 *            KRONYX_EVAL_PROJECT_REPO (.env.eval, or --project=<dir>) with the scenario's input files.
 *            The plan is the model's recorded one, put through today's plan repair (step-replay); when that replay
 *            cannot run, the log is not graded for this rule, and counted with the reason.
 *
 * What it cannot show: what the model would have done with a better answer. It judges the harness's side only, and
 * `voice` reads notes as they were recorded, through today's request builder. Whether Next names the real cause is
 * scored by cause-coverage, not here.
 */
import { LEFT_BROKEN } from "../src/tools/settleEdit";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { EditEvidence, replayPath } from "./editEvidence";
import { shellWriteTargets, shellWriteUnknown } from "../src/harness/core/canonical";
import type { SessionEvent } from "../src/harness/core/contracts";
import { initialState, project, reduce, type HarnessState, type Message } from "../src/harness/core/projections";
import { buildHarnessContextProjection, collectWorkingFiles, fullFileBlocks, nextMoveLine, toolInputsByCallId } from "../src/context/adapters/harnessProjection";
import { inputBudgetForWindow } from "../src/context/budget/allocate";
import { compileErrors } from "../src/languages/java/compileHints";
import { runsTests } from "../src/harness/tools/requirementCheck";
import { inToolForm } from "../src/tools/callForm";
import { createFileTools, noteShownLines } from "../src/tools/fileTools";
import type { SyntaxCheck, SyntaxResult } from "../src/languages";
import { javaSyntax } from "../src/languages/java/javaSyntax";
import { workspaceCopy } from "./engine";
import { advancedCsvFixtures, csvFixtures, loadProjectRepo } from "./scenarios";
import { packLogs, renderLatest, summarize } from "./packLogs";
import { replayRun, turnsOf } from "./stepReplay";

export type Rule = "edits" | "voice" | "loops" | "checks" | "calls" | "tools";
export const RULES: readonly Rule[] = ["edits", "voice", "loops", "checks", "calls", "tools"];
export interface Case { id: string; rule: Rule; pass: boolean; why: string; detail?: string }
export interface Scored { cases: Case[]; ungraded: Record<string, number> }

const WRITES = /^(?:write_file|edit_file|replace_lines|undo_edit|insert_lines|append_file)$/;
const EDIT_TOOLS = new Set(["edit_file", "replace_lines"]);
const HELD = { maxFiles: 40, maxChars: 4_000_000, maxFileChars: 800_000, scope: "all" as const };
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

// ── Edits ────────────────────────────────────────────────────────────────────────────

/** What the edit would leave with no guard at all; undefined when its text matches no single place in the file. */
export function plainResult(before: string, name: string, input: Record<string, unknown>): string | undefined {
	if (name === "replace_lines") {
		const [s, e] = [Number(input.start_line), Number(input.end_line)];
		const lines = before.split("\n");
		if (!Number.isInteger(s) || !Number.isInteger(e) || s < 1 || e < s || e > lines.length || typeof input.new_text !== "string") return undefined;
		return [...lines.slice(0, s - 1), ...(input.new_text === "" ? [] : input.new_text.replace(/\n$/, "").split("\n")), ...lines.slice(e)].join("\n");
	}
	if (!Array.isArray(input.edits) || !input.edits.length) return undefined;
	let text = before;
	for (const x of input.edits as Array<Record<string, unknown>>) {
		const { old_text: old, new_text: now } = x ?? {};
		if (typeof old !== "string" || typeof now !== "string" || !old) return undefined;
		const parts = text.split(old);
		if (parts.length !== 2) return undefined;
		text = parts.join(now);
	}
	return text;
}

/** Blocks of 1-8 lines that directly repeat the block above them (blank lines aside), as trimmed text. */
export function repeatedBlocks(text: string): string[] {
	const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
	const real = (l: string) => l.length >= 12 && /\w/.test(l) && !/^(?:\/\/|\/?\*)/.test(l);
	const out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		for (let k = 8; k >= 1; k--) {
			if (i + 2 * k > lines.length) continue;
			const block = lines.slice(i, i + k);
			if (!block.some(real) || !block.every((l, j) => l === lines[i + k + j])) continue;
			// A return at the end of a nested branch and the fallback return in
			// its caller are at different scopes (adv-focus-r13, event 451).
			if (k === 2 && /^return\b.*;$/.test(block[0]!) && block[1] === "}") continue;
			out.push(block.join("\n"));
			i += k - 1;
			break;
		}
	}
	return out;
}

const newRepeat = (before: string, after: string): string | undefined => {
	const had = repeatedBlocks(before);
	return repeatedBlocks(after).find((b) => {
		const i = had.indexOf(b);
		if (i >= 0) had.splice(i, 1);
		return i < 0;
	});
};

interface EditAttempt { id: string; path: string; before: string; after?: string; plain?: string; accepted: boolean; message: string }

/** Today's tool, run for real on a copy of the file as it was. */
export async function attemptEdit({ id, path: file, before, name, input }: SentEdit, check: SyntaxCheck): Promise<EditAttempt> {
	const root = mkdtempSync(path.join(tmpdir(), "kronyx-replay-score-"));
	try {
		const abs = path.join(root, file);
		mkdirSync(path.dirname(abs), { recursive: true });
		writeFileSync(abs, before);
		noteShownLines(root, file, 1, before.split("\n").length);
		// The loop puts a call into the tool's own form before it runs it.
		const form = inToolForm(name, { ...input, path: file }, { root, files: [file], read: (f) => (f === file ? before : undefined) });
		if (form) { name = form.name; input = form.input; }
		const tool = createFileTools({ root, syntax: () => check }).find((t) => t.name === name) as unknown as { execute(i: unknown, c: unknown): Promise<unknown> };
		let accepted = true, message = "";
		try {
			message = String(await tool.execute({ ...input, path: file }, {}));
		} catch (err) {
			accepted = false;
			message = err instanceof Error ? err.message : String(err);
		}
		const after = readFileSync(abs, "utf8");
		const plain = plainResult(before, name, input);
		return { id, path: file, before, accepted: accepted && after !== before, message, after, ...(plain !== undefined ? { plain } : {}) };
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

/** The JDK parser with its answers kept, so a batch asked once is not asked again edit by edit. */
export function keptSyntax(check: SyntaxCheck = javaSyntax): SyntaxCheck {
	const kept = new Map<string, SyntaxResult>();
	return async (texts) => {
		const missing = [...new Set(texts)].filter((t) => !kept.has(t));
		if (missing.length) {
			const found = await check(missing);
			if (!found) return undefined;
			missing.forEach((t, i) => kept.set(t, found[i]!));
		}
		return texts.map((t) => kept.get(t)!);
	};
}

/** An edit a run sent, to be tried with today's tool. */
export interface SentEdit { source?: string; id: string; path: string; before: string; name: string; input: Record<string, unknown> }

/** Today's tool on every sent edit, and one verdict each. */
export async function scoreEdits(sent: readonly SentEdit[], check: SyntaxCheck = keptSyntax()): Promise<Scored> {
	await check(sent.flatMap((s) => { const plain = plainResult(s.before, s.name, s.input); return [s.before, ...(plain === undefined ? [] : [plain])]; }));
	const attempts: EditAttempt[] = [];
	for (const s of sent) attempts.push(await attemptEdit(s, check));
	return gradeEdits(attempts, check);
}

/** One verdict per attempted edit. A refused edit that matches no text was rightly refused; there is nothing to apply. */
export async function gradeEdits(attempts: readonly EditAttempt[], check: SyntaxCheck = keptSyntax()): Promise<Scored> {
	const texts = [...new Set(attempts.flatMap((a) => [a.before, ...(a.accepted ? [a.after!] : a.plain !== undefined ? [a.plain] : [])]))];
	const found = await check(texts);
	const errors = found && new Map(texts.map((t, i) => [t, found[i]!] as const));
	if (!errors) return { cases: [], ungraded: attempts.length ? { "edits: no JDK to parse with": attempts.length } : {} };
	const cases = attempts.map((a): Case => {
		const of = (t: string) => errors.get(t)!;
		const verdict = (pass: boolean, why: string, detail?: string): Case => ({ id: a.id, rule: "edits", pass, why, ...(detail ? { detail: `${a.path}\n${detail}` } : {}) });
		const result = a.accepted ? a.after! : a.plain;
		if (result === undefined) return verdict(true, "refused: its text is not in the file");
		const repeat = newRepeat(a.before, result);
		const broke = of(result).count > of(a.before).count;
		if (a.accepted) {
			if (broke) return a.message.includes(LEFT_BROKEN) ? verdict(true, "wrote an edit that breaks the file, and named the line") : verdict(false, "wrote an edit that breaks the file without saying so", `line ${of(result).line}: ${of(result).error}\ntool said: ${clip(a.message, 300)}`);
			if (repeat) return verdict(false, "allowed an edit that leaves a repeated block", repeat);
			return verdict(true, "allowed a sound edit");
		}
		// Only blanks at the ends of lines differ: the tool puts the file's indentation back, and then nothing is left to change.
		const bare = (t: string) => t.split("\n").map((l) => l.trim()).join("\n");
		if (a.path.endsWith(".java") && bare(result) === bare(a.before)) return verdict(true, "refused: it changes nothing");
		// The file may still be broken after it: refusing the way back is what traps a run in a broken file.
		return verdict(false, of(result).count < of(a.before).count ? "refused an edit that repairs the file" : "refused an edit it could place", `tool said: ${clip(a.message, 500)}`);
	});
	return { cases, ungraded: {} };
}

// ── One voice ────────────────────────────────────────────────────────────────────────

// Written apart from the harness's own rule (context/ingest/oneVoice.ts), so that rule is not graded by itself.
const ORDER = /^(?:then |now |first,? |instead,? |please )?(?:run|re-?run|fix|change|add|write|edit|read|stop|put|send|use|call|make|do not|don't|never|create|update|continue|start|finish|give|choose|pick|try|rewrite|replace|remove|delete|move|build|test(?!\s+fails\b)|correct|re-?issue)\s+(?!\d|NOT\b|memory\b|failed\b|passed\b|script (?:failed|ran)\b|—|\()\S/i;
/** State the request always carries. It lists facts and quotes the task, whose own wording is not an instruction from the harness. */
const STATE = /^(?:Task board|Current state|Execution state|Signatures in|Working files|Project facts|IDE state|\[earlier )/;

/** Sentences that tell the model what to do. Quoted code and output are left out first. */
export function orders(text: string): string[] {
	return text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, "‹code›").replace(/"[^"\n]*"/g, "‹text›")
		// "To fix this edit: send …" says how to do one thing; it does not say to do it now.
		.replace(/\bTo (?:fix it|fix this edit|get past this): [^\n]*?(?=[.;](?:\s|$)|$)/gm, " ")
		.split(/(?<=[.:;!?])\s+|\n+/).map((s) => s.replace(/^[\s\-*•\d.)]+/, "").trim()).filter((s) => ORDER.test(s));
}

/** Everything the model reads for the first time in this request, apart from Next and the standing state. */
export function gradeVoice(id: string, messages: readonly Message[], next: string | undefined): Case {
	let last = -1;
	messages.forEach((m, i) => { if (m.kind === "assistant") last = i; });
	const extra = messages.slice(last + 1).flatMap((m) => {
		if (m.kind === "system") return STATE.test(m.text) || /^Next\b/.test(m.text) ? [] : orders(m.text).map((o) => `note: ${o}`);
		// A refusal is new to the model; a result that worked is program output or file text.
		if (m.kind === "tool" && !m.ok) return !/^(?:edit_file|replace_lines|write_file)$/.test(m.name) && !/^(?:Refused|Blocked|Not re-run)/.test(m.output) ? [] : orders(m.output.split(/Current content of |<<<|\[original command output/)[0]!).map((o) => `refused ${m.name}: ${o}`);
		return [];
	});
	if (!extra.length) return { id, rule: "voice", pass: true, why: next ? "Next is the only instruction" : "no instruction" };
	return { id, rule: "voice", pass: false, why: next ? "instructions beside Next" : "instructions with no Next", detail: `${next ? clip(next, 400) : "(no Next)"}\n${extra.slice(0, 6).map((e) => `  ${clip(e, 220)}`).join("\n")}` };
}

// ── Tool errors ──────────────────────────────────────────────────────────────────────

/** The opening words of a failed result, as the model should see them: the error's first line without its label. */
export const errorMarker = (output: string): string => output.replace(/^tool error:\s*/i, "").split("\n")[0]!.trim().slice(0, 40);

/** One failed call at a time: it is graded at the next model request (did the error reach it?) and at the next call
 *  (was the same call sent again, unchanged?). */
export class ToolErrorTrack {
	private open: { id: string; name: string; key: string; marker: string; surfaced?: boolean } | undefined;
	readonly cases: Case[] = [];
	ungraded = 0;

	failed(id: string, name: string, input: unknown, output: string): void {
		this.finish();
		const marker = errorMarker(output);
		if (marker.length < 8) { this.ungraded++; return; }
		this.open = { id, name, key: `${name} ${JSON.stringify(input ?? null)}`, marker };
	}
	/** The projected messages of a model request that comes after a failure. */
	request(messages: readonly Message[]): void {
		if (this.open && this.open.surfaced === undefined) this.open.surfaced = messages.some((m) => m.kind === "tool" && !m.ok && m.output.includes(this.open!.marker));
	}
	requested(name: string, input: unknown): void {
		if (!this.open) return;
		const repeat = `${name} ${JSON.stringify(input ?? null)}` === this.open.key;
		this.finish(repeat);
	}
	/** The run's end: a failure with no later request is not graded. */
	end(): void { this.finish(); }

	private finish(repeat = false): void {
		const o = this.open;
		this.open = undefined;
		if (!o) return;
		if (o.surfaced === undefined) { this.ungraded++; return; }
		const pass = o.surfaced && !repeat;
		const why = !o.surfaced ? "error text missing from the next request" : repeat ? "same call sent again unchanged" : "error reached the next request; the call changed or stopped";
		this.cases.push({ id: o.id, rule: "tools", pass, why, ...(pass ? {} : { detail: `${o.name}: ${clip(o.marker, 200)}` }) });
	}
}

// ── Calls ────────────────────────────────────────────────────────────────────────────

/** A past call is whole or gone: nothing of the harness's stands inside one. */
export function gradeCalls(id: string, messages: readonly Message[], sent: ReadonlyMap<string, unknown>): Case {
	const answered = new Set(messages.flatMap((m) => (m.kind === "tool" ? [m.callId] : [])));
	const shown = messages.flatMap((m) => (m.kind === "assistant" ? m.toolCalls : []));
	const wrong = shown.flatMap((c) => {
		if (!answered.has(c.callId)) return [`${c.name} (${c.callId}) has no result`];
		if (!sent.has(c.callId)) return [`${c.name} (${c.callId}) was never sent`];
		const was = sent.get(c.callId);
		if (!was || typeof was !== "object" || !c.input || typeof c.input !== "object") return JSON.stringify(was) === JSON.stringify(c.input) ? [] : [`${c.name}: ${clip(JSON.stringify(c.input) ?? "", 200)}`];
		const [a, b] = [was as Record<string, unknown>, c.input as Record<string, unknown>];
		return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])
			// A write shown as the file it left: the harness took the model's working-out out of it before writing.
			&& !(c.name === "write_file" && k === "content" && typeof b[k] === "string" && (b[k] as string).includes("\n"))).map((k) => `${c.name}.${k}: ${clip(JSON.stringify(b[k]) ?? "left out", 200)}`);
	});
	const calls = new Set(shown.map((c) => c.callId));
	for (const m of messages) if (m.kind === "tool" && !calls.has(m.callId)) wrong.push(`a result of ${m.name} (${m.callId}) without its call`);
	return wrong.length ? { id, rule: "calls", pass: false, why: "a call in the request is not the one the model sent", detail: wrong.slice(0, 5).map((w) => `  ${w}`).join("\n") } : { id, rule: "calls", pass: true, why: "every call as it was sent" };
}

// ── Loops ────────────────────────────────────────────────────────────────────────────

const shape = (s: string) => s.replace(/\d+/g, "#").replace(/\s+/g, " ").trim();

/** Follows one failure across builds: a failed build's errors, or after a green one the checks that fail. */
export class FailureTrack {
	private build: { ok: boolean; output: string } | undefined;
	private checks = new Map<string, string>();
	private builds = 0;
	private seen = 0;
	private last = "";
	private streak = 0;
	private said = "";

	event(e: SessionEvent): void {
		if (e.type === "harness.check" && e.check === "build" && e.ok !== undefined) {
			this.build = { ok: e.ok, output: e.output ?? "" };
			this.checks.clear();
			this.builds++;
		} else if (e.type === "check.result") {
			const key = `${e.taskId}#${e.check} ${e.command}`;
			if (e.ok) this.checks.delete(key);
			else this.checks.set(key, shape(e.detail.split("\n")[0] ?? ""));
		}
	}

	private signature(): string {
		if (!this.build) return "";
		if (!this.build.ok) return [...new Set(compileErrors(this.build.output).map((x) => `${path.basename(x.path)} ${shape(x.message)} ${x.detail.symbol ?? ""}`))].sort().join(" | ");
		return [...this.checks].map(([c, d]) => `${shape(c.slice(-120))} ${d}`).sort().join(" | ");
	}

	/** A verdict at each request that follows a further build with the same failure, from the third build on. */
	request(id: string, next: string | undefined): Case | undefined {
		if (this.builds === this.seen) return undefined;
		this.seen = this.builds;
		const now = this.signature();
		this.streak = now && now === this.last ? this.streak + 1 : now ? 1 : 0;
		this.last = now;
		const before = this.said;
		this.said = shape(next ?? "");
		if (this.streak < 3) return undefined;
		const pass = !!this.said && this.said !== before;
		return { id, rule: "loops", pass, why: pass ? "Next changed while the failure stayed" : this.said ? "the same Next for the same failure" : "no Next for a repeated failure", ...(pass ? {} : { detail: `after ${this.streak} builds: ${clip(now, 300)}\n${clip(next ?? "(no Next)", 400)}` }) };
	}
}

// ── Checks ───────────────────────────────────────────────────────────────────────────

const mainClass = (command: string) => /\bjava\s+(?:-(?:cp|classpath)\s+(?:"[^"]*"|\S+)\s+|-\S+\s+)*([A-Za-z_][\w.]*)/.exec(command.split("&&").at(-1)!)?.[1]?.split(".").pop();

/** The board today's harness makes of the recorded plan, up to the turn before the first file change. */
/** The starting project of a recorded ThreadEstimator run, as the scenario prepared it; undefined for other tasks. */
export function projectFor(task: string, project: string | undefined, made: Map<string, string>): string | undefined {
	if (!project || !/ThreadEstimator/.test(task)) return undefined;
	const kind = /repos_dupes\.csv/.test(task) ? "advanced" : "csv";
	const held = made.get(kind);
	if (held) return held;
	const copy = workspaceCopy(project);
	csvFixtures(copy);
	if (kind === "advanced") advancedCsvFixtures(copy);
	made.set(kind, copy);
	return copy;
}

async function planToday(events: readonly SessionEvent[], runId: string | undefined, fixture: string | undefined): Promise<HarnessState | string> {
	try {
		const mine = events.filter((e) => e.runId === runId) as never[];
		const to = turnsOf(mine).findIndex((t) => (t.response.toolCalls ?? []).some((c) => WRITES.test(c.name)));
		if (to < 1) return "the model changed a file before it sent a plan";
		const r = await replayRun(events as never, { ...(runId ? { runId } : {}), ...(fixture ? { fixture } : {}), mode: "trajectory", to });
		if (r.workspace) rmSync(r.workspace, { recursive: true, force: true });
		const state = project(r.replayEvents);
		const tasks = Object.values(state.ledger.tasks);
		// A run from before the facts-first start began on a planner's reading list (tasks inv…). Today's harness asks the
		// model for the plan instead, so that board says nothing about how a plan is repaired.
		if (tasks.length && tasks.every((t) => t.id.startsWith("inv") || t.origin === "divergence")) return "the run began on a reading list, which today's harness no longer makes";
		return tasks.length ? state : "no plan in the replay";
	} catch (err) {
		return `the replay failed (${clip(err instanceof Error ? err.message : String(err), 90)})`;
	}
}

/** The plan after the harness's repair: one case per requirement, and one per class a check runs. */
export function gradeChecks(run: string, state: HarnessState, source: string): Case[] {
	const tasks = Object.values(state.ledger.tasks);
	const functional = (state.requirements?.items ?? []).filter((r) => r.id !== "done");
	const covers = (t: (typeof tasks)[number]) => (t.covers ?? []).filter((c) => functional.some((r) => r.id === c));
	const cases: Case[] = [];
	if (state.requirements?.keyed) {
		for (const r of functional) {
			const mine = tasks.filter((t) => covers(t).includes(r.id) && t.checks?.length);
			// "mvn test passes" is judged by the build itself; it needs no check of its own.
			if (/\bmvn\b.*\b(?:compile|test)\b/.test(r.text)) continue;
			// A tests requirement is shown by a test check, whatever else that task covers.
			const wantsTests = /\b(?:add|write)\b[^.]*\btests?\b/i.test(r.text);
			const own = mine.some((t) => covers(t).length === 1 || (wantsTests && t.checks!.some((c) => c.kind === "test")) || t.checks!.some((c) => c.kind === "run" && c.for === r.id));
			cases.push({ id: `${run}@${r.id}`, rule: "checks", pass: own, why: own ? "has its own check" : mine.length ? "shares its checks with other requirements" : "has no check", ...(own ? {} : { detail: clip(r.text, 200) }) });
		}
	}
	const names = new Set(tasks.flatMap((t) => (t.checks ?? []).flatMap((c) => ("command" in c && c.command && !runsTests(c.command) ? [mainClass(c.command) ?? ""] : []))).filter((n) => /^[A-Z]/.test(n)));
	for (const n of names) {
		const known = new RegExp(`\\b${n}\\b`).test(source);
		cases.push({ id: `${run}@class:${n}`, rule: "checks", pass: known, why: known ? "runs a known class" : "runs a class the project does not have", ...(known ? {} : { detail: n }) });
	}
	return cases;
}

// ── One log, all logs ────────────────────────────────────────────────────────────────

function logsUnder(root: string): Array<{ file: string; run: string }> {
	const found: Array<{ file: string; run: string }> = [];
	const walk = (dir: string, depth: number) => {
		if (depth > 6) return;
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) walk(p, depth + 1);
			else if (e.name === "session.jsonl") found.push({ file: p, run: path.relative(root, dir) });
		}
	};
	walk(root, 0);
	return found;
}

export const readLog = (file: string): SessionEvent[] => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SessionEvent);

export async function scoreRun(run: string, events: readonly SessionEvent[], fixtureOf: (task: string) => string | undefined = () => undefined): Promise<Scored & { sent: SentEdit[] }> {
	const cases: Case[] = [];
	const sent: SentEdit[] = [];
	const ungraded: Record<string, number> = {};
	const skip = (why: string) => { ungraded[why] = (ungraded[why] ?? 0) + 1; };
	const track = new FailureTrack();
	const errors = new ToolErrorTrack();
	const budget = inputBudgetForWindow(256_000);
	const task = events.flatMap((e) => (e.type === "user.input" ? [e.text] : e.type === "run.facts" ? [e.text] : [])).join("\n");
	const written = new Map<string, string>();
	const inputs = new Map<string, { name: string; input: Record<string, unknown> }>();
	const evidence = new EditEvidence();
	let state = initialState();
	let checked = false;
	for (const e of events) {
		evidence.event(e);
		if (e.type === "model.request" && e.purpose !== "planning" && e.purpose !== "recap") {
			const id = `${run}@${e.seq}`;
			const byCall = toolInputsByCallId(state);
			const next = nextMoveLine(state, byCall, e.runId);
			const request = buildHarnessContextProjection(state, [], "", e.runId, budget).messages;
			errors.request(request);
			if (state.messages.some((m) => m.kind === "assistant")) {
				cases.push(gradeVoice(id, request, next));
				cases.push(gradeCalls(id, request, new Map(state.messages.flatMap((m) => (m.kind === "assistant" ? m.toolCalls.map((c) => [c.callId, c.input] as const) : [])))));
			}
			const loop = track.request(id, next);
			if (loop) cases.push(loop);
		}
		if (e.type === "tool.requested") {
			errors.requested(e.name, e.input);
			inputs.set(e.callId, { name: e.name, input: (e.input && typeof e.input === "object" ? e.input : {}) as Record<string, unknown> });
		}
		if (e.type === "tool.finished") {
			const call = inputs.get(e.callId);
			if (!e.ok) errors.failed(`${run}@${e.seq}`, call?.name ?? "tool", call?.input, e.output);
			const rawPath = call?.input.path;
			const file = typeof rawPath === "string" ? replayPath(rawPath) : undefined;
			if (call && EDIT_TOOLS.has(call.name) && rawPath) {
				if (!file) skip("edits: a file outside the workspace");
				else if (!file.endsWith(".java")) skip("edits: not a Java file");
				else if (typeof call.input.script === "string") skip("edits: a script edit");
				else {
					const copy = e.editBase ? { text: evidence.snapshot(file, e.editBase), source: "pre-edit snapshot" } : evidence.before(file, () => fixtureOf(task), () => collectWorkingFiles(state, toolInputsByCallId(state), HELD).find((f) => f.path === file)?.lines.join("\n"));
					if (copy?.text === undefined) skip(e.editBase ? "edits: pre-edit snapshot " + ("omitted" in e.editBase ? e.editBase.omitted : "missing or invalid") : "edits: the file's exact text is not in the log at that point");
					else sent.push({ id: `${run}@${e.seq}`, path: file, before: copy.text, source: copy.source, name: call.name, input: call.input });
				}
			}
			if (call && file && e.ok && WRITES.test(call.name)) {
				evidence.invalidate(file);
				if (call.name === "write_file") {
					written.set(file, String(call.input.content ?? ""));
					if (!/lines? of working-out comments|were left out of what was written/.test(e.output)) evidence.echo(file);
				}
			}
			if (call?.name === "run_command" && typeof call.input.command === "string") {
				if (shellWriteUnknown(call.input.command)) evidence.clear();
				for (const target of shellWriteTargets(call.input.command)) evidence.invalidate(replayPath(target) ?? target);
			}
			for (const p of fullFileBlocks(e.output).keys()) evidence.echo(p);
		}
		track.event(e);
		state = reduce(state, e);
		// The plan is judged once the model has moved on from it to its first file change.
		if (!checked && e.type === "tool.finished" && e.ok && WRITES.test(inputs.get(e.callId)?.name ?? "")) {
			checked = true;
			const fixture = fixtureOf(task);
			const today = await planToday(events, e.runId, fixture);
			// The recorded plan was repaired by the harness of its day: grading it says nothing about today's.
			if (typeof today === "string") skip(`checks: not graded, ${today}`);
			else if (!fixture) skip("checks: repaired without the project's files, so checks worked out from the input rows are missing");
			if (typeof today !== "string") cases.push(...gradeChecks(run, today, `${task}\n${[...written.keys()].join("\n")}`));
		}
	}
	errors.end();
	cases.push(...errors.cases);
	if (errors.ungraded) ungraded["tools: the run ended before the model's next request, or the error had no opening words"] = errors.ungraded;
	return { cases, ungraded, sent };
}

export interface Report { editSources?: Record<string, number>; at: string; logs: number; skipped: string[]; ungraded: Record<string, number>; cases: Case[] }

const tally = (cases: readonly Case[], rule: Rule) => { const mine = cases.filter((c) => c.rule === rule); return { pass: mine.filter((c) => c.pass).length, all: mine.length }; };
const pct = (t: { pass: number; all: number }) => (t.all ? `${Math.round((100 * t.pass) / t.all)}%` : "-");

export function render(now: Report, base?: Report): string {
	const out = [`Replay score: ${now.logs} logs, ${now.cases.length} cases${base ? ` (baseline: ${base.logs} logs, ${base.at.slice(0, 16).replace("T", " ")})` : ""}`, "", `| rule | pass | cases |${base ? " baseline |" : ""}`, `|---|---|---|${base ? "---|" : ""}`];
	for (const r of RULES) { const t = tally(now.cases, r); out.push(`| ${r} | ${pct(t)} | ${t.pass}/${t.all} |${base ? ` ${pct(tally(base.cases, r))} |` : ""}`); }
	if (now.editSources) {
		const captured = Object.values(now.editSources).reduce((a, b) => a + b, 0);
		const missing = Object.entries(now.ungraded).filter(([key]) => key.startsWith("edits: pre-edit snapshot") || key.includes("file's exact text")).reduce((n, [, count]) => n + count, 0);
		out.push("", `Pre-edit text available for ${captured}/${captured + missing} eligible edits. ${Object.entries(now.editSources).map(([source, count]) => count + " from " + source).join(", ")}.`);
	}
	if (base) {
		const was = new Map(base.cases.map((c) => [`${c.rule} ${c.id}`, c.pass]));
		const moved = (to: boolean) => now.cases.filter((c) => c.pass === to && was.get(`${c.rule} ${c.id}`) === !to);
		out.push("", `Fixed since the baseline: ${moved(true).length}. Broken since the baseline: ${moved(false).length}.`);
		for (const c of moved(false).slice(0, 15)) out.push(`  BROKEN ${c.rule} ${c.id}: ${c.why}`);
	}
	out.push("", "Why cases fail, most frequent first:");
	const why = new Map<string, Case[]>();
	for (const c of now.cases) if (!c.pass) why.set(`${c.rule}: ${c.why}`, [...(why.get(`${c.rule}: ${c.why}`) ?? []), c]);
	for (const [k, cs] of [...why].sort((a, b) => b[1].length - a[1].length)) out.push(`  ${String(cs.length).padStart(5)}  ${k}  (e.g. ${cs.at(-1)!.id})`);
	if (Object.keys(now.ungraded).length) { out.push("", "Notes on coverage:"); for (const [k, n] of Object.entries(now.ungraded)) out.push(`  ${String(n).padStart(5)}  ${k}`); }
	if (now.skipped.length) { out.push("", `Logs that could not be read: ${now.skipped.length}`); for (const s of now.skipped.slice(0, 5)) out.push(`  ${s}`); }
	return out.join("\n");
}

export interface LogFile { file: string; run: string; t: number }

/** The logs to score, oldest first. Old runs do not change, so scoring them again says something only about the harness:
 *  that is asked for with `all`. Otherwise it is the runs named, the newest few, or those not scored before. */
export function chooseLogs(logs: readonly LogFile[], o: { all?: boolean; only?: string; last?: number; scored?: Readonly<Record<string, number>> }): LogFile[] {
	const sorted = [...logs].sort((a, b) => a.t - b.t);
	const names = (o.only ?? "").split(",").map((n) => n.trim()).filter(Boolean);
	const named = names.length ? sorted.filter((l) => names.some((n) => l.run.includes(n))) : sorted;
	if (o.last !== undefined) return o.last > 0 ? named.slice(-o.last) : [];
	if (o.all || names.length) return named;
	const fresh = named.filter((l) => o.scored?.[l.run] !== l.t);
	return o.scored && fresh.length ? fresh : named.slice(-1);
}

/** A baseline cut down to the runs scored now, so the two columns are about the same logs. */
export function baselineFor(base: Report | undefined, runs: ReadonlySet<string>): Report | undefined {
	if (!base) return undefined;
	const cases = base.cases.filter((c) => runs.has(c.id.slice(0, c.id.lastIndexOf("@"))));
	return cases.length ? { ...base, cases, logs: new Set(cases.map((c) => c.id.slice(0, c.id.lastIndexOf("@")))).size } : undefined;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const arg = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
	const root = path.resolve(arg("results") ?? path.join("results", "ide-matrix"));
	if (!existsSync(root)) throw new Error(`${root} does not exist. Run this from the kronyx folder that holds results/ide-matrix, or pass --results=<dir>.`);
	const found = (statSync(root).isFile() ? [{ file: root, run: path.basename(path.dirname(root)) }] : logsUnder(root).map((l) => ({ file: l.file, run: l.run }))).map((l) => ({ ...l, t: statSync(l.file).mtimeMs }));
	const only = arg("only");
	const all = args.includes("--all");
	const dir = arg("out") ?? path.join("results", "replay-score");
	// Which runs were scored, by the time their log was last written: a run that went on since counts as new.
	const scoredPath = path.join(dir, "scored.json");
	// Before there was a record every time scored every run: what is older than the last report has been scored.
	const lastReport = path.join(dir, "latest.json");
	const scored = existsSync(scoredPath) ? (JSON.parse(readFileSync(scoredPath, "utf8")) as Record<string, number>)
		: existsSync(lastReport) ? Object.fromEntries(found.filter((l) => l.t <= statSync(lastReport).mtimeMs).map((l) => [l.run, l.t])) : undefined;
	const logs = chooseLogs(found, { all, ...(only ? { only } : {}), ...(arg("last") ? { last: Number(arg("last")) } : {}), ...(scored ? { scored } : {}) });
	if (!logs.length) throw new Error(`No session.jsonl found under ${root}${only ? ` with "${only}" in its folder name` : ""}.`);
	if (args.includes("--save") && !all) throw new Error("--save keeps a baseline of every run, so it goes with --all: npm run replay-score -- --all --save");
	console.log(all ? `Scoring all ${logs.length} runs.` : `Scoring ${logs.length} of ${found.length} runs: ${logs.map((l) => l.run.split("/")[0]).join(", ")}. Add -- --all for every run.`);
	const report: Report = { at: new Date().toISOString(), logs: 0, skipped: [], ungraded: {}, cases: [] };
	const sent: SentEdit[] = [];
	const project = arg("project") ?? loadProjectRepo();
	if (project && !existsSync(project)) throw new Error(`The project ${project} does not exist (--project, or KRONYX_EVAL_PROJECT_REPO in .env.eval).`);
	const made = new Map<string, string>();
	const add = (u: Record<string, number>) => { for (const [k, n] of Object.entries(u)) report.ungraded[k] = (report.ungraded[k] ?? 0) + n; };
	for (const [i, l] of logs.entries()) {
		if (process.stderr.isTTY) process.stderr.write(`\r${i + 1}/${logs.length} logs`);
		try {
			const s = await scoreRun(l.run, readLog(l.file), (task) => projectFor(task, project, made));
			report.cases.push(...s.cases);
			sent.push(...s.sent);
			add(s.ungraded);
			report.logs++;
		} catch (err) {
			report.skipped.push(`${l.run}: ${clip(err instanceof Error ? err.message : String(err), 160)}`);
		}
	}
	if (process.stderr.isTTY) process.stderr.write("\r\x1b[K");
	for (const dir of made.values()) rmSync(dir, { recursive: true, force: true });
	report.editSources = {};
	for (const { source } of sent) if (source) report.editSources[source] = (report.editSources[source] ?? 0) + 1;
	const edits = await scoreEdits(sent);
	report.cases.push(...edits.cases);
	add(edits.ungraded);

	const basePath = path.join(dir, "baseline.json");
	mkdirSync(dir, { recursive: true });
	const base = existsSync(basePath) ? (JSON.parse(readFileSync(basePath, "utf8")) as Report) : undefined;
	const text = render(report, all ? base : baselineFor(base, new Set(logs.map((l) => l.run))));
	// The report holds the newest examples of each kind of failure with their evidence, small enough to share.
	const kinds = new Map<string, Case[]>();
	for (const c of report.cases) if (!c.pass) kinds.set(`${c.rule}: ${c.why}`, [...(kinds.get(`${c.rule}: ${c.why}`) ?? []), c]);
	const examples = [...kinds].map(([k, cs]) => `## ${k} (${cs.length})\n\n${cs.slice(-12).reverse().map((c) => `### ${c.id}\n${c.detail ?? ""}`).join("\n\n")}`).join("\n\n");
	// The runs just made come first: whether they finished matters more than any score of older ones.
	const latest = [...logs].reverse().slice(0, Number(arg("latest") ?? (all ? 5 : logs.length)));
	const recent = renderLatest(latest.map((l) => summarize(l.run, l.file)));
	writeFileSync(path.join(dir, "report.md"), `${recent}\n\n${text}\n\n# Examples\n\n${examples}\n`);
	writeFileSync(path.join(dir, "latest.json"), JSON.stringify(report));
	writeFileSync(scoredPath, JSON.stringify({ ...scored, ...(all || !scored ? Object.fromEntries(found.map((l) => [l.run, l.t])) : {}), ...Object.fromEntries(logs.map((l) => [l.run, l.t])) }));
	if (args.includes("--save")) writeFileSync(basePath, JSON.stringify(report));
	console.log(`${recent}\n\n${text}\n\nReport with examples: ${path.join(dir, "report.md")}${args.includes("--save") ? "\nSaved as the baseline." : ""}`);
	if (args.includes("--no-pack")) return;
	// A case id is `<run>@<where>`; a log that could not be read is the one most worth sending.
	const byKind = new Map([...kinds].map(([k, cs]) => [k, cs.map((c) => c.id.slice(0, c.id.lastIndexOf("@")))] as const));
	if (report.skipped.length) byKind.set("unreadable", report.skipped.map((x) => x.slice(0, x.indexOf(": "))));
	rmSync(path.join(dir, "failed-logs.zip"), { force: true }); // its name until 2026-12-27
	const packed = packLogs({ latest: latest.map((l) => l.run), out: path.join(dir, "runs-to-send.zip"), report: path.join(dir, "report.md"), kinds: byKind, fileOf: new Map(logs.map((l) => [l.run, l.file])), ...(project ? { project } : {}) });
	console.log(typeof packed === "string" ? `Logs: ${packed}. Nothing was written, so there is no zip to send.` : `Send this one file: ${packed.file} (the report, your ${latest.length} newest runs and the failing cases: ${packed.logs} of ${packed.of} logs, ${(packed.bytes / 1024 / 1024).toFixed(1)} MB${packed.projectFiles ? `, with ${packed.projectFiles} files of the eval project` : ""}). It holds the runs' prompts and code; keys are blanked.`);
}

if (process.argv[1] && /replayScore\.(m?js|ts)$/.test(process.argv[1])) main().catch((err) => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
