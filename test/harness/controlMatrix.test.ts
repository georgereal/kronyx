/** PLAN-025 control-plane tests: the tier matrix is golden data, resolution
 *  precedence is deterministic, and the durable harness.control event carries
 *  the frozen object the behavior was derived from. */

import { describe, expect, it } from "vitest";
import { AUTONOMY_MATRIX } from "../../src/harness/control/matrix";
import { parseRunControl } from "../../src/harness/control/types";
import { resolveRunControl, tierFromExecutionMode } from "../../src/harness/control/resolve";
import { resolveBehaviorProfile } from "../../src/harness/behaviors";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import type { ModelPort, ToolPort } from "../../src/harness/core/contracts";

describe("autonomy tier matrix (golden)", () => {
	it("every tier resolves the full control shape", () => {
		for (const [tier, row] of Object.entries(AUTONOMY_MATRIX)) {
			expect(row.planning.owner, tier).toMatch(/^(harness|model)$/);
			expect(row.board.authority, tier).toMatch(/^(harness-enforced|harness-managed|model-owned)$/);
			for (const [key, mode] of Object.entries(row.steering)) expect(mode, `${tier}.${key}`).toMatch(/^(off|observe|advise|enforce)$/);
		}
	});

	it("requirement-keyed completion is for the harness-driven tiers only (PLAN-026)", () => {
		expect(AUTONOMY_MATRIX["l0-supervised"].planning.requirementChecks).toBe("enforce");
		expect(AUTONOMY_MATRIX["l1-scaffolded"].planning.requirementChecks).toBe("enforce");
		expect(AUTONOMY_MATRIX["l2-guided"].planning.requirementChecks).toBe("off");
		expect(AUTONOMY_MATRIX["l3-autonomous"].planning.requirementChecks).toBe("off");
		expect(AUTONOMY_MATRIX["l0-supervised"].planning.factsFirst).toBe("on");
		expect(AUTONOMY_MATRIX["l1-scaffolded"].planning.factsFirst).toBe("on");
		expect(AUTONOMY_MATRIX["l2-guided"].planning.factsFirst).toBe("off");
		expect(AUTONOMY_MATRIX["l3-autonomous"].planning.factsFirst).toBe("off");
	});

	it("handholding decreases monotonically up the ladder", () => {
		expect(AUTONOMY_MATRIX["l0-supervised"].planning.owner).toBe("harness");
		expect(AUTONOMY_MATRIX["l0-supervised"].board.authority).toBe("harness-enforced");
		expect(AUTONOMY_MATRIX["l0-supervised"].steering.negativeEvidence).toBe("enforce");
		expect(AUTONOMY_MATRIX["l0-supervised"].toolAdaptation.hideRefusedTools).toBe(true);
		expect(AUTONOMY_MATRIX["l0-supervised"].contextAids.workingFiles).not.toBe(false);

		expect(AUTONOMY_MATRIX["l1-scaffolded"].planning.owner).toBe("harness");
		expect(AUTONOMY_MATRIX["l1-scaffolded"].board.authority).toBe("harness-managed");
		expect(AUTONOMY_MATRIX["l1-scaffolded"].steering.negativeEvidence).toBe("advise");

		expect(AUTONOMY_MATRIX["l2-guided"].planning.owner).toBe("model");
		expect(AUTONOMY_MATRIX["l2-guided"].planning.bootstrapBoard).toBe(true);
		expect(AUTONOMY_MATRIX["l2-guided"].board.authority).toBe("harness-managed");
		expect(AUTONOMY_MATRIX["l2-guided"].loopControl.mode).toBe("limited");

		expect(AUTONOMY_MATRIX["l3-autonomous"].planning.owner).toBe("model");
		expect(AUTONOMY_MATRIX["l3-autonomous"].planning.bootstrapBoard).toBe(false);
		expect(AUTONOMY_MATRIX["l3-autonomous"].board.authority).toBe("model-owned");
		expect(AUTONOMY_MATRIX["l3-autonomous"].steering.negativeEvidence).toBe("off");
		expect(AUTONOMY_MATRIX["l3-autonomous"].loopControl.mode).toBe("observe");
	});

	it("the stuck-episode question waits longer as autonomy rises, and old control events still parse", () => {
		const asks = (["l0-supervised", "l1-scaffolded", "l2-guided", "l3-autonomous"] as const).map((t) => AUTONOMY_MATRIX[t].guidance.askAfterTurns);
		expect(asks).toEqual([18, 24, 30, 40]);
		const legacy = JSON.parse(JSON.stringify(resolveRunControl({ providerId: "openrouter", modelId: "qwen/qwen3-coder-next" }))) as { guidance: Record<string, unknown> };
		delete legacy.guidance.askAfterTurns;
		expect(parseRunControl(legacy).guidance.askAfterTurns).toBe(24);
	});

	it("safety, correctness and compatibility enforcement never leave enforce at any tier", () => {
		for (const [tier, row] of Object.entries(AUTONOMY_MATRIX)) {
			expect(row.steering.safety, tier).toBe("enforce");
			expect(row.steering.correctness, tier).toBe("enforce");
			expect(row.steering.compatibility, tier).toBe("enforce");
		}
	});
});

