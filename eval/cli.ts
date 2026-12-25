/**
 * `npm run eval` — standalone live-evaluation runner. Executes every scenario
 * against a real model in a throwaway fixture, renders a markdown report into
 * eval/results/<timestamp>/report.md (plus per-scenario analysis.json and the
 * raw session.jsonl), diffs key metrics against the previous run, and exits
 * non-zero when any gate fails. Options:
 *   --scenario=<id>   run only one scenario
 *   --root=<repo>     run the task in a temp copy of this repo (never the repo itself)
 *   --direct          bypass the IDE wiring and use the legacy direct runner
 *   --no-diff         skip the previous-run comparison
 *   --profiles        print the accumulated per-model comparison table
 *   --backfill        re-ingest historical eval artifacts into the store (--fresh rebuilds)
 */

import { writeFileSync, readFileSync, existsSync, readdirSync, mkdirSync } from "node:fs";
import * as path from "node:path";
import { analyze, runLive, fixtureWorkspace, workspaceCopy, simulateCrash, evalToolSpecs, RESULTS_DIR, LIVE, MODELS, PROVIDER, type Analysis } from "./engine";
import { runLiveIDE } from "./ide";
import { measureWire, type WireMeasurements } from "../src/harness/report/wireMeasurements";
import { buildTrace, renderTraceMarkdown, renderTraceSummary } from "../src/harness/report/trace";
import { backfillFromArtifacts, ingestEvalRun, profilesTable, schemaTable } from "./profiles";
import { SCENARIOS, sharedGates, type Gate } from "./scenarios";
import { toolFidelityGates } from "../src/harness/report/fidelity";
import { steeringGates } from "../src/harness/report/steering";
import { schemaFingerprints, schemaVariations } from "../src/harness/report/schemaVariation";
import { FileEventLog } from "../src/harness/core/eventLog";
import { classifyRunError } from "../src/agent/errorKind";
import { modelGate, withCompletionContract } from "../src/harness/report/gates";
import { postRunCell, postRunConsole } from "./postRun";
import { assertBackupBuilds, assertPristine, backupLocation, restoreTree } from "./inPlace";
import { envFile, persistEvalRun } from "./persist";

interface ScenarioResult {
	id: string;
	analysis: Analysis;
	gates: Gate[];
	wire?: WireMeasurements;
}

function previousResults(): Map<string, Analysis> {
	const out = new Map<string, Analysis>();
	const root = path.join(process.cwd(), "eval", "results");
	if (!existsSync(root)) return out;
	const runs = readdirSync(root).sort();
	// RESULTS_DIR is this run's folder — compare against the one before it.
	const prior = runs.filter((r) => r !== path.basename(RESULTS_DIR)).at(-1);
	if (!prior) return out;
	for (const sc of readdirSync(path.join(root, prior))) {
		const f = path.join(root, prior, sc, "analysis.json");
		if (existsSync(f)) out.set(sc, JSON.parse(readFileSync(f, "utf8")) as Analysis);
	}
	return out;
}

function delta(cur: number, prev: number | undefined, lower = true): string {
	if (prev === undefined) return "";
	const d = cur - prev;
	if (d === 0) return " (=)";
	const better = lower ? d < 0 : d > 0;
	return ` (${d > 0 ? "+" : ""}${d}${better ? " ✓" : " ✗"} vs prev)`;
}

