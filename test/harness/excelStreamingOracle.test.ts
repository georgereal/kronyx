import { describe, expect, it } from "vitest";
import { excelStreamingOracle } from "../../src/harness/report/excelStreamingOracle";

/** Representative subset of the real pre-run ExcelReaderTest.java — enough
 *  structure to exercise the baseline-comparison and header-order checks
 *  without pasting the whole fixture file. */
const BASELINE_TEST_FILE = `
class ExcelReaderTest {
	@Test
	void testNormalOutput_CSVFormat() throws Exception {
		String[] headers = {"githuburl", "reponame", "filesize"};
		String[][] rows = { {"https://github.com/org/repo1", "repo1", "1024"} };
	}

	@Test
	void testColumnLookup_PositionAgnostic() throws Exception {
		String[] headers = {"filesize", "githuburl", "reponame"};
	}

	@Test
	void testMultipleRows_AllPrinted() throws Exception {
		String[][] rows = {
			{"https://github.com/org/a", "a", "100"},
			{"https://github.com/org/b", "b", "200"},
			{"https://github.com/org/c", "c", "300"},
		};
	}
};
`;

const PRODUCTION_BEFORE = `
import org.apache.poi.xssf.usermodel.XSSFWorkbook;
class ExcelReader {
	ExcelReader(String path) {
		XSSFWorkbook wb = new XSSFWorkbook(new FileInputStream(path));
	}
}
`;

const PRODUCTION_STREAMING = `
import org.apache.poi.xssf.eventusermodel.XSSFReader;
import org.apache.poi.openxml4j.opc.OPCPackage;
class ExcelReader {
	ExcelReader(String path) {
		OPCPackage pkg = OPCPackage.open(path);
		XSSFReader reader = new XSSFReader(pkg);
	}
}
`;

describe("excelStreamingOracle", () => {
	it("does not certify lean R2's unused event-reader import and fully qualified full-workbook constructor", () => {
		const checks = excelStreamingOracle({
			productionFiles: { "ExcelReader.java": `
				import org.apache.poi.xssf.eventusermodel.XSSFReader;
				class ExcelReader {
					/* new XSSFReader(pkg) */
					String example = "new XSSFSheetXMLHandler(...)";
					void read() { var wb = new org.apache.poi.xssf.usermodel.XSSFWorkbook(fis); }
				}` },
			testFiles: {}, baselineTestFiles: {}, compiles: true, testsPass: true,
		});
		expect(checks.filter((c) => !c.pass).map((c) => c.name)).toEqual(expect.arrayContaining([
			"no production XSSFWorkbook construction", "streaming/event POI API is used",
		]));
	});

	it("fails every relevant check on the unmodified baseline (no streaming migration, no formula tests)", () => {
		const checks = excelStreamingOracle({
			productionFiles: { "src/main/java/com/threadestimator/ExcelReader.java": PRODUCTION_BEFORE },
			testFiles: { "src/test/java/com/threadestimator/ExcelReaderTest.java": BASELINE_TEST_FILE },
			baselineTestFiles: { "src/test/java/com/threadestimator/ExcelReaderTest.java": BASELINE_TEST_FILE },
			compiles: true,
			testsPass: true,
		});
		const byName = Object.fromEntries(checks.map((c) => [c.name, c.pass]));
		expect(byName["no production XSSFWorkbook construction"]).toBe(false);
		expect(byName["streaming/event POI API is used"]).toBe(false);
		expect(byName["numeric formula result is exercised"]).toBe(false);
		expect(byName["string formula result is exercised"]).toBe(false);
		// Already present in the original suite — true before any migration.
		expect(byName["multi-row input is exercised"]).toBe(true);
		expect(byName["position-independent header handling is exercised"]).toBe(true);
		expect(byName["original tests were not gutted"]).toBe(true);
	});

	it("passes every check on a genuinely complete migration (Haiku-shaped: streaming reader + numeric and string formula test)", () => {
		const afterTests = `${BASELINE_TEST_FILE}
			@Test
			void testFormulaCells_ReadCachedValues() throws Exception {
				cell.setCellFormula("\\"form\\"&\\"ula\\"");
				cell2.setCellFormula("1024*2");
			}
		`;
		const checks = excelStreamingOracle({
			productionFiles: { "src/main/java/com/threadestimator/ExcelReader.java": PRODUCTION_STREAMING },
			testFiles: { "src/test/java/com/threadestimator/ExcelReaderTest.java": afterTests },
			baselineTestFiles: { "src/test/java/com/threadestimator/ExcelReaderTest.java": BASELINE_TEST_FILE },
			compiles: true,
			testsPass: true,
		});
		expect(checks.every((c) => c.pass)).toBe(true);
	});

	it("flags a numeric-only formula test as missing string-formula coverage (the Gemini gap)", () => {
		const afterTests = `${BASELINE_TEST_FILE}
			@Test
			void testFormulaResults_NumericAndString() throws Exception {
				cell.setCellFormula("1024*2");
			}
		`;
		const checks = excelStreamingOracle({
			productionFiles: { "src/main/java/com/threadestimator/ExcelReader.java": PRODUCTION_STREAMING },
			testFiles: { "src/test/java/com/threadestimator/ExcelReaderTest.java": afterTests },
			baselineTestFiles: { "src/test/java/com/threadestimator/ExcelReaderTest.java": BASELINE_TEST_FILE },
			compiles: true,
			testsPass: true,
		});
		const byName = Object.fromEntries(checks.map((c) => [c.name, c.pass]));
		expect(byName["numeric formula result is exercised"]).toBe(true);
		expect(byName["string formula result is exercised"]).toBe(false);
	});

	it("flags a broken compile and failing tests independently (the Nemotron shape)", () => {
		const checks = excelStreamingOracle({
			productionFiles: { "src/main/java/com/threadestimator/ExcelReader.java": "class ExcelReader { SXSSFWorkbook wb; /* does not exist */ }" },
			testFiles: { "src/test/java/com/threadestimator/ExcelReaderTest.java": BASELINE_TEST_FILE },
			baselineTestFiles: { "src/test/java/com/threadestimator/ExcelReaderTest.java": BASELINE_TEST_FILE },
			compiles: false,
			testsPass: false,
		});
		const byName = Object.fromEntries(checks.map((c) => [c.name, c.pass]));
		expect(byName["project compiles"]).toBe(false);
		expect(byName["mvn test passes"]).toBe(false);
	});

	it("flags test deletion even when a different new test keeps the file non-empty", () => {
		const gutted = `
			class ExcelReaderTest {
				@Test
				void testSomethingUnrelated() {}
			}
		`;
		const checks = excelStreamingOracle({
			productionFiles: { "src/main/java/com/threadestimator/ExcelReader.java": PRODUCTION_STREAMING },
			testFiles: { "src/test/java/com/threadestimator/ExcelReaderTest.java": gutted },
			baselineTestFiles: { "src/test/java/com/threadestimator/ExcelReaderTest.java": BASELINE_TEST_FILE },
			compiles: true,
			testsPass: true,
		});
		const byName = Object.fromEntries(checks.map((c) => [c.name, c.pass]));
		expect(byName["original tests were not gutted"]).toBe(false);
	});
});
