/**
 * Model behavioral profiles — the persistent memory of how each
 * (provider, model) pair behaves under the harness. Every run (eval or
 * production) folds its measured signals into the running record, so the
 * profile converges toward ground truth instead of anecdote.
 *
 * Storage follows the platform duality: SQLite in the IDE (better-sqlite3),
 * Mongo in the cloud. The record is transport-agnostic — mongo stores the
 * same shape as a document.
 */

import type { Database } from "better-sqlite3";
import { mergeSchemaFingerprints, type SchemaFingerprint } from "../../harness/report/schemaVariation";

/** One run's measured behavioral signals — every field a ratio or count
 *  computable from the session events alone, no judgement embedded. */
export interface RunProfileSignals {
	turns: number;
	totalInputTokens: number;
	inputGrowthRatio: number;
	converged: boolean;
	wallMs: number;
	/** read calls re-reading a path already read / total read calls (0 when no reads). */
	rereadRatio: number;
	/** run_command calls after the board went fully done / total run_command calls. */
	verificationAfterGreenRatio: number;
	/** steps the model closed manually via task_step_update / total closed steps. */
	manualCloseRatio: number;
	/** board churn calls (task_replace/step_add) per task. */
	boardChurnPerTask: number;
	loopVerdicts: number;
	refusals: number;
	divergenceEpisodes: number;
	steeringInterventions: number;
	reasoningPresent: number;
	reasoningEmptySummary: number;
	/** save_plan.mirror steer notes — the model needed the mirror correction. */
	mirrorWarnings: number;
	/** save_plan calls in the run. */
	planSaves: number;
	/** investigation calls before the first save_plan (0 when none) — plan grounding. */
	groundingReads: number;
	/** model-quality gates passed/total in this run — the functional quality
	 *  measurement (memory utilization, delivery discipline). -1 when the
	 *  scenario carried no model gates, so means never fold vacuous data. */
	qualityPassed: number;
	qualityTotal: number;
	/** calls whose argument shape departed from the tool's schema and were accepted anyway (salvage/tolerance). */
	schemaVariants: number;
	/** calls refused for their argument shape — schema noise, separate from semantic failure. */
	schemaRefusals: number;
}

export interface RunProfileRecord {
	providerId: string;
	modelId: string;
	source: "eval" | "production";
	scenario?: string;
	ts: string;
	signals: RunProfileSignals;
	/** Per-run argument-shape fingerprints (schemaVariation.ts). Kept on the raw record; aggregated per model by schemaFingerprintsFor. */
	schemaFingerprints?: SchemaFingerprint[];
}

export interface ModelProfile {
	providerId: string;
	modelId: string;
	runCount: number;
	evalRunCount: number;
	productionRunCount: number;
	/** Incremental means across runs — ratios are means of per-run ratios. */
	means: RunProfileSignals;
	convergenceRate: number;
	/** User feedback — the semantic judgement behavioral signals cannot measure.
	 *  Counts only rated runs; most runs are never rated, so rates must be
	 *  read against the total. */
	feedbackPositive: number;
	feedbackNegative: number;
	traits: string[];
	firstSeen: string;
	lastSeen: string;
}