function renderMarkdown(results: ScenarioResult[], prev: Map<string, Analysis>, modelLabel: string): string {
	const lines: string[] = [];
	lines.push(`# Kronyx live eval — ${new Date().toISOString()}`);
	lines.push("");
	lines.push(`provider=${PROVIDER} model=${modelLabel}`);
	lines.push("");
	const harnessPass = results.every((r) => r.gates.filter((x) => x.kind === "harness").every((x) => x.pass));
	lines.push(`**${harnessPass ? "HARNESS PASS" : "HARNESS FAIL"}** — ${results.map((r) => {
		const hg = r.gates.filter((x) => x.kind === "harness");
		const mg = r.gates.filter((x) => x.kind === "model" && !x.pass);
		return `${r.id}: harness ${hg.filter((x) => x.pass).length}/${hg.length}${mg.length ? `, ${mg.length} model gap(s)` : ", model converged"}`;
	}).join(" · ")}`);
	lines.push("");
	for (const r of results) {
		const a = r.analysis;
		const p = prev.get(r.id);
		lines.push(`## ${r.id} — ${a.status} in ${(a.wallMs / 1000).toFixed(0)}s`);
		lines.push("");
		lines.push("| metric | value | vs previous |");
		lines.push("|---|---|---|");
		lines.push(`| turns | ${a.turns} |${delta(a.turns, p?.turns)}`);
		lines.push(`| total input tokens | ${a.totalInputTokens} |${delta(a.totalInputTokens, p?.totalInputTokens)}`);
		lines.push(`| growth ratio | ${a.inputGrowthRatio}x |${delta(a.inputGrowthRatio, p?.inputGrowthRatio)}`);
		lines.push(`| max turn input | ${a.contextShape.maxTurnInput} |${delta(a.contextShape.maxTurnInput, p?.contextShape?.maxTurnInput)}`);
		lines.push(`| first turn input | ${a.firstTurnInputTokens} |${delta(a.firstTurnInputTokens, p?.firstTurnInputTokens)}`);
		lines.push(`| divergence episodes | ${a.divergence.episodes} |${delta(a.divergence.episodes, p?.divergence?.episodes)}`);
		lines.push(`| reasoning items | ${a.reasoning.present} (${a.reasoning.emptySummary} empty) | |`);
		lines.push("");
		lines.push(`token curve: ${a.inputTokensPerTurn.join(" → ")}`);
		lines.push("");
		lines.push(`board: ${a.tasks.map((t) => `${t.title.slice(0, 50)} [${t.status}] (${t.steps.map((s) => s.status).join(",")})`).join(" · ") || "(none)"}`);
		lines.push("");
		lines.push(`tools: ${Object.entries(a.toolCalls).map(([n, c]) => `${n}×${c}`).join(" ")}`);
		lines.push("");
		lines.push("### gates");
		lines.push("");
		for (const x of r.gates) lines.push(`- ${x.pass ? "✅" : x.kind === "harness" ? "❌" : "◻️"} ${x.kind === "model" ? "*(model)* " : ""}${x.name}${x.detail && !x.pass ? ` — ${x.detail}` : ""}`);
		lines.push("");
		lines.push("### final chat text");
		lines.push("");
		lines.push("```");
		lines.push(a.view.finalAssistantText.slice(0, 1200) || "(empty)");
		lines.push("```");
		lines.push("");
	}
	return lines.join("\n");
}

function renderConsole(results: ScenarioResult[], prev: Map<string, Analysis>): string {
	const lines: string[] = [];
	for (const r of results) {
		const a = r.analysis;
		const p = prev.get(r.id);
		const failedHarness = r.gates.filter((x) => !x.pass && x.kind === "harness");
		const failedModel = r.gates.filter((x) => !x.pass && x.kind === "model");
		const harnessGates = r.gates.filter((x) => x.kind === "harness");
		lines.push(`\n=== ${r.id} — ${a.status} in ${(a.wallMs / 1000).toFixed(0)}s — harness ${harnessGates.length - failedHarness.length}/${harnessGates.length}${failedModel.length ? ` | model outcome: ${failedModel.length} gap(s)` : " | model converged"} ===`);
		lines.push(`turns=${a.turns}${delta(a.turns, p?.turns)} total-in=${a.totalInputTokens}${delta(a.totalInputTokens, p?.totalInputTokens)} growth=${a.inputGrowthRatio}x max-turn=${a.contextShape.maxTurnInput}`);
		lines.push(`curve: ${a.inputTokensPerTurn.join(" → ")}`);
		lines.push(`board: ${a.tasks.map((t) => `${t.title.slice(0, 40)} [${t.status}]`).join(" | ") || "(none)"}`);
		lines.push(`tools: ${Object.entries(a.toolCalls).map(([n, c]) => `${n}×${c}`).join(" ")} | divergence=${a.divergence.episodes} reasoning=${a.reasoning.present}/${a.reasoning.emptySummary}empty`);
		if (r.wire) {
			const w = r.wire;
			const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
			lines.push(`wire: composition sys=${pct(w.composition.systemShare)} tools=${pct(w.composition.toolShare)} assistant=${pct(w.composition.assistantShare)} user=${pct(w.composition.userShare)} | per-turn bytes: ${w.turns.filter((t) => !t.purpose).map((t) => t.bytes.total).join(" → ")}`);
			const p = w.toolOutputPersistence;
			lines.push(`wire: tool-output persistence — ${p.outputsSeen} seen, ${p.verbatimInLaterTurn} verbatim in later turns, ${p.elidedInLaterTurn} elided${p.medianRetainedFraction ? `, median retained ${(p.medianRetainedFraction * 100).toFixed(0)}%` : ""} | reasoning ${w.reasoning.turnsWithReasoning}/${w.reasoning.totalTurns} turns (${w.reasoning.encrypted} enc, ${w.reasoning.emptySummary} empty)`);
			lines.push(`wire: memory — recaps=${w.memory.recaps} compactions=${w.memory.compactions} closeouts=${w.memory.closeouts} failures=${w.memory.compactionFailures} reduction=[${w.memory.reductionLevels.join(",")}] | board task-events=${w.boardUpdates.taskEvents} step-events=${w.boardUpdates.stepEvents}`);
			const sizes = Object.entries(w.toolOutputSizes).map(([n, s]) => `${n}:med${s.medianChars}/max${s.maxChars}`).join(" ");
			if (sizes) lines.push(`wire: tool output chars ${sizes}`);
		}
		if (failedHarness.length) lines.push(`HARNESS FAILURES:\n${failedHarness.map((x) => `  ✗ ${x.name}${x.detail ? ` — ${x.detail}` : ""}`).join("\n")}`);
		if (failedModel.length) lines.push(`model gaps (measured, not harness failures):\n${failedModel.map((x) => `  ○ ${x.name}${x.detail ? ` — ${x.detail}` : ""}`).join("\n")}`);
	}
	return lines.join("\n");
}

