/**
 * Plan validation for requirement-keyed completion (PLAN-026 phase 3, vscode-free). The run completes on the
 * checks the plan names (phase 2), so a plan that leaves a requirement without a check is refused at
 * task_replace, where fixing it costs one call, not at the stop, where it costs a refused finish and the turns
 * spent on work nothing can prove. Measured: none of the 28 recorded csv-advanced plans carried a check for a
 * behavior requirement; nemotron adv-v6-r1's two tasks both closed on `mvn -q test`.
 *
 * Each gap is one sentence the model can act on, naming the requirement in the request's words.
 */
import { notCommand } from "../tools/notCommand";
import { shortCommand } from "../tools/commandText";
import type { CompletionCheck, RequirementRecord, StepSignal } from "../core/contracts";
import { exercisesRequirement, isBehaviorRequirement, requirementFeatures, ANY_TEST, isSuiteCheck } from "../tools/completionChecks";
import { isTestPath, runsTests } from "../tools/requirementCheck";
import { testFilter } from "../tools/testScope";
import { COMPILE_ONLY_GOALS, isVerificationCommand, verificationFamily, verificationSegment } from "../tools/verification";
import { languageOf, programStartedBy, sourceName } from "../../languages";
import { mavenTestFile } from "../../languages/layouts";

const WRITE_TOOLS = /^(write_file|edit_file|file_editor|create_file|replace_lines|insert_lines|append_file|apply_patch|patch_file)$/;

export interface PlanTask {
	id: string;
	title: string;
	dependsOn: readonly string[];
	steps: ReadonlyArray<{ text: string; signal?: StepSignal }>;
	covers?: readonly string[];
	checks?: readonly CompletionCheck[];
}

const words = (text: string, max = 90) => {
	const t = text.replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** Paths a task writes, from its step signals. */
function writePaths(task: PlanTask): string[] {
	return task.steps.map((s) => s.signal).filter((s): s is StepSignal => !!s && WRITE_TOOLS.test(s.tool) && !!s.path).map((s) => s.path!);
}

const basename = (p: string) => p.replace(/\\/g, "/").replace(/^.*\//, "");

/** The gaps that keep a plan from showing the request's requirements. Empty = the plan is accepted. */
/** Edit distance, for naming the class a typo was meant to be. */
function editDistance(a: string, b: string): number {
	let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const cur = [i];
		for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
		prev = cur;
	}
	return prev[b.length]!;
}

/** A run check that starts a class no source file declares can never pass (nemotron adv-pkg-r40 plan: `ThreadEstimater`
 *  for `ThreadEstimator`). Named at plan time, with the class the workspace does declare when one is close. */
export function unknownClassGaps(tasks: readonly PlanTask[], declared: ReadonlySet<string>): string[] {
	if (!declared.size) return [];
	const out: string[] = [];
	for (const t of tasks) for (const c of t.checks ?? []) {
		if (c.kind !== "run") continue;
		const simple = programStartedBy(c.command)?.name;
		if (!simple) continue;
		if (declared.has(simple)) continue;
		const near = [...declared].filter((d) => editDistance(d, simple) <= 2).sort((x, y) => editDistance(x, simple) - editDistance(y, simple))[0];
		out.push(`${t.id} runs \`${simple}\`, which no source file declares${near ? `: the class is \`${near}\`` : ""}. Its check can never pass.`);
	}
	return out;
}

/** A check whose command only builds or tests starts no program, so its output holds the build tool's words and never the
 *  program's. What it expected were examples of input and output (nemotron tiers-r1 java-slug: `mvn test` had to print
 *  "hello-world"; nine turns went on it). The command's own verdict is the check. */
export function checksThatOnlyBuild<T extends PlanTask>(tasks: readonly T[]): { tasks: T[]; repairs: string[] } {
	const repairs: string[] = [];
	const onlyBuilds = (command: string) => { const parts = command.split(/&&|\|\||[;|\n]/).map((s) => s.trim()).filter((s) => s && !/^(?:cd|export|set|tail|head|grep|cat|tee|sed)\b/.test(s)); return parts.length > 0 && parts.every(isVerificationCommand); };
	const out = tasks.map((t) => {
		if (!t.checks?.some((c) => c.kind === "run" && onlyBuilds(c.command))) return t;
		const checks = t.checks.map((c): CompletionCheck => {
			if (c.kind !== "run" || !onlyBuilds(c.command)) return c;
			repairs.push(`${t.id}'s check \`${shortCommand(c.command)}\` starts no program, so the text it expected would never be printed: the harness only looks at whether it passes.`);
			return { kind: "build", command: c.command };
		});
		return { ...t, checks: checks.filter((c, i) => checks.findIndex((x) => JSON.stringify(x) === JSON.stringify(c)) === i) };
	});
	return { tasks: out, repairs: [...new Set(repairs)] };
}

