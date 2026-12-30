/**
 * Post-run validation: checks a recorded run against the things the harness is supposed to have done —
 * the rule set it ran under, tool use, context, memory and shell commands. Pure over the session log
 * and the cell folder, so it can run on any recorded run, including old ones, as often as needed.
 *
 *   node scripts/post-run.mjs --dir=<cell folder>          one run
 *   node scripts/post-run.mjs --backfill=<results root>    every recorded run under it
 *
 * Each check is `harness` (an invariant: a failure fails the run, exit 1) or `audit` (a signal to review:
 * reported, never failing). Results are written to `postrun.json` in the cell folder.
 */
import * as path from "node:path";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { SessionEvent } from "../src/harness/core/contracts/events";
import { analyze } from "../src/harness/report/runAnalysis";
import { commandRunsOf, type CommandRunRow } from "../src/harness/report/commandRuns";
import { functionalChecksFor } from "./functional";
import { diagnosisChecks, FIXED_IN_BUILD, runBuildTime } from "./postRunDiagnosis";
import { verificationExitCanBeMasked } from "../src/harness/tools/verification";
import { INPUT_GROWTH_CEILING } from "../src/harness/report/gates";

export type CheckKind = "harness" | "audit" | "functional";
export interface CheckResult {
	id: string;
	category: "rules" | "tools" | "context" | "memory" | "commands" | "functional" | "notes" | "steps" | "stop";
	kind: CheckKind;
	pass: boolean;
	/** False when the log predates the event the check reads: the check says nothing about this run. */
	applicable: boolean;
	detail: string;
}

export interface PostRunInput {
	events: readonly SessionEvent[];
	/** Version of the rule set in the repo (`rules/default.json`), to compare with what the run recorded. */
	repoRuleVersion?: number;
	/** Input-growth ceiling for a run to count as bounded (the scenario gate uses the same number). */
	growthCeiling?: number;
	/** The test case the run was for, and the workspace it left behind (for the functional checks). */
	scenarioId?: string;
	workspace?: string;
}

const WRITE_TOOLS = new Set(["write_file", "edit_file"]);
const VERIFY_BLOCK_RULE = "implementation.verify-before-reconstruction";

function finishedByCall(events: readonly SessionEvent[]): Map<string, { ok: boolean; output: string; name: string }> {
	const map = new Map<string, { ok: boolean; output: string; name: string }>();
	for (const e of events) {
		if (e.type !== "tool.finished") continue;
		const f = e as unknown as { callId: string; ok: boolean; output?: string; name: string };
		map.set(f.callId, { ok: f.ok, output: f.output ?? "", name: f.name });
	}
	return map;
}

