#!/usr/bin/env node
/**
 * eval-ide-matrix — sequential real-editor matrix driver (PLAN-025 Phase 4).
 *
 *   node scripts/eval-ide-matrix.mjs [--scenario=code-multiply] [--round=1]
 *                                    [--matrix=<id>] [--cells=model:tier,...]
 *                                    [--cell-timeout-ms=<n>]
 *
 * Contract:
 *  - one editor job at a time, never parallel;
 *  - one extension build for the whole matrix (bundle hash recorded; cells
 *    run --no-build); a dirty rebuild mid-matrix would invalidate comparability;
 *  - every cell records model × tier × scenario × build id, and the resolved
 *    harness.control parsed out of the exported session.jsonl — a mismatch
 *    between requested and resolved tier is a harness failure, not a model gap;
 *  - resume-safe: cells with a finished eval-done.json are not repeated;
 *  - matrix.json (machine-readable) + matrix.md are rewritten after every cell;
 *  - no secrets: nothing here reads or writes the API key.
 */
import "./workspace.mjs";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";

// google/gemini-3.5-flash-lite is excluded: Google returns 403 "account flagged" upstream of the gateway (measured 2026-12-15) — re-add when it answers again.
// openai/gpt-5-nano is excluded: measured a coin flip below the reliability floor
// for agentic coding (same tier+scenario: 31/31 at 109k input tokens vs budget-
// ceiling burn at 1025k without finishing, 2026-12-15/16). Kept as the documented
// floor probe — no tier of harness scaffolding compensates for sub-floor models.
const CHEAP = ["upstage/solar-mini-4-5", "thinkingmachines/inkling-2-mini", "qwen/qwen3-coder-next", "moonshotai/kimi-k2.7-code"];
const FRONTIER = ["anthropic/claude-sonnet-5.5", "openai/gpt-6.2-sol-pro"];
const OPEN_WEIGHTS = ["nvidia/nemotron-3-super-120b-a12b"];

function round1Cells() {
	const cells = [];
	for (const model of CHEAP) for (const tier of ["l0-supervised", "l1-scaffolded", "l2-guided"]) cells.push({ model, tier });
	for (const model of FRONTIER) for (const tier of ["l2-guided", "l3-autonomous"]) cells.push({ model, tier });
	for (const model of OPEN_WEIGHTS) for (const tier of ["l1-scaffolded", "l2-guided"]) cells.push({ model, tier });
	return cells;
}

/** Round 4: the hard scenario (threadestimator-excel-streaming) at measured tiers,
 *  one cell per model — cheap/coding slate plus the frontier pair as reference.
 *  Trivial-scenario differences compressed to nothing in round 3 (everyone 3/3);
 *  this is where tier assignments actually separate. */
function round4Cells() {
	return [...CHEAP, ...FRONTIER].map((model) => ({ model, tier: undefined }));
}

/** Round 5: the guidance-ladder uplift measurement. ONLY the spiral case —
 *  re-running the clean completions (sonnet/gpt-6.2/kimi) re-measures cells we
 *  already have round-4 control data for at hours of compute. qwen's 6.85M-token
 *  death spiral is the ladder's raison d'être: does harness-side research interrupt
 *  the guessing loop? */
function round5Cells() {
	// kimi is the ladder's honest test case (2026-12-16 analysis): qwen's spiral
	// proved to be a repair-precision floor, not a knowledge gap — the answer was
	// in its error output 10x and 36 whole-file rewrites couldn't use it. kimi
	// failed exactly one round-4 gate (string formula result is exercised) — a
	// genuine FACTS problem (string-formula cached values are the obscure POI
	// corner), the narrow band where research injection can actually pay.
	return [{ model: "moonshotai/kimi-k2.7-code", tier: undefined }];
}

/** Round 3: repetition at measured tiers — 3 runs per model on the cheap/coding
 *  slate. Single runs proved to be coin flips for borderline models (nano swung
 *  109k-perfect to 1025k-incomplete at identical settings), so distributions,
 *  not point measurements. Resolution stays natural (measured-profile). */
function round3Cells() {
	const cells = [];
	for (const model of CHEAP) for (let rep = 1; rep <= 3; rep++) cells.push({ model, tier: undefined, rep });
	return cells;
}

/** Round 2: one cell per model, NO --autonomy override — resolution must fall to
 *  the measured behavior profile (autonomySource "measured-profile"). Validates
 *  both the profile markings and the natural-resolution path end to end. A cell
 *  resolving to anything else is a harness failure: the measured tier did not drive. */
