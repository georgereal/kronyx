import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { JDK_SAMPLES, MAVEN_SAMPLES, MODEL_READS, TEST_SAMPLES } from "../../eval/faults/failures";
import { failureEdit, renderFailureEdit } from "../../src/languages/java/failureEdits";
import { explainFailure } from "../../src/languages";

const saved = JSON.parse(readFileSync("eval/faults/failures-output.json", "utf8")) as Record<string, Record<string, string>>;
const all = { ...saved.jdk, ...saved.tests, ...saved.maven };

describe("what a failed run, test or Maven command means (recorded outputs, no Java needed)", () => {
	it("every sample is recorded, fails, and is explained or left to the model with a reason", () => {
		const names = [...Object.keys(JDK_SAMPLES), ...Object.keys(TEST_SAMPLES), ...Object.keys(MAVEN_SAMPLES)];
		expect(names.filter((n) => !all[n] || /^NOTHING /.test(all[n]))).toEqual([]);
		expect(names.filter((n) => !explainFailure(all[n]!)).sort()).toEqual(Object.keys(MODEL_READS).sort());
	});
	it("no exact edit was wrong when it was tried", () => {
		expect(Object.values(saved.edits!).filter((e) => e.startsWith("WRONG"))).toEqual([]);
		expect(Object.keys(saved.edits!).length).toBeGreaterThanOrEqual(16);
	});
	it("names the values the message holds", () => {
		expect(explainFailure(all["java.lang.ArrayIndexOutOfBoundsException"]!)).toContain("one past the last");
		expect(explainFailure(all["phase-unknown"]!)).toBe("Maven has no phase `tests`: it is `test`.");
		expect(explainFailure("org.x.Rows.main:4 » NumberFormat For input string: \"3000000000\"")).toContain("Long.parseLong");
	});
	it("reads the cause under a wrapper, and a set-up fault before what it caused", () => {
		expect(explainFailure(all["java.util.concurrent.ExecutionException"]!)).toContain("`x` is no number");
		expect(explainFailure(all["org.junit.jupiter.params.converter.ArgumentConversionException"]!)).toContain("The test's source gives");
		expect(explainFailure(all["launcher-wrong-package"]!)).toContain("full name");
	});
	it("says nothing about a program's own words", () => {
		for (const t of ["Unrecognized option: --top=3", "Processed 3 rows", "expected: <3> but was: <4>", "expected: <true> but was: <false>", "java.lang.IllegalStateException: no rows", "com.x.RowException: bad row"]) expect(explainFailure(t)).toBeUndefined();
	});
	it("only a command that was wrong itself is explained beside the command", () => {
		expect(explainFailure(all["option-unknown"]!, "command")).toContain("--quite");
		for (const n of ["tests-died", "feature-too-new", "java.lang.NullPointerException"]) expect(explainFailure(all[n]!, "command")).toBeUndefined();
	});
});

describe("the exact edit for a failure", () => {
	const at = (output: string, text: string) => { const e = failureEdit(output, (f) => (f === "RowsTest.java" ? { path: "src/test/java/RowsTest.java", text } : undefined)); return e && renderFailureEdit(e); };
	const trace = (n: number) => `\n\tat org.junit.jupiter.api.Assertions.assertEquals(Assertions.java:1)\n\tat com.x.RowsTest.t(RowsTest.java:${n})\n`;
	it("takes the project's line, not the library's", () => {
		expect(at(`org.opentest4j.AssertionFailedError: expected: [I@1<[1]> but was: [I@2<[1]>${trace(2)}`, "class RowsTest {\n  assertEquals(want, got);\n}")).toBe("Change line 2 of RowsTest.java to `assertArrayEquals(want, got);`.");
	});
	it("offers nothing where two places are possible, or the file is not at hand", () => {
		const out = `java.util.UnknownFormatConversionException: Conversion = '%'${trace(1)}`;
		expect(at(out, 'printf("50% and 60%");')).toBeUndefined();
		expect(at(out.replace("RowsTest.java", "Other.java"), 'printf("50%");')).toBeUndefined();
	});
	it("keeps a real difference between two numbers", () => {
		expect(at(`expected: <10.0> but was: <12.5>${trace(1)}`, "assertEquals(10.0, x);")).toBeUndefined();
	});
	it("puts static after the access word", () => {
		expect(at("@BeforeAll method 'void com.x.RowsTest.up()' must be static unless", "class RowsTest {\n  @BeforeAll\n  public void up() {\n  }\n}")).toBe("Change line 3 of RowsTest.java to `public static void up() {`.");
	});
});
