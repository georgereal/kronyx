import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { certainEdit } from "../../src/harness/tools/certainEdit";
import { sayFixes, tryFixes, withTried, type TriedFix } from "../../src/languages/java/tryFixes";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function project(files: Record<string, string>): string {
	const root = mkdtempSync(path.join(tmpdir(), "try-fixes-"));
	dirs.push(root);
	for (const [f, t] of Object.entries(files)) writeFileSync(path.join(root, f), t);
	return root;
}
const of = (fixes: TriedFix[], line: number) => sayFixes(fixes.filter((f) => f.line === line));

// The five errors of nemotron adv-focus-r38, in small.
const SHOP = `import java.util.*;
public class Shop {
    public static void main(String[] args) {
        Set<String> seen = new LinkedHashSet<>();
        List<String> rows = new ArrayList<>();
        int dropped = 0;
        for (String a : args) {
            read(a, args.length, seen, rows);
            more(a, seen, rows);
            last(a, seen, rows);
        }
        System.out.println(rows + " " + dropped);
    }
    static void read(String p, LinkedHashSet<String> seen, List<String> rows) {
        if (!seen.add(p)) dropped++;
        rows.add(p);
    }
    static void more(String p, LinkedHashSet<String> seen, List<String> rows) { seen.add(p); }
    static void last(String p, LinkedHashSet<String> seen, List<String> rows) { seen.add(p); }
}
`;

describe("fixes are compiled before they are suggested", () => {
	it("names one declaration for several errors, the argument that is too many behind it, and a shared field for a counter", async () => {
		const root = project({ "Shop.java": SHOP });
		const fixes = await tryFixes(root, ["Shop.java"], "");
		const decl = of(fixes, 9)!;
		expect(decl).toContain("Line 4 becomes `LinkedHashSet<String> seen = new LinkedHashSet<>();`");
		expect(decl).toContain("this error and 1 other go away");
		expect(certainEdit(decl)).toEqual({ start: 4, end: 4, text: "LinkedHashSet<String> seen = new LinkedHashSet<>();" });
		const extra = of(fixes, 8)!;
		expect(extra).toMatch(/^Once line 4 is changed.*one argument too many: `args\.length`.*[Cc]hange line 8 to `read\(a, seen, rows\);`/);
		expect(certainEdit(extra)).toBeUndefined();
		const field = of(fixes, 15)!;
		expect(field).toContain("static int dropped = 0;");
		expect(field).toContain("change line 6 to `dropped = 0;`");
		expect(field).not.toContain("add a parameter");
	}, 60_000);

	it("makes no fix in a file the request keeps unchanged", async () => {
		const root = project({ "A.java": "import java.util.*;\npublic class A { static int size(ArrayList<String> x) { return x.size(); } }\n", "B.java": "import java.util.*;\npublic class B {\n    static int f(List<String> rows) { return A.size(rows); }\n}\n" });
		const free = await tryFixes(root, ["A.java", "B.java"], "");
		expect(free.some((f) => f.edits.some((e) => e.path === "A.java"))).toBe(true);
		const kept = await tryFixes(root, ["A.java", "B.java"], "", ["A.java"]);
		expect(kept.length).toBeGreaterThan(0);
		expect(kept.some((f) => f.edits.some((e) => e.path === "A.java"))).toBe(false);
	}, 60_000);

	it("never offers a smaller number type, nor a cast", async () => {
		const root = project({ "N.java": "public class N {\n    static int f(double[] xs) {\n        double total = 0;\n        for (double x : xs) total += x;\n        int all = total;\n        return all;\n    }\n}\n" });
		const said = JSON.stringify(await tryFixes(root, ["N.java"], ""));
		expect(said).not.toMatch(/int total|\(int\)/);
	}, 60_000);
});

