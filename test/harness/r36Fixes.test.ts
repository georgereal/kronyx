// nemotron adv-rules-full-r36-b: the JUnit task (t1_r8) depended on t1, the argument-parsing task, which never closed
// while its functional checks failed. So the tests task never started and its step stayed pending even with the test
// file written. The tests task now starts with the code and closes only on its own test check (a test run after the
// latest edit that passed with the test in it). Tests come first when the model writes them first (TDD).
import { describe, expect, it } from "vitest";
import { planGaps, repairPlan, splitPlan } from "../../src/harness/planning/planChecks";
import { asksForTests, isTestWritingStep } from "../../src/harness/tools/requirementCheck";

const reqs = [
	{ id: "r1", text: "Accept multiple input files (.csv or .xlsx)" },
	{ id: "r8", text: "Add JUnit tests for dedupe and sorting" },
];
const tests = { isTestsRequirement: (t: string) => asksForTests(t) || isTestWritingStep(t), isTestStep: isTestWritingStep };
const codeTask = () => ({
	id: "t1",
	title: "Implement",
	covers: ["r1", "r8"],
	dependsOn: [] as string[],
	checks: [] as never[],
	acceptance: { kind: "none" as const },
	steps: [
		{ text: "Rewrite ThreadEstimator.java main to parse CLI args and read CSV/XLSX inputs" },
		{ text: "Write JUnit tests in ThreadEstimatorTest.java for dedupe and sorting", signal: { tool: "write_file", path: "src/test/java/com/x/ThreadEstimatorTest.java" } },
	],
});

describe("r36: the tests task does not wait for the code task to close", () => {
	it("splitPlan gives the tests task its own check and no dependency on the code task", () => {
		let n = 0;
		const out = splitPlan(reqs as never, [codeTask()] as never, (b) => `${b}${++n > 1 ? n : ""}`, tests.isTestsRequirement, isTestWritingStep, "src/main/java/com/x/ThreadEstimator.java");
		const own = out.tasks.find((t) => t.id !== "t1" && t.covers?.includes("r8"))!;
		expect(own).toBeTruthy();
		expect(own.dependsOn).not.toContain("t1");
		expect(own.checks).toEqual([{ kind: "test", file: "src/test/java/com/x/ThreadEstimatorTest.java", name: "*" }]);
	});

	it("repairPlan does not add the code dependency back to a test-only task", () => {
		let n = 0;
		const split = splitPlan(reqs as never, [codeTask()] as never, (b) => `${b}${++n > 1 ? n : ""}`, tests.isTestsRequirement, isTestWritingStep, "src/main/java/com/x/ThreadEstimator.java");
		const repaired = repairPlan(reqs as never, split.tasks, tests);
		const own = repaired.tasks.find((t) => t.id !== "t1" && t.covers?.includes("r8"))!;
		expect(own.dependsOn).not.toContain("t1");
		expect(repaired.repairs.join(" ")).not.toMatch(/writes tests, so it now depends on/);
	});

	it("planGaps does not flag a test-only task for lacking a code dependency", () => {
		let n = 0;
		const split = splitPlan(reqs as never, [codeTask()] as never, (b) => `${b}${++n > 1 ? n : ""}`, tests.isTestsRequirement, isTestWritingStep, "src/main/java/com/x/ThreadEstimator.java");
		const gaps = planGaps(reqs.map((r) => ({ ...r, checks: [] })) as never, split.tasks as never, () => true);
		expect(gaps.join(" ")).not.toMatch(/depends on none of the tasks that write the code/);
	});
});
