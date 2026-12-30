/**
 * Requirement-keyed completion (PLAN-026 phase 2, vscode-free). A requirement is met when the checks of the
 * tasks that cover it pass after the latest source edit, not when the board is green: measured nemotron
 * adv-v6-r1, both tasks closed on `mvn -q test` while the malformed row printed as `0 B` and nothing reached
 * stderr, and 4 of 5 completed csv-advanced runs did not do the work.
 *
 * Statuses: `met` (every check proved after the latest edit), `unmet` (a check proved a failure after it),
 * `open` (not proven either way: no check, not run since the edit, or a test not written yet).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { CompletionCheck, Task } from "../core/contracts";
import { checksStatus, type CheckRun, provesFail, provesPass } from "./requirements";
import { asksForTests, runsTests } from "./requirementCheck";
import { testFilter } from "./testScope";
import { outputMatcher } from "../verification/output";
import { languageOf } from "../../languages";

export type CheckStatus = "met" | "unmet" | "open";

export interface CheckVerdict {
	status: CheckStatus;
	reason: string;
}

export interface CheckContext {
	/** Present only when the host opts into independent evidence. */
	trustedTest?(requirement: string, file: string, name: string): boolean;
	independent?(requirement: string): (CheckVerdict & { exitCode?: number })[];
	/** Build/test runs of this run, in log order. */
	runs: readonly CheckRun[];
	/** Seq of the run's latest source edit (-1 when none). */
	lastEditSeq: number;
	/** A workspace file's text, or undefined when it does not exist. */
	readFile(rel: string): string | undefined;
	/** Whether this run wrote any test file; undefined when the caller cannot say. */
	testsWritten?: boolean;
	/** Tests this run wrote that start the program and assert an exact exit code, for the requirement they are about.
	 *  Absent when the language cannot tell, or when only independent evidence counts. */
	exitTests?(requirement: string): { file: string; name: string; code: number }[];
	/** The harness's latest result for a task's `run` check. */
	runResult(taskId: string, index: number): { seq: number; ok: boolean; detail: string; exitCode?: number } | undefined;
}

/** A requirement whose text names a check command (r7 "mvn -q compile succeeds and mvn test passes") is about
 *  the build, and build checks prove it. Every other numbered requirement is a behavior, which a passing build
 *  cannot show. */
export function isBehaviorRequirement(req: { id: string; checks: readonly string[] }): boolean {
	return req.id !== "done" && req.checks.length === 0;
}

/** What a run check must touch to show a requirement: the CLI flags its text names (`--sort`, `--top`, `--format`) and
 *  the literal output it quotes (`"Processed <N> repos…"` → `Processed`). Empty when the text names neither; then any
 *  run check of the covering task counts. Measured nemotron adv-v10-plan-r12: t1 covered r1–r6 with checks that never
 *  passed `--sort`, `--top` or `--format`, so r4 and r5 could pass on runs that never sorted or formatted. */