describe("only what makes sense is offered", () => {
	it("does not offer the number of values for the value itself, but does where a count is stored", async () => {
		const src = (line: string) => `import java.util.List;\npublic class A {\n    static List<Integer> sums() { return List.of(7, 9); }\n    static String money(long cents) { return cents + " EUR"; }\n    ${line}\n}\n`;
		const sum = await tryFixes(project({ "A.java": src("static String last() { return money(sums()); }") }), ["A.java"], "");
		expect(JSON.stringify(sum)).not.toContain(".size()");
		const count = await tryFixes(project({ "A.java": src("static void n() { int count = sums(); }") }), ["A.java"], "");
		expect(JSON.stringify(count)).toContain(".size()");
	});
	const inA = (body: string) => `import java.util.*;\npublic class A {\n${body}\n}\n`;
	it("takes no letter or digit out to make a line parse", async () => {
		expect(await tryFixes(project({ "A.java": inA("    int n = 0b12;") }), ["A.java"], "")).toEqual([]);
		// Not "ar count": the type a field has to name.
		expect((await tryFixes(project({ "A.java": inA("    var count = 0;") }), ["A.java"], "")).map((f) => f.edits[0]!.now)).toEqual(["int count = 0;"]);
	}, 60_000);
	it("offers the type of what a method returns, and does not make that change itself", async () => {
		const fixes = await tryFixes(project({ "A.java": inA("    public size() { return 1; }") }), ["A.java"], "");
		expect(fixes[0]?.edits[0]?.now).toBe("public int size() { return 1; }");
		expect(of(fixes, 3)).toMatch(/^(?!.*becomes).*/);
		expect((await tryFixes(project({ "A.java": inA("    long n = 3000000000;") }), ["A.java"], ""))[0]?.edits[0]?.now).toBe("long n = 3000000000L;");
	}, 60_000);
	it("ends a statement only where a line ends", async () => {
		const said = JSON.stringify(await tryFixes(project({ "A.java": inA("    static void f(boolean b) {\n        if (b) class C { }\n    }") }), ["A.java"], ""));
		expect(said).not.toContain("if (b);");
	}, 60_000);
	it("compares a number with a number, never with a character's code", async () => {
		const said = of(await tryFixes(project({ "A.java": inA('    static boolean f(Integer n) { return n == "1"; }') }), ["A.java"], ""), 3)!;
		expect(said).toContain("n == 1;");
		expect(said).not.toContain("'1'");
	}, 60_000);
	it("changes one word of a declaration, and says why", async () => {
		const root = project({ "A.java": inA("    int count = 0;\n    static void f() { count++; }") });
		const fixes = await tryFixes(root, ["A.java"], "");
		expect(of(fixes, 4)).toContain("hange line 3 to `static int count = 0;`");
		expect(withTried([{ path: "A.java", line: 4, error: fixes[0]!.error, fix: "It is not static." }], fixes, 6, () => "")[0]!.fix).toMatch(/^It is not static\. Change line 3/);
	}, 60_000);
});

describe("what is said about fixes that compile", () => {
	const fix = (now: string, more: Partial<TriedFix> = {}): TriedFix => ({ path: "A.java", line: 5, error: "bad", kind: "extra", cost: 2, clears: 1, of: 1, what: "x", edits: [{ path: "A.java", line: 5, was: "f(x);", now, before: false }], ...more });
	it("gives a choice when several do, and says the same edit once", () => {
		expect(sayFixes([fix("f();"), fix("g();")])).toMatch(/^Each of these takes the error away.*1\).*2\)/);
		expect(sayFixes([fix("f();"), fix("f();")])).not.toContain("Each of these");
		expect(certainEdit(sayFixes([fix("f();")])!)).toBeUndefined();
	});
	it("replaces a rule's text that names no edit, and keeps one that does", () => {
		const hint = { path: "A.java", line: 5, error: "bad" };
		expect(withTried([{ ...hint, fix: "Change the value it passes." }], [fix("f();")], 6, () => "f(x);")[0]!.fix).toContain("The harness compiled it this way");
		expect(withTried([{ ...hint, fix: "Line 5 becomes `h();`." }], [fix("f();")], 6, () => "f(x);")[0]!.fix).toBe("Line 5 becomes `h();`.");
	});
});