/** Words a build tool or test runner prints, and no program of the project. */
const TOOL_SAYS = /\bBUILD SUCCESS|\bTests? run\b|\btests? pass(?:ed)?\b|\b\d+ pass(?:ed|ing)\b|\bFailures: 0|^(?:success(?:ful(?:ly)?)?|pass(?:ed|es)?|ok|green|compiles?)\.?$/i;

/** What a command that builds or tests is as a check: the named test or all tests. Undefined for one that only builds: the
 *  harness builds after every change, so there is nothing to check. */
export function toolCheck(command: string, testFile: (name: string) => string | undefined): CompletionCheck | undefined {
	const filter = testFilter(command);
	const one = filter && !/[,*!]/.test(filter) ? /^(?:[\w.]*\.)?([\w$]+)(?:#([\w$]+))?$/.exec(filter) : undefined;
	const file = one ? testFile(one[1]!) : undefined;
	if (file) return { kind: "test", file, name: one![2] ? `${one![1]}#${one![2]}` : ANY_TEST };
	return runsTests(command) ? { kind: "test", file: ANY_TEST, name: ANY_TEST } : undefined;
}

/** Arguments of the build tool that a plan gave as arguments of the program. `-q test -Dtest=…` with "BUILD SUCCESS" was run
 *  as `java ThreadEstimator -q test -Dtest=…`, could never pass, and held a finished solution for 16 turns (kimi
 *  excel-qwen-kimi-r1). Taken for that only when the words are the tool's: by what it should print, or by a test filter. */
export function checksForBuildTool<T extends PlanTask>(tasks: readonly T[], o: { launcher: string | undefined; tests: string | undefined; files: readonly string[]; request: string }): { tasks: T[]; repairs: string[] } {
	const repairs: string[] = [];
	const { launcher, tests } = o;
	if (!launcher || !tests) return { tasks: [...tasks], repairs };
	const tool = tests.split(/\s+/)[0]!;
	const out = tasks.map((t) => {
		if (!t.checks?.some((c) => c.kind === "run" && c.command.startsWith(`${launcher} `))) return t;
		const checks = t.checks.flatMap((c): CompletionCheck[] => {
			if (c.kind !== "run" || c.exit === "nonzero" || !c.command.startsWith(`${launcher} `)) return [c];
			const args = c.command.slice(launcher.length).trim();
			// A program given data is the program, whatever its words are called.
			if (!args || o.request.includes(args) || args.split(/\s+/).some((w) => !/^-/.test(w) && /\w\.[a-z]\w{1,4}$/i.test(w) && !languageOf(w))) return [c];
			const own = args.startsWith(`${tool} `) ? args : `${tool} ${args}`;
			const filtered = `${tests} ${args}`;
			const command = isVerificationCommand(own) ? own : testFilter(filtered) !== undefined ? filtered : undefined;
			if (!command || (testFilter(command) === undefined && !(c.expect.length && c.expect.every((e) => TOOL_SAYS.test(e.trim()))))) return [c];
			const check = toolCheck(command, (name) => testFileNamed(name, o.files));
			repairs.push(`${t.id}'s check \`${args}\` is for \`${tool}\` and not for the program: the harness ${check?.kind !== "test" ? "builds after every change anyway" : check.file === ANY_TEST ? "runs the project's tests for it" : `looks at ${check.name === ANY_TEST ? `the tests in ${check.file}` : `the test ${check.name}`}`}.`);
			return check ? [check] : [];
		});
		return { ...t, checks: checks.filter((c, i) => checks.findIndex((x) => JSON.stringify(x) === JSON.stringify(c)) === i) };
	});
	return { tasks: out, repairs };
}

/** Every behavior requirement gets something that can show it. One with neither a run check nor a named test is shown by
 *  the project's tests; without that it stayed open for good, whatever the model did (`npm run eval:walk`: 28 of 32
 *  correct solutions were not let through). */
export function withSuiteChecks<T extends PlanTask>(requirements: readonly RequirementRecord[], tasks: readonly T[], isTests: (text: string) => boolean): { tasks: T[]; given: string[] } {
	let out = [...tasks];
	const given: string[] = [];
	const suites = new Set<string>();
	for (const r of requirements) {
		if (!isBehaviorRequirement(r)) continue;
		const covering = out.filter((t) => (t as { status?: string }).status !== "stale" && t.covers?.includes(r.id));
		const shows = (c: CompletionCheck) => c.kind === "test" || (c.kind === "run" && (!c.for || c.for === r.id) && exercisesRequirement(c, r.text));
		if (!covering.length) continue;
		if (covering.some((t) => t.checks?.some(shows))) {
			// Shown by the check just given to its task: the note names it too.
			if (covering.some((t) => suites.has(t.id)) && !covering.some((t) => t.checks?.some((c) => shows(c) && !isSuiteCheck(c)))) given.push(r.id);
			continue;
		}
		const target = (isTests(r.text) ? undefined : covering.find((t) => !isTests(t.title))) ?? covering.at(-1)!;
		out = out.map((t) => (t === target ? { ...t, checks: [...(t.checks ?? []), { kind: "test", file: ANY_TEST, name: ANY_TEST }] } : t));
		suites.add(target.id);
		given.push(r.id);
	}
	return { tasks: out, given };
}

/** The plan without checks that pass whatever the program does: no expected output, and an exit code thrown away
 *  (`… | grep -i error || true`, nemotron adv-v10-plan-r23). The requirement it stood for then counts as unchecked, so
 *  the harness gives it a real one. */
export function dropUnfailable<T extends PlanTask>(tasks: readonly T[]): { tasks: T[]; repairs: string[] } {
	const repairs: string[] = [];
	const out = tasks.map((t) => {
		const checks = t.checks?.filter((c) => {
			if (c.kind !== "test" && notCommand(c.command)) {
				repairs.push(`${t.id}'s check \`${c.command.length > 120 ? `${c.command.slice(0, 117)}…` : c.command}\` is not a command that can be run, so the harness removed it. The project's tests are where such a call is checked.`);
				return false;
			}
			const never = c.kind === "build" && /(?:\|\||;)\s*(?:true|:|exit 0)\s*$/.test(c.command);
			if (never) repairs.push(`${t.id}'s check \`${c.command.length > 120 ? `…${c.command.slice(-117)}` : c.command}\` passes whatever the program does, so the harness removed it.`);
			return !never;
		});
		return checks && checks.length !== t.checks!.length ? { ...t, checks } : t;
	});
	return { tasks: out, repairs };
}

/** The same checks with a misspelt class replaced by the one the workspace declares, when exactly one is close and no
 *  step of the plan writes a class of that name. The harness knows the right name, so the model is not asked for it. */
export function repairClassNames<T extends PlanTask>(tasks: readonly T[], declared: ReadonlySet<string>): { tasks: T[]; repairs: string[] } {
	const written = new Set(tasks.flatMap(writePaths).map((p) => sourceName(p) ?? basename(p)));
	const stepText = tasks.flatMap((t) => t.steps.map((s) => s.text)).join("\n");
	const fixed = new Map<string, string>();
	const out = tasks.map((t) => {
		if (!t.checks?.some((c) => c.kind !== "test")) return t;
		let changed = false;
		const checks = t.checks.map((c) => {
			if (c.kind === "test") return c;
			const simple = programStartedBy(c.command)?.name;
			if (!simple || declared.has(simple) || written.has(simple) || programStartedBy(c.command)!.language.extensions.some((e) => new RegExp(`\\b${simple}\\${e}\\b`).test(stepText))) return c;
			// Three letters in a long name (`ThreadEstimerr`); never four, which is the word `Test`.
			const near = [...declared].filter((d) => editDistance(d, simple) <= (simple.length >= 12 ? 3 : 2));
			if (near.length !== 1) return c;
			changed = true;
			fixed.set(simple, near[0]!);
			return { ...c, command: c.command.replace(new RegExp(`\\b${simple}\\b`), near[0]!) };
		});
		return changed ? { ...t, checks } : t;
	});
	return { tasks: out, repairs: [...fixed].map(([from, to]) => `The checks ran \`${from}\`, which no source file declares; the class is \`${to}\`, so the harness changed them to run it.`) };
}

export function planGaps(requirements: readonly RequirementRecord[], tasks: readonly PlanTask[], fileExists: (rel: string) => boolean, declared?: ReadonlySet<string>): string[] {
	const gaps: string[] = declared ? unknownClassGaps(tasks, declared) : [];
	const ids = new Set(requirements.map((r) => r.id));
	const range = requirements.filter((r) => r.id !== "done").map((r) => r.id);
	const named = range.length > 1 ? `${range[0]}–${range.at(-1)}` : range.join("");

	for (const t of tasks) for (const c of t.covers ?? []) {
		if (!ids.has(c)) gaps.push(`${t.id} covers ${c}, which is not one of the request's requirements (${named}).`);
	}

	for (const r of requirements) {
		if (!isBehaviorRequirement(r)) continue;
		const covering = tasks.filter((t) => t.covers?.includes(r.id));
		if (!covering.length) {
			gaps.push(`${r.id} "${words(r.text)}" — no task covers it: add its id to covers of the task that delivers it, with a run or test check.`);
			continue;
		}
		if (!covering.some((t) => (t.checks ?? []).some((c) => c.kind !== "build"))) {
			gaps.push(`${r.id} "${words(r.text)}" — ${covering.map((t) => t.id).join(", ")} cover${covering.length === 1 ? "s" : ""} it with no run or test check, and a passing build does not show it: add a run check (a command and the output it must show) or a test check (test file and test name).`);
			continue;
		}
		// Run checks that never use the requirement's own flags or quoted output do not show it (r12: no check passed
		// --sort, --top or --format, yet t1 covered r4 and r5).
		const shows = covering.some((t) => (t.checks ?? []).some((c) => c.kind === "test" || (c.kind === "run" && exercisesRequirement(c, r.text))));
		if (!shows) {
			const f = requirementFeatures(r.text);
			const need = [...f.flags.map((x) => `\`${x}\``), ...f.literals.map((l) => `"${l}"`)].join(", ");
			gaps.push(`${r.id} "${words(r.text)}" — no check of ${covering.map((t) => t.id).join(", ")} uses ${need}: add a run check whose command passes ${f.flags.length ? "those flags" : "it"}${f.literals.length ? " or whose expected output holds that text" : ""}.`);
		}
	}

	// Files the plan itself will write: a test check may name a test file a step creates.
	const planned = new Set(tasks.flatMap(writePaths).map(basename));
	const stepText = tasks.flatMap((t) => t.steps.map((s) => s.text)).join("\n");
	for (const t of tasks) {
		for (const c of t.checks ?? []) {
			if (c.kind === "test" && !isSuiteCheck(c) && !fileExists(c.file) && !planned.has(basename(c.file)) && !stepText.includes(basename(c.file))) {
				gaps.push(`${t.id}'s test check names ${c.file}, which does not exist and no step writes it: name the test file a step creates, or add that step.`);
			}
			if (c.kind === "run" && c.expect.every((e) => c.command.toLowerCase().includes(e.toLowerCase()))) {
				gaps.push(`${t.id}'s run check \`${shortCommand(c.command)}\` expects only text that is already in its own command (${c.expect.map((e) => `"${e}"`).join(", ")}): expect what the program prints — a message, a value, a count.`);
			}
		}
	}

	return gaps;
}

export interface PlanRepair<T extends PlanTask> {
	/** The plan with what the harness could fix: the model's tasks otherwise unchanged. */
	tasks: T[];
	/** Requirements no task covers yet: the caller adds one task for each. */
	uncovered: RequirementRecord[];
	/** One sentence per repair, for the model. */
	repairs: string[];
}

/**
 * Repairs a plan instead of refusing it (the harness helps the model; a refusal makes it resend the whole plan
 * for a one-line gap). What the harness fixes itself: a `covers` id the request does not number is dropped, a
 * test-writing task gains a dependsOn on the tasks that write the code it tests (unless that would cycle), and a
 * requirement no task covers is returned for the caller to add a task for. Gaps that need the model's judgment
 * (a missing check, a run check whose expected output is unknown) are left for planGaps to report.
 */
/** Where the tests of a production file go: the project's own test file for it, else where the project keeps its tests, else
 *  where the language places them (the Maven layout for a language without a module). Undefined without a production file.
 *  Recorded: with `test/paginate.test.js` there, the plan said to write `src/paginate.test.js` (nemotron tiers-r6). */
export function testFileFor(codePath: string | undefined, files: readonly string[] = []): string | undefined {
	if (!codePath) return undefined;
	const language = languageOf(codePath);
	return language?.tests ? language.tests.fileFor(codePath, files.filter((f) => isTestPath(f) && languageOf(f) === language)) : mavenTestFile(codePath);
}

/** The test file a step writes into, when it says so ("add two lines to DurationsTest: `Durations.format(60)`") and names no
 *  production file of its own. Such a step was tied to Durations.java, and the model was told to add the test there. */
export function testFileWritten(text: string, files: readonly string[]): string | undefined {
	const into = /\b(?:in|into|to|extend|update|edit|modify|change)\s+(?:the\s+)?(?:file\s+|class\s+)?[`"']?([\w./-]*\w)/gi;
	const file = [...text.matchAll(into)].map((m) => testFileNamed(m[1]!, files)).find(Boolean);
	const production = text.split(/[\s`"'(),;]+/).some((w) => { const p = w.replace(/[.:]+$/, ""); return !!languageOf(p) && !isTestPath(p); });
	return production ? undefined : file;
}

/** The project's test file a text names, by its path, its file name or its class ("add two lines to DurationsTest"). */
export function testFileNamed(text: string, files: readonly string[]): string | undefined {
	const words = new Set(text.split(/[\s`"'(),;#]+/).flatMap((w) => { const x = w.replace(/[.:]+$/, ""); return [x, x.split("/").pop()!, x.split(".")[0]!]; }));
	return files.find((f) => isTestPath(f) && !!languageOf(f)?.tests && (words.has(f) || words.has(f.split("/").pop()!) || (/^[A-Z]/.test(sourceName(f) ?? "") && words.has(sourceName(f)!))));
}

export function repairPlan<T extends PlanTask>(requirements: readonly RequirementRecord[], tasks: readonly T[], tests?: { isTestsRequirement(text: string): boolean; isTestStep(text: string): boolean }): PlanRepair<T> {
	const ids = new Set(requirements.map((r) => r.id));
	const repairs: string[] = [];
	let out: T[] = tasks.map((t) => {
		const known = (t.covers ?? []).filter((c) => ids.has(c));
		const dropped = (t.covers ?? []).filter((c) => !ids.has(c));
		if (!dropped.length) return t;
		repairs.push(`${t.id} covered ${dropped.join(", ")}, which the request does not number: the harness dropped it.`);
		return { ...t, covers: known } as T;
	});
	// Tests are their own work: a tests requirement stays only on a task that writes tests (a test step or a test
	// check), so it never closes on code alone (nemotron adv-v10-plan-r12: r8 "Add JUnit tests…" sat on t1, whose
	// one step and checks were all about the program). Moved off, it is uncovered and gets a task of its own.
	const writesTests = (t: PlanTask) => !!tests && (t.steps.some((s) => tests.isTestStep(s.text) || (!!s.signal?.path && isTestPath(s.signal.path))) || (t.checks ?? []).some((c) => c.kind === "test"));
	if (tests) {
		for (const r of requirements) {
			if (r.id === "done" || !tests.isTestsRequirement(r.text)) continue;
			const holders = out.filter((t) => t.covers?.includes(r.id) && !writesTests(t));
			if (!holders.length || out.some((t) => t.covers?.includes(r.id) && writesTests(t))) continue;
			out = out.map((t) => (holders.includes(t) ? ({ ...t, covers: (t.covers ?? []).filter((c) => c !== r.id) } as T) : t));
			repairs.push(`${r.id} asks for tests, and ${holders.map((t) => t.id).join(", ")} write${holders.length === 1 ? "s" : ""} none: the harness gave ${r.id} a task of its own.`);
		}
	}
	// A requirement the model's own steps already describe joins that task's covers: the model planned the work and
	// left the id out. A parallel task for it would be a second copy of the same work (nemotron adv-v10-plan-r4: six
	// added tasks repeated t1's dedupe, malformed, sort, format, summary and test steps).
	const coveredBefore = new Set(out.flatMap((t) => t.covers ?? []));
	for (const r of requirements) {
		if (r.id === "done" || coveredBefore.has(r.id)) continue;
		const match = describingTask(r.text, out);
		if (!match) continue;
		if (tests?.isTestsRequirement(r.text) && !tests.isTestStep(match.step) && !writesTests(match.task)) continue;
		out = out.map((t) => (t.id === match.task.id ? ({ ...t, covers: [...(t.covers ?? []), r.id] } as T) : t));
		repairs.push(`${r.id} "${words(r.text, 70)}" is what ${match.task.id}'s step "${words(match.step, 60)}" does: the harness added ${r.id} to ${match.task.id}'s covers.`);
	}
	const covered = new Set(out.flatMap((t) => t.covers ?? []));
	const uncovered = requirements.filter((r) => r.id !== "done" && !covered.has(r.id));

	return { tasks: out, uncovered, repairs };
}

const STOP = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "each", "every", "when", "then", "than", "must", "should", "only", "also", "they", "them", "their", "its", "are", "was", "were", "has", "have", "not", "one", "all", "any", "out", "per", "via", "use", "uses", "using", "file", "files", "line", "lines", "code", "implement", "add", "write", "make", "ensure", "support", "handle", "new", "existing"]);
/** Content words, suffix-stripped and cut to a 5-letter stem, so "skipped" meets "skip" and "sorts" meets "sort". */
const stemOf = (w: string): string => {
	let x = w.replace(/(?:ing|ed|es|s)$/, "");
	if (x.length > 3 && x.at(-1) === x.at(-2)) x = x.slice(0, -1);
	return (x.length >= 3 ? x : w).slice(0, 5);
};
const stems = (text: string): Set<string> =>
	new Set([...text.toLowerCase().matchAll(/[a-z][a-z0-9_]{2,}/g)].map((m) => m[0]).filter((w) => !STOP.has(w)).map(stemOf));

/** The task whose step text best describes a requirement: shared content words covering at least half of the
 *  shorter text's (a step is a line, a requirement a paragraph), at least three of them, or two when the shorter
 *  text has only three. The best step wins; undefined when no step is that close. */
export function describingTask<T extends PlanTask>(requirement: string, tasks: readonly T[]): { task: T; step: string } | undefined {
	const want = stems(requirement);
	if (want.size < 2) return undefined;
	let best: { task: T; step: string; score: number } | undefined;
	for (const t of tasks) {
		for (const text of [t.title, ...t.steps.map((s) => s.text)]) {
			const have = stems(text);
			const shared = [...want].filter((w) => have.has(w)).length;
			const shorter = Math.min(want.size, have.size);
			const score = shorter ? shared / shorter : 0;
			if (shared >= (shorter <= 3 ? 2 : 3) && score >= 0.5 && (!best || score > best.score)) best = { task: t, step: text, score };
		}
	}
	return best && { task: best.task, step: best.step };
}

/** The one of several texts another text is about, told by the words only that one has: words they all use (column names, the
 *  name of the program) say nothing. Undefined when fewer than two of its own words are there, or another has as many. */
export function aboutWhich<T extends { text: string }>(items: readonly T[], about: string): T | undefined {
	const said = stems(about);
	const each = items.map((item) => ({ item, own: stems(item.text) }));
	const ranked = each.map((x) => ({ item: x.item, n: [...x.own].filter((w) => said.has(w) && !each.some((y) => y !== x && y.own.has(w))).length })).sort((a, b) => b.n - a.n);
	return ranked[0] && ranked[0].n >= 2 && ranked[0].n > (ranked[1]?.n ?? 0) ? ranked[0].item : undefined;
}

/** How well one step's text describes a requirement: shared stems over the shorter text's stems. */
export function stepScore(requirement: string, step: string): { shared: number; score: number } {
	const want = stems(requirement);
	const have = stems(step);
	const shared = [...want].filter((w) => have.has(w)).length;
	const shorter = Math.min(want.size, have.size);
	return { shared, score: shorter ? shared / shorter : 0 };
}

/** Whether a test's name says that it is for this requirement: it holds words that only this one has, or a number only this
 *  one names (`returns404ForUnknownRoom` for "the answer is a 404"). */
export function testIsFor<T extends { id: string; text: string }>(name: string, requirement: T, all: readonly T[]): boolean {
	const said = name.replace(/([a-z])([A-Z\d])/g, "$1 $2").replace(/(\d)([A-Za-z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/_/g, " ");
	const numbersOf = (t: string) => new Set(t.match(/\b\d{2,}\b/g) ?? []);
	const others = all.filter((r) => r.id !== requirement.id);
	const own = [...numbersOf(requirement.text)].filter((n) => !others.some((o) => numbersOf(o.text).has(n)));
	return aboutWhich(all, said)?.id === requirement.id || own.some((n) => numbersOf(said).has(n));
}

/** The words of a requirement that tests which went had in their names and none that is left has. A test that shares one word
 *  with it is not about it. */
export function wordsLost(requirement: string, gone: readonly string[], left: readonly string[]): string[] {
	const split = (n: string) => stems(n.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/_/g, " "));
	const want = stems(requirement);
	const has = new Set(left.flatMap((n) => [...split(n)]));
	return [...new Set(gone.flatMap((n) => { const own = [...split(n)].filter((w) => want.has(w)); return own.length < 2 ? [] : own.filter((w) => !has.has(w) && !/^(?:test|resul|valu|retur|check|shoul)/.test(w)); }))].map((w) => (requirement.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? []).find((x) => stemOf(x) === w) ?? w).filter((w) => w.length >= 4);
}

/** Whether a text is about this requirement, going by shared words: no other one shares more. Recorded: a test named
 *  `unsupportedExtensionFailsWithExitCode` asserts 2 and says nothing about "2 if none did" (adv-focus-r15). */
export function aboutRequirement(text: string, requirement: string, others: readonly string[]): boolean {
	const own = stepScore(requirement, text).shared;
	return others.every((o) => stepScore(o, text).shared <= own);
}

export interface PlanSplit<T extends PlanTask> {
	tasks: T[];
	/** One sentence per split, for the plan note. */
	repairs: string[];
}

/**
 * One task per requirement when one task carries several (nemotron adv-v10-plan-r6: r1–r8 in one task, eight steps
 * on one file, no step for the tests). Each step goes to the covered requirement it describes best; every requirement
 * with steps of its own becomes its own task with those steps, after the original task (which keeps the steps and
 * requirements no other task took). A covered requirement that asks for tests while no step of the task writes tests
 * gets a task of its own, after the code tasks. The model's steps, signals and checks are kept, never rewritten.
 */
/** A step that only runs a check ("Verify mvn -q test passes"): neither code nor tests. */
function isVerifyOnly(text: string): boolean {
	return /^\s*(verify|run|check|confirm|ensure)\b/i.test(text) && !/\b(write|add|implement|create|rewrite|modify|edit|update|fix)\b/i.test(text);
}

export function splitPlan<T extends PlanTask & { acceptance?: unknown }>(
	requirements: ReadonlyArray<{ id: string; text: string }>,
	tasks: readonly T[],
	mint: (base: string) => string,
	isTestsRequirement: (text: string) => boolean,
	isTestStep: (text: string) => boolean,
	/** The production file when the task's steps name none (the main class's file). */
	codeFallback?: string,
	/** The project's files: its own test files say where tests go. */
	files: readonly string[] = [],
): PlanSplit<T> {
	const byId = new Map(requirements.map((r) => [r.id, r] as const));
	const repairs: string[] = [];
	let out: T[] = [...tasks];
	for (const task of tasks) {
		const covered = (task.covers ?? []).map((id) => byId.get(id)).filter((r): r is { id: string; text: string } => !!r && r.id !== "done");
		// A task whose steps write both the code and its tests splits too: the tests wait for the code's checks
		// (nemotron adv-v10-plan-r29: t1 covered r1–r8 with a tests step, was never split, and the model started
		// the tests at T26 while r1's check still printed nothing).
		const mixed = task.steps.some((st) => isTestStep(st.text)) && task.steps.some((st) => !isTestStep(st.text) && !isVerifyOnly(st.text));
		if (covered.length < 3 && !(mixed && covered.length >= 2 && covered.some((r) => isTestsRequirement(r.text)))) continue;
		const groups = new Map<string, number[]>();
		task.steps.forEach((st, i) => {
			let best: { id: string; score: number } | undefined;
			for (const r of covered) {
				// A tests requirement takes only steps that write tests: a code step sharing its words ("dedupe,
				// sorting") is the code those tests test.
				if (isTestsRequirement(r.text) && !isTestStep(st.text)) continue;
				const s = stepScore(r.text, st.text);
				if (s.shared >= 2 && s.score >= 0.4 && (!best || s.score > best.score)) best = { id: r.id, score: s.score };
			}
			if (best) groups.set(best.id, [...(groups.get(best.id) ?? []), i]);
		});
		// In a task that also writes code, the tests requirement's steps (scored to it, or test steps no requirement
		// took) go to the tests task, which gets the test file's check and waits for the code.
		const mixedTests = mixed ? covered.find((r) => isTestsRequirement(r.text)) : undefined;
		const fromGroup = mixedTests ? groups.get(mixedTests.id) ?? [] : [];
		if (mixedTests) groups.delete(mixedTests.id);
		const grouped = new Set([...groups.values()].flat());
		const testIdx = mixedTests ? [...new Set([...fromGroup, ...task.steps.map((st, i) => (isTestStep(st.text) && !grouped.has(i) ? i : -1)).filter((i) => i >= 0)])].sort((a, b) => a - b) : [];
		const testsReq = mixedTests && testIdx.length ? mixedTests : covered.find((r) => isTestsRequirement(r.text) && !groups.has(r.id) && !task.steps.some((st) => isTestStep(st.text)));
		// The first requirement's steps stay with the original task (usually the entry point the rest builds on).
		const moving = [...groups.entries()].slice(1);
		if (!moving.length && !testsReq) continue;
		const movedSteps = new Set([...moving.flatMap(([, idx]) => idx), ...(testsReq ? testIdx : [])]);
		const movedReqs = new Set(moving.map(([id]) => id));
		if (testsReq) movedReqs.add(testsReq.id);
		// Test checks belong to the tests task: the task that keeps the code writes no test file, so they could
		// never pass there (nemotron adv-v10-plan-r18: t1 kept ThreadEstimatorTest#dedupe, t1_r8 got no check).
		const testChecks = testsReq ? (task.checks ?? []).filter((c) => c.kind === "test") : [];
		const keep: T = { ...task, steps: task.steps.filter((_, i) => !movedSteps.has(i)), covers: (task.covers ?? []).filter((c) => !movedReqs.has(c)), ...(testChecks.length ? { checks: (task.checks ?? []).filter((c) => c.kind !== "test") } : {}) };
		const added: T[] = moving.map(([rid, idx]) => {
			const r = byId.get(rid)!;
			return { ...task, id: mint(`${task.id}_${rid}`), title: r.text.length > 90 ? `${r.text.slice(0, 87)}…` : r.text, steps: idx.map((i) => task.steps[i]!), covers: [rid], checks: [], dependsOn: [task.id], needs: `the code of ${task.id}`, acceptance: { kind: "none" } } as T;
		});
		if (testsReq) {
			// The test file: one the task's test checks name, else beside the production file any step names
			// (whatever tool its signal names: r13 signalled `replace_function`, r18 `task_replace`), else the main class's.
			const testFile = testChecks.map((c) => (c as { file?: string }).file).find((f): f is string => !!f)
				?? testIdx.map((i) => task.steps[i]!.signal?.path).find((p): p is string => !!p && isTestPath(p))
				?? testFileNamed(testIdx.map((i) => task.steps[i]!.text).join(" "), files)
				?? testFileFor(writePaths(task).find((p) => !isTestPath(p)) ?? task.steps.map((st) => st.signal?.path).find((p): p is string => !!p && /\.[a-z0-9]+$/i.test(p) && !isTestPath(p)) ?? codeFallback, files);
			const ownSteps = testIdx.map((i) => task.steps[i]!).map((st) => (st.signal || !testFile ? st : { ...st, signal: { tool: "write_file", path: testFile } }));
			added.push({ ...task, id: mint(`${task.id}_${testsReq.id}`), title: testsReq.text.length > 90 ? `${testsReq.text.slice(0, 87)}…` : testsReq.text, steps: ownSteps.length ? ownSteps : [testFile ? { text: `Write the tests: ${testsReq.text}`, signal: { tool: "write_file", path: testFile } } : { text: `Write the tests: ${testsReq.text}` }], covers: [testsReq.id], checks: testChecks.length ? testChecks : testFile ? [{ kind: "test", file: testFile, name: "*" }] : [], dependsOn: [], acceptance: { kind: "none" } } as unknown as T);
		}
		// Whatever waited for the original task now waits for its parts too.
		out = out.flatMap((t) => (t.id === task.id ? [keep, ...added] : [t.dependsOn.includes(task.id) ? ({ ...t, dependsOn: [...t.dependsOn, ...added.map((a) => a.id)] } as T) : t]));
		repairs.push(`${task.id} covered ${covered.length} requirements, so the harness split it into one task per requirement: ${added.map((a) => `${a.id} (${a.covers!.join(", ")}${a.steps.length && !a.steps[0]!.text.startsWith("Write the tests:") ? `, ${a.steps.length} step${a.steps.length === 1 ? "" : "s"}` : ""})`).join(", ")}; ${task.id} keeps ${keep.covers!.join(", ") || "its remaining steps"}. Each closes when its own requirement's check passes.${testsReq ? testIdx.length ? ` The tests step moved to ${added.at(-1)!.id}, which starts once the code's checks pass.` : ` No step wrote the tests ${testsReq.id} asks for, so ${added.at(-1)!.id} does.` : ""}`);
	}
	return { tasks: out, repairs };
}

/** Gap lines of the "covered with no run or test check" kind merged into one line per covering task set, so seven
 *  requirements without checks read as one sentence, not seven copies of it. */
export function collapseGaps(gaps: readonly string[]): string[] {
	// Identical lines say one thing once (r8: one test file named by four test checks gave four identical lines).
	return [...new Set(collapseEchoedExpects(collapseUncovered(gaps)))];
}

/** One line per task for run checks whose expected text only repeats their own command (r7: two such lines for t1,
 *  identical but for the command and the quoted text). */
function collapseEchoedExpects(gaps: readonly string[]): string[] {
	const shape = /^(\S+)'s run check (`[^`]*`) expects only text that is already in its own command \(([^)]*)\): (.*)$/;
	const byTask = new Map<string, Array<{ cmd: string; values: string }>>();
	for (const g of gaps) {
		const m = shape.exec(g);
		if (m) byTask.set(m[1]!, [...(byTask.get(m[1]!) ?? []), { cmd: m[2]!, values: m[3]! }]);
	}
	const done = new Set<string>();
	return gaps.flatMap((g) => {
		const m = shape.exec(g);
		if (!m) return [g];
		const group = byTask.get(m[1]!)!;
		if (group.length === 1) return [g];
		if (done.has(m[1]!)) return [];
		done.add(m[1]!);
		return [`${m[1]}'s run checks expect only text that is already in their own commands — ${group.map((x) => `${x.cmd} (${x.values})`).join("; ")}: ${m[4]}`];
	});
}

function collapseUncovered(gaps: readonly string[]): string[] {
	const out: string[] = [];
	const merged = new Map<string, { ids: string[]; at: number }>();
	const shape = /^(\S+) "[^"]*" — (\S+(?:, \S+)*) covers? it with no run or test check, and a passing build does not show it: (.*)$/;
	for (const g of gaps) {
		const m = shape.exec(g);
		if (!m) {
			out.push(g);
			continue;
		}
		const key = `${m[2]}\u0000${m[3]}`;
		const entry = merged.get(key);
		if (entry) entry.ids.push(m[1]!);
		else {
			merged.set(key, { ids: [m[1]!], at: out.length });
			out.push(key);
		}
	}
	return out.map((line) => {
		const entry = merged.get(line);
		if (!entry) return line;
		const [covering, advice] = line.split("\u0000");
		return entry.ids.length === 1
			? gaps.find((g) => g.startsWith(`${entry.ids[0]} "`))!
			: `${entry.ids.join(", ")} — covered by ${covering} with no run or test check, and a passing build does not show them: ${advice!.replace(/^add a run check/, "for each, add a run check")}`;
	});
}

/** A check command that can show nothing about a behavior requirement: every build/test step in it was already
 *  passing before any change (the run's baseline), or only compiles. nemotron adv-v10-plan-r6: t1's acceptance
 *  `mvn -q compile && mvn -q test` was the baseline, green at run start. */
export function provesNothingNew(command: string, baseline: string | undefined): boolean {
	if (!baseline) return false;
	const base = verificationFamily(verificationSegment(baseline));
	const segments = command.split(/\s*(?:&&|;|\n)\s*/).map((s) => s.trim()).filter((s) => s && isVerificationCommand(s));
	if (!segments.length) return false;
	return segments.every((s) => {
		const family = verificationFamily(s);
		return family === base || COMPILE_ONLY_GOALS.has(family.split(" ")[1] ?? "");
	});
}