export function migrateModelProfiles(db: Database): void {
	db.exec(`CREATE TABLE IF NOT EXISTS model_profiles(
		provider_id TEXT NOT NULL,
		model_id TEXT NOT NULL,
		run_count INTEGER NOT NULL DEFAULT 0,
		eval_run_count INTEGER NOT NULL DEFAULT 0,
		production_run_count INTEGER NOT NULL DEFAULT 0,
		convergence_rate REAL NOT NULL DEFAULT 0,
		means_json TEXT NOT NULL,
		traits_json TEXT NOT NULL,
		first_seen TEXT NOT NULL,
		last_seen TEXT NOT NULL,
		PRIMARY KEY(provider_id, model_id)
	)`);
	// Per-run raw records — the substrate for future vector/episodic memory
	// and for re-deriving profiles if the aggregation changes.
	db.exec(`CREATE TABLE IF NOT EXISTS model_profile_runs(
		provider_id TEXT NOT NULL,
		model_id TEXT NOT NULL,
		source TEXT NOT NULL,
		scenario TEXT,
		ts TEXT NOT NULL,
		record_json TEXT NOT NULL
	)`);
	db.exec(`CREATE INDEX IF NOT EXISTS model_profile_runs_key ON model_profile_runs(provider_id, model_id)`);
	// Feedback columns — added after the initial ship, so existing databases
	// need the alter. sqlite has no IF NOT EXISTS for columns; the duplicate-
	// column error is the migration already applied.
	for (const col of ["feedback_positive INTEGER NOT NULL DEFAULT 0", "feedback_negative INTEGER NOT NULL DEFAULT 0"]) {
		try { db.exec(`ALTER TABLE model_profiles ADD COLUMN ${col}`); } catch { /* already there */ }
	}
}

/** Traits are derived from evidence thresholds, never asserted. Each names
 *  the measured behavior so the adaptation layer can act on it. */
export function deriveTraits(means: RunProfileSignals, runCount: number, convergenceRate: number, feedback?: { positive: number; negative: number }): string[] {
	if (runCount < 2) return ["insufficient-data"];
	const traits: string[] = [];
	if (means.verificationAfterGreenRatio > 0.25) traits.push("anxious-verifier");
	if (means.rereadRatio > 0.35) traits.push("hesitant-re-reader");
	if (means.manualCloseRatio > 0.5) traits.push("board-self-manager");
	if (means.boardChurnPerTask > 0.5) traits.push("plan-churner");
	if (means.loopVerdicts / Math.max(1, means.turns) > 0.3) traits.push("loop-prone");
	if (means.divergenceEpisodes > 0.5) traits.push("divergence-prone");
	// Plan-capability markers — measured, never judged. board-mirrorer: the
	// mirror correction fires in a meaningful share of runs. shallow-planner:
	// the model saves plans with fewer than ~3 investigation reads per save.
	if (means.mirrorWarnings >= 0.2) traits.push("board-mirrorer");
	// Threshold is near-zero grounding (<2 reads/plan), not "light" reading:
	// in small workspaces a few reads ARE complete investigation, so a higher
	// bar would mark every model and discriminate nothing. The production
	// failure this marker exists for was a plan written after essentially no
	// investigation — that is what it catches.
	// Ratio of the means directly — both dilute identically over non-plan
	// runs, so the zeros cancel (totalGrounding/totalSaves). The planSaves
	// floor already guards the division; clamping the denominator to 1 would
	// understate the ratio whenever saves are fractional, which they almost
	// always are.
	if (means.planSaves >= 0.3 && means.groundingReads / means.planSaves < 2) traits.push("shallow-planner");
	// User-judgement markers — the semantic capability signal. Needs 3+ ratings
	// before asserting anything; a single thumbs-down is an anecdote, not a trait.
	const rated = (feedback?.positive ?? 0) + (feedback?.negative ?? 0);
	if (rated >= 3) {
		const satisfaction = (feedback?.positive ?? 0) / rated;
		if (satisfaction >= 0.8) traits.push("user-approved");
		else if (satisfaction < 0.5) traits.push("user-frustrated");
	}
	if (convergenceRate >= 0.6 && traits.length === 0) traits.push("decisive");
	else if (convergenceRate >= 0.6) traits.push("converges-despite-friction");
	else traits.push("struggles-to-converge");
	return traits;
}

function zeroMeans(): RunProfileSignals {
	return {
		turns: 0, totalInputTokens: 0, inputGrowthRatio: 0, converged: false, wallMs: 0,
		rereadRatio: 0, verificationAfterGreenRatio: 0, manualCloseRatio: 0, boardChurnPerTask: 0,
		loopVerdicts: 0, refusals: 0, divergenceEpisodes: 0, steeringInterventions: 0,
		reasoningPresent: 0, reasoningEmptySummary: 0,
		mirrorWarnings: 0, planSaves: 0, groundingReads: 0, qualityPassed: 0, qualityTotal: 0,
		schemaVariants: 0, schemaRefusals: 0,
	};
}

