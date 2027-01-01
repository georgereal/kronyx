import { describe, expect, it } from "vitest";
import { judgeRequirement, type CheckContext } from "../../src/harness/tools/completionChecks";
import { NOT_THERE, statedNames } from "../../src/harness/tools/requestNames";
import { standingWrites, stuckBuild } from "../../src/context/adapters/harnessProjection";
import { failureFinding } from "../../src/context/ingest/testFailures";
import { failedTests } from "../../src/context/ingest/testFailures";
import { lambdaShapeHint } from "../../src/languages/java/lambdaShape";
import type { HarnessState } from "../../src/harness/core/projections";

const ctx = (o: Partial<CheckContext> = {}): CheckContext => ({ runs: [{ seq: 9, command: "mvn -q test", ok: true, output: "", masked: false }], lastEditSeq: 5, readFile: () => undefined, runResult: () => undefined, workedOn: () => true, testsAsked: false, ...o } as CheckContext);
const task = { id: "t2", covers: ["r2"], checks: [{ kind: "test" as const, file: "*", name: "*" }], status: "in_progress" as const, origin: "model" as never };
const req = { id: "r2", checks: [], text: "`Totals.sum` returns a `List<Money>`." };

describe("nemotron tiers-r9-java-billing", () => {
	it("green old tests do not close what the code contradicts", () => {
		expect(judgeRequirement(req, [task], ctx()).status).toBe("met");
		const v = judgeRequirement(req, [task], ctx({ notThere: () => "`Totals.sum` returns `long`" }));
		expect(v.status).toBe("open");
		expect(v.reason.startsWith(NOT_THERE)).toBe(true);
	});
	it("an edit taken back is no work, and neither is taking it back", () => {
		const tool = (seq: number, name: string) => ({ kind: "tool", seq, name, ok: true, callId: String(seq), output: "" });
		const state = { messages: [tool(1, "edit_file"), tool(3, "edit_file"), tool(5, "undo_edit"), tool(7, "write_file")] } as unknown as HarnessState;
		// 4 is the harness's own import on top of 3.
		const writes = [1, 3, 4, 5].map((seq) => ({ seq, path: "A.java" })).concat([{ seq: 7, path: "B.java" }]);
		expect(standingWrites(state, writes).map((w) => w.seq)).toEqual([1, 7]);
	});
	it("amounts in plain quotes are examples; words are not", () => {
		expect(statedNames('written in the invoice\'s own currency ("12.50 USD"), or "not found"').examples).toEqual(["12.50 USD"]);
	});
	it("two texts of several lines are shown whole, with the line where they part", () => {
		const out = "[ERROR] Failures: \n[ERROR]   BillingTest.month:36 expected: <Invoices of 2024-03\n1  Ann  119.00 EUR\nTotal 169.00 EUR\n> but was: <Invoices of 2024-03\n119.00 EUR\nTotal 169.00 EUR\n>\n[ERROR] Tests run: 4, Failures: 1, Errors: 0, Skipped: 0";
		const said = failureFinding(failedTests(out)[0]!, undefined, { right: false, asks: () => undefined });
		expect(said).toContain("they part at line 2: expected `1  Ann  119.00 EUR`, but the code gave `119.00 EUR`");
		expect(said).toContain("3. Total 169.00 EUR");
	});
});

const WS = "/w/src/main/java/b/";
const build = (seq: number, files: string[]) => ({ seq, command: "mvn -q test-compile", ok: false, output: files.map((f) => `[ERROR] ${WS}${f}.java:[3,8] b.${f} is not abstract and does not override abstract method tax(long,java.time.LocalDate) in b.TaxRule`).join("\n") });
const stuckState = (builds: unknown[]) => ({ messages: builds.map((b) => ({ kind: "assistant", seq: (b as { seq: number }).seq - 0.5, text: "", toolCalls: [] })), verdicts: [], harnessBuilds: builds, ledger: { order: [], tasks: {} } }) as unknown as HarnessState;

describe("the classes of one changed interface, mended one a turn", () => {
	it("is progress while the errors get fewer, and stuck when they do not", () => {
		const going = stuckBuild(stuckState([build(1, ["A", "B", "C", "D"]), build(2, ["B", "C", "D"]), build(3, ["C", "D"]), build(4, ["D"])]), new Map());
		expect(going?.attempts).toBe(1);
		const stays = stuckBuild(stuckState([build(1, ["A", "D"]), build(2, ["D"]), build(3, ["D"]), build(4, ["D"])]), new Map());
		expect(stays?.attempts).toBe(3);
	});
	const rule = "package b;\npublic interface TaxRule {\n    long tax(long net, LocalDate date);\n}\n";
	const hint = (src: string, text = rule) => lambdaShapeHint("incompatible types: incompatible parameter types in lambda expression", 30, src, [{ path: "src/main/java/b/TaxRule.java", text }]);
	it("a lambda gets the parameter its interface has now", () => {
		expect(hint("TaxRule half = net -> net / 2;")).toContain("`TaxRule.tax(long net, LocalDate date)` (TaxRule.java line 3) takes 2 parameters, and the lambda on line 30 has 1. Change line 30 to `TaxRule half = (net, date) -> net / 2;`");
		expect(hint("TaxRule half = (long n) -> n / 2;")).toContain("(n, date) -> n / 2;");
		expect(hint("TaxRule half = (a, b, c) -> a;")).toContain("the same number of parameters");
	});
	it("says nothing where it cannot know", () => {
		expect(hint("rules.add(net -> net / 2);")).toBeUndefined();
		expect(hint("TaxRule half = net -> net / 2;", rule.replace("}\n", "    long other(int a);\n}\n"))).toBeUndefined();
	});
});

it("new tests in another file count for a name only the plan made up; adapted ones do not", () => {
	const t = { id: "t5", covers: ["r5"], checks: [{ kind: "test" as const, file: "src/test/java/b/ExportTest.java", name: "somethingNobodyWrites" }], status: "in_progress" as const, origin: "model" as never };
	const r5 = { id: "r5", checks: [], text: "Add JUnit tests for Pricing." };
	const c = (writtenTests: string[]) => ctx({ testsAsked: true, testsWritten: writtenTests.length > 0, writtenTests, hasTestCommand: true, readFile: () => "class ExportTest { @Test void csv() { assertEquals(1, x()); } }" });
	expect(judgeRequirement(r5, [t], c(["src/test/java/b/PricingTest.java"])).status).toBe("met");
	expect(judgeRequirement(r5, [t], c([])).status).toBe("open");
});
