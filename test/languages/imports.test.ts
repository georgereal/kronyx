/** Rule sections read from the source: imports of a test library's methods, and calls that take every alphabet. */
import { describe, expect, it } from "vitest";
import { languageOf } from "../../src/languages";
import { everyAlphabet, libraryImport, type RuleFile } from "../../src/languages/engine/files";
import { addImport } from "../../src/languages/java/jdkImports";
import { compileFixHints } from "../../src/languages/java/compileHints";
import { RULE_FILES as JAVA } from "../../src/languages/java/rules";
import { RULE_FILES as NODE } from "../../src/languages/node/rules";
import { RULE_FILES as PYTHON } from "../../src/languages/python/rules";
import { importsOf } from "../../src/harness/tools/certainEdit";
import { limitsToAtoZ } from "../../src/context/adapters/harnessProjection";

const all = [JAVA, NODE, PYTHON].flatMap((l) => Object.entries(l) as Array<[string, RuleFile]>);

describe("the rule files", () => {
	it("each import and each alphabet entry is reached by its own example", () => {
		const imports = all.flatMap(([file, f]) => (f.imports ?? []).filter((i) => !new RegExp(`^(?:${i.names})$`).test(i.example)).map((i) => `${file}: ${i.example}`));
		const alphabets = all.flatMap(([file, f]) => (f.alphabets ?? []).filter((a) => !everyAlphabet([{ ...f, alphabets: [a] }], a.example).length).map((a) => `${file}: ${a.example}`));
		expect([...imports, ...alphabets]).toEqual([]);
	});
	it("a name is answered by the library the source uses", () => {
		const files = Object.values(JAVA) as RuleFile[];
		expect(libraryImport(files, "assertTrue", "import org.junit.jupiter.api.Test;")).toBe("import static org.junit.jupiter.api.Assertions.assertTrue;");
		expect(libraryImport(files, "assertTrue", "import org.junit.Test;")).toContain("org.junit.Assert.assertTrue");
		expect(libraryImport(files, "assertTrue", "class A {}")).toBe(false);
		expect(libraryImport(files, "slug", "import org.junit.jupiter.api.Test;")).toBeUndefined();
	});
	it("code held to a to z is left alone", () => {
		const said = (path: string, text: string) => languageOf(path)!.alphabets!(text).length;
		expect(said("A.java", "if (Character.isLetterOrDigit(c)) {")).toBe(1);
		expect(said("A.java", "if (c < 128 && Character.isLetterOrDigit(c)) {")).toBe(0);
		expect(said("A.java", 'title.replaceAll("[^a-z0-9]+", "-")')).toBe(0);
		expect(said("a.py", "if c.isalnum():")).toBe(1);
		expect(said("a.py", "if c.isascii() and c.isalnum():")).toBe(0);
	});
	it("an order is no limit", () => {
		expect(limitsToAtoZ("Only the letters a to z and the digits 0 to 9 are kept")).toBe(true);
		expect(limitsToAtoZ("Names are sorted a to z. Only paid ones are listed.")).toBe(false);
	});
});

describe("a test library's method without its import", () => {
	const PATH = "src/test/java/x/TitlesTest.java";
	const source = "package x;\n\nimport static org.junit.jupiter.api.Assertions.assertEquals;\nimport org.junit.jupiter.api.Test;\n\nclass TitlesTest {\n    @Test\n    void a() {\n        assertTrue(true);\n    }\n}\n";
	const output = `[ERROR] /w/${PATH}:[9,9] cannot find symbol\n[ERROR]   symbol:   method assertTrue(boolean)\n[ERROR]   location: class x.TitlesTest`;
	it("the hint is the import, never a declaration, and the harness can add it", () => {
		const [hint] = compileFixHints(output, (p) => (p.endsWith(PATH) ? source : undefined));
		expect(hint!.fix).toContain("import static org.junit.jupiter.api.Assertions.assertTrue;");
		expect(hint!.fix).not.toMatch(/declare it/i);
		const statement = importsOf(hint!.fix)[0]!;
		expect(statement).toBe("import static org.junit.jupiter.api.Assertions.assertTrue;");
		expect(addImport(source, statement)).toContain(statement);
	});
	it("is not added twice, nor beside a wildcard", () => {
		const wild = source.replace("Assertions.assertEquals", "Assertions.*");
		expect(addImport(wild, "import static org.junit.jupiter.api.Assertions.assertTrue;")).toBe(wild);
	});
});
