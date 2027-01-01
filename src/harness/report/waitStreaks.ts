/**
 * Wasted turns, measured from what the model did rather than what it said.
 *
 * Text matching failed: models repeat the same diagnosis in different words, and a phrase list flags
 * boilerplate. Two metrics over the call log instead:
 *
 * - **Stuck streaks**: runs of consecutive turns with no write in which one call target repeats (same tool and
 *   same file, command or query, ignoring line ranges and flags). Each repeat turn is a turn that re-fetched or
 *   re-ran something the run already had.
 * - **Green re-verification**: a verification command that passes again after a passing verification, with no
 *   write in between. Nothing changed, so the second run is pure cost.
 *
 * Input tokens are the cost: every turn replays the context. Pure over SessionEvents (vscode-free).
 */
import type { SessionEvent } from "../core/contracts/events";
import { isVerificationCommand } from "../tools/verification";

/** Tools that change file content: a turn with one of these is not waiting. */
const WRITE_TOOLS = new Set(["write_file", "edit_file", "replace_lines", "undo_edit", "file_editor", "append_file", "insert_lines", "replace_function", "str_replace"]);

/** A call target repeated this many times in one no-write streak is stuck. */
export const STUCK_REPEATS = 3;

export interface StuckStreak {
	startTurn: number;
	turns: number;
	/** Turns whose call target the same streak had already seen: the repeated work. */
	repeatTurns: number;
	repeatInputTokens: number;
	inputTokens: number;
	/** The most repeated target, for the audit line. */
	top: { key: string; count: number };
}

export interface WasteSummary {
	stuckStreaks: number;
	stuckTurns: number;
	repeatTurns: number;
	repeatInputTokens: number;
	/** Verification passes that repeated a pass with no write between. */
	greenReverifies: number;
	greenReverifyInputTokens: number;
	examples: Array<Pick<StuckStreak, "startTurn" | "turns" | "repeatTurns" | "top">>;
}

/** The input a call acted on, with line ranges and flags dropped so re-reads of the same file match. */
export function callTarget(name: string, input: unknown): string {
	const i = (input ?? {}) as Record<string, unknown>;
	const path = [i.path, i.file, i.filePath].find((x): x is string => typeof x === "string");
	if (path) return `${name}:${path.replace(/^.*\/(?=src\/|test\/)/, "").replace(/\\/g, "/")}`;
	const query = [i.query, i.pattern, i.type].find((x): x is string => typeof x === "string");
	if (query) return `${name}:${query.trim().toLowerCase()}`;
	if (typeof i.command === "string") {
		// Drop the cd prefix, pipes and flags: `mvn -q compile 2>&1 | tail` and `mvn compile` are the same check.
		const core = i.command.split("&&").pop()!.split("|")[0]!.trim();
		const words = core.split(/\s+/).filter((w) => w && !w.startsWith("-") && !/^\d?[<>]/.test(w));
		return `${name}:${words.slice(0, 2).join(" ")}`;
	}
	return `${name}:${JSON.stringify(input ?? {}).slice(0, 80)}`;
}

interface Turn {
	turn: number;
	inputTokens: number;
	writes: boolean;
	calls: Array<{ name: string; key: string; input: unknown; callId: string }>;
}

function turnsOf(events: readonly SessionEvent[], runId?: string): Turn[] {
	const scoped = runId ? events.filter((e) => e.runId === runId) : events.slice();
	const turns: Turn[] = [];
	for (const e of scoped) {
		if (e.type !== "model.response") continue;
		const calls = (e.toolCalls ?? []).map((c) => ({ name: c.name, key: callTarget(c.name, c.input), input: c.input, callId: c.callId }));
		turns.push({ turn: e.turn, inputTokens: e.usage?.inputTokens ?? 0, writes: calls.some((c) => WRITE_TOOLS.has(c.name)), calls });
	}
	return turns;
}

/** Streaks of consecutive no-write turns that repeat a call target. */
export function stuckStreaksOf(events: readonly SessionEvent[], runId?: string): StuckStreak[] {
	const out: StuckStreak[] = [];
	let streak: Turn[] = [];
	const flush = () => {
		if (streak.length === 0) return;
		const seen = new Map<string, number>();
		let repeatTurns = 0, repeatInputTokens = 0, inputTokens = 0;
		for (const t of streak) {
			inputTokens += t.inputTokens;
			const repeated = t.calls.some((c) => seen.has(c.key));
			if (repeated) { repeatTurns += 1; repeatInputTokens += t.inputTokens; }
			for (const c of t.calls) seen.set(c.key, (seen.get(c.key) ?? 0) + 1);
		}
		const top = [...seen.entries()].sort((a, b) => b[1] - a[1])[0];
		if (top && top[1] >= STUCK_REPEATS) {
			out.push({ startTurn: streak[0]!.turn, turns: streak.length, repeatTurns, repeatInputTokens, inputTokens, top: { key: top[0], count: top[1] } });
		}
		streak = [];
	};
	for (const t of turnsOf(events, runId)) {
		if (t.writes) { flush(); continue; }
		streak.push(t);
	}
	flush();
	return out;
}

/** Verification passes that repeat a pass with no write since: the second run learns nothing new. */
export function greenReverifiesOf(events: readonly SessionEvent[], runId?: string): { count: number; inputTokens: number } {
	const scoped = runId ? events.filter((e) => e.runId === runId) : events.slice();
	const outcome = new Map<string, boolean>();
	for (const e of scoped) if (e.type === "tool.finished") outcome.set(e.callId, e.ok);
	let greenSinceWrite = false;
	let count = 0, inputTokens = 0;
	for (const t of turnsOf(events, runId)) {
		if (t.writes) { greenSinceWrite = false; continue; }
		const verifies = t.calls.filter((c) => c.name === "run_command" && isVerificationCommand(String((c.input as { command?: unknown })?.command ?? "")));
		if (verifies.length === 0) continue;
		const passed = verifies.every((c) => outcome.get(c.callId) === true);
		if (passed && greenSinceWrite) { count += 1; inputTokens += t.inputTokens; }
		if (passed) greenSinceWrite = true;
		else greenSinceWrite = false;
	}
	return { count, inputTokens };
}

export function summarizeWaste(events: readonly SessionEvent[], runId?: string): WasteSummary {
	const stuck = stuckStreaksOf(events, runId);
	const green = greenReverifiesOf(events, runId);
	return {
		stuckStreaks: stuck.length,
		stuckTurns: stuck.reduce((n, s) => n + s.turns, 0),
		repeatTurns: stuck.reduce((n, s) => n + s.repeatTurns, 0),
		repeatInputTokens: stuck.reduce((n, s) => n + s.repeatInputTokens, 0),
		greenReverifies: green.count,
		greenReverifyInputTokens: green.inputTokens,
		examples: [...stuck].sort((a, b) => b.repeatInputTokens - a.repeatInputTokens).slice(0, 3)
			.map(({ startTurn, turns, repeatTurns, top }) => ({ startTurn, turns, repeatTurns, top })),
	};
}
