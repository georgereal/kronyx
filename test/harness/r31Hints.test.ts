import { describe, expect, it } from "vitest";
import { compileFixHints } from "../../src/languages/java/compileHints";
import { enumConstants } from "../../src/languages/java/enumUse";

// The build errors nemotron adv-focus-r31 spent five builds on: each has one certain fix.
const P = "src/main/java/x/T.java";
const SRC = [
	"package x;",
	"class T {",
	"  static List<String> in(String[] args) { return List.copyOf(args); }",
	"  static SortSpec pick(String s) { return switch (s) {",
	'    case "size" -> SortSize;',
	"    default -> SortSpec.NONE; }; }",
	"  static void run(SortSpec sortSpec) {",
	"    SortSpec.SortSize sortSize = sortSpec.sortSize;",
	"    Comparator<Row> comp;",
	"    comp = Comparator.comparingLong(r -> r.size).reversed();",
	"    java.io.PrintStream.setOut(ps);",
	"  }",
	"  enum SortSpec { NONE, SortSize { int f(int a, int b) { return a < b ? 1 : 0; } }, SortName; int f(int a, int b) { return 0; } }",
	"  record Row(String name, long size) { }",
	"}",
].join("\n");
const hints = (...errors: string[]) => compileFixHints(errors.map((e) => `[ERROR] /ws/${P}:${e}`).join("\n"), () => SRC);

describe("one certain fix for each", () => {
	it("copyOf on an array", () => {
		expect(hints("[3,54] method copyOf in interface java.util.List<E> cannot be applied to given types;\n[ERROR]   required: java.util.Collection<? extends E>\n[ERROR]   found:    java.lang.String[]")[0]!.fix).toContain("line 3 becomes `static List<String> in(String[] args) { return List.of(args); }`");
	});
	it("setOut belongs to System", () => {
		expect(hints("[11,24] cannot find symbol\n[ERROR]   symbol:   method setOut(java.io.PrintStream)\n[ERROR]   location: class java.io.PrintStream")[0]!.fix).toContain("line 11 becomes `System.setOut(ps);`");
	});
	it("an enum constant without its enum, and one used as a type: one fix for the line", () => {
		expect(hints("[5,20] cannot find symbol\n[ERROR]   symbol:   variable SortSize\n[ERROR]   location: class x.T")[0]!.fix).toContain('Line 5 becomes `case "size" -> SortSpec.SortSize;`');
		const both = hints("[8,13] cannot find symbol\n[ERROR]   symbol:   class SortSize\n[ERROR]   location: class x.T.SortSpec", "[8,42] cannot find symbol\n[ERROR]   symbol:   variable sortSize\n[ERROR]   location: variable sortSpec of type x.T.SortSpec");
		expect(both.map((h) => h.fix)).toEqual([expect.stringContaining("Line 8 becomes `SortSpec sortSize = SortSpec.SortSize;`")]);
		expect(both[0]!.also).toEqual([8]);
	});
	it("a lambda typed from the comparator it is stored in, and not called failing again", () => {
		const both = hints("[10,43] cannot find symbol\n[ERROR]   symbol:   variable size\n[ERROR]   location: variable r of type java.lang.Object", "[10,57] incompatible types: java.util.Comparator<java.lang.Object> cannot be converted to java.util.Comparator<x.T.Row>");
		expect(both.map((h) => h.fix)).toEqual([expect.stringContaining("comp = Comparator.comparingLong((Row r) -> r.size).reversed();")]);
	});
	it("a name no enum here declares keeps its own hint", () => {
		expect(hints("[5,20] cannot find symbol\n[ERROR]   symbol:   variable Other\n[ERROR]   location: class x.T")[0]?.fix ?? "").not.toContain("constant of the enum");
	});
	it("reads constants with bodies", () => {
		expect(enumConstants(SRC).map((c) => c.name)).toEqual(["NONE", "SortSize", "SortName"]);
	});
});
