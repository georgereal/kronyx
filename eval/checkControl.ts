/**
 * Positive control for the harness's own checks: every run check the harness gave a plan (`task.created` checks in a
 * session log: a recorded run, or a step-replay of its plan turn through today's kernel) must pass every correct
 * program. A check that fails a correct program is a harness bug: it sends the model after a fault that is not there
 * (nemotron adv-v10-plan-r31: "line 3" failed `repos_dupes.csv:3:not-a-size`, "input.txt" failed
 * `Unknown file extension: .txt`, and the no-argument check called the summary a row it should not print; about 15 of
 * 34 turns went to them).
 *
 * One correct program is not enough: the reference happens to word its messages the way those checks wanted. So the
 * control is the reference plus correct variants of it, each worded the way a correct program in a recorded run was.
 * Each variant first has to pass the eval's functional checks (else the variant itself is wrong).
 *
 *   npm run eval:check-control -- --log=<session.jsonl> [--impl=<ThreadEstimator.java>]
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { workspaceCopy } from "./engine";
import { advancedCsvChecks, advancedCsvFixtures, csvFixtures, loadProjectRepo } from "./scenarios";
import { runCheckOutcome } from "../src/harness/tools/completionChecks";
import type { CompletionCheck } from "../src/harness/core/contracts";

const REF = path.join("eval", "reference", "threadestimator-csv-advanced");
const PKG = "com/threadestimator";

/** Correct variants of the reference: the request's behaviour, in another program's wording. */
export const VARIANTS: Array<{ name: string; edits: Array<[string, string]> }> = [
	{ name: "reference", edits: [] },
	{
		name: "bad row as file:line:value (r31)",
		edits: [['err.println("Skipping " + Path.of(p).getFileName() + " line " + (i + 1) + ": bad filesize " + c[s]);', 'err.println(Path.of(p).getFileName() + ":" + (i + 1) + ":" + c[s]);']],
	},
	{
		name: "unknown extension named by its extension (r31)",
		edits: [['err.println("Unsupported input: " + p);', 'err.println("Error: Unknown file extension: " + (p.lastIndexOf(\'.\') >= 0 ? p.substring(p.lastIndexOf(\'.\')) : p));']],
	},
	{
		name: "unknown extension named without its dot (r32)",
		edits: [['err.println("Unsupported input: " + p);', 'err.println("Error: unknown file extension: " + (p.lastIndexOf(\'.\') >= 0 ? p.substring(p.lastIndexOf(\'.\') + 1) : p));']],
	},
	{
		name: "no arguments through the normal path, with the summary (r31)",
		edits: [["        if (paths.isEmpty()) {\n            try { new ExcelReader(Config.DEFAULT_INPUT).read(); return 0; }\n            catch (IOException e) { err.println(\"Error: \" + e.getMessage()); return 1; }\n        }", "        if (paths.isEmpty()) paths.add(Config.DEFAULT_INPUT);"]],
	},
];

export function variantSource(ref: string, edits: ReadonlyArray<[string, string]>): string {
	let text = ref;
	for (const [from, to] of edits) {
		if (!text.includes(from)) throw new Error(`variant edit not found in the reference: ${from.slice(0, 80)}`);
		text = text.replace(from, to);
	}
	return text;
}

function harnessChecks(log: string): Array<{ task: string; check: Extract<CompletionCheck, { kind: "run" }> }> {
	const tasks = new Map<string, { id: string; checks?: CompletionCheck[] }>();
	for (const line of fs.readFileSync(log, "utf8").split("\n")) {
		if (!line.trim()) continue;
		const e = JSON.parse(line) as { type: string; task?: { id: string; checks?: CompletionCheck[] } };
		if (e.type === "task.created" && e.task) tasks.set(e.task.id, e.task);
	}
	return [...tasks.values()].flatMap((t) => (t.checks ?? []).filter((c): c is Extract<CompletionCheck, { kind: "run" }> => c.kind === "run").map((check) => ({ task: t.id, check })));
}

function run(command: string, cwd: string): { ok: boolean; output: string; exitCode?: number; stderr: string } {
	const r = spawnSync("/bin/bash", ["-c", command.replace(/\s+2>&1\s*$/, "")], { cwd, encoding: "utf8", timeout: 120_000 });
	return { ok: r.status === 0, ...(typeof r.status === "number" ? { exitCode: r.status } : {}), output: `${r.stdout ?? ""}${r.stderr ?? ""}`, stderr: r.stderr ?? "" };
}

function main(): void {
	const log = process.argv.find((a) => a.startsWith("--log="))?.slice(6);
	if (!log) {
		console.error("usage: eval:check-control -- --log=<session.jsonl> [--impl=<ThreadEstimator.java>]");
		process.exit(2);
	}
	const repo = loadProjectRepo();
	if (!repo) {
		console.error("KRONYX_EVAL_PROJECT_REPO is not set in .env.eval");
		process.exit(2);
	}
	const checks = harnessChecks(log);
	const impl = process.argv.find((a) => a.startsWith("--impl="))?.slice(7);
	const ref = fs.readFileSync(path.join(REF, "ThreadEstimator.java"), "utf8");
	const programs = impl ? [{ name: impl, source: fs.readFileSync(impl, "utf8") }] : VARIANTS.map((v) => ({ name: v.name, source: variantSource(ref, v.edits) }));
	let harnessBugs = 0;
	for (const p of programs) {
		const root = workspaceCopy(repo);
		try {
			csvFixtures(root);
			advancedCsvFixtures(root);
			fs.writeFileSync(path.join(root, "src/main/java", PKG, "ThreadEstimator.java"), p.source);
			fs.copyFileSync(path.join(REF, "ThreadEstimatorCliTest.java"), path.join(root, "src/test/java", PKG, "ThreadEstimatorCliTest.java"));
			const evalFails = advancedCsvChecks(root).filter((c) => !c.pass);
			console.log(`\n== ${p.name}: ${evalFails.length ? `NOT a correct program (${evalFails.map((c) => c.name).join("; ")})` : "passes the eval's functional checks"}`);
			if (evalFails.length) continue;
			for (const { task, check } of checks) {
				const r = run(check.command, root);
				const o = runCheckOutcome(check, r.ok, r.output, r.exitCode, r.stderr);
				if (!o.ok) harnessBugs++;
				console.log(`${o.ok ? "PASS" : "FAIL"} ${task}${check.for ? ` (${check.for})` : ""} ${check.command.replace(/^.*?\bjava\b.*?\s(com\.\S+)/, "$1")}${o.ok ? "" : `\n     ${o.reason.slice(0, 300)}`}`);
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	}
	console.log(harnessBugs ? `\n${harnessBugs} harness check result(s) failed a correct program: each is a harness bug.` : `\nEvery harness check passes every correct program (${checks.length} checks × ${programs.length}).`);
	process.exit(harnessBugs ? 1 : 0);
}

if (process.argv[1] && /checkControl\.(m?js|ts)$/.test(process.argv[1])) main();
