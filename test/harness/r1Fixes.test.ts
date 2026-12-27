/** Fixes from qwen l1 Stack Exchange run r1 (2026-12-16): Maven's header line keyed different compile
 *  errors as one; nested classes never got signatures; one missing brace lost the whole plan. */
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { failureSignature, primaryErrorLine } from "../../src/harness/core/projections";
import { repairMissingClosers } from "../../src/agent/jsonSalvage";
import { classEntriesToFqcns, classesInCompileErrors, classpathIndex, publicSignatures } from "../../src/languages/java/classpathFacts";

const mvn = (err: string) => `tool error: exit 1\n[harness: removed 1 IDE-compiled class file(s)]\n[ERROR] COMPILATION ERROR : \n[INFO] -------------------------------------------------------------\n[ERROR] /ws/src/main/java/x/ExcelReader.java:[121,116] ${err}\n[INFO] BUILD FAILURE`;

describe("failure keys name the actual error", () => {
	it("skips build-tool headers and banners", () => {
		expect(primaryErrorLine(mvn("cannot find symbol"))).toBe("[ERROR] /ws/src/main/java/x/ExcelReader.java:[121,116] cannot find symbol");
	});
	it("different compile errors get different keys; the same error at a moved line keeps its key", () => {
		const a = failureSignature(mvn("<anonymous ExcelReader$1> is not abstract and does not override abstract method cell"));
		const b = failureSignature(mvn("incompatible types: ReadOnlySharedStringsTable cannot be converted to Styles"));
		expect(a).not.toBe(b);
		expect(failureSignature(mvn("cannot find symbol").replace("[121,116]", "[140,9]"))).toBe(failureSignature(mvn("cannot find symbol")));
	});
});

describe("nested classes get signatures", () => {
	it("keeps named nested classes, drops anonymous ones", () => {
		expect(classEntriesToFqcns("org/x/Outer.class\norg/x/Outer$Inner.class\norg/x/Outer$1.class\n")).toEqual(["org.x.Outer", "org.x.Outer$Inner"]);
	});
	it("reads nested classes from errors, plus their outer class", () => {
		const { fqcns } = classesInCompileErrors("[ERROR] R.java:[121,116] <anonymous x.R$1> is not abstract and does not override abstract method cell(java.lang.String,java.lang.String,org.apache.poi.xssf.usermodel.XSSFComment) in org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler.SheetContentsHandler");
		expect(fqcns).toEqual(expect.arrayContaining(["org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler.SheetContentsHandler", "org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler", "org.apache.poi.xssf.usermodel.XSSFComment"]));
	});
	const PROJECT = process.env.KRONYX_TEST_MAVEN_PROJECT ?? "/Users/jacobgeorge/Projects/ThreadEstimator";
	it.skipIf(!existsSync(`${PROJECT}/pom.xml`))("real classpath: SheetContentsHandler's cell(String, String, XSSFComment) is injectable", async () => {
		const index = await classpathIndex(PROJECT);
		const dotted = "org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler.SheetContentsHandler";
		expect(index!.classes.has(dotted)).toBe(true);
		const sigs = await publicSignatures(index!.classpath, index!.binaryNames.get(dotted)!);
		expect(sigs.some((s) => /cell\(java\.lang\.String, java\.lang\.String, org\.apache\.poi\.xssf\.usermodel\.XSSFComment\)/.test(s))).toBe(true);
	}, 60_000);
});

describe("one missing brace does not lose a plan", () => {
	it("repairs an unclosed object before the next array element, and leaves hopeless input alone", () => {
		const broken = '[{"id":"t1","steps":[{"id":"s1","signal":{"tool":"run_command","path":"mvn test"}, {"id":"s2","text":"b"}]}]';
		const v = repairMissingClosers(broken) as { id: string; steps: { id: string }[] }[];
		expect(v[0]!.steps.map((s) => s.id)).toEqual(["s1", "s2"]);
		expect(repairMissingClosers('{"a": "unterminated')).toBeUndefined();
		expect(repairMissingClosers('[{"ok":1}]')).toEqual([{ ok: 1 }]);
	});
});

describe("r6 fixes (2026-12-17)", () => {
	it("different missing symbols are different failures; the same one at a moved line is the same", () => {
		const err = (line: string, sym: string) => `tool error: exit 1\n[ERROR] COMPILATION ERROR : \n[ERROR] /ws/src/main/java/x/ExcelReader.java:[${line}] cannot find symbol\n  symbol:   ${sym}\n  location: class x.ExcelReader`;
		expect(failureSignature(err("71,14", "class SheetHandler"))).not.toBe(failureSignature(err("75,42", "variable sharedStrings")));
		expect(failureSignature(err("71,14", "class SheetHandler"))).toBe(failureSignature(err("90,3", "class SheetHandler")));
		expect(primaryErrorLine(err("71,14", "class SheetHandler"))).toContain("symbol:   class SheetHandler");
	});
});
