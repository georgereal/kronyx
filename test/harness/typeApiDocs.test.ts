import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { cleanJavadoc, docForSignature, javapParamTypes, parseJavadocs, simpleType, sourceDocs, sourcesJarFor, withParamNames } from "../../src/languages/java/javadoc";
import { createTypeApiTool } from "../../src/tools/typeApiTool";
import { apiFactLines } from "../../src/context/ingest/apiLookupFacts";
import type { ClasspathIndex } from "../../src/languages/java/classpathFacts";

// Shaped like POI's CellReference.java (doc text verbatim from poi-5.2.5-sources.jar), plus the
// hazards a light scanner must survive: braces in strings/chars/comments, generics, a nested type.
const CELL_REFERENCE = `
package org.apache.poi.ss.util;

import java.util.Map;

/**
 * <p>Common conversion functions between Excel style A1, C27 style
 *  cell references, and POI usermodel style row=0, column=0
 *  style references.</p>
 */
public class CellReference implements GenericRecord {
    private static final char SPECIAL_NAME_DELIMITER = '\\'';
    private static final String BRACES = "{ not a block }";
    // a stray } in a line comment
    /* and { in a block comment */

    /** The row index, zero based. */
    private final int _rowIndex;

    /**
     * Create an cell ref from a string representation.  Sheet names containing special characters should be
     * delimited and escaped as per normal syntax rules for formulas.
     */
    public CellReference(String cellRef) {
        if (cellRef.endsWith("}")) { throw new IllegalArgumentException("x{"); }
    }

    public CellReference(Cell cell) {
        this(cell.getRowIndex(), cell.getColumnIndex(), false, false);
    }

    /**
     * takes in a column reference portion of a CellRef and converts it from
     * ALPHA-26 number format to 0-based base 10.
     * 'A' -&gt; 0
     * 'Z' -&gt; 25
     * 'AA' -&gt; 26
     * 'IV' -&gt; 255
     * @return zero based column index
     */
    public static int convertColStringToIndex(String ref) {
        int retval = 0;
        char[] refs = ref.toUpperCase(Locale.ROOT).toCharArray();
        for (int k = 0; k < refs.length; k++) {
            char thechar = refs[k];
            if (thechar == '{') { continue; }
        }
        return retval - 1;
    }

    /**
     * Groups names by sheet. See {@link #formatAsString(boolean)} and <code>getCol</code>.
     * @param byName the names
     * @param <T> the value type
     * @return one map per sheet
     * @throws IllegalStateException if two names collide
     */
    public static <T> Map<String, List<T>> groupBySheet(final Map<String, T> byName, int limit) {
        return null;
    }

    /** One-arg overload. */
    public String formatAsString(boolean includeSheetName) { return ""; }

    /** Zero-arg overload. */
    public String formatAsString() { return formatAsString(true); }

    /** Varargs. */
    public void touch(@Deprecated String... names) {}

    /** Docs of a nested type. */
    public static final class NameType {
        /** Nested member — must never be attributed to CellReference. */
        public void convertColStringToIndex(int nested) {}
    }

    /** Converts a cell reference string. */
    public short getCol() { return 0; }
}
`;

const JAVAP = [
	"public static int convertColStringToIndex(java.lang.String);",
	"public org.apache.poi.ss.util.CellReference(java.lang.String);",
	"public org.apache.poi.ss.util.CellReference(org.apache.poi.ss.usermodel.Cell);",
	"public short getCol();",
	"public java.lang.String formatAsString(boolean);",
	"public java.lang.String formatAsString();",
	"public static <T> java.util.Map<java.lang.String, java.util.List<T>> groupBySheet(java.util.Map<java.lang.String, T>, int);",
	"public void touch(java.lang.String...);",
];

