import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { ingestRunProfile, schemaFingerprintsFor, type RunProfileRecord } from "../../src/context/knowledge/modelProfiles";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { mergeSchemaFingerprints, schemaFingerprints, schemaVariations, type ToolSchemaSpec } from "../../src/harness/report/schemaVariation";

const specs: ToolSchemaSpec[] = [
	{
		name: "file_editor",
		inputSchema: {
			type: "object",
			properties: { command: {}, path: {}, old_str: {}, new_str: {} },
			required: ["command", "path"],
		},
	},
];

function call(callId: string, input: unknown, ok: boolean, output: string, name = "file_editor"): SessionEvent[] {
	return [
		{ type: "tool.requested", callId, name, input } as SessionEvent,
		{ type: "tool.finished", callId, name, ok, output } as SessionEvent,
	];
}

describe("schema-variation tracking (PLAN-022 3.1)", () => {
	it("records an alias the harness accepted as a variant", () => {
		const events = call("c1", { command: "str_replace", path: "a.js", edits: [{ old_text: "x", new_text: "y" }] }, true, "Applied 1 edit.");
		const [v] = schemaVariations(events, specs);
		expect(v).toEqual({ tool: "file_editor", receivedKeys: ["command", "edits", "path"], expectedKeys: ["command", "new_str", "old_str", "path"], outcome: "accepted" });
	});

	it("records a call refused for its shape, including a missing required key", () => {
		const events = call("c1", { command: "str_replace", file: "a.js" }, false, "path is required");
		const [v] = schemaVariations(events, specs);
		expect(v).toMatchObject({ tool: "file_editor", outcome: "refused", receivedKeys: ["command", "file"] });
	});

	it("records a raw malformed argument string as a refused shape", () => {
		const [v] = schemaVariations(call("c1", "{not json", false, "Malformed arguments: not valid JSON"), specs);
		expect(v).toMatchObject({ outcome: "refused", receivedKeys: ["<raw-string>"] });
	});

	it("does not record a semantic failure on a correctly shaped call", () => {
		const events = call("c1", { command: "str_replace", path: "a.js", old_str: "x", new_str: "y" }, false, "old_str matched nothing in a.js");
		expect(schemaVariations(events, specs)).toEqual([]);
	});

	it("ignores tools without a declared schema (harness-internal calls)", () => {
		expect(schemaVariations(call("c1", { from: 1, to: 2, extra: true }, true, "ok", "log_slice"), specs)).toEqual([]);
	});

	it("groups variations by shape, most frequent first, and sums across lists", () => {
		const events = [
			...call("a", { command: "str_replace", path: "a", edits: [] }, true, "ok"),
			...call("b", { command: "str_replace", path: "b", edits: [] }, true, "ok"),
			...call("c", { command: "str_replace", file: "c" }, false, "path is required"),
		];
		const fps = schemaFingerprints(schemaVariations(events, specs));
		expect(fps).toMatchObject([
			{ tool: "file_editor", receivedKeys: ["command", "edits", "path"], count: 2, accepted: 2, refused: 0 },
			{ tool: "file_editor", receivedKeys: ["command", "file"], count: 1, accepted: 0, refused: 1 },
		]);
		const merged = mergeSchemaFingerprints([...fps, ...fps]);
		expect(merged[0]).toMatchObject({ count: 4, accepted: 4 });
	});

	it("folds fingerprints per model across recorded runs", () => {
		const db = new Database(":memory:");
		const fp = schemaFingerprints(schemaVariations(call("a", { command: "str_replace", path: "a", edits: [] }, true, "ok"), specs));
		const record = (schemaFingerprints: typeof fp): RunProfileRecord => ({
			providerId: "openrouter", modelId: "m", source: "eval", ts: new Date().toISOString(),
			signals: { turns: 3, totalInputTokens: 0, inputGrowthRatio: 0, converged: true, wallMs: 0, rereadRatio: 0, verificationAfterGreenRatio: 0, manualCloseRatio: 0, boardChurnPerTask: 0, loopVerdicts: 0, refusals: 0, divergenceEpisodes: 0, steeringInterventions: 0, reasoningPresent: 0, reasoningEmptySummary: 0, mirrorWarnings: 0, planSaves: 0, groundingReads: 0, qualityPassed: 0, qualityTotal: 0, schemaVariants: 1, schemaRefusals: 0 },
			schemaFingerprints,
		});
		ingestRunProfile(db, record(fp));
		ingestRunProfile(db, record(fp));
		expect(schemaFingerprintsFor(db, "openrouter", "m")).toMatchObject([{ count: 2, accepted: 2 }]);
		expect(schemaFingerprintsFor(db, "openrouter", "other")).toEqual([]);
		db.close();
	});
});
