import { describe, expect, it } from "vitest";
import { describeOpenWork } from "../../src/harness/core/taskLedger";
import type { Ledger } from "../../src/harness/core/taskLedger";

const ledger = {
	order: ["t1", "t2", "t3"],
	tasks: {
		t1: { id: "t1", runId: "r", title: "Keep CSV output formatting", status: "in_progress", dependsOn: [], acceptance: { kind: "none" },
			steps: [{ id: "s1", text: "Fix formatFilesize so 100 KB stays 100.00 KB", status: "done" }, { id: "s2", text: "Update the CSV reader test expectations", status: "pending" }] },
		t2: { id: "t2", runId: "r", title: "Add CSV input path", status: "pending", dependsOn: [], acceptance: { kind: "none" },
			steps: [{ id: "s1", text: "Accept an optional path argument in ThreadEstimator.main", status: "in_progress" }] },
		t3: { id: "t3", runId: "r", title: "Finished", status: "done", dependsOn: [], acceptance: { kind: "none" }, steps: [] },
	},
} as unknown as Ledger;

describe("describeOpenWork", () => {
	it("names each open task by title with its unsettled step text, not by id", () => {
		const out = describeOpenWork(ledger, "r").join("\n");
		expect(out).toContain('- "Keep CSV output formatting"');
		expect(out).toContain("    - Update the CSV reader test expectations");
		expect(out).not.toContain("Fix formatFilesize");
		expect(out).toContain('- "Add CSV input path"');
		expect(out).toContain("    - Accept an optional path argument in ThreadEstimator.main");
		expect(out).not.toMatch(/\bt[123]\b|\bs[12]\b/);
		expect(out).not.toContain("Finished");
	});
});
