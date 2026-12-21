import { describe, expect, it } from "vitest";
import { compilesTestSources, isTestSourcePath, verificationSegment } from "../../src/harness/tools/verification";

// Regression: eval csv-nemotron r10 — a green `mvn -q compile` was shown as covering a test-file edit it never compiled.
describe("test-source coverage of build commands", () => {
	it("main-only goals do not compile tests", () => {
		expect(compilesTestSources("mvn -q compile 2>&1")).toBe(false);
		expect(compilesTestSources("cd app && mvn clean compile")).toBe(false);
	});
	it("goals that run or package the test tree do compile tests", () => {
		expect(compilesTestSources("mvn -q test 2>&1")).toBe(true);
		expect(compilesTestSources("mvn clean test")).toBe(true);
		expect(compilesTestSources("./mvnw verify")).toBe(true);
	});
	it("unknown build tools make no coverage claim", () => {
		expect(compilesTestSources("npm run build")).toBeUndefined();
	});
	it("a compound command is classified by its verification segment", () => {
		expect(verificationSegment("cd app && git checkout -- src/test/A.java 2>/dev/null; mvn -q compile 2>&1")).toBe("mvn -q compile 2>&1");
	});
	it("recognizes test source paths", () => {
		expect(isTestSourcePath("src/test/java/com/x/CSVReaderTest.java")).toBe(true);
		expect(isTestSourcePath("web/src/foo.test.ts")).toBe(true);
		expect(isTestSourcePath("src/main/java/com/x/CSVReader.java")).toBe(false);
	});
});
