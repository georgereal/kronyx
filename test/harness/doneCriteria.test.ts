import { describe, expect, it } from "vitest";
import { doneCriteriaRules, extractForbiddenIds } from "../../src/harness/defaults/doneCriteria";

const TASK =
	"Improve the Excel reader capability in this project. Rework xlsx reading so rows are streamed or processed iteratively for large sheets instead of loading the whole workbook into memory. Formula cells must be read as cached/evaluated values rather than formula text or blanks, preserving numeric and string behavior. Preserve the existing output format, the public read API, and position-independent githuburl, reponame, and filesize header handling. Use Apache POI streaming/XSSF event reader APIs or an equivalent row-event implementation. Add or update tests covering multi-row input and numeric/string formula results. Done means the production read path no longer constructs a full XSSFWorkbook, formula handling is correct, mvn compile succeeds, and mvn test passes.";

const ledger = {} as never;

describe("extractForbiddenIds", () => {
	it("extracts XSSFWorkbook from the ThreadEstimator task text", () => {
		const out = extractForbiddenIds(TASK);
		expect(out.map((f) => f.id)).toContain("XSSFWorkbook");
	});

	it("returns nothing for tasks with no subtractive code criteria", () => {
		expect(extractForbiddenIds("Fix the login form and add a test.")).toEqual([]);
		expect(extractForbiddenIds("Build a report, run the tests, and verify.")).toEqual([]);
	});

	it("plain English nouns never become identifiers", () => {
		expect(extractForbiddenIds("The import must not use the workbook or memory.")).toEqual([]);
	});
});

describe("doneCriteriaRules", () => {
	const runCmd = (command: string) => ({ name: "run_command", input: { command } });

	it("notes the criterion after a green verification when the probe still finds the symbol", async () => {
		const [reg] = doneCriteriaRules({
			referenceProbe: { referencedBy: async () => ["src/main/java/com/x/ExcelReader.java"] },
		});
		const out = await (reg.rule as { decide: (ctx: never) => Promise<{ kind: string; text?: string }> }).decide({
			call: runCmd("mvn test"),
			ok: true,
			output: "Tests run: 4, Failures: 0",
			ledger,
			firstUserInput: TASK,
		} as never);
		expect(out.kind).toBe("note");
		expect(out.text).toContain("XSSFWorkbook");
		expect(out.text).toContain("ExcelReader.java");
	});

	it("stays silent when the probe finds no production hit", async () => {
		const [reg] = doneCriteriaRules({
			referenceProbe: { referencedBy: async () => [] },
		});
		const out = await (reg.rule as { decide: (ctx: never) => Promise<{ kind: string }> }).decide({
			call: runCmd("mvn test"), ok: true, output: "ok", ledger, firstUserInput: TASK,
		} as never);
		expect(out.kind).toBe("allow");
	});

	it("stays silent on a failed verification and without a probe", async () => {
		const probe = { referencedBy: async () => ["src/main/java/com/x/ExcelReader.java"] };
		const [reg] = doneCriteriaRules({ referenceProbe: probe });
		const failed = await (reg.rule as { decide: (ctx: never) => Promise<{ kind: string }> }).decide({
			call: runCmd("mvn test"), ok: false, output: "exit 1", ledger, firstUserInput: TASK,
		} as never);
		expect(failed.kind).toBe("allow");
		const [reg2] = doneCriteriaRules();
		const noProbe = await (reg2.rule as { decide: (ctx: never) => Promise<{ kind: string }> }).decide({
			call: runCmd("mvn test"), ok: true, output: "ok", ledger, firstUserInput: TASK,
		} as never);
		expect(noProbe.kind).toBe("allow");
	});
});
