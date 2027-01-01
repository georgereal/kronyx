/**
 * Post-run checks on what the harness told the model and how it settled the board: every note must be a true
 * fact about this run, every evidence refusal must be earned, and every user decision point must ask.
 * Each check fails a run (harness) only when it was built with the fix that makes it an invariant; older runs
 * get the same measurement as an audit line, so a backfill shows how often the defect happened, not a regression.
 *
 * The checks come from the defects audited 2026-12-22 (solar adv-v10/v11) and measured across 594 recorded runs:
 *   notes.api-gap-real        a lookup/research note fired on a build with no library or platform-API gap
 *   notes.own-type-unflagged  a write was flagged for using a type the run itself declared
 *   notes.test-conflict-real  a test-conflict note read an assertion's failure message as an expectation
 *   steps.write-evidence      a step was told it lacks a write the run made, after a check had passed
 *   stop.limit-asks           a limit stop (token budget, turn limit, no progress …) paused without asking the user
 *   facts.assertion-source    test failures that name assertion lines got those lines quoted
 */
import type { SessionEvent } from "../src/harness/core/contracts/events";
import { classifyCompileErrors, type WorkspaceDeclarations } from "../src/harness/tools/compileErrorKind";
import { isAssertionMessage } from "../src/harness/tools/formatContracts";
import { isCheckCommand } from "../src/harness/tools/shellPlan";
import { verificationExitCanBeMasked } from "../src/harness/tools/verification";
import { summarizeWaste } from "../src/harness/report/waitStreaks";

export interface DiagnosisCheck {
	id: string;
	category: "notes" | "steps" | "stop" | "context";
	kind: "harness" | "audit";
	pass: boolean;
	applicable: boolean;
	detail: string;
}

/** Build time (ms) from which each check is an invariant: the build that carries its fix. */
export const FIXED_IN_BUILD: Record<string, number> = {
	// Older checks, dated by the recorded runs: the first build that records its rule set (every run since has one,
	// none before), the build after solar csv-v22 (the refusal-after-green bug the check was written for), and the
	// commit that closes open calls before a failed status (PLAN-022 1.4, 311b105).
	"rules.recorded": 1797754925052,
	"tools.no-refusal-after-green": 1797840489316,
	"tools.paired": 1796468428000,
	"stop.limit-asks": 1797916350129,
	"notes.api-gap-real": 1797918046000,
	"notes.own-type-unflagged": 1797918046000,
	"notes.test-conflict-real": 1797918046000,
	"steps.write-evidence": 1797918046000,
	"facts.assertion-source": 1797918046000,
};

/** When the run's harness was built: the recorded build id (a ms timestamp), else the run's first event. */
export function runBuildTime(events: readonly SessionEvent[]): number {
	const control = events.find((e) => e.type === "harness.control") as unknown as { control?: { provenance?: { buildId?: string } } } | undefined;
	const id = Number(control?.control?.provenance?.buildId);
	if (Number.isFinite(id) && id > 1_000_000_000_000) return id;
	return (events[0] as unknown as { at?: number } | undefined)?.at ?? 0;
}

const TYPE_DECL = /\b(?:class|interface|enum|record)\s+([A-Z][\w$]*)/g;
const PACKAGE = /^\s*package\s+([\w.]+)/m;
const WRITE_TOOLS = new Set(["write_file", "edit_file", "replace_lines", "undo_edit", "file_editor", "append_file", "insert_lines"]);
const LIMIT_PAUSE = /^(?:budget:|max_turns$|no progress:|board\.churn$|integration gap:|open work requires user direction|no write evidence: open work)/;

const writtenText = (input: unknown): string => {
	const i = (input ?? {}) as Record<string, unknown>;
	const edits = Array.isArray(i.edits) ? (i.edits as Array<Record<string, unknown>>).map((e) => e.new_text ?? e.new_string) : [];
	return [i.content, i.new_text, i.new_string, i.text, ...edits].filter((x): x is string => typeof x === "string").join("\n");
};
const basename = (p: string) => p.replace(/\\/g, "/").split("/").pop() ?? p;

