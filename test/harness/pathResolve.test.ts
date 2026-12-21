import { describe, expect, it } from "vitest";
import { resolveExisting, resolveStepPaths } from "../../src/harness/tools/pathResolve";

const files = [
	"pom.xml",
	"src/main/java/com/threadestimator/ExcelReader.java",
	"src/main/java/com/threadestimator/Config.java",
	"src/test/java/com/threadestimator/ExcelReaderTest.java",
	"src/main/java/com/other/Config.java",
];

describe("fuzzy signal path resolution", () => {
	it("keeps exact paths and resolves a guessed directory by file name", () => {
		expect(resolveExisting("pom.xml", files)).toBe("pom.xml");
		expect(resolveExisting("src/main/java/excel/ExcelReader.java", files)).toBe("src/main/java/com/threadestimator/ExcelReader.java");
		expect(resolveExisting("ExcelReader.java", files)).toBe("src/main/java/com/threadestimator/ExcelReader.java");
		expect(resolveExisting("./src/main/java/excel/excelreader.java", files)).toBe("src/main/java/com/threadestimator/ExcelReader.java");
	});
	it("picks the candidate sharing the most trailing directories, and refuses to guess on a tie", () => {
		expect(resolveExisting("threadestimator/Config.java", files)).toBe("src/main/java/com/threadestimator/Config.java");
		expect(resolveExisting("Config.java", files)).toBeUndefined();
	});
	it("matches near-miss names with the same extension", () => {
		expect(resolveExisting("src/ExcelReaders.java", files)).toBe("src/main/java/com/threadestimator/ExcelReader.java");
		expect(resolveExisting("src/ExcelRaeder.java", files)).toBe("src/main/java/com/threadestimator/ExcelReader.java");
		expect(resolveExisting("src/ExcelReader.ts", files)).toBeUndefined();
		expect(resolveExisting("src/Totally.java", files)).toBeUndefined();
	});
	it("corrects step text and moves new files to the directory their siblings resolved to", () => {
		const { steps, corrected } = resolveStepPaths(
			[
				{ text: "Refactor src/main/java/excel/ExcelReader.java to stream", signal: { tool: "edit_file", path: "src/main/java/excel/ExcelReader.java" } },
				{ text: "Create src/main/java/excel/ExcelStreamingReader.java", signal: { tool: "write_file", path: "src/main/java/excel/ExcelStreamingReader.java" } },
				{ text: "Run mvn test", signal: { tool: "run_command", path: "mvn test" } },
			],
			files,
		);
		expect(corrected).toBe(2);
		expect(steps[0]!.signal!.path).toBe("src/main/java/com/threadestimator/ExcelReader.java");
		expect(steps[0]!.text).toBe("Refactor src/main/java/com/threadestimator/ExcelReader.java to stream");
		expect(steps[1]!.signal!.path).toBe("src/main/java/com/threadestimator/ExcelStreamingReader.java");
		expect(steps[2]!.signal!.path).toBe("mvn test");
	});
});
