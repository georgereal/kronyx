import { describe, expect, it } from "vitest";
import { continuousPlanningPolicy } from "../../src/harness/defaults/continuousPlanning";
import type { ModelPort } from "../../src/harness/core/contracts";

describe("continuousPlanningPolicy", () => {
	it("makes no model call and returns one bootstrap task carrying the ask verbatim", async () => {
		let called = false;
		const model: ModelPort = {
			async complete() {
				called = true;
				return { text: "{}", toolCalls: [] };
			},
		};
		const result = await continuousPlanningPolicy.plan(model, "Improve the Excel reader capability in this project.", { writable: true });
		expect(called).toBe(false);
		expect(result.continueIds).toEqual([]);
		expect(result.tasks).toHaveLength(1);
		expect(result.tasks[0]!.acceptance).toEqual({ kind: "none" });
		expect(result.tasks[0]!.title).toContain("Improve the Excel reader capability");
		expect(result.tasks[0]!.steps).toHaveLength(1);
		expect(result.tasks[0]!.steps[0]!.text).toMatch(/task_replace/);
		expect(result.tasks[0]!.steps[0]!.text).toMatch(/task_step_add/);
	});

	it("truncates a very long ask to a short title", async () => {
		const model: ModelPort = { async complete() { return { text: "", toolCalls: [] }; } };
		const longAsk = "x".repeat(200);
		const result = await continuousPlanningPolicy.plan(model, longAsk, { writable: true });
		expect(result.tasks[0]!.title.length).toBeLessThanOrEqual(80);
	});
});
