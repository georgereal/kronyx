import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { deriveTraits, ingestRunFeedback, ingestRunProfile, listModelProfiles, type RunProfileRecord } from "../src/context/knowledge/modelProfiles";

function rec(overrides: Partial<RunProfileRecord["signals"]> = {}, source: "eval" | "production" = "eval"): RunProfileRecord {
	return {
		providerId: "openrouter",
		modelId: "test/model",
		source,
		scenario: "code-multiply",
		ts: new Date().toISOString(),
		signals: {
			turns: 10, totalInputTokens: 50_000, inputGrowthRatio: 1.5, converged: true, wallMs: 30_000,
			rereadRatio: 0.1, verificationAfterGreenRatio: 0, manualCloseRatio: 0, boardChurnPerTask: 0,
			loopVerdicts: 0, refusals: 0, divergenceEpisodes: 0, steeringInterventions: 0,
			reasoningPresent: 8, reasoningEmptySummary: 0,
			mirrorWarnings: 0, planSaves: 0, groundingReads: 0, qualityPassed: 0, qualityTotal: 0,
			schemaVariants: 0, schemaRefusals: 0,
			...overrides,
		},
	};
}

describe("model profile store", () => {
	it("aggregates incremental means across runs", () => {
		const db = new Database(":memory:");
		ingestRunProfile(db, rec({ turns: 10, totalInputTokens: 40_000 }));
		const p = ingestRunProfile(db, rec({ turns: 20, totalInputTokens: 80_000 }));
		expect(p.runCount).toBe(2);
		expect(p.means.turns).toBeCloseTo(15);
		expect(p.means.totalInputTokens).toBeCloseTo(60_000);
		expect(p.convergenceRate).toBe(1);
		db.close();
	});

	it("tracks eval vs production sources separately", () => {
		const db = new Database(":memory:");
		ingestRunProfile(db, rec({}, "eval"));
		ingestRunProfile(db, rec({}, "production"));
		const [p] = listModelProfiles(db);
		expect(p.evalRunCount).toBe(1);
		expect(p.productionRunCount).toBe(1);
		db.close();
	});

	it("derives the anxious-verifier trait from post-green verification", () => {
		const traits = deriveTraits(
			{ ...rec().signals, verificationAfterGreenRatio: 0.5 },
			3, 0.8,
		);
		expect(traits).toContain("anxious-verifier");
		expect(traits).toContain("converges-despite-friction");
	});

	it("derives board-mirrorer from mirror corrections", () => {
		const traits = deriveTraits({ ...rec().signals, mirrorWarnings: 0.4 }, 3, 0.8);
		expect(traits).toContain("board-mirrorer");
	});

	it("derives shallow-planner from ungrounded plan saves", () => {
		// saves plans often, with near-zero investigation before saving
		const traits = deriveTraits({ ...rec().signals, planSaves: 1, groundingReads: 1 }, 3, 0.8);
		expect(traits).toContain("shallow-planner");
	});

	it("does not mark shallow-planner when plans are grounded", () => {
		const traits = deriveTraits({ ...rec().signals, planSaves: 1, groundingReads: 8 }, 3, 0.8);
		expect(traits).not.toContain("shallow-planner");
	});

	it("does not mark shallow-planner for models that never plan", () => {
		const traits = deriveTraits({ ...rec().signals, planSaves: 0, groundingReads: 0 }, 3, 0.8);
		expect(traits).not.toContain("shallow-planner");
	});

	it("derives decisive when clean and converging", () => {
		const traits = deriveTraits(rec().signals, 3, 0.9);
		expect(traits).toEqual(["decisive"]);
	});

	it("marks insufficient data below the evidence floor", () => {
		expect(deriveTraits(rec().signals, 1, 1)).toEqual(["insufficient-data"]);
	});

	it("folds user feedback into profile counts", () => {
		const db = new Database(":memory:");
		ingestRunProfile(db, rec());
		ingestRunFeedback(db, "openrouter", "test/model", "positive");
		ingestRunFeedback(db, "openrouter", "test/model", "positive");
		ingestRunFeedback(db, "openrouter", "test/model", "negative");
		const [p] = listModelProfiles(db);
		expect(p.feedbackPositive).toBe(2);
		expect(p.feedbackNegative).toBe(1);
		db.close();
	});

	it("feedback survives across subsequent run ingestion", () => {
		const db = new Database(":memory:");
		ingestRunProfile(db, rec());
		ingestRunFeedback(db, "openrouter", "test/model", "positive");
		// a later run folds behavior — the feedback counts must carry through
		ingestRunProfile(db, rec());
		const [p] = listModelProfiles(db);
		expect(p.feedbackPositive).toBe(1);
		db.close();
	});

	it("derives user-approved only after enough ratings", () => {
		const db = new Database(":memory:");
		ingestRunProfile(db, rec());
		ingestRunProfile(db, rec());
		ingestRunFeedback(db, "openrouter", "test/model", "positive");
		ingestRunFeedback(db, "openrouter", "test/model", "positive");
		// two ratings — below the evidence floor, no satisfaction trait yet
		let [p] = listModelProfiles(db);
		expect(p.traits).not.toContain("user-approved");
		ingestRunFeedback(db, "openrouter", "test/model", "positive");
		[p] = listModelProfiles(db);
		expect(p.traits).toContain("user-approved");
		db.close();
	});

	it("derives user-frustrated from mostly-negative ratings", () => {
		const traits = deriveTraits(rec().signals, 3, 0.8, { positive: 1, negative: 4 });
		expect(traits).toContain("user-frustrated");
	});

	it("keeps raw run records for future re-derivation", () => {
		const db = new Database(":memory:");
		ingestRunProfile(db, rec());
		ingestRunProfile(db, rec());
		const rows = db.prepare("SELECT COUNT(*) AS n FROM model_profile_runs").get() as { n: number };
		expect(rows.n).toBe(2);
		db.close();
	});

	it("keeps profiles of different models independent", () => {
		const db = new Database(":memory:");
		ingestRunProfile(db, rec());
		ingestRunProfile(db, { ...rec(), modelId: "other/model" });
		expect(listModelProfiles(db).length).toBe(2);
		db.close();
	});
});
