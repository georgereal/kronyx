/** A library's static member called by its name alone (nemotron tiers-r10-java-billing: 40 turns on `groupingBy`). */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { certainEdit } from "../../src/harness/tools/certainEdit";
import { java } from "../../src/languages/java";
import type { BuildHint } from "../../src/languages/types";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const javac = (root: string, files: string[]): string => {
	try { execFileSync("javac", ["-proc:none", "-d", path.join(root, "out"), ...files], { cwd: root, stdio: "pipe" }); return ""; } catch (e) { return String((e as { stderr: Buffer }).stderr); }
};
/** The hints of a build, and the file once the harness's own repair is made. */
async function build(files: Record<string, string>, before: Record<string, string> = {}): Promise<{ hints: BuildHint[]; fixed: (hint: BuildHint) => string | undefined; root: string }> {
	const root = mkdtempSync(path.join(tmpdir(), "statics-"));
	dirs.push(root);
	for (const [f, t] of Object.entries(files)) writeFileSync(path.join(root, f), t);
	const names = Object.keys(files);
	const read = (p: string) => files[p];
	const hints = await java.build!.hintsIn!(root, javac(root, names), read, 6, names, [], { types: [], refused: [], green: (p) => before[p] });
	return { hints, root, fixed: (h) => java.build!.repair!(h, read, names)?.text };
}

const TOTALS = (body: string, imports = "", more = "") => `import java.util.List;
import java.util.Map;
${imports}
public class Totals {
    record Money(long cents, String currency) { }
    static Map<String, Long> sum(List<Money> all) {
        return ${body};
    }
${more}}
`;

describe("a library's static member without its class", () => {
	it("gets its class and the import, calls inside one another together, and the result compiles", async () => {
		const { hints, fixed, root } = await build({ "Totals.java": TOTALS("all.stream().collect(groupingBy(Money::currency, summingLong(Money::cents)))") });
		const h = hints.find((x) => x.line === 7)!;
		expect(h.fix).toContain("is a static member of `java.util.stream.Collectors`");
		expect(h.fix).not.toMatch(/declare it|private static/);
		const text = fixed(h)!;
		expect(text).toContain("import java.util.stream.Collectors;");
		expect(text).toContain("Collectors.groupingBy(Money::currency, Collectors.summingLong(Money::cents))");
		writeFileSync(path.join(root, "Totals.java"), text);
		expect(javac(root, ["Totals.java"])).toBe("");
	}, 60_000);

	it("is named as the library's when the run's own stand-in hides it", async () => {
		const { hints } = await build({ "Totals.java": TOTALS("all.stream().collect(groupingBy(Money::currency, Collectors.summingLong(Money::cents)))", "import java.util.stream.Collectors;", "    private static Map<Money, Long> groupingBy(Money money, Long a) {\n        return Map.of(money, 1L);\n    }\n") });
		const h = hints.find((x) => x.line === 7)!;
		expect(h.fix).toContain("The file's own `groupingBy`, written in this run");
		expect(h.fix).toContain("Collectors.groupingBy(Money::currency");
		expect(h.fix).not.toMatch(/becomes `|too many|collect\(groupingBy\(\)\)/);
	}, 60_000);

	it("is named when the stand-in is called rightly and what it gives does not fit", async () => {
		const { hints } = await build({ "Totals.java": TOTALS("all.stream().collect(toMap(Money::currency, Money::cents))", "import java.util.function.Function;", "    private static Map<String, Long> toMap(Function<Money, String> a, Function<Money, Long> b) {\n        return Map.of();\n    }\n") });
		expect(hints.map((h) => h.fix).join("\n")).toContain("does not fit this call; `java.util.stream.Collectors.toMap` does");
	}, 60_000);

	it("is not offered for a method the project had before the run", async () => {
		const src = TOTALS("Map.of(\"a\", max(1, 2, 3))", "", "    static long max(long a, long b) { return a > b ? a : b; }\n");
		const { hints } = await build({ "Totals.java": src }, { "Totals.java": src });
		expect(hints.map((h) => h.fix).join()).not.toContain("static member");
	}, 60_000);

	it("finds constants, and says nothing of a library when a method is simply not written yet", async () => {
		const one = await build({ "A.java": "public class A {\n    byte[] b = \"x\".getBytes(UTF_8);\n}\n" });
		expect(one.hints[0]!.fix).toContain("`java.nio.charset.StandardCharsets`");
		expect(one.fixed(one.hints[0]!)).toContain("getBytes(StandardCharsets.UTF_8)");
		const two = await build({ "A.java": "public class A {\n    boolean ok(String s) {\n        if (isValidSize(s)) return true;\n        return false;\n    }\n}\n" });
		expect(two.hints[0]!.fix).toContain("If the program needs it as a method of its own, declare it as `private static boolean isValidSize(String value) { … }`");
	}, 60_000);

	it("imports the class whose nested type is used", async () => {
		const { hints } = await build({ "A.java": "public class A {\n    String k(Map.Entry<String, Long> e) { return e.getKey(); }\n}\n" });
		expect(hints[0]!.fix).toContain("add `import java.util.Map;` with the other imports");
	}, 60_000);

	it("says what takes a piece of code when a plain value is asked for", async () => {
		const src = "public class A {\n    record P(int n) { }\n    static int one(P p) { return p.n(); }\n    int x = one(P::n);\n}\n";
		const { hints } = await build({ "A.java": src }, { "A.java": src });
		expect(hints[0]!.fix).toMatch(/passes a piece of code .* where a plain `P` is taken.*`one\(P p\)` \(line 3\)/);
	}, 60_000);
});

describe("something else is wrong beside the missing class name", () => {
	it("the name is still put right, by the harness", async () => {
		const { hints, fixed } = await build({ "Totals.java": `import java.util.List;
import java.util.stream.Collectors;
public class Totals {
    record Money(long cents, String currency) { }
    static List<Money> sum(List<Money> all) {
        return all.stream().collect(groupingBy(Money::currency, Collectors.counting()));
    }
}
` });
		const h = hints.find((x) => x.line === 6)!;
		expect(h.fix).toContain("what else is wrong beside it shows in the next build");
		expect(certainEdit(h.fix)?.text ?? fixed(h)).toContain("Collectors.groupingBy(");
	}, 60_000);
});
