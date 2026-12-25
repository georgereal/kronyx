import { describe, expect, it } from "vitest";
import { inferStepSignal, normalizeStepSignals } from "../../src/harness/planning/stepSignals";

describe("implementation step signal inference", () => {
	it("keeps backticked command inference", () => {
		expect(inferStepSignal("Run `mvn clean compile` to verify")).toEqual({ tool: "run_command", path: "mvn clean compile" });
	});

	it("infers bare verification commands without trailing English prose", () => {
		expect(inferStepSignal("mvn -q -DskipTests compile succeeds; confirm no XSSFWorkbook construction remains")).toEqual({ tool: "run_command", path: "mvn -q -DskipTests compile" });
		expect(inferStepSignal("Run mvn -q test and report pass counts")).toEqual({ tool: "run_command", path: "mvn -q test" });
		expect(inferStepSignal("Verify with npm run build")).toEqual({ tool: "run_command", path: "npm run build" });
	});

	it("resolves class-style implementation targets through sibling plan file mentions", () => {
		const context = [
			"Read src/main/java/com/threadestimator/ExcelReader.java and src/test/java/com/threadestimator/ExcelReaderTest.java to pin the public surface",
			"Replace `new XSSFWorkbook(fis)` in ExcelReader.read() with a streaming path",
		].join("\n");
		expect(inferStepSignal("Replace `new XSSFWorkbook(fis)` in ExcelReader.read() with a streaming path", context)).toEqual({
			tool: "edit_file",
			path: "src/main/java/com/threadestimator/ExcelReader.java",
		});
		expect(inferStepSignal("Implement streaming read in ExcelReader with cached formula values", context)).toEqual({
			tool: "edit_file",
			path: "src/main/java/com/threadestimator/ExcelReader.java",
		});
	});

	it("does not invent workspace paths for library classes absent from the plan", () => {
		expect(inferStepSignal("Replace new XSSFWorkbook usage with a streaming XSSFReader path")).toBeUndefined();
	});

	it("read-shaped file steps infer read evidence, not write evidence", () => {
		expect(inferStepSignal("Read src/main/java/com/threadestimator/ExcelReader.java to pin the public surface")).toEqual({
			tool: "read_file",
			path: "src/main/java/com/threadestimator/ExcelReader.java",
		});
	});
	it("resolves generic test-update steps only when one test file is in evidence", () => {
		const context = "src/main/java/com/threadestimator/ExcelReader.java\nsrc/test/java/com/threadestimator/ExcelReaderTest.java";
		expect(inferStepSignal("Add/update tests for multi-row input and numeric/string formula results", context)).toEqual({
			tool: "write_file",
			path: "src/test/java/com/threadestimator/ExcelReaderTest.java",
		});
		expect(inferStepSignal("Add/update tests", "src/a.test.ts\nsrc/b.test.ts")).toBeUndefined();
	});

	it("does not treat an implementation step mentioning the read() API as a read step", () => {
		const context = "src/main/java/com/threadestimator/ExcelReader.java";
		expect(inferStepSignal("Route ExcelReader.read() through the streaming path; keep the public API unchanged", context)).toEqual({
			tool: "edit_file",
			path: "src/main/java/com/threadestimator/ExcelReader.java",
		});
	});

});

