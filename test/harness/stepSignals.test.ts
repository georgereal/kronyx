import { describe, expect, it } from "vitest";
import { inferStepSignal } from "../../src/harness/planning/stepSignals";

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