async function main() {
	if (process.argv.includes("--profiles")) {
		console.log(profilesTable());
		console.log(schemaTable());
		process.exit(0);
	}
	if (process.argv.includes("--backfill")) {
		console.log(backfillFromArtifacts(process.argv.includes("--fresh")));
		process.exit(0);
	}
	if (!LIVE) {
		console.error("No KRONYX_EVAL_API_KEY in .env.eval — see eval/README.md");
		process.exit(2);
	}
	const only = process.argv.find((x) => x.startsWith("--scenario="))?.split("=")[1];
	// Ad-hoc runs: --task="…" with optional --root=<workspace> and --mode=plan|code.
	// Gates are the shared harness invariants — the point is verifying harness
	// behavior on real workloads, not fixture-specific file checks.
	const modelFlag = process.argv.find((x) => x.startsWith("--model="))?.slice("--model=".length);
// Default: the same wiring the IDE runs (assembleHarnessRun + composeHarnessUserContext).
// --direct keeps the legacy runner for comparison only.
const ideWiring = !process.argv.includes("--direct");
	const customTask = process.argv.find((x) => x.startsWith("--task="))?.slice("--task=".length);
	const customRepo = process.argv.find((x) => x.startsWith("--root="))?.slice("--root=".length);
	// Copied per run inside the model loop, not hoisted: a shared copy contaminates
	// every later model with the earlier ones' writes — the ladder comparison (and any
	// artifact postmortem) is only meaningful when each model starts from the same pristine tree.
	const customRepoPath = customRepo;
	const customMode = (process.argv.find((x) => x.startsWith("--mode="))?.slice("--mode=".length) ?? "plan") as "plan" | "code";
	const customTurns = Number(process.argv.find((x) => x.startsWith("--turns="))?.slice("--turns=".length) ?? "") || undefined;
	const tokenCeiling = Number(process.argv.find((x) => x.startsWith("--token-ceiling="))?.slice("--token-ceiling=".length) ?? "") || undefined;
	const noCompaction = process.argv.includes("--no-compaction");
	if (customTask && !SCENARIOS.length) { /* unreachable — SCENARIOS is static */ }
	const scenarios = customTask
		? [{
				id: "custom", mode: customMode, task: customTask,
				...(customTurns ? { maxTurns: customTurns } : {}),
				gates: (_run: never, a: Analysis) => {
					const gates = sharedGates(a);
					if (customMode === "plan") gates.push({ name: "delivers via save_plan", pass: a.savePlanCalled, kind: "model" });
					return gates;
				},
			}]
		: SCENARIOS.filter((s) => !only || s.id === only);
	if (!scenarios.length) {
		console.error(`unknown scenario ${only} — available: ${SCENARIOS.map((s) => s.id).join(", ")}`);
		process.exit(2);
	}
	mkdirSync(RESULTS_DIR, { recursive: true });
	const slug = (m: string) => m.replace(/[^\w.-]+/g, "_");
	const allHarnessFailures: string[] = [];
	const allPostRunFailures: string[] = [];
	const allModelGaps: string[] = [];
	for (const evalModel of modelFlag ? [modelFlag] : MODELS) {
		if (MODELS.length > 1) console.log(`\n[eval] ═══ model: ${evalModel} ═══`);
		const modelDir = path.join(RESULTS_DIR, slug(evalModel));
		mkdirSync(modelDir, { recursive: true });
		const results: ScenarioResult[] = [];
		for (const sc of scenarios) {
			// In-place scenarios work in the user's repository: it must match its backup
			// before the model runs, and is restored (and re-verified) afterwards, even
			// when the run fails.
			const inPlaceRoot = sc.inPlace && sc.prepare ? sc.prepare() : undefined;
			// A non-inPlace prepare() owns a disposable workspace outright (e.g. a temp
			// copy of a real repo) — no backup/restore, since nothing real is touched.
			const preparedRoot = !sc.inPlace && sc.prepare ? sc.prepare() : undefined;
			const backup = inPlaceRoot ? backupLocation(envFile("KRONYX_EVAL_PROJECT_BACKUP")) : undefined;
			if (inPlaceRoot && backup) {
				assertPristine(inPlaceRoot, backup.manifest);
				assertBackupBuilds(backup.tar);
			}
			try {
			// Sequenced scenarios run their steps in one shared workspace, each
			// later step receiving the earlier ones as the cross-run memory index —
			// the eval-side mirror of the production run-ledger wiring.
			const stepDefs = sc.steps ?? [{ mode: sc.mode, task: sc.task }];
			const sequenced = stepDefs.length > 1;
			const customRoot = customRepoPath ? workspaceCopy(customRepoPath) : undefined;
			const seqRoot = sequenced && !customRepoPath ? fixtureWorkspace(sc.fixture) : undefined;
			const seqSteps: { run: Awaited<ReturnType<typeof runLive>>; a: Analysis }[] = [];
			const history: { task: string; status: string; at: number }[] = [];
			let zeroTurn = false;
			for (let i = 0; i < stepDefs.length; i++) {
				const step = stepDefs[i]!;
				const stepId = sequenced ? `${sc.id}-step${i + 1}` : sc.id;
				console.log(`[eval] running ${stepId} (${step.mode} mode)…`);
				// continuesSession appends to the previous step's ledger — the
				// same-session shape of a user sending the next prompt after
				// stopping the last run mid-work.
				const prior = seqSteps.at(-1)?.run;
				// A simulated crash leaves the prior log on disk without its stop tail;
				// the continuation reopens it so recover() reads what a dead process left.
				const continuation = step.continuesSession && prior
					? step.simulateCrash
						? { log: await FileEventLog.open(prior.logPath), logPath: prior.logPath, eventsFromSeq: await simulateCrash(prior.logPath) }
						: { log: prior.log, logPath: prior.logPath, eventsFromSeq: prior.totalEvents }
					: {};
				const runner = ideWiring ? runLiveIDE : runLive;
				const run = await runner(step.mode, step.task, stepId, {
					model: evalModel, resultsDir: modelDir,
					...(customRoot ? { root: customRoot } : seqRoot ? { root: seqRoot } : inPlaceRoot ? { root: inPlaceRoot } : preparedRoot ? { root: preparedRoot } : { fixture: sc.fixture }),
					...(history.length ? { history } : {}),
					...(sc.maxTurns ? { maxTurns: sc.maxTurns } : {}),
					...(tokenCeiling ? { inputTokenCeiling: tokenCeiling } : {}),
					...(noCompaction ? { compaction: false } : {}),
					...(step.abortWhen ? { abortWhen: step.abortWhen } : {}),
					...continuation,
				});
				const a = analyze(run);
				if (a.turns === 0) {
					console.log(`[eval] ✗ ${evalModel} unreachable — ${(a.reason ?? "no response").slice(0, 140)}`);
					console.log(`[eval] skipping remaining scenarios for this model`);
					writeFileSync(path.join(modelDir, stepId, "analysis.json"), JSON.stringify(a, null, 2));
					zeroTurn = true;
					break;
				}
				writeFileSync(path.join(modelDir, stepId, "analysis.json"), JSON.stringify(a, null, 2));
				const trace = buildTrace(run.events);
				writeFileSync(path.join(modelDir, stepId, "trace.md"), `${renderTraceMarkdown(trace)}\n`);
				writeFileSync(path.join(modelDir, stepId, "trace.json"), `${JSON.stringify(trace, null, 2)}\n`);
				console.log(renderTraceSummary(trace));
				// Post-run checks after every run: postrun.json plus a section at the top of trace.md.
				const postRun = postRunCell(path.join(modelDir, stepId), { scenarioId: sc.id, workspace: run.root });
				for (const line of postRunConsole(`${evalModel}/${stepId}`, postRun)) console.log(line);
				allPostRunFailures.push(...(postRun ?? []).filter((r) => r.applicable && !r.pass && r.kind === "harness").map((r) => `${evalModel}/${stepId}: ${r.id}`));
				const isFinal = i === stepDefs.length - 1;
				const stepGates = sc.gates(run, a);
				stepGates.push(...toolFidelityGates(run.events));
				stepGates.push(...steeringGates(run.events, seqSteps.flatMap((x) => x.run.events)));
				// A provider moderation refusal is the provider's outcome, not a harness
				// invariant broken: the step's harness gates become model-kind and the
				// refusal is recorded as its own gap.
				const providerKind = classifyRunError(run.outcome.reason ?? "").errorKind;
				if (providerKind === "provider_refusal" || providerKind === "provider_quota") {
					for (const x of stepGates) if (x.kind === "harness") x.kind = "model";
					stepGates.push(modelGate(`provider ${providerKind === "provider_quota" ? "refused the per-request budget (HTTP 402)" : "moderation refused the request"} (provider gap)`, false, run.outcome.reason?.slice(0, 80)));
				}
				if (isFinal && sc.sequenceGates) stepGates.push(...sc.sequenceGates([...seqSteps, { run, a }]));
				// Completion is a contract: a "completed" loop only passes when its work gates do.
				const contracted = withCompletionContract(stepGates, run.outcome.status);
				stepGates.splice(0, stepGates.length, ...contracted);
				const modelGates = stepGates.filter((x) => x.kind === "model");
				const variations = schemaVariations(run.events, evalToolSpecs(run.root));
				ingestEvalRun(PROVIDER, evalModel, stepId, a, { passed: modelGates.filter((x) => x.pass).length, total: modelGates.length }, {
					variants: variations.length, refusals: variations.filter((v) => v.outcome === "refused").length, fingerprints: schemaFingerprints(variations),
				});
				results.push({ id: stepId, analysis: a, gates: stepGates, wire: measureWire(run.events) });
				for (const line of await persistEvalRun({ scenario: stepId, model: evalModel, workspace: run.root, runId: run.events.find((e) => e.runId)?.runId ?? stepId, status: run.outcome.status, reason: run.outcome.reason, events: run.events, gates: stepGates.map((x) => ({ name: x.name, pass: x.pass, kind: x.kind, detail: x.detail })), wallMs: run.wallMs, at: Date.now() })) console.log(`[eval] ${line}`);
				console.log(renderConsole([results.at(-1)!], new Map()));
				seqSteps.push({ run, a });
				history.push({ task: step.task, status: a.status, at: Date.now() });
			}
			if (zeroTurn) break;
			} finally {
				if (inPlaceRoot && backup) {
					restoreTree(inPlaceRoot, backup.tar, backup.manifest);
					console.log(`[eval] ${inPlaceRoot} restored from backup and verified`);
				}
			}
		}
		const prev = process.argv.includes("--no-diff") ? new Map<string, Analysis>() : previousResults();
		const md = renderMarkdown(results, prev, evalModel);
		writeFileSync(path.join(modelDir, "report.md"), md);
		writeFileSync(path.join(modelDir, "report.json"), JSON.stringify(Object.fromEntries(results.map((r) => [r.id, r.analysis])), null, 2));
		console.log(`[eval] report: ${path.join(modelDir, "report.md")}`);
		allHarnessFailures.push(...results.flatMap((r) => r.gates.filter((x) => !x.pass && x.kind === "harness").map((x) => `${evalModel}/${r.id}: ${x.name}`)));
		allModelGaps.push(...results.flatMap((r) => r.gates.filter((x) => !x.pass && x.kind === "model").map((x) => `${evalModel}/${r.id}: ${x.name}`)));
	}
	// Post-run harness checks are invariants like the gates: they fail the eval too.
	allHarnessFailures.push(...allPostRunFailures.map((f) => `post-run ${f}`));
	if (allModelGaps.length) console.log(`\n[eval] model gaps (functional model issues, recorded to profiles):\n${allModelGaps.map((f) => `  ○ ${f}`).join("\n")}`);
	console.log(allHarnessFailures.length ? `\n[eval] HARNESS FAIL — ${allHarnessFailures.length} invariant(s):\n${allHarnessFailures.map((f) => `  ✗ ${f}`).join("\n")}` : "\n[eval] PASS — harness invariants green");
	console.log(`\n[eval] accumulated model comparison — node scripts/eval-live.mjs --profiles`);
	process.exit(allHarnessFailures.length ? 1 : 0);
}

main().catch((err) => {
	console.error("[eval] crashed:", err);
	process.exit(2);
});