describe("resolveRunControl precedence", () => {
	const base = { providerId: "openrouter", modelId: "upstage/solar-mini-4-5" };

	it("explicit autonomy wins over executionMode, measured profiles and model class", () => {
		const c = resolveRunControl({ ...base, autonomy: "l3-autonomous", autonomySource: "run", executionMode: "scaffolded", measuredAutonomy: "l0-supervised" });
		expect(c.autonomy).toBe("l3-autonomous");
		expect(c.autonomySource).toBe("run");
	});

	it("executionMode is a backward-compatible alias into tiers", () => {
		expect(tierFromExecutionMode("scaffolded")).toBe("l1-scaffolded");
		expect(tierFromExecutionMode("continuous")).toBe("l2-guided");
		expect(tierFromExecutionMode("full-continuous")).toBe("l3-autonomous");
		const c = resolveRunControl({ ...base, executionMode: "continuous", measuredAutonomy: "l0-supervised" });
		expect(c.autonomy).toBe("l2-guided");
	});

	it("measured profile beats coarse model class, which beats the global default", () => {
		const measured = resolveRunControl({ ...base, measuredAutonomy: "l0-supervised" });
		expect(measured.autonomy).toBe("l0-supervised");
		expect(measured.autonomySource).toBe("measured-profile");
		const coarse = resolveRunControl({ providerId: "openai", modelId: "gpt-5-nano" });
		expect(coarse.autonomy).toBe("l0-supervised");
		expect(coarse.autonomySource).toBe("model-class");
		const fallback = resolveRunControl({ providerId: "p", modelId: "totally-unknown-model" });
		expect(fallback.autonomy).toBe("l1-scaffolded");
		expect(fallback.autonomySource).toBe("global-default");
	});

	it("the resolved control is frozen and survives the event parse roundtrip", () => {
		const c = resolveRunControl({ ...base, autonomy: "l2-guided", provenance: { buildId: "b1", gitSha: "abc", gitDirty: true } });
		expect(Object.isFrozen(c)).toBe(true);
		expect(Object.isFrozen(c.steering)).toBe(true);
		expect(() => { (c as { autonomy: string }).autonomy = "l0-supervised"; }).toThrow();
		const roundtrip = parseRunControl(JSON.parse(JSON.stringify(c)));
		expect(roundtrip.autonomy).toBe("l2-guided");
		expect(roundtrip.provenance.buildId).toBe("b1");
		expect(roundtrip.provenance.gitDirty).toBe(true);
		expect(roundtrip.loopControl.thresholds).toEqual(c.loopControl.thresholds);
	});

	it("parse rejects malformed controls", () => {
		expect(() => parseRunControl({ schemaVersion: 1, autonomy: "l5-legendary" })).toThrow();
		expect(() => parseRunControl(null)).toThrow();
	});
});

describe("behavior derivation from the matrix", () => {
	it("l0 carries working files, tool hiding and enforced negative evidence", () => {
		const b = resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l0-supervised" });
		expect(b.workingFiles).toBeDefined();
		expect(b.hideRefusedTools).toBe(true);
		expect(b.negativeEvidenceLevel).toBe("enforce");
		expect(b.steeringCircuitBreaker).toBe("enforce");
	});

	it("l1 is the scaffolded default: harness planning, advisory negative evidence, pinned working files", () => {
		const b = resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l1-scaffolded" });
		expect(b.workingFiles).toBeDefined();
		expect(b.hideRefusedTools).toBe(false);
		expect(b.negativeEvidenceLevel).toBe("notes");
		expect(b.boardControl).toBe("managed");
	});

	it("l2 is model-led with a managed board; l3 is model-owned", () => {
		const guided = resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l2-guided" });
		expect(guided.control?.planning.owner).toBe("model");
		expect(guided.control?.planning.bootstrapBoard).toBe(true);
		expect(guided.boardControl).toBe("managed");
		const autonomous = resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l3-autonomous" });
		expect(autonomous.control?.planning.bootstrapBoard).toBe(false);
		expect(autonomous.boardControl).toBe("none");
		expect(autonomous.negativeEvidenceLevel).toBe("off");
	});

	it("explicit autonomy stamps provenance into the control", () => {
		const b = resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l2-guided", autonomySource: "job", provenance: { buildId: "xyz" } });
		expect(b.control?.autonomySource).toBe("job");
		expect(b.control?.provenance.buildId).toBe("xyz");
		expect(b.control?.provenance.providerId).toBe("p");
		expect(b.control?.provenance.modelId).toBe("m");
	});
});

describe("durable harness.control event", () => {
	it("is emitted before planning and parses back through the schema", async () => {
		const model: ModelPort = { complete: async () => ({ text: "done", toolCalls: [] }) };
		const tools: ToolPort = { specs: () => [], execute: async () => ({ ok: true, output: "" }) };
		const log = new MemoryEventLog(() => 1);
		const behavior = resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l1-scaffolded", provenance: { buildId: "test-build" } });
		const loop = new HarnessLoop({ runId: "r1", log, model, tools, behavior });
		await loop.run("go");
		const events = await log.read();
		const controlIdx = events.findIndex((e) => e.type === "harness.control");
		expect(controlIdx).toBeGreaterThanOrEqual(0);
		// Control lands ahead of the system prompt and user input — audit first.
		expect(controlIdx).toBeLessThan(events.findIndex((e) => e.type === "user.input"));
		const evt = events[controlIdx];
		if (evt?.type !== "harness.control") throw new Error("unreachable");
		expect(evt.control.autonomy).toBe("l1-scaffolded");
		expect(evt.control.provenance.buildId).toBe("test-build");
		expect(() => parseRunControl(JSON.parse(JSON.stringify(evt.control)))).not.toThrow();
	});
});

