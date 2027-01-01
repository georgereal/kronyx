/**
 * What the harness did in a run and whether it helped (pure over the event log, vscode-free). A build error is followed
 * from the build that first shows it to the first one that does not, so each kind of help can be judged by what came
 * after it: made by the harness, given as an exact line, or explained in words.
 */
import type { SessionEvent } from "../core/contracts";

type Help = "fixed-by-harness" | "exact-line" | "explained";
export interface HelpOutcome { given: number; solved: number; /** Model turns from the first sight to the solving build, summed over the solved. */ turns: number }
export interface Interventions {
	/** Build errors by the help they got. */
	errors: Record<Help, HelpOutcome>;
	/** Errors that were gone and came back, with the turns. */
	returned: Array<{ error: string; path: string; solvedAt: number; backAt: number }>;
	/** Program checks that failed at least once: how many pass at the end. */
	checks: { failed: number; passing: number };
	setAside: { times: number; finished: number };
	/** Notes to the model, by rule. */
	notes: Record<string, number>;
}

const none = (): HelpOutcome => ({ given: 0, solved: 0, turns: 0 });

export function interventions(events: readonly SessionEvent[]): Interventions {
	const out: Interventions = { errors: { "fixed-by-harness": none(), "exact-line": none(), explained: none() }, returned: [], checks: { failed: 0, passing: 0 }, setAside: { times: 0, finished: 0 }, notes: {} };
	let turn = 0;
	const open = new Map<string, { turn: number; help: Help }>();
	const solved = new Map<string, number>();
	const count = (e: { turn: number; help: Help }, done: boolean) => {
		const row = out.errors[e.help];
		row.given++;
		if (done) { row.solved++; row.turns += turn - e.turn; }
	};
	const close = (still: ReadonlySet<string>) => {
		for (const [key, e] of [...open]) {
			if (still.has(key)) continue;
			// Gone before the model had another turn: only the harness can have done that.
			count(e.turn === turn ? { ...e, help: "fixed-by-harness" } : e, true);
			open.delete(key);
			solved.set(key, turn);
		}
	};
	const checks = new Map<string, { failed: boolean; ok: boolean }>();
	const aside = new Set<string>();
	for (const e of events) {
		if (e.type === "model.response") turn++;
		else if (e.type === "steer.note") out.notes[e.rule] = (out.notes[e.rule] ?? 0) + 1;
		else if (e.type === "harness.check" && e.check === "build" && e.ok) close(new Set());
		else if (e.type === "compile.hints") {
			// By what the line says, not by its number: lines move with every edit.
			const now = new Map(e.hints.map((h) => [`${h.path}\0${h.error}\0${h.source ?? h.line}`, h]));
			close(new Set(now.keys()));
			for (const [key, h] of now) {
				if (open.has(key)) continue;
				const before = solved.get(key);
				if (before !== undefined) out.returned.push({ error: h.error, path: h.path, solvedAt: before, backAt: turn });
				open.set(key, { turn, help: /\bbecomes `|\bdelete lines? \d/i.test(h.fix) ? "exact-line" : "explained" });
			}
		} else if (e.type === "check.result" && !e.guess) {
			const c = checks.get(e.command) ?? { failed: false, ok: false };
			checks.set(e.command, { failed: c.failed || !e.ok, ok: e.ok });
		} else if (e.type === "task.updated") {
			if (e.to === "pending" && e.reason?.startsWith("set aside")) { out.setAside.times++; aside.add(e.id); }
			if (e.to === "done" && aside.delete(e.id)) out.setAside.finished++;
		}
	}
	for (const e of open.values()) count(e, false);
	const failed = [...checks.values()].filter((c) => c.failed);
	out.checks = { failed: failed.length, passing: failed.filter((c) => c.ok).length };
	return out;
}

const LABEL: Record<Help, string> = { "fixed-by-harness": "fixed by the harness", "exact-line": "given an exact line", explained: "explained" };

export function renderInterventions(i: Interventions): string[] {
	const errors = (Object.keys(LABEL) as Help[]).filter((k) => i.errors[k].given).map((k) => {
		const r = i.errors[k];
		return `${r.given} ${LABEL[k]} (${r.solved} solved${r.solved && r.turns ? `, ${(r.turns / r.solved).toFixed(1)} turns each` : ""})`;
	});
	return [
		`| build errors | ${errors.join("; ") || "—"} |`,
		`| errors that came back | ${i.returned.length}${i.returned.length ? ` — ${i.returned.slice(0, 3).map((r) => `${r.error.slice(0, 60).replace(/\|/g, "/")} (gone T${r.solvedAt}, back T${r.backAt})`).join("; ")}` : ""} |`,
		`| failed checks | ${i.checks.failed}, ${i.checks.passing} pass at the end |`,
		`| tasks set aside | ${i.setAside.times}, ${i.setAside.finished} finished later |`,
		`| notes to the model | ${Object.entries(i.notes).sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r} ×${n}`).join(", ") || "—"} |`,
	];
}
