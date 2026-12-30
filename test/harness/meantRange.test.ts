/** nemotron adv-focus-r2: the corrected main() was refused six times for a range that ended inside the old one. */
import { describe, expect, it } from "vitest";
import { stepConflict } from "../../src/harness/tools/requirements";
import { printedAt, printSiteOf } from "../../src/harness/tools/printSites";
import { compileFixHints } from "../../src/languages/java/compileHints";
import { certainEdit } from "../../src/harness/tools/certainEdit";
import { meantRange } from "../../src/tools/matching";

const FILE = `class A {
    static int size;

    public static void main(String[] args) {
        String sort = null;
        for (int i = 0; i < args.length; i++) {
            if (args[i].equals("--sort")) sort = args[++i];
        }
        // Apply sorting
        String sort = getSort(args);
        if (sort != null) {
            if (sort.equals("size")) {
                run();
            }
        }
    }

    private static String getSort(String[] args) {
        return null;
    }
}`.split("\n");
const go = (start: number, end: number, text: string) => {
	const r = meantRange("A.java", FILE, text.split("\n"), start, end);
	return r && { start: r.start, end: r.end, text: [...FILE.slice(0, r.start - 1), ...r.replacement, ...FILE.slice(r.end)].join("\n") };
};

describe("the range the edit was meant for", () => {
	const MAIN = "// options first\npublic static void main(String[] args) {\n        run();\n    }";
	it("a whole method sent for part of the old one replaces all of it", () => {
		expect(go(4, 12, MAIN)).toMatchObject({ start: 4, end: 16 });
		expect(go(4, 12, MAIN)!.text).toContain("run();\n    }\n\n    private static String getSort");
	});
	it("not when it brings a second method the file keeps elsewhere", () => {
		expect(go(4, 12, `${MAIN}\n\n    private static String getSort(String[] args) {\n        return "x";\n    }`)).toBeUndefined();
	});
	it("a line that is just outside the range already is not written twice", () => {
		const r = go(9, 11, "        // Apply sorting\n        if (sort != null) {\n            if (sort.equals(\"size\")) {")!;
		expect(r.text.match(/sort\.equals\("size"\)/g)).toHaveLength(1);
		expect(r.text).not.toContain("getSort(args);");
	});
	it("a range one line short takes the line in; a range that is right is left alone", () => {
		expect(go(9, 9, "        // Apply sorting\n        if (sort != null) {")).toMatchObject({ start: 9, end: 11 });
		expect(go(13, 13, "                go();")).toBeUndefined();
	});
});

describe("what Next says about it", () => {
	const src = ['class A {', '  void m() {', '    if (a.equals("--sort") && i + 1 < n) {', '    } else {', '      System.err.println("Error: unsupported file extension for path: " + path);', '    }', '  }', '}'].join("\n");
	it("an option written with = and read as a whole argument is named as that", () => {
		const site = printSiteOf("Error: unsupported file extension for path: --sort=size", [{ path: "A.java", text: src }], 1024, ["--sort"])!;
		expect(site.note).toMatch(/Line 3 .*only as a whole argument.*`--sort=size`: test `startsWith\("--sort="\)`/);
		expect(printedAt(site, "Error: unsupported file extension for path: input.txt")).toBe(true);
		expect(printedAt(site, "Skipping row in repos_dupes.csv at line 3: bad value 'not-a-size'")).toBe(false);
	});
	it("a leftover second declaration is named with where the first gets its value, and left to the model", () => {
		const fix = compileFixHints("[ERROR] /A.java:[10,16] variable sort is already defined in method main(java.lang.String[])", () => FILE.join("\n"))[0]!.fix;
		expect(fix).toMatch(/declared on line 5 and gets its value on line 7, (?:so|and) line 10 declares it again/);
		expect(certainEdit(fix)).toBeUndefined();
	});
	it("the first declaration is found past a plain assignment", () => {
		const src = ["class A {", "  void m(String[] args) {", "    String sortOption = null;", "    for (int i = 0; i < 2; i++) {", "      sortOption = args[i];", "    }", "    String sortOption = get(args);", "  }", "}"];
		expect(compileFixHints("[ERROR] /A.java:[7,12] variable sortOption is already defined in method m(java.lang.String[])", () => src.join("\n"))[0]!.fix).toMatch(/declared on line 3 and gets its value on line 5, and line 7 declares it again .*change line 7 to `sortOption = get\(args\);`/);
	});
	it("naming a protected class beside a change is not a change to it", () => {
		const files = [{ name: "ExcelReader", path: "src/ExcelReader.java" }] as never;
		expect(stepConflict("Add static method or small CSV parser in ThreadEstimator that parses sizes and extends the units ExcelReader knows", files) ?? undefined).toBeUndefined();
		expect(stepConflict("Refactor the row loop of ExcelReader to return a list", files)).toBeDefined();
		expect(stepConflict("Add a method to ExcelReader that returns rows, changing read()", files)).toBeDefined();
	});
});