describe("javadoc parsing — the library's own contract next to its signature", () => {
	const parsed = parseJavadocs(CELL_REFERENCE, ["CellReference"]);

	it("attaches each doc comment to the member it precedes, scoped to the requested type", () => {
		const convert = parsed.members.filter((m) => m.name === "convertColStringToIndex");
		// The nested NameType.convertColStringToIndex(int) must not leak into the outer type.
		expect(convert).toHaveLength(1);
		expect(convert[0]!.params).toEqual(["String"]);
		expect(convert[0]!.paramNames).toEqual(["ref"]);
		expect(convert[0]!.doc).toContain("column reference portion");
		expect(parsed.classDoc).toContain("Common conversion functions");
		// Braces inside strings, chars and comments did not derail the scanner: a later member still lands.
		expect(parsed.members.find((m) => m.name === "getCol")?.doc).toContain("Converts a cell reference string");
		expect(parsed.members.find((m) => m.name === "_rowIndex")?.doc).toContain("row index");
	});

	it("nested types resolve by path", () => {
		const nested = parseJavadocs(CELL_REFERENCE, ["CellReference", "NameType"]);
		expect(nested.classDoc).toContain("Docs of a nested type");
		expect(nested.members.map((m) => [m.name, m.params])).toEqual([["convertColStringToIndex", ["int"]]]);
	});

	it("matches javap overloads by erased parameter types — an undocumented overload never borrows a neighbour's doc", () => {
		const find = (line: string) => docForSignature(parsed.members, line);
		expect(find(JAVAP[1]!)?.doc).toContain("Create an cell ref from a string");
		expect(find(JAVAP[2]!)?.doc).toBe(""); // CellReference(Cell) has no doc of its own
		expect(find(JAVAP[4]!)?.doc).toContain("One-arg overload");
		expect(find(JAVAP[5]!)?.doc).toContain("Zero-arg overload");
		expect(find(JAVAP[6]!)?.doc).toContain("Groups names by sheet");
		expect(find(JAVAP[7]!)?.doc).toContain("Varargs");
		expect(javapParamTypes(JAVAP[6]!)).toEqual(["Map", "int"]);
		expect(simpleType("final java.util.Map<java.lang.String, java.util.List<T>>")).toBe("Map");
		expect(simpleType("byte[][]")).toBe("byte[][]");
	});

	it("puts the source's parameter names back into javap signatures", () => {
		const member = docForSignature(parsed.members, JAVAP[6]!);
		expect(withParamNames(JAVAP[6]!, member)).toContain("(java.util.Map<java.lang.String, T> byName, int limit)");
		expect(withParamNames(JAVAP[0]!, docForSignature(parsed.members, JAVAP[0]!))).toContain("convertColStringToIndex(java.lang.String ref)");
		expect(withParamNames(JAVAP[3]!, undefined)).toBe(JAVAP[3]);
	});

	it("cleans doc comments to plain text: entities, inline tags, kept @return/@throws, dropped @param", () => {
		const convert = cleanJavadoc(parsed.members.find((m) => m.name === "convertColStringToIndex")!.doc);
		expect(convert.text).toContain("'A' -> 0 'Z' -> 25");
		expect(convert.text).toContain("@return zero based column index");
		expect(convert.summary).toBe("takes in a column reference portion of a CellRef and converts it from ALPHA-26 number format to 0-based base 10.");
		const group = cleanJavadoc(parsed.members.find((m) => m.name === "groupBySheet")!.doc);
		expect(group.text).toContain("See formatAsString(boolean) and getCol.");
		expect(group.text).toContain("@throws IllegalStateException if two names collide");
		expect(group.text).not.toContain("@param");
	});
});

