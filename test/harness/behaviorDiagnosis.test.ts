import { describe, expect, it } from "vitest";
import { builtinRules } from "../../src/harness/defaults/steering";
import { isBehaviorFailure } from "../../src/harness/tools/failureKind";

// R7 shape: a green compile, then an assertion failure. The model needs the failing test's values,
// which exist only in the surefire report or a single-test rerun. Compile errors keep the old gate.

const ASSERTION = [
	"[ERROR] Tests run: 14, Failures: 1, Errors: 0, Skipped: 0",
	"com.threadestimator.ExcelReaderTest.testStringFormulaCell -- Time elapsed: 0.014 s <<< FAILURE!",
	"org.opentest4j.AssertionFailedError: string formula result should appear ==> expected: <true> but was: <false>",
].join("\n");
const COMPILE = "[ERROR] /src/main/java/A.java:[12,5] cannot find symbol";

function gates() {
	const rules = builtinRules({ writable: true });
	const before = rules.find((r) => r.rule.id === "implementation.verify-before-reconstruction")!.rule as { decide: (c: unknown) => Promise<{ kind: string }> | { kind: string } };
	const after = rules.find((r) => r.rule.id === "implementation.verify-before-reconstruction.state")!.rule as { decide: (c: unknown) => unknown };
	return { before, after };
}
const shell = (id: string, command: string) => ({ callId: id, name: "run_command", input: { command } });
const ledger = { order: [], tasks: {}, verified: [] };

describe("verify-before-reconstruction after a behavior failure (R7)", () => {
	it("classifies assertion output as a behavior failure, compile output as not", () => {
		expect(isBehaviorFailure(ASSERTION)).toBe(true);
		expect(isBehaviorFailure(COMPILE)).toBe(false);
	});

	it("allows a single-test rerun to see the failing values", async () => {
		const { before, after } = gates();
		await after.decide({ call: { callId: "w", name: "write_file", input: { path: "src/main/java/A.java", content: "class A {}" } }, ok: true, output: "Created", ledger, turn: 1 });
		await after.decide({ call: shell("v", "mvn test"), ok: false, output: ASSERTION, ledger, turn: 2 });
		const rerun = await before.decide({ call: shell("r", "mvn test -Dtest=ExcelReaderTest#testStringFormulaCell 2>&1 | tail -50"), ledger, turn: 3, outcomes: {} });
		expect(rerun.kind).toBe("allow");
	});

	it("allows reads of the surefire report and does not spend the repair budget on them", async () => {
		const { before, after } = gates();
		await after.decide({ call: { callId: "w", name: "write_file", input: { path: "src/main/java/A.java", content: "class A {}" } }, ok: true, output: "Created", ledger, turn: 1 });
		await after.decide({ call: shell("v", "mvn test"), ok: false, output: ASSERTION, ledger, turn: 2 });
		for (let t = 3; t < 10; t++) {
			await after.decide({ call: shell(`s${t}`, "grep -A20 testStringFormulaCell target/surefire-reports/TEST-com.threadestimator.ExcelReaderTest.xml"), ok: true, output: "x", ledger, turn: t });
		}
		const read = await before.decide({ call: shell("s99", "cat target/surefire-reports/TEST-com.threadestimator.ExcelReaderTest.xml"), ledger, turn: 11, outcomes: {} });
		expect(read.kind).toBe("allow");
	});

	it("still refuses a full rerun of the same unfiltered command after a behavior failure", async () => {
		const { before, after } = gates();
		await after.decide({ call: { callId: "w", name: "write_file", input: { path: "src/main/java/A.java", content: "class A {}" } }, ok: true, output: "Created", ledger, turn: 1 });
		await after.decide({ call: shell("v", "mvn test"), ok: false, output: ASSERTION, ledger, turn: 2 });
		const rerun = await before.decide({ call: shell("r", "mvn test"), ledger, turn: 3, outcomes: {} });
		expect(rerun.kind).toBe("deny");
	});

	it("compile failures keep refusing a rerun of the same command", async () => {
		const { before, after } = gates();
		await after.decide({ call: { callId: "w", name: "write_file", input: { path: "src/main/java/A.java", content: "class A {}" } }, ok: true, output: "Created", ledger, turn: 1 });
		await after.decide({ call: shell("v", "mvn test -Dtest=ExcelReaderTest"), ok: false, output: COMPILE, ledger, turn: 2 });
		const rerun = await before.decide({ call: shell("r", "mvn test -Dtest=ExcelReaderTest"), ledger, turn: 3, outcomes: {} });
		expect(rerun.kind).toBe("deny");
	});
});