describe("types that javac's message does not lead to", () => {
	const main = (body: string, more = "") => `import java.time.*;\nimport java.util.*;\nimport java.util.stream.*;\npublic class A {\n    enum Mark { OPEN, IN_WORK }\n    static void run(String[] args) {\n        ${body}\n    }\n${more}}\n`;
	const fix = async (body: string) => of(await tryFixes(project({ "A.java": main(body) }), ["A.java"], ""), 7) ?? "";
	it("gives the enum's value for its text, and only that", async () => {
		expect(await fix('Mark m = "in-work";')).toMatch(/^Line 7 becomes `Mark m = Mark\.IN_WORK;`/);
	});
	it("adds up a stream in a type that holds the total", async () => {
		expect(await fix("int n = Stream.of(args).map(String::length).sum();")).toContain("mapToInt(String::length).sum()");
		// A long total is added up as one: as int it could be cut before it is stored.
		expect(await fix("long n = Stream.of(args).map(String::length).sum();")).toContain("mapToLong(String::length).sum()");
	});
	it("declares what a collector makes", async () => {
		expect(await fix("Map<String, Integer> n = Stream.of(args).collect(Collectors.groupingBy(a -> a.trim(), Collectors.counting()));")).toContain("Map<String, Long> n =");
	});
	it("leaves the unit of a bare number to the model", async () => {
		const said = await fix("Duration d = Duration.ofHours(1); d = d + 24;");
		expect(said).toMatch(/^Each of these takes the error away/);
		expect(said).toContain("d.plusHours(24)");
	});
	it("does not order texts that may be numbers by their letters", async () => {
		expect(await fix("if (args[0] > args[1]) return;")).not.toContain("compareTo");
	});
});

describe("a method of another class (nemotron adv-focus-r39)", () => {
	const NESTED = (more = "", call = "        System.out.println(size(2048));") => `import java.io.*;
public class Report {
    static class Row {
        private String size(long bytes) { return bytes / 1024 + " KB"; }${more}
    }
    public static void main(String[] args) {
${call}
    }
}
`;
	it("one that uses no field is made static and called by its class, in one fix", async () => {
		const root = project({ "Report.java": NESTED() });
		const said = of(await tryFixes(root, ["Report.java"], ""), 7);
		expect(said).toContain("static");
		expect(said).toContain("Row.size(2048)");
	}, 60_000);
	it("an error that only shows once the types are right does not cost the fix", async () => {
		const root = project({ "Report.java": NESTED("", "        try {\n            System.out.println(size(2048));\n        } catch (IOException e) {\n            System.out.println(e);\n        }") });
		expect(of(await tryFixes(root, ["Report.java"], ""), 8)).toContain("Row.size(2048)");
	}, 60_000);
});

// nemotron excel-focus-r2: "one argument too many" left a table empty, and every cell came out blank; the value that a
// library hands out as an interface was called wrong without saying which declaration to change.
describe("a value the next call wants in another type", () => {
	const LIB = `public class Store {
    public interface Names { String at(int i); }
    public static class Table implements Names { public Table() {} public Table(java.io.InputStream in) {} public String at(int i) { return ""; } }
    public Names names() { return new Table(); }
    public java.io.InputStream raw() { return null; }
}
`;
	const only = async (body: string) => {
		const lib = project({ "Store.java": LIB });
		execFileSync("javac", ["-d", "out", "Store.java"], { cwd: lib });
		return tryFixes(project({ "App.java": `public class App {\n${body}\n}\n` }), ["App.java"], path.join(lib, "out"));
	};
	it("is retyped where it is declared, through every method it goes through", async () => {
		const fixes = await only("    void run(Store s) {\n        Store.Table t = s.names();\n        show(t);\n    }\n    void show(Store.Table t) { t.at(0); }");
		const said = of(fixes, 3)!;
		expect(said).toContain("Store.Names t = s.names();");
		expect(said).toContain("void show(Store.Names t)");
	}, 60_000);
	it("an object is not offered without the data it was to be made from", async () => {
		const fixes = await only("    void run(Store s) {\n        Store.Names n = new Store.Table(s.raw().toString());\n    }");
		expect(of(fixes, 3) ?? "").not.toMatch(/becomes `Store\.Names n = new Store\.Table\(\);`|line 3 to `Store\.Names n = new Store\.Table\(\);`/);
	}, 60_000);
});
