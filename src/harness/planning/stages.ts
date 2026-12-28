/** One requirement, one task. The model's plan says how; the harness decides the size of a step (pure, vscode-free).
 *
 *  A plan whose first task covers three or four requirements gets the whole program written in its first turn, and every
 *  task after it is repair on one 300-line file (nemotron adv-focus-r9: 344 lines at T3, still not one check passing at
 *  T37; r10: 280 lines at T2, "t2" to "t6" opened together at T9 and spent the run on one bug). */

import type { CompletionCheck, Task } from "../core/contracts";
import { RUNS_ONLY } from "../core/taskLedger";

export interface StageOptions {
	requirements: ReadonlyArray<{ id: string; text: string }>;
	/** Requirements that only the build shows, or that ask for tests: they come after the program. */
	isTests: (text: string) => boolean;
	isBuildOnly: (r: { id: string; text: string }) => boolean;
	/** Which requirement a check shows, when it carries no tag. */
	judge: (check: CompletionCheck, among: ReadonlyArray<{ id: string; text: string }>) => string | undefined;
	mint: (base: string) => string;
	/** The program's file, for a step that names none. */
	programFile?: string;
}

const short = (text: string) => { const t = text.replace(/\s+/g, " ").trim(); return t.length > 90 ? `${t.slice(0, 87)}…` : t; };

/** A bad input row: its handling comes right after the first requirement, since later checks run on the same input. */
const BAD_ROWS = /\b(?:cannot be parsed|can't be parsed|malformed|unparseable|invalid)\b[\s\S]*\bskip|\bskip[\s\S]*\b(?:cannot be parsed|malformed|unparseable|invalid)\b/i;

const sameRun = (a: CompletionCheck, b: CompletionCheck) => a.kind === "run" && b.kind === "run" && a.command === b.command && a.exit === b.exit;

/** The board, one task per requirement and in order, each waiting for the one before. Tasks that only run checks stay as
 *  they are and come last. Undefined when there is nothing to split up: fewer than two requirements have a task. */
export function stagePlan(tasks: readonly Task[], o: StageOptions): Task[] | undefined {
	const reqs = o.requirements.filter((r) => r.id !== "done");
	const work = tasks.filter((t) => !RUNS_ONLY.test(t.id) && t.status !== "stale");
	const last = tasks.filter((t) => RUNS_ONLY.test(t.id));
	const owner = new Map<string, Task>();
	for (const r of reqs) { const t = work.filter((x) => x.covers?.includes(r.id)).at(-1); if (t) owner.set(r.id, t); }
	if (reqs.filter((r) => owner.has(r.id) && !o.isBuildOnly(r)).length < 2) return undefined;
	const rank = (r: { id: string; text: string }) => (o.isTests(r.text) ? 3 : o.isBuildOnly(r) ? 4 : 1);
	const first = reqs.find((r) => owner.has(r.id) && rank(r) === 1);
	const order = reqs.filter((r) => owner.has(r.id)).map((r, i) => ({ r, key: rank(r) * 1000 + (r === first ? 0 : BAD_ROWS.test(r.text) && rank(r) === 1 ? 1 : i + 2) })).sort((a, b) => a.key - b.key).map((x) => x.r);

	const checks = new Map<string, CompletionCheck[]>();
	for (const t of work) for (const c of t.checks ?? []) {
		const covered = reqs.filter((r) => t.covers?.includes(r.id));
		const id = (c.kind === "run" ? c.for : undefined) ?? (covered.length === 1 ? covered[0]!.id : o.judge(c, covered) ?? covered.find((r) => (c.kind === "test") === o.isTests(r.text))?.id ?? covered[0]?.id);
		if (!id || !owner.has(id)) continue;
		const list = checks.get(id) ?? [];
		const same = list.findIndex((x) => sameRun(x, c) || JSON.stringify(x) === JSON.stringify(c));
		if (same < 0) list.push(c.kind === "run" ? { ...c, for: id } : c);
		else if (c.kind === "run") { const x = list[same] as typeof c; list[same] = { ...x, expect: [...new Set([...x.expect, ...c.expect])] }; }
		checks.set(id, list);
	}

	const used = new Set<string>();
	const out: Task[] = [];
	for (const r of order) {
		const from = owner.get(r.id)!;
		const alone = (from.covers ?? []).filter((c) => c !== "done").length === 1 && from.steps.length > 0;
		const id = used.has(from.id) ? o.mint(`${from.id}_${r.id}`) : from.id;
		used.add(from.id);
		const code = rank(r) === 1;
		const signal = from.steps.find((s) => s.signal?.path && s.signal.tool !== "run_command")?.signal ?? (o.programFile ? { tool: "edit_file", path: o.programFile } : undefined);
		const base = alone ? from : { ...from, title: short(r.text), steps: [{ id: "s1", text: `${code && signal?.path ? `In ${signal.path.split("/").pop()}: ` : ""}${r.text.replace(/\s+/g, " ").trim()}`, status: "pending" as const, callIds: [], ...(code && signal ? { signal } : {}) }] };
		const mine = checks.get(r.id);
		const { checks: _c, needs, ...rest } = base;
		out.push({ ...rest, ...(out.length ? { needs: alone && needs ? needs : `the program as ${out.at(-1)!.id} leaves it` } : {}), id, covers: [r.id], dependsOn: out.length && !o.isBuildOnly(r) ? [out.at(-1)!.id] : out.filter((t) => t.id !== id).slice(-1).map((t) => t.id), ...(mine?.length ? { checks: mine } : {}) });
	}
	const ids = new Set(out.map((t) => t.id));
	return [...out, ...last.map((t) => ({ ...t, dependsOn: [...ids] }))];
}
