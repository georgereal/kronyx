/**
 * Context replay: re-projects a recorded session log at every main model turn and reports
 * what the model would have been sent — total size and composition — so a projection change
 * is measured on real runs before it reaches a live one.
 *
 *   npm run context-replay -- <session.jsonl> [--run=<id>] [--working-files|--pin-written] [--every=5] [--find=a,b]
 *   --find: per needle, the turns whose projected request contains it (fact-survival checks).
 *
 * Prefix stability (always reported): per turn, the leading messages identical to the previous
 * request — what a provider prefix cache can reuse — and the cause of the first difference. The
 * fixed prefix (system prompt, tools) is constant and not counted here; real caches add it.
 * CONTEXT_REPLAY_FULL=1 prints --dump bodies whole (default: first 1500 chars).
 * CONTEXT_REPLAY_DEBUG=1 prints each break: the message index and its previous vs current text.
 */
import { readFileSync } from "node:fs";
import type { SessionEvent } from "../src/harness/core/contracts";
import { groupToolResults, project, type Message } from "../src/harness/core/projections";
import { buildHarnessContextProjection, countMessagesTokens, type WorkingFilesBudget } from "../src/context/adapters/harnessProjection";
import { inputBudgetForWindow } from "../src/context/budget/allocate";

export interface TurnComposition {
	turn: number;
	tokens: number;
	chars: number;
	/** --find needles present in this turn's projected request. */
	found?: string[];
	notes: number;
	notesCount: number;
	narration: number;
	callArgs: number;
	toolResults: number;
	state: number;
	/** Tokens of the leading messages identical to the previous turn's request. */
	stableTokens?: number;
	/** Why the request diverged from the previous one at the first changed message. */
	breakCause?: string;
}

/** What a message looks like on the wire, for equality. */
const wireKey = (m: Message): string =>
	m.kind === "tool" ? `t|${m.callId}|${m.ok}|${m.output}` : m.kind === "assistant" ? `a|${m.text}|${JSON.stringify(m.toolCalls)}` : `${m.kind}|${(m as { seq?: number }).seq ?? "-"}|${(m as { text?: string }).text ?? ""}`;