/** Every check, as data. Adding a check is adding an entry here. */
export function runChecks(input: PostRunInput): CheckResult[] {
	const { events } = input;
	const results: CheckResult[] = [];
	const add = (r: Omit<CheckResult, "applicable"> & { applicable?: boolean }) => results.push({ applicable: true, ...r });
	const hasControl = events.some((e) => e.type === "harness.control");
	const hasShellPlan = events.some((e) => e.type === "shell.plan");
	const finished = finishedByCall(events);
	const control = events.find((e) => e.type === "harness.control") as unknown as { control?: { ruleSet?: { id?: string; version?: number; hash?: string } } } | undefined;
	const ruleSet = control?.control?.ruleSet;
	const analysis = analyze({ outcome: { status: runStatus(events) }, events: [...events], wallMs: 0 });
	const rows: CommandRunRow[] = commandRunsOf(events, input.workspace);

	// ---- rules: the run must say which rule set it ran under, and that set must be the repo's ----
	add({
		id: "rules.recorded", category: "rules", kind: "harness", applicable: hasControl, pass: Boolean(ruleSet?.id && ruleSet.hash),
		detail: ruleSet ? `${ruleSet.id} v${ruleSet.version} ${ruleSet.hash}` : "no harness.control event with a rule set",
	});
	if (hasControl && input.repoRuleVersion !== undefined && ruleSet?.version !== undefined) {
		add({
			id: "rules.version-current", category: "rules", kind: "audit", pass: ruleSet.version === input.repoRuleVersion,
			detail: `run used v${ruleSet.version}; repo is v${input.repoRuleVersion}`,
		});
	}

	// ---- tools: every call answered, refusals in proportion, no refusal the run had earned ----
	const requested = events.filter((e) => e.type === "tool.requested").map((e) => (e as unknown as { callId: string }).callId);
	const unpaired = requested.filter((id) => !finished.has(id));
	add({ id: "tools.paired", category: "tools", kind: "harness", pass: unpaired.length === 0, detail: `${requested.length} calls, ${unpaired.length} without a result` });
	const refused = [...finished.values()].filter((f) => f.output.startsWith("Refused by ")).length;
	add({
		id: "tools.refusal-share", category: "tools", kind: "audit", pass: requested.length === 0 || refused / requested.length <= 0.25,
		detail: `${refused} refused of ${requested.length} calls`,
	});
	// The bug signature from r-solar v22: a verify-before-reconstruction refusal after a passing verification
	// with no write in between. The rule may only refuse a rerun after a failure, so this is a harness error.
	let lastVerifyOk: boolean | undefined;
	let violations = 0;
	for (const e of events) {
		if (e.type === "shell.plan") {
			const plan = e as unknown as { callId: string; command: string };
			const row = rows.find((r) => r.callId === plan.callId);
			if (row?.currentRoles.some((r) => r.role === "verify")) {
				const result = finished.get(plan.callId);
				// A masked exit (`mvn test | head; echo done`) says nothing about the build: the harness does not count it
				// as green, so neither may this check (adv-solar-v10 seq 460: a masked "pass" printed failing tests).
				if (result && !result.output.startsWith("Refused by ") && !verificationExitCanBeMasked(plan.command)) lastVerifyOk = result.ok;
			}
		}
		if (e.type !== "tool.finished") continue;
		const f = e as unknown as { callId: string; name: string; ok: boolean; output?: string };
		if (WRITE_TOOLS.has(f.name) && f.ok) lastVerifyOk = undefined;
		if ((f.output ?? "").startsWith(`Refused by ${VERIFY_BLOCK_RULE}`) && lastVerifyOk === true) violations++;
	}
	add({
		id: "tools.no-refusal-after-green", category: "tools", kind: "harness", pass: violations === 0,
		detail: violations === 0 ? "no rerun refused after a green verification" : `${violations} rerun(s) refused after a passing verification with no write between`,
	});

	// ---- context: the run stayed inside its input budget and every model call had a manifest ----
	const growth = analysis.inputGrowthRatio;
	const ceiling = input.growthCeiling ?? INPUT_GROWTH_CEILING;
	add({ id: "context.growth-bounded", category: "context", kind: "audit", pass: growth < ceiling, detail: `input grew ${growth.toFixed(2)}x (ceiling ${ceiling}x)` });
	const manifests = events.filter((e) => e.type === "context.manifest") as unknown as { manifest?: { overBudget?: boolean } }[];
	const overBudget = manifests.filter((m) => m.manifest?.overBudget === true).length;
	add({ id: "context.within-budget", category: "context", kind: "harness", pass: overBudget === 0, detail: `${overBudget} of ${manifests.length} model calls over budget` });
	const modelCalls = events.filter((e) => e.type === "model.request").length;
	add({ id: "context.manifest-per-call", category: "context", kind: "harness", pass: manifests.length >= modelCalls, detail: `${manifests.length} manifests for ${modelCalls} model calls` });

	// ---- memory: a completed run leaves a closeout the next run can inherit; recaps stay few ----
	const completed = runStatus(events) === "completed";
	const closeouts = events.filter((e) => e.type === "context.closeout").length;
	add({
		id: "memory.closeout", category: "memory", kind: "harness", pass: !completed || closeouts > 0,
		detail: completed ? `${closeouts} closeout(s) for a completed run` : `run ${runStatus(events)}: closeout not required`,
	});
	const recaps = events.filter((e) => e.type === "context.recap").length;
	add({ id: "memory.recaps", category: "memory", kind: "audit", pass: recaps <= 2, detail: `${recaps} recap(s)` });

	// ---- commands: every shell call planned, roles still match the classifier, flags reviewed ----
	const shellCalls = [...finished.values()].filter((f) => f.name === "run_command").length;
	const planned = events.filter((e) => e.type === "shell.plan").length;
	add({ id: "commands.planned", category: "commands", kind: "harness", applicable: hasShellPlan, pass: planned >= shellCalls, detail: `${planned} planned of ${shellCalls} shell calls` });
	const drifted = rows.filter((r) => r.roleDrift).length;
	add({ id: "commands.role-drift", category: "commands", kind: "audit", applicable: hasShellPlan, pass: drifted === 0, detail: `${drifted} call(s) whose roles changed since the run` });
	const flagged = rows.filter((r) => r.flags.length > 0);
	add({ id: "commands.goal-flags", category: "commands", kind: "audit", applicable: hasShellPlan, pass: flagged.length === 0, detail: flagged.length === 0 ? "every verify goal is in the capability table" : [...new Set(flagged.flatMap((r) => r.flags))].join(", ") });

	// ---- tests: the run's last test command must have passed; a run that ends on a red suite is not done ----
	// adv-nemotron-v3 paused on budget with `mvn -q test` red at T37 and the post-run checks all passing.
	const TEST_COMMAND = /(?:^|[\s;&|(])(?:mvn|mvnw|\.\/mvnw|gradle|\.\/gradlew)\b[^|;&]*?\btest\b(?![-\w])/;
	const requestedCommand = new Map<string, string>();
	for (const e of events) {
		if (e.type === "tool.requested" && e.name === "run_command") requestedCommand.set(e.callId, String((e.input as { command?: unknown } | undefined)?.command ?? ""));
	}
	let lastTest: { command: string; ok: boolean } | undefined;
	for (const e of events) {
		// The harness runs the tests too, before it closes the last task: its run is the later one then.
		const own = e.type === "verifier.result" ? /^(?:the harness ran `([^`]+)`|(?:passed|failed): ([^\n]+))/.exec(e.detail ?? "") : undefined;
		if (own && e.type === "verifier.result" && TEST_COMMAND.test(own[1] ?? own[2]!)) lastTest = { command: own[1] ?? own[2]!, ok: e.ok };
		if (e.type !== "tool.finished" || !requestedCommand.has(e.callId)) continue;
		const command = requestedCommand.get(e.callId)!;
		if (TEST_COMMAND.test(command)) lastTest = { command, ok: e.ok };
	}
	add({
		id: "tests.last-run-green", category: "functional", kind: "audit", applicable: lastTest !== undefined, pass: lastTest?.ok ?? true,
		detail: lastTest ? `${lastTest.ok ? "green" : "RED"}: ${lastTest.command.slice(-80)}` : "no test command ran",
	});

	// ---- notes, steps, stop: every note a true fact, every evidence refusal earned, every limit stop a question ----
	for (const c of diagnosisChecks(events, input.workspace)) add(c);

	// ---- functional: what the finished project does, for this test case (reported, never failing the run) ----
	if (input.workspace && existsSync(input.workspace)) {
		const checks = functionalChecksFor(input.scenarioId, input.workspace);
		if (!checks) {
			add({ id: "functional.registered", category: "functional", kind: "audit", applicable: false, pass: true, detail: `no functional checks for ${input.scenarioId ?? "this run"} yet` });
		} else {
			for (const c of checks) add({ id: `functional.${c.name}`, category: "functional", kind: "functional", pass: c.pass, detail: c.pass ? "ok" : (c.detail ?? "failed") });
			// A run that says it finished while the program does not do what was asked (PLAN-026 phase 1: measured now;
			// becomes a harness invariant once requirement-keyed completion lands).
			const completed = [...events].reverse().find((e) => e.type === "run.status")?.status === "completed";
			const failing = checks.filter((c) => !c.pass);
			add({
				id: "stop.completed-not-done", category: "stop", kind: "audit", applicable: completed, pass: failing.length === 0,
				detail: failing.length ? `run completed with ${failing.length} of ${checks.length} functional check(s) failing: ${failing.map((c) => c.name).join("; ")}` : "completed and every functional check passes",
			});
		}
	} else {
		add({ id: "functional.workspace", category: "functional", kind: "audit", applicable: false, pass: true, detail: "workspace is gone: functional checks need the finished project" });
	}

	// A harness check fails a run only when the run was built with its fix; an older run is measured, not failed,
	// so a backfill reports how often a defect happened instead of a wall of regressions.
	const built = runBuildTime(events);
	for (const r of results) {
		const fixedIn = FIXED_IN_BUILD[r.id];
		if (r.kind === "harness" && fixedIn !== undefined && built < fixedIn && !r.detail.includes("predates")) {
			r.kind = "audit";
			r.detail = `${r.detail} (run predates the fix: measured, not failed)`;
		}
	}
	return results;
}

function runStatus(events: readonly SessionEvent[]): string {
	const last = [...events].reverse().find((e) => e.type === "run.status") as unknown as { status?: string } | undefined;
	return last?.status ?? "unknown";
}

function readEvents(file: string): SessionEvent[] {
	return readFileSync(file, "utf8").split("\n").filter((l) => l.trim().length > 0).map((l) => JSON.parse(l) as SessionEvent);
}

function repoRuleVersion(root = process.cwd()): number | undefined {
	const file = path.join(root, "rules/default.json");
	return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).version as number) : undefined;
}

/** Runs every check on one cell folder, writes postrun.json, and returns the results. */
export function postRunCell(dir: string, opts: { scenarioId?: string; workspace?: string } = {}): CheckResult[] | undefined {
	const sessionPath = path.join(dir, "session.jsonl");
	if (!existsSync(sessionPath)) return undefined;
	const job = existsSync(path.join(dir, "job.json")) ? JSON.parse(readFileSync(path.join(dir, "job.json"), "utf8")) : {};
	const results = runChecks({ events: readEvents(sessionPath), repoRuleVersion: repoRuleVersion(), scenarioId: opts.scenarioId ?? job.scenarioId, workspace: opts.workspace ?? job.root });
	writeFileSync(path.join(dir, "postrun.json"), JSON.stringify(results, null, 2) + "\n");
	// The trace is what a review reads first: the verdicts go at its top, replacing any earlier post-run section.
	const tracePath = path.join(dir, "trace.md");
	if (existsSync(tracePath)) {
		const trace = readFileSync(tracePath, "utf8").replace(/^## Post-run checks[\s\S]*?(?=^## |(?![\s\S]))/m, "");
		const section = renderPostRunSection(results);
		const at = trace.search(/^## /m);
		writeFileSync(tracePath, at >= 0 ? `${trace.slice(0, at)}${section}\n${trace.slice(at)}` : `${trace}\n${section}`);
	}
	return results;
}

/** The post-run verdicts as a trace section: failures and warnings first, then a one-line count of the rest. */
export function renderPostRunSection(results: readonly CheckResult[]): string {
	const failing = results.filter((r) => r.applicable && !r.pass);
	const passed = results.filter((r) => r.applicable && r.pass).length;
	const na = results.filter((r) => !r.applicable).length;
	const lines = ["## Post-run checks", ""];
	if (!failing.length) lines.push(`All ${passed} applicable checks pass (${na} not applicable).`);
	else {
		lines.push("| verdict | check | detail |", "|---|---|---|");
		for (const r of failing.sort((a, b) => (a.kind === "harness" ? 0 : 1) - (b.kind === "harness" ? 0 : 1))) {
			lines.push(`| ${r.kind === "harness" ? "**FAIL**" : r.kind === "functional" ? "fail (functional)" : "warn"} | ${r.id} | ${r.detail.replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
		}
		lines.push("", `${passed} other check(s) pass; ${na} not applicable. Full results: postrun.json.`);
	}
	return `${lines.join("\n")}\n`;
}