describe("normalizeStepSignals", () => {
	it("a step that opens with a behavior verb is code to write: its read signal becomes a write (nemotron v10-plan-r4)", () => {
		const file = "src/main/java/com/threadestimator/ThreadEstimator.java";
		const { steps } = normalizeStepSignals([
			{ text: "Parse CLI args: file paths, --sort=size|name, --top=N, --format=csv", signal: { tool: "read_file", path: file } },
			{ text: "Skip malformed rows with a message to stderr", signal: { tool: "read_file", path: file } },
			{ text: "Read ThreadEstimator.java to see how args are parsed", signal: { tool: "read_file", path: file } },
		]);
		expect(steps.map((st) => st.signal?.tool)).toEqual(["write_file", "write_file", "read_file"]);
		expect(steps[0]!.signal?.path).toBe(file);
	});

	// The exact inv2 shape from the solar streaming eval: implementation steps
	// planned with read signals → reads auto-closed the board at zero writes.
	const inv2 = [
		{ id: "s1", text: "Implement streaming/event-based (XSSF SAX) read path", signal: { tool: "read_file" } },
		{ id: "s2", text: "Read cached formula results preserving numeric and string behavior", signal: { tool: "read_file" } },
		{ id: "s3", text: "Preserve existing output format and public read API", signal: { tool: "read_file" } },
		{ id: "s4", text: "Add/update tests covering multi-row input and numeric/string formula results", signal: { tool: "read_file", path: "ExcelReaderTest.java" } },
		{ id: "s5", text: "Run mvn compile and mvn test" },
	];

	it("rewrites read-shaped signals on implementation steps and restores the verification command", () => {
		const { steps, normalized } = normalizeStepSignals(inv2);
		expect(normalized).toBe(5);
		expect(steps.slice(0, 4).every((s) => s.signal?.tool === "write_file")).toBe(true);
		// A path survives only when it names a file.
		expect(steps[3]!.signal).toEqual({ tool: "write_file", path: "ExcelReaderTest.java" });
		expect(steps[4]!.signal).toEqual({ tool: "run_command", path: "mvn test" });
	});

	it("takes the last command when the step names two", () => {
		const { steps } = normalizeStepSignals([{ id: "s", text: "Run mvn compile and mvn test", signal: { tool: "search_files" } }]);
		expect(steps[0]!.signal).toEqual({ tool: "run_command", path: "mvn test" });
	});

	it("keeps investigation steps' read signals and signal-free implementation steps signal-free", () => {
		const { steps, normalized } = normalizeStepSignals([
			{ id: "s1", text: "Inspect the ExcelReader implementation and its read API", signal: { tool: "read_file", path: "ExcelReader.java" } },
			{ id: "s2", text: "Rework the read path to stream rows" },
			{ id: "s3", text: "Implement the streaming reader", signal: { tool: "edit_file", path: "ExcelReader.java" } },
		]);
		expect(normalized).toBe(0);
		expect(steps[0]!.signal?.tool).toBe("read_file");
		expect(steps[1]!.signal).toBeUndefined();
		expect(steps[2]!.signal?.tool).toBe("edit_file");
	});

	it("drops read-signal paths that are not file paths", () => {
		const { steps } = normalizeStepSignals([{ id: "s", text: "Implement the streaming API", signal: { tool: "read_file", path: "src/main/java" } }]);
		expect(steps[0]!.signal).toEqual({ tool: "write_file" });
	});

	it("is a no-op in read-only runs", () => {
		const { steps, normalized } = normalizeStepSignals(inv2, { writable: false });
		expect(normalized).toBe(0);
		expect(steps[0]!.signal?.tool).toBe("read_file");
	});
});

describe("command trimming on supplied run_command signals", () => {
	it("trims a goal clause off a supplied run_command path", () => {
		const { steps, normalized } = normalizeStepSignals([
			{ id: "s", text: "Run mvn compile then mvn test until both pass", signal: { tool: "run_command", path: "mvn test until both pass" } },
		]);
		expect(normalized).toBe(1);
		expect(steps[0]!.signal).toEqual({ tool: "run_command", path: "mvn test" });
	});

	it("keeps the last command when the text names two and a goal follows", () => {
		const { steps } = normalizeStepSignals([
			{ id: "s", text: "Run mvn compile and mvn test to verify", signal: { tool: "run_command", path: "mvn compile" } },
		]);
		expect(steps[0]!.signal).toEqual({ tool: "run_command", path: "mvn test" });
	});

	it("backticked commands pick the last runner", () => {
		const { steps } = normalizeStepSignals<{ id: string; text: string; signal?: { tool: string; path?: string } }>([
			{ id: "s", text: "run `npm run build` then `npm test`" },
		]);
		expect(steps[0]!.signal).toEqual({ tool: "run_command", path: "npm test" });
	});
});

describe("step signal follows the step's leading verb", () => {
	it("an execution step that mentions a source file and a read-like word gets no read signal", () => {
		// Regression: solar v9 t40/s3 "Run the real CLI end-to-end: java -cp … ThreadEstimator.java … read …" got read_file on
		// ThreadEstimator.java, and a read from turn 2 closed it as if the CLI had been run.
		const text = "Run the real CLI end-to-end against src/main/java/com/threadestimator/ThreadEstimator.java and read the output";
		expect(inferStepSignal(text)?.tool).not.toBe("read_file");
	});

	it("a step that starts with a read verb still gets a read signal", () => {
		expect(inferStepSignal("Read src/main/java/com/threadestimator/ThreadEstimator.java to map the pipeline")?.tool).toBe("read_file");
	});
});