/** The cause of the first difference between two consecutive requests, at index `j`. */
export function breakCause(prev: readonly Message[], cur: readonly Message[], j: number): string {
	const a = prev[j];
	const b = cur[j];
	if (!a) return "append (ideal)";
	// The trailing state components (board, Working files, Current state, …) are rebuilt every turn and sit
	// last: a break there means everything before it was reused.
	if (a.kind === "system" && (a as { seq?: number }).seq === undefined) return "trailing state (ideal)";
	if (!b) return "history shortened";
	const seqA = (a as { seq?: number }).seq;
	const seqB = (b as { seq?: number }).seq;
	if (a.kind !== b.kind || seqA !== seqB) return seqA !== undefined && seqB !== undefined && seqB > seqA ? "message dropped (recap/compaction)" : "message inserted/reordered";
	if (a.kind === "system") return "note → marker";
	if (a.kind === "assistant") return "narration trimmed";
	if (a.kind === "tool" && b.kind === "tool") {
		const o = b.output;
		if (/— updated: changed on disk|^\[stale read:/.test(o)) return "observed file change";
		if (o.startsWith("[superseded tool result")) return "superseded read → pointer";
		if (o.startsWith("[content of ") && o.includes("Working files")) return "pinned → Working-files pointer";
		if (/^\[command (still failing|passed|resolved)|^\[resolved/i.test(o)) return "failure resolved/superseded";
		if (o.length < a.output.length) return "tool result aged (digest/pointer)";
		return "tool result rewritten";
	}
	return "other";
}

export function composition(turn: number, messages: readonly Message[]): TurnComposition {
	const c: TurnComposition = { turn, tokens: countMessagesTokens(messages), chars: 0, notes: 0, notesCount: 0, narration: 0, callArgs: 0, toolResults: 0, state: 0 };
	for (const m of messages) {
		if (m.kind === "system") {
			if (m.seq !== undefined) {
				c.notes += m.text.length;
				c.notesCount++;
			} else c.state += m.text.length;
		} else if (m.kind === "assistant") {
			c.narration += m.text.length;
			c.callArgs += JSON.stringify(m.toolCalls.map((t) => t.input)).length;
		} else if (m.kind === "tool") c.toolResults += m.output.length;
	}
	c.chars = c.notes + c.narration + c.callArgs + c.toolResults + c.state;
	return c;
}

export function replay(events: readonly SessionEvent[], opts: { runId?: string; workingFiles?: boolean | "written"; wf?: WorkingFilesBudget; window?: number; find?: readonly string[]; taskScope?: boolean; dump?: number } = {}): TurnComposition[] {
	const runId = opts.runId ?? (events.find((e) => e.type === "run.status") as { runId?: string } | undefined)?.runId;
	const budget = inputBudgetForWindow(opts.window ?? 256_000);
	const wf = opts.wf ?? (opts.workingFiles === "written" ? { maxFiles: 3, maxChars: 30_000, maxFileChars: 20_000, scope: "written" as const } : opts.workingFiles ? { maxFiles: 4, maxChars: 40_000, maxFileChars: 25_000 } : undefined);
	const requests = events.filter((e) => e.type === "model.request" && (e as { runId?: string }).runId === runId);
	let prev: readonly Message[] | undefined;
	return requests.map((r, i) => {
		const state = project(events.filter((e) => e.seq < r.seq));
		const ctx = buildHarnessContextProjection(state, [], "", runId, budget, wf, opts.taskScope ? { mode: "task" } : undefined);
		// The adapters elide old write arguments on the wire (groupToolResults) — measure what is sent.
		const sent = groupToolResults(ctx.messages);
		const row = composition(i + 1, sent);
		if (prev) {
			let j = 0;
			while (j < prev.length && j < sent.length && wireKey(prev[j]!) === wireKey(sent[j]!)) j++;
			row.stableTokens = j ? countMessagesTokens(sent.slice(0, j)) : 0;
			row.breakCause = j === sent.length && j === prev.length ? "identical" : breakCause(prev, sent, j);
			if (process.env.CONTEXT_REPLAY_DEBUG && j < prev.length) {
				const a = prev[j]!, b = sent[j];
				const show = (m: Message | undefined) => !m ? "-" : m.kind === "assistant" ? `assistant seq ${m.seq} text ${m.text.length}c: ${JSON.stringify(m.text.slice(0, 90))}` : m.kind === "tool" ? `tool seq ${m.seq} ${m.output.length}c: ${JSON.stringify(m.output.slice(0, 90))}` : `${m.kind} seq ${(m as { seq?: number }).seq} ${JSON.stringify(((m as { text?: string }).text ?? "").slice(0, 90))}`;
				console.log(`T${i + 1} break at msg ${j}/${sent.length} (${row.breakCause})\n  prev: ${show(a)}\n  cur:  ${show(b)}`);
			}
		}
		prev = sent;
		if (opts.dump === i + 1) {
			for (const m of sent) {
				const body = m.kind === "tool" ? `${m.name} ${m.ok ? "ok" : "FAILED"}: ${m.output}` : m.kind === "assistant" ? `${m.text} ${JSON.stringify(m.toolCalls.map((c) => [c.name, c.input])).slice(0, 300)}` : m.text;
				console.log(`--- ${m.kind}${(m as { seq?: number }).seq !== undefined ? ` seq ${(m as { seq?: number }).seq}` : ""} (${body.length} chars)\n${process.env.CONTEXT_REPLAY_FULL ? body : body.slice(0, 1500)}`);
			}
		}
		if (opts.find?.length) {
			const blob = JSON.stringify(sent);
			row.found = opts.find.filter((n) => blob.includes(JSON.stringify(n).slice(1, -1)));
		}
		return row;
	});
}

function main(): void {
	const file = process.argv[2];
	if (!file) {
		console.error("usage: context-replay <session.jsonl> [--run=<id>] [--working-files|--pin-written] [--every=5]");
		process.exit(2);
	}
	const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
	const events = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as SessionEvent);
	const find = arg("find")?.split(",").filter(Boolean);
	// Live working-files caps: --wf-files=24 --wf-chars=200000 --wf-file-chars=60000 [--wf-scope=written|all] [--wf-front]
	const wfFiles = arg("wf-files");
	const wf: WorkingFilesBudget | undefined = wfFiles
		? { maxFiles: Number(wfFiles), maxChars: Number(arg("wf-chars") ?? 200_000), maxFileChars: Number(arg("wf-file-chars") ?? 60_000), scope: arg("wf-scope") === "written" ? "written" : "all", placement: process.argv.includes("--wf-front") ? "front" : "tail" }
		: undefined;
	const rows = replay(events, { runId: arg("run"), find, wf, workingFiles: process.argv.includes("--pin-written") ? "written" : process.argv.includes("--working-files"), taskScope: process.argv.includes("--task-scope"), dump: arg("dump") ? Number(arg("dump")) : undefined });
	const every = Number(arg("every") ?? 5);
	const k = (n: number) => `${(n / 1000).toFixed(1)}k`;
	console.log("| turn | tokens | notes (n) | narration | call args | tool results | state |\n|---|---|---|---|---|---|---|");
	for (const r of rows) if (r.turn === 1 || r.turn % every === 0 || r.turn === rows.length) console.log(`| ${r.turn} | ${k(r.tokens)} | ${k(r.notes)} (${r.notesCount}) | ${k(r.narration)} | ${k(r.callArgs)} | ${k(r.toolResults)} | ${k(r.state)} |`);
	const total = rows.reduce((a, r) => a + r.tokens, 0);
	for (const n of find ?? []) {
		const turns = rows.filter((r) => r.found?.includes(n)).map((r) => r.turn);
		const spans: string[] = [];
		for (const t of turns) {
			const last = spans.at(-1);
			const m = last ? /^(\d+)(?:-(\d+))?$/.exec(last) : null;
			if (m && Number(m[2] ?? m[1]) === t - 1) spans[spans.length - 1] = `${m[1]}-${t}`;
			else spans.push(String(t));
		}
		console.log(`find "${n}": ${turns.length}/${rows.length} turns — ${spans.join(", ") || "never"}`);
	}
	console.log(`\nsum of message tokens over ${rows.length} turns: ${k(total)} (mean ${k(total / Math.max(1, rows.length))}, last ${k(rows.at(-1)?.tokens ?? 0)})`);
	printPrefixStability(rows, k);
	// What the provider actually reported caching (includes the fixed system/tools prefix).
	let input = 0, cached = 0;
	for (const e of events) if (e.type === "model.response" && e.usage) { input += e.usage.inputTokens ?? 0; cached += e.usage.cachedTokens ?? 0; }
	if (input) console.log(`provider-reported cache: ${k(cached)} of ${k(input)} input tokens (${((cached / input) * 100).toFixed(0)}%)`);
}

/** Summary of prefix stability: reusable share, and the tokens re-sent after each break cause. */
export function prefixStability(rows: readonly TurnComposition[]): { total: number; stable: number; causes: Array<{ cause: string; turns: number; resent: number }> } {
	const compared = rows.filter((r) => r.stableTokens !== undefined);
	const total = compared.reduce((a, r) => a + r.tokens, 0);
	const stable = compared.reduce((a, r) => a + r.stableTokens!, 0);
	const by = new Map<string, { turns: number; resent: number }>();
	for (const r of compared) {
		const c = by.get(r.breakCause!) ?? { turns: 0, resent: 0 };
		c.turns++;
		c.resent += r.tokens - r.stableTokens!;
		by.set(r.breakCause!, c);
	}
	return { total, stable, causes: [...by.entries()].map(([cause, v]) => ({ cause, ...v })).sort((a, b) => b.resent - a.resent) };
}

function printPrefixStability(rows: readonly TurnComposition[], k: (n: number) => string): void {
	const { total, stable, causes } = prefixStability(rows);
	if (!total) return;
	console.log(`\nprefix stability (messages only; turns 2-${rows.length}): ${k(stable)} of ${k(total)} reusable (${((stable / total) * 100).toFixed(0)}%)`);
	console.log("| first change | turns | tokens re-sent after it |\n|---|---|---|");
	for (const c of causes) console.log(`| ${c.cause} | ${c.turns} | ${k(c.resent)} |`);
}

if (process.argv[1]?.endsWith("contextReplay.mjs")) main();