export function requirementFeatures(text: string): { flags: string[]; literals: string[] } {
	const flags = [...new Set([...text.matchAll(/(?<![\w-])--([a-z][\w-]*)/gi)].map((m) => `--${m[1]!.toLowerCase()}`))];
	const literals = [...new Set([...text.matchAll(/"([^"]{3,})"/g)].map((m) => m[1]!.split(/[<{[]/)[0]!.trim()).filter((l) => l.length >= 3 && !/^--/.test(l)))];
	return { flags, literals };
}

/** Whether a check exercises the requirement's features: a run check whose command passes one of its flags or whose
 *  expected output holds one of its literals. Build and test checks are not judged here. */
export function exercisesRequirement(check: CompletionCheck, text: string): boolean {
	if (check.kind !== "run") return true;
	const { flags, literals } = requirementFeatures(text);
	if (!flags.length && !literals.length) return true;
	const cmd = check.command.toLowerCase();
	if (flags.some((f) => new RegExp(`(?<![\\w-])${f.replace(/[-]/g, "\\-")}(?![\\w-])`).test(cmd))) return true;
	const expected = check.expect.join("\n").toLowerCase();
	return literals.some((l) => expected.includes(l.toLowerCase()));
}

/** Whether one output line names every piece of `m.has` and the number `m.number` as a whole number (outside the
 *  pieces themselves, so a file name's own digits do not count). */
export function messageShown(m: { has: string[]; number: number; count?: boolean }, output: string): boolean {
	return output.split("\n").some((line) => {
		const low = line.toLowerCase();
		if (!m.has.every((h) => low.includes(h.toLowerCase()))) return false;
		let rest = low;
		for (const h of m.has) rest = rest.split(h.toLowerCase()).join(" ");
		// A second number may be a total or a row number. Do not certify an ambiguous count.
		if (m.count) return rest.match(/[-+]?\d+(?:\.\d+)?/g)?.join(" ") === String(m.number);
		return new RegExp(`(?<![\\d.])${m.number}(?![\\d.])`).test(rest);
	});
}

export function describeMessage(m: { has: string[]; number: number; count?: boolean }): string {
	return `one line naming ${m.has.map((h) => `"${h}"`).join(" and ")} and ${m.count ? "count" : "line number"} ${m.number}`;
}

export function describeCheck(check: CompletionCheck): string {
	if (check.kind === "build") return `\`${check.command}\` passes`;
	if (check.kind === "test") return check.name === "*" ? `the tests in ${check.file} pass` : `test ${check.name} in ${check.file} passes`;
	if (check.any) return `\`${check.command}\` ${check.exit === "nonzero" ? "fails" : "succeeds"} with a clear error`;
	return `\`${check.command}\` ${check.exit === "nonzero" ? "fails" : "succeeds"} showing ${[...check.expect.map((e) => `"${e}"`), ...(check.message ? [describeMessage(check.message)] : [])].join(", ")}`;
}

/** Whether a run of a `run` check met its expectation: the exit it asked for, and every expected piece of
 *  output (text ignores case and spacing, complete JSON documents preserve values and array order). */
export function runCheckOutcome(check: Extract<CompletionCheck, { kind: "run" }>, ok: boolean, output: string, exitCode?: number, stderr?: string): { ok: boolean; reason: string } {
	const observed = Number.isInteger(exitCode) && exitCode! >= 0 && ok === (exitCode === 0);
	const exitOk = check.exitCode !== undefined ? observed && check.exitCode === exitCode
		: check.exit === "nonzero" ? observed && !ok : ok && (exitCode === undefined || exitCode === 0);
	const found = check.expect.filter(outputMatcher(output));
	const missing = check.any ? [] : check.expect.filter((e) => !found.includes(e));
	const unclear = !!check.any && !found.length;
	const noMessage = check.message && !messageShown(check.message, output) ? describeMessage(check.message) : "";
	const exact = [...(check.lines?.length ? linesOutcome(check.lines, check.rows ?? [], output) : []), ...optionsReadAsInput(check.command, output), ...wrongStream(check, output, stderr)];
	if (exitOk && !missing.length && !noMessage && !unclear && !exact.length) return { ok: true, reason: "output and exit as expected" };
	const parts = [
		exitOk ? "" : check.exitCode !== undefined ? `expected exit ${check.exitCode}, got ${observed ? exitCode : "no verified exit status"}`
			: check.exit === "nonzero" && !observed && !ok ? "no verified program exit status" : check.exit === "nonzero" ? "it exited 0, expected a failure exit" : "it failed (non-zero exit)",
		missing.length || noMessage ? `output lacks ${[missing.map((m) => `"${m}"`).join(", "), noMessage].filter(Boolean).join(", and ")}` : "",
		unclear ? "it prints no error saying what is wrong with the file (its name, its extension or the supported ones; any wording)" : "",
		...exact,
	].filter(Boolean);
	return { ok: false, reason: parts.join("; ") };
}

/** The command's own `--` options that the output reports as files it could not open: the program took them as input
 *  paths, whatever else it printed (r25: "Error reading file: --sort=size: --sort=size (No such file or directory)",
 *  and the --sort checks passed). */
/** A printed line that reports a path the program could not use: not found, unreadable, or an extension it does not
 *  take (nemotron adv-v10-plan-r30: `Error: unknown file extension: --top=3` from T4 on, never named). */
export const PATH_REJECTED = /NoSuchFile|FileNotFound|No such file|cannot (?:read|open)|Error reading|not found|(?:unknown|unsupported|unrecognized|invalid) (?:file )?(?:extension|file type|input file)/i;

export function optionsReadAsInput(command: string, output: string): string[] {
	const options = [...new Set([...command.matchAll(/(?<![\w-])(--[a-z][\w-]*(?:=[^\s'"|;&]*)?)/gi)].map((m) => m[1]!))];
	const bad = options.filter((o) => output.split("\n").some((l) => l.includes(o) && PATH_REJECTED.test(l)));
	return bad.length ? [`it read ${bad.map((b) => `\`${b}\``).join(" and ")} as input file${bad.length === 1 ? "" : "s"} (the output reports ${bad.length === 1 ? "it" : "them"} as a file it could not use)`] : [];
}

/** The output's lines by stream. Undefined when the host gave only both together, or the command joins them itself. */
export function byStream(command: string, output: string, stderr?: string): { stdout: string[]; stderr: string[] } | undefined {
	if (stderr === undefined || /2>&1|&>|\|&/.test(command.replace(/\s+2>&1\s*$/, ""))) return undefined;
	const lines = (t: string) => t.split("\n").map((l) => l.trim()).filter(Boolean);
	const err = lines(stderr);
	const left = new Map<string, number>();
	for (const l of err) left.set(l, (left.get(l) ?? 0) + 1);
	const all = lines(output);
	// stderr comes last in the joined output, so a line that is on both is counted off from the end.
	const out = all.reverse().filter((l) => { const n = left.get(l) ?? 0; if (n) left.set(l, n - 1); return !n; }).reverse();
	return { stdout: out, stderr: err };
}

/** Lines the request wants on one stream that came only on the other (nemotron adv-focus-r32: the summary was printed with
 *  System.err, the check read both streams as one, and its requirement stayed met to the end of a run that failed on it). */
export function wrongStream(check: Extract<CompletionCheck, { kind: "run" }>, output: string, stderr?: string): string[] {
	const by = byStream(check.command, output, stderr);
	if (!by) return [];
	const norm = (l: string) => l.replace(/\s+/g, " ").trim().toLowerCase();
	const out = new Set(by.stdout.map(norm));
	const err = new Set(by.stderr.map(norm));
	// Only what this check looks for: a line taken off its expectations since is another check's.
	const own = (check.stdout ?? []).filter((l) => check.expect.includes(l) || check.lines?.includes(l));
	const misplaced = [...new Set(own)].filter((l) => !out.has(norm(l)) && err.has(norm(l)));
	const m = check.message;
	const said = m?.stderr && !messageShown(m, by.stderr.join("\n")) ? by.stdout.find((l) => messageShown(m, l)) : undefined;
	return [
		...(misplaced.length ? [`printed on stderr, and it belongs on stdout: ${misplaced.slice(0, 3).map((x) => `"${x}"`).join(", ")}`] : []),
		...(said ? [`printed on stdout, and the request sends it to stderr: "${said}"`] : []),
	];
}

/** What departs from the exact lines a harness-computed check expects: a line printed with something more (`524288.0`
 *  for `524288`), a line printed more often than once each (a header before every row), lines out of order, and a row
 *  the run should not print (a skipped row as `0 B`). Lines are compared trimmed; stderr lines that start with no input
 *  row are not judged. */
export function linesOutcome(lines: readonly string[], rows: readonly string[], output: string): string[] {
	const out = output.split("\n").map((l) => l.trim()).filter(Boolean);
	const problems: string[] = [];
	const want = new Map<string, number>();
	for (const l of lines) want.set(l, (want.get(l) ?? 0) + 1);
	const near: string[] = [];
	// A short line such as "3" occurs in others: that does not make it printed.
	const inside: string[] = [];
	for (const [l, n] of want) {
		const got = out.filter((x) => x === l).length;
		if (got > n) problems.push(`"${l}" printed ${got} times, expected ${n === 1 ? "once" : `${n} times`}`);
		if (got === 0) {
			const close = out.find((x) => x.startsWith(l) || (l.length > 8 && x.includes(l)));
			if (close) near.push(`"${close}" where the line is "${l}"`);
			else if (output.includes(l)) inside.push(`"${l}"`);
		}
	}
	if (near.length) problems.push(`printed ${near.slice(0, 3).join("; ")}`);
	if (inside.length) problems.push(`printed no line that is only ${inside.slice(0, 3).join(" or ")}`);
	const extra = out.filter((x) => !want.has(x) && rows.some((r) => x.startsWith(r)) && !near.some((n) => n.startsWith(`"${x}"`)));
	if (extra.length) problems.push(`printed ${extra.length === 1 ? "a line" : `${extra.length} lines`} it should not: ${extra.slice(0, 3).map((x) => `"${x}"`).join(", ")}`);
	// Order: the expected lines that did print, in the order they printed.
	const seen = out.filter((x) => want.has(x));
	const firsts = [...new Set(seen)];
	const expectedOrder = [...new Set(lines)].filter((l) => firsts.includes(l));
	if (!problems.length && firsts.join("\n") !== expectedOrder.join("\n")) problems.push(`lines out of order: printed ${firsts.slice(0, 4).map((x) => `"${x}"`).join(", ")}; expected ${expectedOrder.slice(0, 4).map((x) => `"${x}"`).join(", ")}`);
	else if (problems.length && rows.length) {
		// Also when a row printed wrong: its place is known by how it starts (nemotron adv-focus-r31 T13-T24: the rows came out
		// sorted, one of them had a wrong size, and only the size was named).
		const row = (l: string) => rows.filter((r) => l.startsWith(r)).sort((a, b) => b.length - a.length)[0];
		const order = (ls: readonly string[]) => [...new Set(ls.map(row).filter((r): r is string => !!r))];
		const printed = order(out);
		const wanted = order(lines);
		const both = printed.filter((r) => wanted.includes(r));
		const right = wanted.filter((r) => both.includes(r));
		if (both.length > 1 && both.join("\n") !== right.join("\n")) problems.push(`lines out of order: printed ${both.slice(0, 4).map((x) => `"${x}"`).join(", ")}; expected ${right.slice(0, 4).map((x) => `"${x}"`).join(", ")}`);
	}
	return problems;
}

/** The quoted texts a reason says the output lacks, without what the same reason goes on to say was printed. */
export function lackedIn(reason: string): string {
	return /(?:^|; )output lacks (.*?)(?=; (?:printed |lines out of order|it (?:read|prints|exited|failed) |"(?:[^"\\]|\\.)*" printed \d)|$)/.exec(reason)?.[1] ?? "";
}

const wordsOf = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[\s_]+/).filter((w) => w && !/^(?:test|tests|should)$/.test(w));

/** The test in `source` a check means: the one with that name, else the one whose name says the same and more, word for
 *  word (`sortBySize` is `sortBySizeAcrossCsvs`). A plan names its tests before they are written (nemotron adv-focus-r36:
 *  four green tests were not counted for their longer names, and four turns went by on that). */
export function testNamed(file: string, source: string, name: string): string | undefined {
	const bare = name.replace(/^.*[#.]/, "").replace(/\(\)$/, "");
	const tests = languageOf(file)?.tests?.names(source);
	if (!tests) return hasTest(file, source, name) ? bare : undefined;
	if (tests.includes(bare)) return bare;
	const wanted = wordsOf(bare);
	const same = (a: string, b: string) => a === b || (a.length >= 4 && b.startsWith(a) && b.length - a.length <= 3) || (b.length >= 4 && a.startsWith(b) && a.length - b.length <= 3);
	const fits = tests.filter((t) => { const has = wordsOf(t); let at = 0; return wanted.length > 0 && wanted.every((w) => { while (at < has.length && !same(w, has[at]!)) at++; return at++ < has.length; }); });
	return fits.sort((a, b) => a.length - b.length)[0];
}

/** Whether `name` is a test in `source`: one its language finds, else the name anywhere in the file. */
export function hasTest(file: string, source: string, name: string): boolean {
	// "*": the file has at least one test (the harness-added tests task names no test the model has not written).
	const tests = languageOf(file)?.tests?.names(source);
	if (name === "*") return tests ? tests.length > 0 : /\b(?:test|it|describe|def test_\w+)\b/.test(source);
	const bare = name.replace(/^.*[#.]/, "").replace(/\(\)$/, "");
	if (tests) return tests.includes(bare);
	return new RegExp(`\\b${bare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(source);
}

export function judgeCheck(task: Pick<Task, "id">, index: number, check: CompletionCheck, ctx: CheckContext): CheckVerdict {
	if (check.kind === "build") {
		const c = checksStatus([check.command], ctx.runs, ctx.lastEditSeq);
		if (c.status === "met") return { status: "met", reason: `\`${check.command}\` passed after the latest edit` };
		return { status: c.status, reason: c.status === "unmet" ? `\`${check.command}\` failed after the latest edit` : `\`${check.command}\` has not passed since the latest edit` };
	}
	if (check.kind === "run") {
		const r = ctx.runResult(task.id, index);
		if (!r || r.seq < ctx.lastEditSeq) return { status: "open", reason: `\`${check.command}\` not run by the harness since the latest edit` };
		return r.ok ? { status: "met", reason: `\`${check.command}\` showed what it should` } : { status: "unmet", reason: `\`${check.command}\`: ${r.detail.split("\n")[0]!.slice(0, 240)}` };
	}
	const source = ctx.readFile(check.file);
	if (source === undefined) return { status: "open", reason: `${check.file} does not exist yet` };
	const any = check.name === "*";
	const found = any ? undefined : testNamed(check.file, source, check.name);
	if (any ? !hasTest(check.file, source, check.name) : !found) {
		const has = any ? [] : (languageOf(check.file)?.tests?.names(source) ?? []);
		return { status: "open", reason: any ? `${check.file} has no tests yet` : `${check.file} has no test named ${check.name.replace(/^.*[#.]/, "")}${has.length ? ` (its tests: ${has.slice(0, 8).join(", ")}${has.length > 8 ? ", …" : ""})` : ""}` };
	}
	const stem = check.file.replace(/^.*\//, "").replace(/\.\w+$/, "");
	const bare = any ? stem : found!;
	const covering = ctx.runs.filter((r) => r.seq > ctx.lastEditSeq && runsTests(r.command) && (() => {
		const f = testFilter(r.command);
		// `FooTest#sorts` ran one test of the file, not the others in it.
		return !f || f.split(",").some((p) => p.includes(bare) || (p.includes(stem) && (any || !new RegExp(`${stem}[#.]\\w`).test(p))));
	})());
	const latest = covering.at(-1);
	const label = any ? `the tests in ${check.file}` : found!;
	if (!latest) return { status: "open", reason: `${label} not run since the latest edit` };
	const named = latest.output.split("\n").find((l) => l.includes(bare) && /FAIL|ERROR|✕|×|AssertionFailed|expected/i.test(l));
	if (named && provesFail(latest)) return { status: "unmet", reason: `${label} failed: ${named.trim().slice(0, 240)}` };
	if (provesPass(latest)) return { status: "met", reason: `${label} passed in \`${latest.command}\`` };
	// The suite failed but not on this test: it ran and passed when the run got as far as executing tests.
	// For "*" the run must show the file's tests ran (its class named in the output).
	if (provesFail(latest) && /Tests run: \d+/.test(latest.output) && (!any || latest.output.includes(stem))) return { status: "met", reason: `${label} passed (other tests failed)` };
	return { status: provesFail(latest) ? "unmet" : "open", reason: provesFail(latest) ? `\`${latest.command}\` failed before ${label} could pass` : `\`${latest.command}\` did not show whether ${label} passed` };
}

export interface RequirementVerdict extends CheckVerdict {
	/** Per check, for the stop note: what it asks and where it stands. */
	checks: Array<{ taskId: string; check: CompletionCheck; verdict: CheckVerdict }>;
}

/** Numeric conditional exits are separate observations. An unspecified
 * nonzero status, a setup failure or an old result cannot prove a branch. */
export function conditionalExits(text: string): number[] {
	const codes = new Set<number>();
	for (const clause of text.matchAll(/\bexit(?:s| code| status)?\s+(\d{1,3})\s+(?:if|when)\b[^.\n]*?(?:,|;|\band\b|\bor\b)\s*(?:otherwise\s+|(?:exit\s+)?)?(\d{1,3})\s+(?:if|when|otherwise)\b/gi)) {
		for (const n of clause.slice(1)) if (Number(n) <= 255) codes.add(Number(n));
	}
	return codes.size > 1 ? [...codes] : [];
}

/** A requirement's status from the checks of the live tasks that cover it, plus the check commands its own
 *  text names. A behavior requirement needs at least one run or test check. `done` is met when every other
 *  requirement is. */
export function judgeRequirement(
	req: { id: string; checks: readonly string[]; text?: string },
	tasks: readonly Pick<Task, "id" | "covers" | "checks" | "status" | "origin">[],
	ctx: CheckContext,
	others?: ReadonlyMap<string, CheckStatus>,
): RequirementVerdict {
	const checks: RequirementVerdict["checks"] = [];
	// Tests that were there before show nothing about tests the request asks to add (csv-focus-r1: r6 "Add JUnit tests
	// covering the CSV path" was met by the old ExcelReaderTest, and the run ended with no new test).
	if (req.text && ctx.testsWritten === false && asksForTests(req.text)) return { status: "open", reason: "no test was added or changed in this run yet", checks };
	for (const cmd of req.checks) {
		const check: CompletionCheck = { kind: "build", command: cmd };
		checks.push({ taskId: "", check, verdict: judgeCheck({ id: "" }, -1, check, ctx) });
	}
	const covering = tasks.filter((t) => t.status !== "stale" && t.origin !== "divergence" && t.covers?.includes(req.id));
	// A task's checks prove every requirement it covers, except that a build requirement is about the build:
	// only build checks judge it (a task covering r1 and r7 must not fail r7 on r1's run check).
	const behavior = isBehaviorRequirement(req);
	const own = hasOwnCheck(covering, req.id);
	const missingExits = new Set(conditionalExits(req.text ?? ""));
	for (const t of covering) (t.checks ?? []).forEach((check, i) => {
		if (!behavior && req.id !== "done" && check.kind !== "build") return;
		// A check made for another requirement judges that one only.
		if (check.kind === "run" && check.for && check.for !== req.id && req.id !== "done") return;
		if (check.kind === "run" && !check.for && own && req.id !== "done") return;
		if (check.kind === "build" && checks.some((c) => c.check.kind === "build" && c.check.command === check.command)) return;
		// A run check that never uses this requirement's flags or quoted output does not show it.
		if (behavior && req.text && !exercisesRequirement(check, req.text)) return;
		const verdict = judgeCheck(t, i, check, ctx);
		if (missingExits.size && check.kind === "run" && verdict.status === "met") {
			const observed = ctx.runResult(t.id, i)?.exitCode;
			if (observed !== undefined && observed === (check.exitCode ?? (check.exit !== "nonzero" ? 0 : undefined))) missingExits.delete(observed);
		}
		checks.push({ taskId: t.id, check, verdict });
	});
	if (req.id === "done") {
		const waiting = [...(others ?? new Map()).entries()].filter(([id, s]) => id !== "done" && s !== "met").map(([id]) => id);
		const own = checks.filter((c) => c.verdict.status !== "met");
		if (waiting.length) return { status: "open", reason: `waits on ${waiting.join(", ")}`, checks };
		if (own.length) return { status: own.some((c) => c.verdict.status === "unmet") ? "unmet" : "open", reason: own.map((c) => c.verdict.reason).join("; "), checks };
		return { status: "met", reason: "every requirement is met", checks };
	}
	if (behavior && req.text && !checks.some((c) => c.check.kind !== "build") && covering.some((t) => (t.checks ?? []).some((c) => c.kind === "run" && !exercisesRequirement(c, req.text!)))) {
		const f = requirementFeatures(req.text);
		return { status: "open", reason: `no check uses ${[...f.flags, ...f.literals.map((l) => `"${l}"`)].join(" or ")}: add a run check whose command passes it (or whose output must show it)`, checks };
	}
	const independent = ctx.independent?.(req.id) ?? [];
	for (const result of independent) if (result.status === "met" && result.exitCode !== undefined) missingExits.delete(result.exitCode);
	const failed = independent.find(v => v.status === "unmet");
	if (failed) return { ...failed, checks };
	const unavailable = independent.find(v => v.status === "open");
	if (unavailable) return { ...unavailable, checks };
	if (!checks.length) return { status: "open", reason: covering.length ? `the task covering it (${covering.map((t) => t.id).join(", ")}) has no check` : "no task covers it with a check", checks };
	if (isBehaviorRequirement(req) && !checks.some((c) => c.check.kind !== "build")) {
		return { status: "open", reason: "only a build check covers it, and a passing build does not show this behavior: add a run or test check", checks };
	}
	const unmet = checks.filter((c) => c.verdict.status === "unmet");
	if (unmet.length) return { status: "unmet", reason: unmet.map((c) => c.verdict.reason).join("; "), checks };
	const open = checks.filter((c) => c.verdict.status === "open");
	if (open.length) return { status: "open", reason: open.map((c) => c.verdict.reason).join("; "), checks };
	// No project input may reach a branch at all. A test the run wrote that makes such an input, starts the program and
	// asserts the code shows it, once it has passed on the current code.
	const byTest: string[] = [];
	if (missingExits.size && ctx.exitTests) {
		const waiting: string[] = [];
		const tests = ctx.exitTests(req.id);
		for (const code of [...missingExits]) {
			const judged = tests.filter((t) => t.code === code).map((t) => {
				const check: CompletionCheck = { kind: "test", file: t.file, name: t.name };
				return { check, name: t.name, verdict: judgeCheck({ id: "" }, -1, check, ctx) };
			});
			const best = judged.find((j) => j.verdict.status === "met") ?? judged[0];
			if (!best) continue;
			missingExits.delete(code);
			// A red test leaves the branch unproven; whether the test or the program is wrong is not known here.
			const status = best.verdict.status === "met" ? "met" : "open";
			checks.push({ taskId: "", check: best.check, verdict: { ...best.verdict, status } });
			if (status === "met") byTest.push(`exit ${code} by ${best.name}, a test written in this run`);
			else waiting.push(`exit ${code} is checked by a test that has not passed yet: ${best.verdict.reason}`);
		}
		if (!missingExits.size && waiting.length) return { status: "open", reason: waiting.join("; "), checks };
	}
	if (missingExits.size) return { status: "open", reason: `Missing evidence for conditional exit ${[...missingExits].join(", ")}. ${ctx.exitTests ? "A run on a project input shows it, or a test written in this run that starts the program and asserts that exit code." : "Identify an existing project input and check its exact exit status."}`, checks };
	// Adding tests is itself verifiable work, but those same tests cannot
	// independently establish the behavior of the implementation under test.
	if (behavior && ctx.trustedTest && !independent.length && !asksForTests(req.text ?? "")) {
		const trusted = checks.some(({ check }) => check.kind === "test"
			? ctx.trustedTest!(req.id, check.file, check.name)
			: check.kind === "run" && check.sources?.includes("derived") && !check.any);
		if (!trusted) return { status: "open", reason: "Missing independent evidence. A matching proposed or quoted value alone cannot verify this behavior.", checks };
	}
	if (byTest.length) return { status: "met", reason: `the checks passed after the latest edit, ${byTest.join(", ")}`, checks };
	return { status: "met", reason: checks.length === 1 ? checks[0]!.verdict.reason : `all ${checks.length} checks passed after the latest edit`, checks };
}

/** A workspace file's text for a `test` check; undefined when missing, unreadable or outside the workspace. */
export function readWorkspaceFile(root: string, rel: string): string | undefined {
	const abs = path.resolve(root, rel);
	if (abs !== root && !abs.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return undefined;
	try {
		return fs.readFileSync(abs, "utf8");
	} catch {
		return undefined;
	}
}

/** Whether a check was made for this requirement. Then a check shared by several no longer judges it: a wrong sort in
 *  the shared one said nothing about its duplicate count. `done` is still judged by the request's own example. */
export function hasOwnCheck(tasks: ReadonlyArray<{ checks?: readonly CompletionCheck[] }>, id: string): boolean {
	return tasks.some((t) => (t.checks ?? []).some((c) => c.kind === "run" && c.for === id));
}

/** The one requirement a run check shows, among the behavior requirements its task covers: the one whose flags its
 *  command passes, else whose quoted literals it expects. A check with neither stays with every requirement it covers.
 *  A tagged check judges that requirement only, so a failing --sort check no longer fails r1, r2 and r3 too
 *  (nemotron adv-v10-plan-r25). */
export function checkRequirement(check: CompletionCheck, covered: ReadonlyArray<{ id: string; text: string; checks: readonly string[] }>): string | undefined {
	if (check.kind !== "run") return undefined;
	const behaviors = covered.filter((r) => r.id !== "done" && isBehaviorRequirement(r));
	if (behaviors.length < 2) return undefined;
	const cmd = check.command.toLowerCase();
	const expected = check.expect.join("\n").toLowerCase();
	const scored = behaviors.map((r, i) => {
		const { flags, literals } = requirementFeatures(r.text);
		const f = flags.filter((x) => new RegExp(`(?<![\\w-])${x.replace(/-/g, "\\-")}(?![\\w-])`).test(cmd)).length;
		const l = literals.filter((x) => expected.includes(x.toLowerCase())).length;
		return { id: r.id, score: f * 10 + l, i };
	});
	scored.sort((a, b) => b.score - a.score || a.i - b.i);
	return scored[0]!.score > 0 ? scored[0]!.id : undefined;
}