function round2Cells() {
	return [...CHEAP, ...FRONTIER, ...OPEN_WEIGHTS].map((model) => ({ model, tier: undefined }));
}

function parseArgs(argv) {
	const args = { scenario: "code-multiply", round: "1", cellTimeoutMs: 45 * 60_000 };
	for (const a of argv) {
		const m = /^--([\w-]+)(?:=(.*))?$/.exec(a);
		if (!m) continue;
		const [, k, val = "true"] = m;
		if (k === "scenario") args.scenario = val;
		else if (k === "round") args.round = val;
		else if (k === "matrix") args.matrix = val;
		else if (k === "behavior") args.behavior = val;
		else if (k === "cells") args.cells = val.split(",").filter(Boolean).map((c) => {
			const [tier, ...rest] = c.split("@");
			// cells format: model@tier (model ids contain slashes, never @)
			const model = rest.length ? rest.join("@") : undefined;
			return model ? { model, tier } : { model: c.split(":")[0], tier: c.split(":")[1] };
		}).filter((c) => c.model && c.tier);
		else if (k === "cell-timeout-ms") args.cellTimeoutMs = Number(val);
		else if (k === "token-ceiling") args.tokenCeiling = Number(val);
		else if (k === "max-turns") args.maxTurns = Number(val);
		else if (k === "context-scope") args.contextScope = val;
		else if (k === "reply-files") args.replyFiles = val;
		else if (k === "untested") args.untested = true;
		else if (k === "arm") args.arm = val;
		else if (k === "test-results") args.testResults = val;
	}
	return args;
}

const args = parseArgs(process.argv.slice(2));
const cells = args.cells ?? (args.round === "5" ? round5Cells() : args.round === "4" ? round4Cells() : args.round === "3" ? round3Cells() : args.round === "2" ? round2Cells() : round1Cells());
// How much a reply is asked for depends on the model, so a new one is measured before its first run.
const { unmeasured } = await import("./modelLevels.mjs");
const fresh = args.untested ? [] : unmeasured(cells.map((c) => c.model));
if (fresh.length) {
	console.error(`[matrix] not measured yet: ${fresh.join(", ")}. Run first, once for each:\n${fresh.map((m) => `  npm run eval:stress -- --model=${m} --save`).join("\n")}\nor pass --untested to run with one file a reply.`);
	process.exit(5);
}
const matrixId = args.matrix ?? `${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}-${args.scenario}`;
const matrixDir = path.join("results", "ide-matrix", matrixId);
mkdirSync(matrixDir, { recursive: true });

// Web app and backend must answer before the matrix builds or launches any cell.
import { preflight } from "./evalPreflight.mjs";
if (!(await preflight())) process.exit(3);

// The rule set the runs will load must be the one the file says (docs/rule-sets.md): a drifted or unpublished set
// would make these runs' rules differ from rules/default.json. --skip-rule-check is for a deliberate A/B on a drafted set.
if (!process.argv.includes("--skip-rule-check")) {
	const rs = spawnSync("node", ["scripts/check-rule-set.mjs"], { stdio: "inherit" });
	if (rs.status !== 0) {
		console.error("[matrix] rule set is not current with the backend: fix it (docs/rule-sets.md) or pass --skip-rule-check.");
		process.exit(4);
	}
}

// One verified build for the whole matrix.
console.log("[matrix] building extension once for the whole matrix");
const build = spawnSync("npm", ["run", "build"], { stdio: "inherit" });
if (build.status !== 0) {
	console.error("[matrix] build failed — refusing to measure");
	process.exit(2);
}
const bundle = readFileSync("dist/extension.js");
const buildId = createHash("sha256").update(bundle).digest("hex").slice(0, 16);
let gitSha = "unknown";
try { gitSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim().slice(0, 12); } catch {}
console.log(`[matrix] build ${buildId} (git ${gitSha}) — ${cells.length} cells, sequential`);

const statePath = path.join(matrixDir, "matrix.json");
const state = existsSync(statePath)
	? JSON.parse(readFileSync(statePath, "utf8"))
	: { matrixId, scenario: args.scenario, buildId, gitSha, startedAt: Date.now(), cells: [] };
if (state.buildId !== buildId) {
	console.error(`[matrix] WARNING: existing matrix state was built with ${state.buildId}, current bundle is ${buildId} — resuming mixes builds. Use --matrix with a fresh id for a clean measurement.`);
	process.exit(2);
}