describe("get_type_api carries the documented contract (qwen 2m-r2: convertColStringToIndex(\"A1\"))", () => {
	const index: ClasspathIndex = {
		classes: new Map([["org.apache.poi.ss.util.CellReference", "/m2/poi-5.2.5.jar"]]),
		binaryNames: new Map(),
		bySimple: new Map([["CellReference", ["org.apache.poi.ss.util.CellReference"]]]),
		classpath: "/m2/poi-5.2.5.jar",
	};
	const signatures = async (_cp: string, _fq: string, opts: { focus?: readonly string[] }) =>
		opts.focus?.length ? [...JAVAP.filter((l) => l.includes(`${opts.focus![0]}(`)), ...JAVAP.filter((l) => !l.includes(`${opts.focus![0]}(`))] : JAVAP;
	const docs = async () => ({ ...parseJavadocs(CELL_REFERENCE, ["CellReference"]), source: "poi-5.2.5-sources.jar" });

	it("the asked-for member shows its full contract and parameter name; the Facts block keeps it", async () => {
		const tool = createTypeApiTool("/ws", { index: async () => index, signatures, docs });
		const out = String(await (tool.execute as (i: unknown, c: unknown) => Promise<string>)({ type: "CellReference", member: "convertColStringToIndex" }, {}));
		expect(out).toContain("(docs: poi-5.2.5-sources.jar)");
		expect(out).toContain("public static int convertColStringToIndex(String ref);");
		expect(out).toMatch(/\n {4}\/\*\* takes in a column reference portion of a CellRef .*'A' -> 0/);
		// Other members get one-line summaries; the undocumented overload gets none.
		expect(out).toContain("    // Create an cell ref from a string representation.");
		expect(out).toMatch(/CellReference\(org\.apache\.poi\.ss\.usermodel\.Cell cell\);\n {2}\S/);
		const facts = apiFactLines("get_type_api", out);
		expect(facts.find((f) => f.includes("convertColStringToIndex"))).toContain("— takes in a column reference portion");
		// Docs never ride along for members the model did not ask about.
		expect(facts.filter((f) => f.includes(" — "))).toHaveLength(1);
	});

	it("without a sources jar the answer is signatures only, as before", async () => {
		const tool = createTypeApiTool("/ws", { index: async () => index, signatures, docs: async () => undefined });
		const out = String(await (tool.execute as (i: unknown, c: unknown) => Promise<string>)({ type: "CellReference" }, {}));
		expect(out).not.toContain("docs:");
		expect(out.split("\n").filter((l) => l.startsWith("    "))).toEqual([]);
	});
});

describe("sources jar lookup", () => {
	it("finds the -sources.jar beside a dependency jar, and nothing when it is absent", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "kronyx-srcjar-"));
		const jar = path.join(dir, "lib-1.0.jar");
		writeFileSync(jar, "");
		expect(sourcesJarFor(jar)).toBeUndefined();
		writeFileSync(path.join(dir, "lib-1.0-sources.jar"), "");
		expect(sourcesJarFor(jar)).toBe(path.join(dir, "lib-1.0-sources.jar"));
	});

	// Live check on the real artifact when this machine has it (the IDE's Java extension fetches sources).
	const poi = path.join(homedir(), ".m2/repository/org/apache/poi/poi/5.2.5/poi-5.2.5.jar");
	it.skipIf(!existsSync(poi.replace(/\.jar$/, "-sources.jar")))("reads the real POI CellReference contract from the sources jar", async () => {
		const docs = await sourceDocs(poi, "org.apache.poi.ss.util.CellReference");
		const convert = docs?.members.find((m) => m.name === "convertColStringToIndex");
		expect(convert?.paramNames).toEqual(["ref"]);
		expect(cleanJavadoc(convert!.doc).summary).toContain("column reference portion");
	});
});

describe("get_type_api docs stay inside the answer budget", () => {
	it("drops one-line summaries before cutting signatures; the asked-for member's doc survives", async () => {
		const many = Array.from({ length: 58 }, (_, i) => `public static org.example.very.long.pkg.ReturnTypeName m${i}(org.example.very.long.pkg.ArgumentTypeName, java.lang.String) throws org.example.very.long.pkg.SomeCheckedException;`);
		const source = `package org.example; public class Big {\n${many.map((_, i) => `/** Member ${i} does a documented thing in a sentence. More detail. */\npublic static ReturnTypeName m${i}(ArgumentTypeName a, String b) throws SomeCheckedException { return null; }`).join("\n")}\n}`;
		const index: ClasspathIndex = { classes: new Map([["org.example.Big", "/m2/big.jar"]]), binaryNames: new Map(), bySimple: new Map([["Big", ["org.example.Big"]]]), classpath: "" };
		const tool = createTypeApiTool("/ws", {
			index: async () => index,
			signatures: async () => [many[7]!, ...many.filter((_, i) => i !== 7)],
			docs: async () => ({ ...parseJavadocs(source, ["Big"]), source: "big-sources.jar" }),
		});
		const out = String(await (tool.execute as (i: unknown, c: unknown) => Promise<string>)({ type: "Big", member: "m7" }, {}));
		expect(out).toContain("/** Member 7 does a documented thing");
		expect(out).not.toContain("    // Member");
		expect(out.length).toBeLessThanOrEqual(7000 + 60);
	});
});