const NUMERIC_KEYS = [
	"turns", "totalInputTokens", "inputGrowthRatio", "wallMs",
	"rereadRatio", "verificationAfterGreenRatio", "manualCloseRatio", "boardChurnPerTask",
	"loopVerdicts", "refusals", "divergenceEpisodes", "steeringInterventions",
	"reasoningPresent", "reasoningEmptySummary",
	"mirrorWarnings", "planSaves", "groundingReads", "schemaVariants", "schemaRefusals",
] as const;

/** Pure fold: one run record into an existing profile (or a fresh one).
 *  Storage-agnostic — the sqlite and mongo layers both persist the result. */
export function foldRunIntoProfile(existing: ModelProfile | undefined, rec: RunProfileRecord): ModelProfile {
	const n = (existing?.runCount ?? 0) + 1;
	const oldMeans = existing?.means ?? zeroMeans();
	const means = { ...zeroMeans() };
	for (const k of NUMERIC_KEYS) {
		(means as unknown as Record<string, number>)[k] =
			((oldMeans as unknown as Record<string, number>)[k] ?? 0) * ((n - 1) / n) + ((rec.signals as unknown as Record<string, number>)[k] ?? 0) / n;
	}
	const convergenceRate = ((existing?.convergenceRate ?? 0) * (n - 1) + (rec.signals.converged ? 1 : 0)) / n;
	means.converged = convergenceRate >= 0.5;
	const traits = deriveTraits(means, n, convergenceRate, existing ? { positive: existing.feedbackPositive, negative: existing.feedbackNegative } : undefined);
	return {
		providerId: rec.providerId, modelId: rec.modelId, runCount: n,
		evalRunCount: (existing?.evalRunCount ?? 0) + (rec.source === "eval" ? 1 : 0),
		productionRunCount: (existing?.productionRunCount ?? 0) + (rec.source === "production" ? 1 : 0),
		feedbackPositive: existing?.feedbackPositive ?? 0,
		feedbackNegative: existing?.feedbackNegative ?? 0,
		means, convergenceRate, traits,
		firstSeen: existing?.firstSeen ?? rec.ts, lastSeen: rec.ts,
	};
}

/** Fold one user rating into the profile — the semantic capability marker.
 *  Feedback arrives long after the run's behavioral ingestion (the user rates
 *  when they read the result), so it aggregates as counts rather than folding
 *  into per-run records. Traits re-derive against the new totals. */
export function ingestRunFeedback(db: Database, providerId: string, modelId: string, rating: "positive" | "negative"): void {
	migrateModelProfiles(db);
	const col = rating === "positive" ? "feedback_positive" : "feedback_negative";
	db.prepare(`UPDATE model_profiles SET ${col} = ${col} + 1 WHERE provider_id=? AND model_id=?`).run(providerId, modelId);
	// Re-derive traits — satisfaction crosses thresholds one rating at a time.
	const row = db.prepare(`SELECT convergence_rate, run_count, means_json, feedback_positive, feedback_negative FROM model_profiles WHERE provider_id=? AND model_id=?`).get(providerId, modelId) as
		| { convergence_rate: number; run_count: number; means_json: string; feedback_positive: number; feedback_negative: number } | undefined;
	if (!row) return;
	const means = { ...zeroMeans(), ...(JSON.parse(row.means_json) as RunProfileSignals) };
	const traits = deriveTraits(means, row.run_count, row.convergence_rate, { positive: row.feedback_positive, negative: row.feedback_negative });
	db.prepare(`UPDATE model_profiles SET traits_json=? WHERE provider_id=? AND model_id=?`).run(JSON.stringify(traits), providerId, modelId);
}

/** Incremental mean update: new_mean = old + (x - old) / n. Booleans
 *  (converged) aggregate separately as convergenceRate. */
