#!/usr/bin/env node
/**
 * Runs the projects of eval/projects from simple to complex. A stack goes on to its next tier when every project of the
 * tier before is solved: the run completed, and all of the project's own checks pass.
 *
 *   npm run eval:tiers                               the table for the model, and what comes next; runs nothing
 *   npm run eval:tiers -- --run                      runs what comes next in every stack, once each (live, costs tokens)
 *   npm run eval:tiers -- --run --tier=simple --stack=maven,python   only these
 *   npm run eval:tiers -- --run --only=java-slug     this project, solved or not
 *   --model=<id> (nvidia/nemotron-3.5-lightning)  --autonomy=<tier> (l0-supervised)  --round=<name>
 *
 *   --reply-files=<1-5>   asks for that many files a reply instead of the model's measured number (npm run eval:stress)
 *   --untested            runs a model the stress test has not measured
 *
 *   --test-results=text|reports|both   where test results are read from; both: each project once each way, one after the other
 *
 * A round (default r1) is one climb: its results are in results/ide-matrix/tiers-<round>-<project>-<n>. After a change to the
 * harness begin a new round, so what was solved before is measured again.
 */
import "./workspace.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const PROJECTS = "eval/projects";
const RESULTS = "results/ide-matrix";
const json = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return undefined; } };

/** One finished run: solved, or what is missing. */
export function verdict(done, gates) {
	const own = (gates ?? []).filter((g) => g.name.startsWith("project: "));
	const missed = own.filter((g) => !g.pass).map((g) => g.name.slice(9));
	return { solved: done?.status === "completed" && own.length > 0 && !missed.length, status: done?.status ?? "no result", passed: own.length - missed.length, total: own.length, missed };
}

/** What each stack does next: the unsolved projects of its lowest tier that is not solved yet. */
export function nextUp(projects, runs, { tiers, stacks }) {
	return stacks.flatMap((stack) => {
		for (const tier of tiers) {
			const open = projects.filter((p) => p.stack === stack && p.tier === tier && !runs[p.id]?.some((r) => r.solved));
			if (open.length) return open;
		}
		return [];
	});
}

export function loadProjects() {
	return readdirSync(PROJECTS).sort().flatMap((id) => { const p = json(path.join(PROJECTS, id, "project.json")); return p ? [{ id, ...p }] : []; });
}

function runsOf(projects, round, model, autonomy) {
	const cell = path.join(model.replace(/[^\w.-]+/g, "_"), autonomy);
	const dirs = existsSync(RESULTS) ? readdirSync(RESULTS) : [];
	return Object.fromEntries(projects.map((p) => [p.id, dirs.filter((d) => d.replace(/-\d+$/, "") === `tiers-${round}-${p.id}`).map((d) => {
		const dir = path.join(RESULTS, d, cell);
		const spent = json(path.join(RESULTS, d, "matrix.json"))?.cells?.[0];
		return { n: Number(/\d+$/.exec(d)[0]), dir, tokens: spent?.tokensIn, results: json(path.join(dir, "job.json"))?.testResults ?? "text", ...verdict(json(path.join(dir, "eval-done.json")), json(path.join(dir, "gates.json"))) };
	}).sort((a, b) => a.n - b.n)]));
}

function table(projects, runs, { tiers, stacks }) {
	const said = (p) => {
		// Run both ways, each way is its own entry.
		const ways = [...new Set(runs[p.id].map((r) => r.results ?? "text"))];
		if (!ways.length) return `${p.id}: not run`;
		return ways.map((way) => {
			const mine = runs[p.id].filter((r) => (r.results ?? "text") === way);
			const last = mine.at(-1);
			return `${p.id}${ways.length > 1 || way !== "text" ? ` (${way})` : ""}: ${mine.some((r) => r.solved) ? "solved" : last.status} ${last.passed}/${last.total}${last.tokens ? `, ${Math.round(last.tokens / 1000)}k` : ""}`;
		}).join("; ");
	};
	return [`| | ${tiers.join(" | ")} |`, `|---|${tiers.map(() => "---").join("|")}|`, ...stacks.map((s) => `| ${s} | ${tiers.map((t) => projects.filter((p) => p.stack === s && p.tier === t).map(said).join("; ")).join(" | ")} |`)].join("\n");
}

function main() {
	const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d;
	const list = (n) => arg(n)?.split(",").filter(Boolean);
	const model = arg("model", "nvidia/nemotron-3.5-lightning");
	const autonomy = arg("autonomy", "l0-supervised");
	const round = arg("round", "r1");
	const chosen = arg("test-results", "text");
	if (!["text", "reports", "both"].includes(chosen)) { console.error(`[tiers] --test-results is text, reports or both, not ${chosen}`); process.exit(2); }
	const ways = chosen === "both" ? ["text", "reports"] : [chosen];
	const config = json(path.join(PROJECTS, "tiers.json"));
	const order = { tiers: Object.keys(config.tiers), stacks: config.stacks };
	const projects = loadProjects();
	const look = () => runsOf(projects, round, model, autonomy);
	const [only, tiers, stacks] = [list("only"), list("tier"), list("stack")];
	const todo = only ? projects.filter((p) => only.includes(p.id)) : nextUp(projects, look(), order).filter((p) => (!tiers || tiers.includes(p.tier)) && (!stacks || stacks.includes(p.stack)));
	if (process.argv.includes("--run")) {
		for (const [p, way] of todo.flatMap((p) => ways.map((w) => [p, w]))) {
			const { maxTurns, tokenCeiling } = config.tiers[p.tier];
			const n = (look()[p.id].at(-1)?.n ?? 0) + 1;
			console.log(`[tiers] ${p.id} (${p.stack}, ${p.tier}), run ${n}, test results from ${way}: up to ${maxTurns} turns and ${tokenCeiling / 1000}k tokens`);
			const r = spawnSync("node", ["scripts/eval-ide-matrix.mjs", `--scenario=${p.id}`, `--matrix=tiers-${round}-${p.id}-${n}`, `--cells=${model}:${autonomy}`, `--token-ceiling=${tokenCeiling}`, `--max-turns=${maxTurns}`, `--test-results=${way}`, ...(arg("reply-files") ? [`--reply-files=${arg("reply-files")}`] : []), ...(process.argv.includes("--untested") ? ["--untested"] : [])], { stdio: "inherit" });
			// Services down, a build that fails, a rule set that differs: the next project would stop at the same thing.
			if (r.status !== 0) { console.error(`[tiers] stopped: the driver ended with ${r.status}`); process.exitCode = r.status ?? 1; break; }
			const last = look()[p.id].at(-1);
			console.log(`[tiers] ${p.id}: ${last?.solved ? "solved" : `not solved (${last?.status})`}${last?.missed.length ? `, missing: ${last.missed.join("; ")}` : ""}`);
		}
	}
	const runs = look();
	console.log(`\n${model}, ${autonomy}, round ${round}\n\n${table(projects, runs, order)}\n\nNext: ${nextUp(projects, runs, order).map((p) => p.id).join(", ") || "nothing, all are solved"}`);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