export function diagnosisChecks(events: readonly SessionEvent[], workspaceRoot?: string): DiagnosisCheck[] {
	const built = runBuildTime(events);
	const out: DiagnosisCheck[] = [];
	const add = (id: string, category: DiagnosisCheck["category"], bad: number, seen: number, what: string, examples: string[]) => {
		const fixed = built >= (FIXED_IN_BUILD[id] ?? 0);
		const detail = seen === 0 ? `no ${what} in this run`
			: `${bad} of ${seen} ${what}${examples.length ? ` — e.g. ${examples.slice(0, 2).join("; ")}` : ""}${fixed ? "" : " (run predates the fix: measured, not failed)"}`;
		out.push({ id, category, kind: fixed ? "harness" : "audit", applicable: seen > 0, pass: bad === 0, detail });
	};

	// Walk the log once, keeping what the run declared, wrote, and last checked.
	const calls = new Map<string, { name: string; input: unknown }>();
	const types = new Set<string>();
	const packages = new Set<string>();
	const writes: Array<{ seq: number; path: string }> = [];
	const passes: number[] = [];
	let lastCheckOutput: string | undefined;
	let lastQuestionSeq = -1;
	let lastModelSeq = -1;
	const apiNotes = { bad: 0, seen: 0, ex: [] as string[] };
	const ownTypes = { bad: 0, seen: 0, ex: [] as string[] };
	const conflicts = { bad: 0, seen: 0, ex: [] as string[] };
	const evidence = { bad: 0, seen: 0, ex: [] as string[] };
	const limits = { bad: 0, seen: 0, ex: [] as string[] };
	let assertionReports = 0;
	let assertionNotes = 0;

	for (const e of events) {
		const ev = e as unknown as Record<string, unknown> & { seq: number; type: string };
		if (ev.type === "model.response") lastModelSeq = ev.seq;
		if (ev.type === "tool.requested") calls.set(String(ev.callId), { name: String(ev.name), input: ev.input });
		if (ev.type === "verifier.result" && ev.ok) passes.push(ev.seq);
		if (ev.type === "user.question") lastQuestionSeq = ev.seq;
		if (ev.type === "tool.finished") {
			const call = calls.get(String(ev.callId));
			const output = String(ev.output ?? "");
			if (call && ev.ok && WRITE_TOOLS.has(call.name)) {
				const text = writtenText(call.input);
				for (const m of text.matchAll(TYPE_DECL)) types.add(m[1]!);
				const pkg = PACKAGE.exec(text)?.[1];
				if (pkg) packages.add(pkg);
				const p = (call.input as { path?: unknown } | undefined)?.path;
				if (typeof p === "string") {
					writes.push({ seq: ev.seq, path: p });
					types.add(basename(p).replace(/\.\w+$/, ""));
				}
			}
			const command = String((call?.input as { command?: unknown } | undefined)?.command ?? "");
			if (call && command && isCheckCommand(command, workspaceRoot)) {
				lastCheckOutput = output;
				if (ev.ok && !verificationExitCanBeMasked(command)) passes.push(ev.seq);
				if (/^\[ERROR\]\s+[A-Z][\w$]*\.[\w$]+:\d+\b/m.test(output)) assertionReports++;
			}
			// steps.write-evidence: "needs write_file X" / "(expected write_file X)" after the run wrote X and a check passed.
			for (const target of new Set([...output.matchAll(/(?:needs|expected) (?:write_file|edit_file) ([^\s);]+)/g)].map((m) => m[1]!))) {
				evidence.seen++;
				const wrote = writes.filter((w) => w.path === target || w.path.endsWith(`/${target}`) || target.endsWith(`/${w.path}`) || basename(w.path) === basename(target)).at(-1);
				if (wrote && passes.some((s) => s > wrote.seq && s < ev.seq)) {
					evidence.bad++;
					evidence.ex.push(`seq ${ev.seq}: ${basename(target)} written at seq ${wrote.seq}, check passed after`);
				}
			}
		}
		if (ev.type === "steer.note") {
			const rule = String(ev.rule);
			const text = String(ev.text ?? "");
			if ((rule === "implementation.symbol-grounding.state" || rule === "research.suggest") && lastCheckOutput !== undefined) {
				const decl: WorkspaceDeclarations = { types, packages };
				const classified = classifyCompileErrors(lastCheckOutput, decl);
				if (classified.length) {
					apiNotes.seen++;
					const gap = classified.some((c) => c.kind === "unknown-api" || (rule !== "research.suggest" && c.kind === "standard-api"));
					if (!gap) {
						apiNotes.bad++;
						apiNotes.ex.push(`seq ${ev.seq} ${rule} on ${classified.map((c) => c.symbol ?? c.kind).slice(0, 3).join(", ")}`);
					}
				}
			}
			if (rule === "implementation.symbol-grounding") {
				const named = /references ([\w$, ]+?)(?: \(\+\d+ more\))? —/.exec(text)?.[1]?.split(/,\s*/) ?? [];
				if (named.length) {
					ownTypes.seen++;
					const own = named.filter((n) => types.has(n));
					if (own.length) {
						ownTypes.bad++;
						ownTypes.ex.push(`seq ${ev.seq}: ${own.join(", ")}`);
					}
				}
			}
			if (rule === "implementation.test-conflict") {
				conflicts.seen++;
				const quoted = [...text.matchAll(/^\s{4}(.+)$|^\s*-\s+\S+?:\d+:\s*(.+)$/gm)].map((x) => x[1] ?? x[2] ?? "");
				const onMessage = quoted.find((q) => {
					const i = q.search(/"[^"]*\d+(?:\.\d+)?\s?(?:B|KB|MB|GB|TB)\b/);
					return i >= 0 && isAssertionMessage(q, i);
				});
				if (onMessage) {
					conflicts.bad++;
					conflicts.ex.push(`seq ${ev.seq}: ${onMessage.trim().slice(0, 80)}`);
				}
			}
			if (rule === "implementation.assertion-source") assertionNotes++;
		}
		if (ev.type === "run.status" && ev.status === "paused" && LIMIT_PAUSE.test(String(ev.reason ?? ""))) {
			limits.seen++;
			if (lastQuestionSeq < lastModelSeq) {
				limits.bad++;
				limits.ex.push(`seq ${ev.seq}: ${String(ev.reason).slice(0, 60)}`);
			}
		}
	}

	add("notes.api-gap-real", "notes", apiNotes.bad, apiNotes.seen, "API lookup/research notes on a build with no API gap", apiNotes.ex);
	add("notes.own-type-unflagged", "notes", ownTypes.bad, ownTypes.seen, "unconfirmed-symbol notes naming the run's own types", ownTypes.ex);
	add("notes.test-conflict-real", "notes", conflicts.bad, conflicts.seen, "test-conflict notes built on an assertion message", conflicts.ex);
	add("steps.write-evidence", "steps", evidence.bad, evidence.seen, "evidence refusals for a file the run wrote before a passing check", evidence.ex);
	add("stop.limit-asks", "stop", limits.bad, limits.seen, "limit stops that paused without asking the user", limits.ex);
	// The quote can be skipped legitimately (an ambiguous or missing test file), so this one is an audit.
	const fixed = built >= FIXED_IN_BUILD["facts.assertion-source"]!;
	out.push({
		id: "facts.assertion-source", category: "context", kind: "audit", applicable: assertionReports > 0 && fixed, pass: assertionNotes > 0,
		detail: assertionReports === 0 ? "no test run named failing assertion lines" : `${assertionReports} test run(s) named failing assertion lines; ${assertionNotes} quote note(s)${fixed ? "" : " (run predates the quotes)"}`,
	});
	// Wasted turns, measured from the calls (not the wording): repeated targets in no-write streaks, and
	// verification passes repeated after a pass. Audits until a fix lands; the input tokens are the cost.
	const waste = summarizeWaste(events);
	const top = waste.examples[0];
	out.push({
		id: "turns.stuck-repeats", category: "steps", kind: "audit", applicable: waste.stuckStreaks > 0 || waste.repeatTurns > 0,
		pass: waste.repeatTurns === 0,
		detail: waste.repeatTurns === 0
			? "no repeated call target in a no-write streak"
			: `${waste.repeatTurns} repeat turn(s) in ${waste.stuckStreaks} stuck streak(s), ${waste.repeatInputTokens} input tokens — e.g. T${top?.startTurn} repeated ${top?.top.key} ×${top?.top.count}`,
	});
	out.push({
		id: "turns.green-reverify", category: "steps", kind: "audit", applicable: waste.greenReverifies > 0 || waste.stuckStreaks > 0,
		pass: waste.greenReverifies === 0,
		detail: waste.greenReverifies === 0
			? "no verification re-run after a pass with no write between"
			: `${waste.greenReverifies} verification pass(es) repeated a pass with no write between, ${waste.greenReverifyInputTokens} input tokens`,
	});
	return out;
}