export function ingestRunProfile(db: Database, rec: RunProfileRecord): ModelProfile {
	migrateModelProfiles(db);
	db.prepare(`INSERT INTO model_profile_runs(provider_id, model_id, source, scenario, ts, record_json) VALUES (?,?,?,?,?,?)`)
		.run(rec.providerId, rec.modelId, rec.source, rec.scenario ?? null, rec.ts, JSON.stringify(rec));

	const row = db.prepare(`SELECT * FROM model_profiles WHERE provider_id=? AND model_id=?`).get(rec.providerId, rec.modelId) as
		| { run_count: number; eval_run_count: number; production_run_count: number; convergence_rate: number; means_json: string; first_seen: string }
		| undefined;

	const existing: ModelProfile | undefined = row ? {
		providerId: rec.providerId, modelId: rec.modelId, runCount: row.run_count,
		evalRunCount: row.eval_run_count, productionRunCount: row.production_run_count,
		convergenceRate: row.convergence_rate, means: { ...zeroMeans(), ...(JSON.parse(row.means_json) as RunProfileSignals) },
		feedbackPositive: (row as unknown as { feedback_positive?: number }).feedback_positive ?? 0,
		feedbackNegative: (row as unknown as { feedback_negative?: number }).feedback_negative ?? 0,
		traits: [], firstSeen: row.first_seen, lastSeen: rec.ts,
	} : undefined;
	const folded = foldRunIntoProfile(existing, rec);
	const { runCount: n, convergenceRate, means, traits, evalRunCount, productionRunCount } = folded;
	const firstSeen = folded.firstSeen;

	db.prepare(`INSERT INTO model_profiles(provider_id, model_id, run_count, eval_run_count, production_run_count, convergence_rate, means_json, traits_json, first_seen, last_seen)
		VALUES (?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(provider_id, model_id) DO UPDATE SET
			run_count=excluded.run_count, eval_run_count=excluded.eval_run_count, production_run_count=excluded.production_run_count,
			convergence_rate=excluded.convergence_rate, means_json=excluded.means_json, traits_json=excluded.traits_json, last_seen=excluded.last_seen`)
		.run(
			rec.providerId, rec.modelId, n, evalRunCount, productionRunCount,
			convergenceRate, JSON.stringify(means), JSON.stringify(traits), firstSeen, rec.ts,
		);

	return folded;
}

export function listModelProfiles(db: Database): ModelProfile[] {
	migrateModelProfiles(db);
	const rows = db.prepare(`SELECT * FROM model_profiles ORDER BY last_seen DESC`).all() as {
		provider_id: string; model_id: string; run_count: number; eval_run_count: number; production_run_count: number;
		convergence_rate: number; means_json: string; traits_json: string; first_seen: string; last_seen: string;
	}[];
	return rows.map((r) => ({
		providerId: r.provider_id, modelId: r.model_id, runCount: r.run_count,
		evalRunCount: r.eval_run_count, productionRunCount: r.production_run_count,
		convergenceRate: r.convergence_rate, means: { ...zeroMeans(), ...(JSON.parse(r.means_json) as RunProfileSignals) },
		feedbackPositive: (r as unknown as { feedback_positive?: number }).feedback_positive ?? 0,
		feedbackNegative: (r as unknown as { feedback_negative?: number }).feedback_negative ?? 0,
		traits: JSON.parse(r.traits_json) as string[], firstSeen: r.first_seen, lastSeen: r.last_seen,
	}));
}

/** Argument-shape fingerprints for one model, aggregated across its recorded runs — most frequent first. */
export function schemaFingerprintsFor(db: Database, providerId: string, modelId: string): SchemaFingerprint[] {
	migrateModelProfiles(db);
	const rows = db.prepare(`SELECT record_json FROM model_profile_runs WHERE provider_id=? AND model_id=?`).all(providerId, modelId) as { record_json: string }[];
	return mergeSchemaFingerprints(rows.flatMap((r) => (JSON.parse(r.record_json) as RunProfileRecord).schemaFingerprints ?? []));
}
