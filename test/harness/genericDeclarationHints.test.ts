import { describe, expect, it } from "vitest";
import { compileErrors, compileFixHints } from "../../src/languages/java/compileHints";

// nemotron ab2-minimal-r2 seq 90/99: `header = Arrays.asList(cells)` with `cells` a String[] and `header` declared
// List<String[]>. javac's inference error had no hint; the model then added a cast, and the next hint only quoted it.
const P = "src/main/java/com/t/T.java";
const file = (line9: string) => ["package com.t;", "", "class T {", "    static void r(String line) {", "        java.util.List<String[]> header = null;", '        String[] cells = line.split(",");', "        if (header == null) {", "            // first row", line9, "        }", "    }", "}"].join("\n");

describe("generic type-argument mismatches name the declaration", () => {
	it("reads Maven-prefixed continuation lines into the cause", () => {
		const [e] = compileErrors(`[ERROR] /tmp/ws/${P}:[9,49] incompatible types: inference variable T has incompatible bounds\n[ERROR]     equality constraints: java.lang.String[]\n[ERROR]     lower bounds: java.lang.String\n[ERROR] -> [Help 1]`);
		expect(e!.detail.cause).toBe("equality constraints: java.lang.String[] lower bounds: java.lang.String");
	});

	it("inference bounds on an assignment: change the variable's declaration (seq 90)", () => {
		const out = `[ERROR] /tmp/ws/${P}:[9,49] incompatible types: inference variable T has incompatible bounds\n[ERROR]     equality constraints: java.lang.String[]\n[ERROR]     lower bounds: java.lang.String`;
		const [h] = compileFixHints(out, () => file("            header = java.util.Arrays.asList(cells);"));
		expect(h!.fix).toContain("`header` is declared `java.util.List<String[]>` at line 5");
		expect(h!.fix).toContain("change line 5 to `java.util.List<String> header = null;`");
	});

	it("a cast to the wrong list type: drop the cast and fix the declaration on the line (seq 99)", () => {
		const out = `[ERROR] /tmp/ws/${P}:[9,136] incompatible types: java.util.List<java.lang.String> cannot be converted to java.util.List<java.lang.String[]>`;
		const [h] = compileFixHints(out, () => file('            @SuppressWarnings("unchecked") java.util.List<String[]> headerList = (java.util.List<String[]>) java.util.Arrays.asList(cells);'));
		expect(h!.fix).toContain("A cast does not change what it holds.");
		expect(h!.fix).toContain('line 9 becomes `@SuppressWarnings("unchecked") java.util.List<String> headerList = java.util.Arrays.asList(cells);`');
	});

	it("says nothing when the variable's declaration is not found", () => {
		const out = `[ERROR] /tmp/ws/${P}:[9,49] incompatible types: inference variable T has incompatible bounds\n[ERROR]     equality constraints: java.lang.String[]\n[ERROR]     lower bounds: java.lang.String`;
		const [h] = compileFixHints(out, () => file("            other = java.util.Arrays.asList(cells);"));
		expect(h?.fix ?? "").not.toContain("declared");
	});
});