function* cellDirs(root: string): Generator<string> {
	for (const name of readdirSync(root)) {
		const full = path.join(root, name);
		if (!statSync(full).isDirectory()) continue;
		if (existsSync(path.join(full, "session.jsonl"))) yield full;
		else yield* cellDirs(full);
	}
}

/** One line per failing check, for a runner's console right after the run: harness failures first. */
export function postRunConsole(label: string, results: readonly CheckResult[] | undefined): string[] {
	if (!results) return [`[post-run] ${label}: no session.jsonl — nothing checked`];
	const failing = results.filter((r) => r.applicable && !r.pass).sort((a, b) => (a.kind === "harness" ? 0 : 1) - (b.kind === "harness" ? 0 : 1));
	const harness = failing.filter((r) => r.kind === "harness").length;
	return [
		`[post-run] ${harness ? "FAIL" : "ok"} ${label}: ${harness} harness failure(s), ${failing.length - harness} warning(s)`,
		...failing.map((r) => `    ${r.kind === "harness" ? "FAIL" : "warn"} ${r.id}: ${r.detail}`),
	];
}

function main(): void {
	const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
	const dir = arg("dir");
	const backfill = arg("backfill");
	const targets = dir ? [dir] : backfill ? [...cellDirs(path.resolve(backfill))] : [];
	if (targets.length === 0) {
		console.error("usage: node scripts/post-run.mjs --dir=<cell folder> | --backfill=<results root>");
		process.exit(2);
	}
	let failedRuns = 0;
	const tally = new Map<string, { pass: number; fail: number; na: number }>();
	for (const target of targets) {
		const results = postRunCell(path.resolve(target));
		if (!results) continue;
		const harnessFails = results.filter((r) => r.applicable && r.kind === "harness" && !r.pass);
		if (harnessFails.length > 0) failedRuns++;
		for (const r of results) {
			const t = tally.get(r.id) ?? { pass: 0, fail: 0, na: 0 };
			if (!r.applicable) t.na++;
			else if (r.pass) t.pass++;
			else t.fail++;
			tally.set(r.id, t);
		}
		const mark = harnessFails.length > 0 ? "FAIL" : "ok";
		console.log(`[post-run] ${mark} ${target}`);
		for (const r of results.filter((x) => x.applicable && !x.pass)) console.log(`    ${r.kind === "harness" ? "FAIL" : "warn"} ${r.id}: ${r.detail}`);
	}
	console.log("\n[post-run] by check (pass / fail / not applicable)");
	for (const [id, t] of [...tally].sort()) console.log(`  ${id.padEnd(34)} ${t.pass} / ${t.fail} / ${t.na}`);
	console.log(`\n[post-run] ${targets.length} run(s), ${failedRuns} with a harness failure`);
	process.exitCode = failedRuns > 0 ? 1 : 0;
}

if (process.argv[1]?.endsWith("postRun.ts") || process.argv[1]?.endsWith("postRun.mjs")) main();
