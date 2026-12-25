/**
 * Eval → model-profile-store ingestion. Every eval run folds its measured
 * behavioral signals into the persistent per-model record at
 * eval/profiles.sqlite, so the comparison table accumulates across runs
 * instead of evaporating with each results timestamp.
 */

import Database from "better-sqlite3";
import * as path from "node:path";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { ingestRunProfile, listModelProfiles, schemaFingerprintsFor, type ModelProfile, type RunProfileRecord } from "../src/context/knowledge/modelProfiles";
import type { SchemaFingerprint } from "../src/harness/report/schemaVariation";
import { analyze, evalToolSpecs, type Analysis, type LiveRun } from "./engine";
import { schemaFingerprints, schemaVariations } from "../src/harness/report/schemaVariation";
import { SCENARIOS } from "./scenarios";

/** Model-gate quality for a historical run: scenario definitions are keyed by
 *  base id, so sequenced step ids (memory-continuation-step2) strip to their
 *  base. Sequence-level gates need sibling steps and are skipped here — the
 *  per-step gates still measure delivery and discipline. */
function qualityOf(stepId: string, run: LiveRun, a: Analysis): { passed: number; total: number } {
	const base = stepId.replace(/-step\d+$/, "");
	const sc = SCENARIOS.find((s) => s.id === base);
	if (!sc) return { passed: 0, total: 0 };
	try {
		const modelGates = sc.gates(run, a).filter((x) => x.kind === "model");
		return { passed: modelGates.filter((x) => x.pass).length, total: modelGates.length };
	} catch {
		return { passed: 0, total: 0 };
	}
}

// Anchored at the repo cwd — the bundled output lives in eval/.build, so
// import.meta paths would resolve one directory too deep.
const STORE_PATH = path.resolve(process.cwd(), "eval/profiles.sqlite");

// Legacy artifacts were ingested under the un-normalized alias "open-router" —
// normalize here so history folds into the canonical key instead of splitting.
const PROVIDER_ALIASES: Record<string, string> = { "open-router": "openrouter", "vercel": "vercel-ai-gateway" };
const canonicalProvider = (p: string) => PROVIDER_ALIASES[p] ?? p;

export function ingestEvalRun(providerId: string, modelId: string, scenario: string, a: Analysis, quality?: { passed: number; total: number }, schema?: { variants: number; refusals: number; fingerprints: SchemaFingerprint[] }, ts?: string): ModelProfile | undefined {
	providerId = canonicalProvider(providerId);
	// A run that never reached the model (invalid id, upstream 400) carries
	// zero behavioral signal — ingesting it would poison the means.
	if (a.turns === 0) return undefined;
	const db = new Database(STORE_PATH);
	try {
		// A run recorded with a stable timestamp (its first event) is ingested once: re-ingesting is a no-op.
		if (ts && db.prepare("SELECT 1 FROM model_profile_runs WHERE provider_id=? AND model_id=? AND scenario=? AND ts=?").get(providerId, modelId, scenario, ts)) return undefined;
		const rec: RunProfileRecord = {
			providerId, modelId, source: "eval", scenario, ts: ts ?? new Date().toISOString(),
			signals: {
				turns: a.turns,
				totalInputTokens: a.totalInputTokens,
				inputGrowthRatio: a.inputGrowthRatio,
				// save_plan delivery is convergence in plan mode; otherwise the
						// non-superseded board must be green — stale tasks were
						// intentionally replaced, not abandoned.
						converged: a.status === "completed" && (a.savePlanCalled || a.tasks.filter((t) => t.status !== "stale").every((t) => t.status === "done")),
				wallMs: a.wallMs,
				rereadRatio: a.behavior.rereadRatio,
				verificationAfterGreenRatio: a.behavior.verificationAfterGreenRatio,
				manualCloseRatio: a.behavior.manualCloseRatio,
				boardChurnPerTask: a.behavior.boardChurnPerTask,
				loopVerdicts: a.loopVerdicts.length,
				refusals: a.refusals,
				divergenceEpisodes: a.divergence.episodes,
				steeringInterventions: a.steeringInterventions,
				reasoningPresent: a.reasoning.present,
				reasoningEmptySummary: a.reasoning.emptySummary,
				mirrorWarnings: a.steering.mirrorNotes,
				planSaves: a.toolCalls["save_plan"] ?? 0,
				groundingReads: a.behavior.groundingReads,
				qualityPassed: quality?.passed ?? 0,
				qualityTotal: quality?.total ?? 0,
				schemaVariants: schema?.variants ?? 0,
				schemaRefusals: schema?.refusals ?? 0,
			},
			...(schema ? { schemaFingerprints: schema.fingerprints } : {}),
		};
		return ingestRunProfile(db, rec);
	} finally {
		db.close();
	}
}

