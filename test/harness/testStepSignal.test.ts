import { describe, expect, it } from "vitest";
import { plausibleSignalHits } from "../../src/harness/core/taskLedger";
import { normalizeStepSignals } from "../../src/harness/planning/stepSignals";

const text = "Add JUnit tests covering multi-row CSV input";
const sig = { tool: "write_file", path: "src/main/java/com/threadestimator/ThreadEstimator.java" };

describe("test-writing steps", () => {
	it("a test-file write serves the step even when the planner named a source file", () => {
		expect(plausibleSignalHits(sig, text, { name: "write_file", input: { path: "src/test/java/com/threadestimator/CSVReaderTest.java", content: "" } })).toBe(true);
		expect(plausibleSignalHits(sig, text, { name: "edit_file", input: { path: "src/test/java/com/threadestimator/CSVReaderTest.java", edits: [] } })).toBe(true);
	});

	it("a source-file write never serves a test-writing step", () => {
		expect(plausibleSignalHits({ tool: "write_file" }, text, { name: "write_file", input: { path: "src/main/java/com/threadestimator/CSVReader.java", content: "" } })).toBe(false);
	});

	it("normalization drops the guessed source path from a test-writing step", () => {
		const { steps, normalized } = normalizeStepSignals([{ text, signal: sig }]);
		expect(steps[0]!.signal).toEqual({ tool: "write_file" });
		expect(normalized).toBe(1);
	});

	it("normalization keeps a path that already names a test file", () => {
		const keep = { tool: "write_file", path: "src/test/java/com/x/FooTest.java" };
		expect(normalizeStepSignals([{ text, signal: keep }]).steps[0]!.signal).toEqual(keep);
	});
});

describe("run_command signals", () => {
	it("a prose step signal becomes any run_command (r25b: 'mvn test + program on repos.csv prints expected rows')", () => {
		const { steps } = normalizeStepSignals([{ text: "Run the program", signal: { tool: "run_command", path: "mvn test + program on repos.csv prints expected rows" } }]);
		expect(steps[0]!.signal).toEqual({ tool: "run_command" });
	});

	it("a real command signal is kept", () => {
		const keep = { tool: "run_command", path: "mvn test" };
		expect(normalizeStepSignals([{ text: "Run `mvn test`", signal: keep }]).steps[0]!.signal).toEqual(keep);
	});
});

describe("invented write-tool names", () => {
	it("create_file and str_replace become write_file, keeping the path (r25c t1/t2)", () => {
		const { steps } = normalizeStepSignals([
			{ text: "Create CSVReader class", signal: { tool: "create_file", path: "src/main/java/com/threadestimator/CSVReader.java" } },
			{ text: "Wire the CLI arg", signal: { tool: "str_replace", path: "src/main/java/com/threadestimator/ThreadEstimator.java" } },
		]);
		expect(steps[0]!.signal).toEqual({ tool: "write_file", path: "src/main/java/com/threadestimator/CSVReader.java" });
		expect(steps[1]!.signal).toEqual({ tool: "write_file", path: "src/main/java/com/threadestimator/ThreadEstimator.java" });
	});

	it("known write tools and read tools are untouched", () => {
		const edit = { tool: "edit_file", path: "a.java" };
		const read = { tool: "read_file", path: "a.java" };
		const out = normalizeStepSignals([{ text: "Edit a", signal: edit }, { text: "Read a", signal: read }]).steps;
		expect(out[0]!.signal).toEqual(edit);
		expect(out[1]!.signal).toEqual(read);
	});
});