const cellKey = (c) => `${c.model}@${c.tier ?? "measured"}${c.rep ? `-r${c.rep}` : ""}`;
const cellDir = (c) => path.join(matrixDir, c.model.replace(/[^\w.-]+/g, "_"), `${c.tier ?? "measured"}${c.rep ? `-r${c.rep}` : ""}`);

function harnessControlOf(dir) {
	const jsonl = path.join(dir, "session.jsonl");
	if (!existsSync(jsonl)) return undefined;
	for (const line of readFileSync(jsonl, "utf8").split("\n")) {
		if (!line.includes('"harness.control"')) continue;
		try {
			const evt = JSON.parse(line);
			if (evt.type === "harness.control") return evt.control;
		} catch { /* partial line */ }
	}
	return undefined;
}

function writeReports() {
	writeFileSync(statePath, JSON.stringify(state, null, 2));
	const rows = state.cells.map((c) => {
		const ctrl = c.resolvedControl;
		return `| ${c.model} | ${c.tier ?? "measured"} | ${c.status}${c.harnessFail ? " (harness)" : ""} | ${ctrl?.autonomy ?? "?"} | ${ctrl?.autonomySource ?? "?"} | ${c.gates ? `${c.gates.pass}/${c.gates.total}` : "?"} | ${c.durationMs ? Math.round(c.durationMs / 60000) + "min" : "?"} | ${c.tokensIn ?? "?"} | ${c.tokensOut ?? "?"} |`;
	});
	const failures = state.cells.flatMap((c) => (c.gates?.failed ?? []).map((f) => `- ${c.model}@${c.tier ?? "measured"}${c.rep ? `-r${c.rep}` : ""}: ${f}`));
	const md = [
		`# IDE eval matrix ${matrixId}`,
		``,
		`scenario: ${state.scenario} · build: ${buildId} · git: ${gitSha}`,
		``,
		`| model | requested tier | status | resolved tier | source | gates | wall | tokens in | tokens out |`,
		`|---|---|---|---|---|---|---|---|---|`,
		...rows,
		``,
		...(failures.length ? [`## Failed gates`, ``, ...failures, ``] : []),
	].join("\n");
	writeFileSync(path.join(matrixDir, "matrix.md"), md);
}