export function profilesTable(): string {
	if (!existsSync(STORE_PATH)) return "no profiles yet — run npm run eval";
	const db = new Database(STORE_PATH, { readonly: true });
	try {
		const rows = listModelProfiles(db);
		if (!rows.length) return "no profiles yet — run npm run eval";
		const lines = ["| provider/model | runs | converge | time | tokens | quality | reread | verify-after-green | manual-close | grounding/plan | traits |",
			"|---|---|---|---|---|---|---|---|---|---|---|---|"];
		for (const p of rows) {
			const groundingPerPlan = p.means.planSaves > 0.05 ? (p.means.groundingReads / p.means.planSaves).toFixed(1) : "—";
			// Quality is pooled over runs that carried model gates — zero-gated
			// production runs must not dilute the rate with vacuous zeros.
			const runs = db.prepare(`SELECT record_json FROM model_profile_runs WHERE provider_id=? AND model_id=?`).all(p.providerId, p.modelId) as { record_json: string }[];
			let qp = 0, qt = 0;
			for (const r of runs) {
				try {
					const sigs = (JSON.parse(r.record_json) as RunProfileRecord).signals;
					if ((sigs.qualityTotal ?? 0) > 0) { qp += sigs.qualityPassed ?? 0; qt += sigs.qualityTotal ?? 0; }
				} catch { /* older records */ }
			}
			const quality = qt ? `${((qp / qt) * 100).toFixed(0)}% (${qp}/${qt})` : "—";
			const wall = p.means.wallMs ? `${(p.means.wallMs / 1000).toFixed(0)}s` : "—";
			lines.push(`| ${p.providerId}/${p.modelId} | ${p.runCount} (${p.evalRunCount}e/${p.productionRunCount}p) | ${(p.convergenceRate * 100).toFixed(0)}% | ${wall} | ${(p.means.totalInputTokens / 1000).toFixed(0)}k | ${quality} | ${(p.means.rereadRatio * 100).toFixed(0)}% | ${(p.means.verificationAfterGreenRatio * 100).toFixed(0)}% | ${(p.means.manualCloseRatio * 100).toFixed(0)}% | ${groundingPerPlan} | ${p.traits.join(", ") || "—"} |`);
		}
		return lines.join("\n");
	} finally {
		db.close();
	}
}

/** Argument-shape table (3.1): per model, how often calls departed from the tool schema, whether the harness absorbed them, and the most frequent shapes. */
export function schemaTable(top = 5): string {
	if (!existsSync(STORE_PATH)) return "";
	const db = new Database(STORE_PATH, { readonly: true });
	try {
		const rows = listModelProfiles(db);
		if (!rows.length) return "";
		const lines = ["", "| provider/model | schema variants/run | refusals/run | top argument shapes (count, accepted/refused) |", "|---|---|---|---|"];
		for (const p of rows) {
			const fps = schemaFingerprintsFor(db, p.providerId, p.modelId).slice(0, top);
			const shapes = fps.map((f) => `${f.tool}(${f.receivedKeys.join(",")}) ${f.count} (${f.accepted}/${f.refused})`).join("; ") || "—";
			lines.push(`| ${p.providerId}/${p.modelId} | ${p.means.schemaVariants.toFixed(2)} | ${p.means.schemaRefusals.toFixed(2)} | ${shapes} |`);
		}
		return lines.join("\n");
	} finally {
		db.close();
	}
}

/** Re-ingest every historical eval artifact under eval/results. Raw
 *  session.jsonl events are re-analyzed with the CURRENT analyzer — so
 *  signals added later (reread ratios, verification-after-green) apply
 *  retroactively to every preserved run. Pass fresh=true to rebuild the
 *  store from scratch. */
