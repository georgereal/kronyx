/** Fixes from the first graded run (nemotron tiers-r1 java-slug): a small library task whose only evidence is its tests. */
import { describe, expect, it } from "vitest";
import { ANY_TEST, NOT_WORKED_ON, NO_TEST_SHOWS, judgeRequirement, type CheckContext } from "../../src/harness/tools/completionChecks";
import { checksThatOnlyBuild, withSuiteChecks } from "../../src/harness/planning/planChecks";
import { parsePlanText } from "../../src/harness/planning/planText";
import { runsTests } from "../../src/harness/tools/requirementCheck";
import { extractRequirements } from "../../src/harness/tools/requirements";
import type { Task } from "../../src/harness/core/contracts/tasks";

const ASK = "Add `slug`.\n1. Letters are in lower case.\n2. A null title gives an empty text.\nAdd JUnit tests for both points. `Titles.shorten` stays as it is.\nDone means: `mvn test` passes.";

describe("the request", () => {
	it("text after the list is not part of its last item, and its tests are a requirement", () => {
		const items = extractRequirements(ASK).filter((r) => r.id !== "done");
		expect(items.map((r) => r.text.split("\n")[0])).toEqual(["Letters are in lower case.", "A null title gives an empty text.", expect.stringContaining("JUnit tests")]);
		expect(items[1]!.text).not.toContain("JUnit");
	});
	it("knows a test run in each stack", () => {
		for (const c of ["mvn test", "./gradlew test", "npm test", "node --test", "python3 -m unittest", "python3 -m pytest -q"]) expect([c, runsTests(c)]).toEqual([c, true]);
		for (const c of ["mvn test-compile", "node src/index.js", "python3 -m http.server"]) expect([c, runsTests(c)]).toEqual([c, false]);
	});
});

describe("the plan", () => {
	it("items under a line ending in a colon are parts of that step", () => {
		const plan = parsePlanText("TASK 1: slug\nCOVERS: r1, r2\nDO: Write tests for:\n- mixed punctuation\n- null", { args: true, program: "Titles" })!;
		expect(plan.tasks).toHaveLength(1);
		expect(plan.tasks[0]!.steps.map((s) => s.text).join("\n")).toMatch(/tests for: mixed punctuation; null/);
	});
	it("a run check that only builds is a build check; what nothing shows gets the project's tests", () => {
		const reqs = extractRequirements(ASK).map((r) => ({ ...r, protects: [] }));
		const tasks = [{ id: "t1", title: "slug", covers: ["r1", "r2"], dependsOn: [], steps: [], checks: [{ kind: "run" as const, command: "mvn test", expect: ["BUILD SUCCESS"] }] }];
		const built = checksThatOnlyBuild(tasks);
		expect(built.tasks[0]!.checks).toEqual([{ kind: "build", command: "mvn test" }]);
		const suite = withSuiteChecks(reqs, built.tasks, (t) => /JUnit/.test(t));
		expect(suite.given).toEqual(["r1", "r2"]);
		expect(suite.tasks[0]!.checks).toContainEqual({ kind: "test", file: ANY_TEST, name: ANY_TEST });
	});
});

describe("the project's tests as evidence", () => {
	const task = { id: "t1", title: "slug", covers: ["r1"], status: "in_progress", steps: [], dependsOn: [], evidence: [], acceptance: { kind: "none" }, checks: [{ kind: "test", file: ANY_TEST, name: ANY_TEST }] } as unknown as Task;
	const requirement = { id: "r1", text: "Letters are in lower case.", checks: [], protects: [] };
	const TEST = "src/test/java/x/TitlesTest.java";
	const ctx = (o: Partial<CheckContext>): CheckContext => ({
		runs: [{ seq: 5, command: "mvn test", ok: true, output: "Tests run: 2, Failures: 0, Errors: 0\nBUILD SUCCESS", masked: false }],
		lastEditSeq: 3, readFile: (f: string) => (f === TEST ? "import org.junit.jupiter.api.Test;\nclass TitlesTest {\n  @Test void a() { assertEquals(1, 1); }\n}" : undefined),
		runResult: () => undefined, testsWritten: true, writtenTests: [TEST], testsAsked: true, hasTestCommand: true, workedOn: () => true, ...o,
	}) as CheckContext;
	const judge = (o: Partial<CheckContext>) => judgeRequirement(requirement, [task], ctx(o));
	it("green tests with one written in the run show it", () => expect(judge({}).status).toBe("met"));
	it("stays open before the task was worked on, without a test, and after an edit", () => {
		expect(judge({ workedOn: () => false })).toMatchObject({ status: "open", reason: NOT_WORKED_ON });
		expect(judge({ writtenTests: [] })).toMatchObject({ status: "open", reason: NO_TEST_SHOWS });
		expect(judge({ lastEditSeq: 9 }).status).toBe("open");
	});
	it("a red suite never shows it", () => {
		expect(judge({ runs: [{ seq: 5, command: "mvn test", ok: false, output: "Tests run: 2, Failures: 1, Errors: 0\nBUILD FAILURE", masked: false }] }).status).not.toBe("met");
	});
});