for (const cell of cells) {
	const key = cellKey(cell);
	const dir = cellDir(cell);
	const existing = state.cells.find((c) => cellKey(c) === key);
	if (existing && (existing.status === "completed" || existing.status === "failed" || existing.status === "stalled") && existsSync(path.join(dir, "eval-done.json"))) {
		console.log(`[matrix] skip ${key} — already ${existing.status}`);
		continue;
	}
	mkdirSync(dir, { recursive: true });
	console.log(`[matrix] run ${key} (${cells.indexOf(cell) + 1}/${cells.length})`);
	const startedAt = Date.now();
	// Maven/jdtls cold starts blow past the 90s default LS wait — give Java
	// scenarios a 5min budget and probe the file the task actually reworks.
	const scenarioFlags = args.scenario.startsWith("threadestimator")
		? ["--ls-wait=300000", "--probe=src/main/java/com/threadestimator/ExcelReader.java"]
		: existsSync(path.join("eval/projects", args.scenario, "project.json")) && JSON.parse(readFileSync(path.join("eval/projects", args.scenario, "project.json"), "utf8")).language === "java"
			? ["--ls-wait=300000"]
			: [];
	const run = spawnSync("node", [
		"scripts/eval-ide-job.mjs",
		`--scenario=${args.scenario}`,
		`--model=${cell.model}`,
		...(cell.tier ? [`--autonomy=${cell.tier}`] : []),
		...(args.behavior ? [`--behavior=${args.behavior}`] : []),
		...scenarioFlags,
		"--no-build",
		`--results=${dir}`,
		`--timeout=${args.cellTimeoutMs}`,
		...(args.tokenCeiling ? [`--token-ceiling=${args.tokenCeiling}`] : []),
		...(args.maxTurns ? [`--max-turns=${args.maxTurns}`] : []),
		...(args.contextScope ? [`--context-scope=${args.contextScope}`] : []),
		...(args.replyFiles ? [`--reply-files=${args.replyFiles}`] : []),
		...(args.arm ? [`--arm=${args.arm}`] : []),
		...(args.testResults ? [`--test-results=${args.testResults}`] : []),
	], { stdio: "inherit", env: { ...process.env, KRONYX_EVAL_EXTENSIONS: process.env.KRONYX_EVAL_EXTENSIONS ?? "redhat.java" } });
	const durationMs = Date.now() - startedAt;

	const donePath = path.join(dir, "eval-done.json");
	const done = existsSync(donePath) ? JSON.parse(readFileSync(donePath, "utf8")) : undefined;
	// Fold this cell into the eval store: model profile plus every shell call (command_runs). Idempotent per run.
	if (existsSync(donePath)) {
		const ingest = spawnSync("node", ["scripts/ingest-session.mjs", `--dir=${dir}`], { stdio: "inherit" });
		if (ingest.status !== 0) console.error(`[matrix] ingest failed for ${key} (exit ${ingest.status}) — run: node scripts/ingest-session.mjs --dir=${dir}`);
	}
	// Post-run validation: common checks (rules, tools, context, memory, commands) plus this scenario's functional
	// checks, written to postrun.json. Harness failures are reported loudly; the cell itself is not failed by them.
	// The job writes postrun.json itself; run it here only for a job that did not (an older build, a crash).
	if (existsSync(donePath) && !existsSync(path.join(dir, "postrun.json"))) spawnSync("node", ["scripts/post-run.mjs", `--dir=${dir}`], { stdio: "inherit" });
	const postRunResults = existsSync(path.join(dir, "postrun.json")) ? JSON.parse(readFileSync(path.join(dir, "postrun.json"), "utf8")) : [];
	const postRunFails = postRunResults.filter((r) => r.applicable && !r.pass && r.kind === "harness");
	if (postRunFails.length) console.error(`[matrix] POST-RUN HARNESS FAIL ${key}: ${postRunFails.map((r) => r.id).join(", ")} — see ${path.join(dir, "trace.md")}`);
	const control = harnessControlOf(dir);
	const tierMismatch = cell.tier
		? control && control.autonomy !== cell.tier
		: control && control.autonomySource !== "measured-profile";
	if (tierMismatch) {
		console.error(cell.tier
			? `[matrix] HARNESS FAIL ${key}: requested ${cell.tier} but resolved ${control.autonomy} (source ${control.autonomySource})`
			: `[matrix] HARNESS FAIL ${key}: measured cell resolved ${control.autonomy} from source ${control.autonomySource} — the profile marking did not drive resolution`);
	}
	const reportPath = path.join(dir, "report.json");
	let tokensIn, tokensOut;
	if (existsSync(reportPath)) {
		try {
			const report = JSON.parse(readFileSync(reportPath, "utf8"));
			const scoped = report.runs?.[0];
			tokensIn = scoped?.tokensIn; tokensOut = scoped?.tokensOut;
		} catch { /* partial report */ }
	}
	let gates;
	const gatesPath = path.join(dir, "gates.json");
	if (existsSync(gatesPath)) {
		try {
			const list = JSON.parse(readFileSync(gatesPath, "utf8"));
			if (Array.isArray(list)) {
				gates = {
					pass: list.filter((g) => g.pass).length,
					total: list.length,
					failed: list.filter((g) => !g.pass).map((g) => `${g.kind === "harness" ? "H" : "M"}:${g.name}`),
				};
			}
		} catch { /* partial gates */ }
	}
	const entry = {
		...cell,
		status: done ? String(done.status ?? (run.status === 0 ? "completed" : "failed")) : run.status === 2 ? "driver-error" : "no-done-file",
		exitStatus: run.status,
		harnessFail: run.status !== 0 || !!tierMismatch,
		tierMismatch: !!tierMismatch,
		durationMs,
		...(tokensIn !== undefined ? { tokensIn } : {}),
		...(tokensOut !== undefined ? { tokensOut } : {}),
		...(gates ? { gates } : {}),
		...(control ? { resolvedControl: { autonomy: control.autonomy, autonomySource: control.autonomySource, buildId: control.provenance?.buildId, gitSha: control.provenance?.gitSha } } : {}),
		resultsDir: dir,
	};
	const idx = state.cells.findIndex((c) => cellKey(c) === key);
	if (idx >= 0) state.cells[idx] = entry; else state.cells.push(entry);
	writeReports();
	console.log(`[matrix] ${key}: ${entry.status} exit=${run.status} ${Math.round(durationMs / 60000)}min`);
}

writeReports();
const failed = state.cells.filter((c) => c.harnessFail).length;
console.log(`[matrix] done — ${state.cells.length}/${cells.length} cells, ${failed} harness failures. Report: ${path.join(matrixDir, "matrix.md")}`);
process.exit(0);