export function backfillFromArtifacts(fresh: boolean): string {
	if (fresh && existsSync(STORE_PATH)) {
		const db = new Database(STORE_PATH);
		db.exec("DELETE FROM model_profiles; DELETE FROM model_profile_runs;");
		db.close();
	}
	const resultsDir = path.resolve(process.cwd(), "eval/results");
	if (!existsSync(resultsDir)) return "no eval/results artifacts found";
	let n = 0;
	let skipped = 0;
	for (const dir of readdirSync(resultsDir).filter((d) => d.startsWith("20")).sort()) {
		// Two layouts: legacy <ts>/<scenario>/ and multi-model <ts>/<model-slug>/<scenario>/.
		// Walk to whatever depth actually holds session.jsonl files.
		const scenarioDirs: string[] = [];
		const walk = (base: string, depth: number) => {
			if (depth > 2) return;
			for (const entry of readdirSync(base)) {
				const full = path.join(base, entry);
				if (entry === "session.jsonl") { scenarioDirs.push(base); return; }
				try {
					// Directory test, not a dot heuristic — model slugs carry version
					// dots (gemini-3.5) and must recurse like any other directory.
					const st = statSync(full);
					if (st.isDirectory()) walk(full, depth + 1);
				} catch { /* not a dir */ }
			}
		};
		try { walk(path.join(resultsDir, dir), 0); } catch { continue; }
		const reportMd = path.join(resultsDir, dir, "report.md");
		const headerMd = existsSync(reportMd) ? readFileSync(reportMd, "utf8") : "";
		for (const scenarioDir of scenarioDirs) {
			const jsonl = path.join(scenarioDir, "session.jsonl");
			const scenario = path.basename(scenarioDir);
			// meta.json (written by current runs) is the source of truth;
			// legacy artifacts fall back to the report header.
			let providerId: string | undefined;
			let modelId: string | undefined;
			const metaPath = path.join(scenarioDir, "meta.json");
			if (existsSync(metaPath)) {
				try {
					const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { providerId?: string; modelId?: string };
					providerId = meta.providerId; modelId = meta.modelId;
				} catch { /* fall through to header */ }
			}
			if (!providerId || !modelId) {
				const mh = /provider=(\S+) model=(\S+)/.exec(headerMd);
				if (!mh) { skipped++; continue; }
				providerId = mh[1]!; modelId = mh[2]!;
			}
			const m = [null, providerId, modelId] as unknown as RegExpExecArray;
			if (!existsSync(jsonl)) { skipped++; continue; }
			const events = readFileSync(jsonl, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
			const lastStatus = [...events].reverse().find((e) => e.type === "run.status");
			const first = events[0]?.at ?? 0;
			const last = events.at(-1)?.at ?? 0;
			const run: LiveRun = {
				outcome: { status: lastStatus?.status ?? "unknown", reason: lastStatus?.reason },
				events, logPath: jsonl, root: "", wallMs: Math.max(0, last - first), approvals: [],
			};
			const a = analyze(run);
			if (a.turns === 0) { skipped++; continue; }
			const variations = schemaVariations(events, evalToolSpecs(dir));
			const db = new Database(STORE_PATH);
			try {
				ingestRunProfile(db, {
					providerId: canonicalProvider(m[1]!), modelId: m[2]!, source: "eval", scenario, ts: dir,
					signals: {
						turns: a.turns, totalInputTokens: a.totalInputTokens, inputGrowthRatio: a.inputGrowthRatio,
						// save_plan delivery is convergence in plan mode; otherwise the
						// non-superseded board must be green — stale tasks were
						// intentionally replaced, not abandoned.
						converged: a.status === "completed" && (a.savePlanCalled || a.tasks.filter((t) => t.status !== "stale").every((t) => t.status === "done")), wallMs: a.wallMs,
						rereadRatio: a.behavior.rereadRatio, verificationAfterGreenRatio: a.behavior.verificationAfterGreenRatio,
						manualCloseRatio: a.behavior.manualCloseRatio, boardChurnPerTask: a.behavior.boardChurnPerTask,
						loopVerdicts: a.loopVerdicts.length, refusals: a.refusals, divergenceEpisodes: a.divergence.episodes,
						steeringInterventions: a.steeringInterventions, reasoningPresent: a.reasoning.present, reasoningEmptySummary: a.reasoning.emptySummary,
						mirrorWarnings: a.steering.mirrorNotes, planSaves: a.toolCalls["save_plan"] ?? 0, groundingReads: a.behavior.groundingReads,
						qualityPassed: qualityOf(scenario, run, a).passed, qualityTotal: qualityOf(scenario, run, a).total,
						schemaVariants: variations.length, schemaRefusals: variations.filter((v) => v.outcome === "refused").length,
					},
					schemaFingerprints: schemaFingerprints(variations),
				});
				n++;
			} finally {
				db.close();
			}
		}
	}
	return `backfilled ${n} run(s) from eval/results${skipped ? ` (${skipped} artifact(s) skipped — no session.jsonl or metadata)` : ""}`;
}
