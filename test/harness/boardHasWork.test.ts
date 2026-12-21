import { describe, expect, it } from "vitest";
import { boardHasWork } from "../../src/context/adapters/harnessProjection";

/* csv-solar-v16 seq 246–330: a fully green board was told "The board has no step that
 * changes code yet" because boardHasWork skipped done tasks, so the model added tasks it did not need. */
describe("boardHasWork counts done write work", () => {
	const state = (status: string, stepStatus: string) => ({
		ledger: {
			tasks: {
				t1: {
					id: "t1",
					status,
					origin: "plan",
					steps: [{ id: "s1", status: stepStatus, signal: { tool: "write_file", path: "src/A.java" } }],
				},
			},
		},
	});

	it("a done task with a done write step is still work", () => {
		expect(boardHasWork(state("done", "done") as never, ["t1"])).toBe(true);
	});

	it("a stale task is not work", () => {
		expect(boardHasWork(state("stale", "pending") as never, ["t1"])).toBe(false);
	});
});
