/** nemotron adv-focus-r3 (31 of 36 gates, stopped by the token budget): the first task was set aside over a broken build
 *  and never came back, so four tests failed for a bug the harness's own check had already named. */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentTool, AgentToolContext } from "@cline/shared";
import { describe, expect, it } from "vitest";
import { baselineFor, chooseLogs } from "../../eval/replayScore";
import { importsOf } from "../../src/harness/tools/certainEdit";
import { mismatchCause } from "../../src/harness/tools/valueMismatch";
import { compileFixHints } from "../../src/languages/java/compileHints";
import { addImport } from "../../src/languages/java/jdkImports";
import { createFileTools } from "../../src/tools/fileTools";
import { meantRange, repeatedEdge } from "../../src/tools/matching";

const BODY = `class T {
    void a(boolean csv) {
        for (var r : rows) {
            System.out.println(r.url() + "," + r.name() + "," + r.size());
        }
        // Summary line
        if (!csv) {
            double total = sum();
            print(total);
        }
            print(total);
        }
    void b() {
    }
}
`;
async function edit(old_text: string, new_text: string) {
	const root = mkdtempSync(path.join(tmpdir(), "r3-"));
	writeFileSync(path.join(root, "T.java"), BODY);
	const tools = new Map(createFileTools({ root } as never).map((t) => [t.name, t as AgentTool<any, string>]));
	const ctx = { agentId: "t", iteration: 1 } as AgentToolContext;
	await tools.get("read_file")!.execute({ path: "T.java" }, ctx);
	const said = await Promise.resolve(tools.get("edit_file")!.execute({ path: "T.java", edits: [{ old_text, new_text }] }, ctx)).catch((e: Error) => `refused: ${e.message}`);
	return { said, text: readFileSync(path.join(root, "T.java"), "utf8") };
}

describe("edits with one reading are made", () => {
	it("an old_text cut at a quote, with the whole corrected line as new_text", async () => {
		const r = await edit("System.out.println(r.url() + ", 'System.out.println(r.url() + "," + r.name() + "," + (long) r.size())');
		expect(r.said).toMatch(/the whole line was replaced/);
		expect(r.text).toContain('            System.out.println(r.url() + "," + r.name() + "," + (long) r.size());\n');
	});
	it("what follows the quote is kept when new_text is no whole statement", async () => {
		const r = await edit("System.out.println(r.url() + ", 'System.out.println(r.url() + ";" + ');
		expect(r.said).toContain("was kept after your new_text");
		expect(r.text).toContain('System.out.println(r.url() + ";" + "," + r.name()');
	});
	it("a closing brace the new_text left out is kept", async () => {
		const old = "// Summary line\n        if (!csv) {\n            double total = sum();\n            print(total);\n        }\n            print(total);\n        }";
		const r = await edit(old, "// Summary line\n        if (!csv) {\n            double total = sum();\n            print((long) total);\n        }");
		expect(r.said).toMatch(/the harness kept that line/);
		expect(r.text).toBe(BODY.replace("print(total);\n        }\n            print(total);\n", "print((long) total);\n        }\n"));
	});
});

describe("a range that starts below lines new_text repeats", () => {
	const FILE = ["// Apply sorting", 'if ("size".equals(mode)) {', "    sortBySize(rows);", "}", "print(rows);", "done();"];
	it("is seen when the copy is two lines or more, one of them code", () => {
		expect(repeatedEdge(FILE, ["// Apply sorting", 'if ("size".equals(mode)) {', "    sortDown(rows);", "}"], 3, 4)).toEqual({ where: "above", from: 1, to: 2 });
		expect(repeatedEdge(FILE, ["check(rows);", "}", "print(rows);", "done();"], 3, 4)).toMatchObject({ where: "below", to: 6 });
	});
	it("is put right when the file then adds up, and left to be refused when it does not", () => {
		const file = ["class A {", "    void m() {", "        old();", "        int rows = 0;", "        int count = 0;", "    }", "}"];
		expect(meantRange("A.java", file, ["        fresh();", "        int rows = 0;", "        int count = 0;"], 3, 3)).toMatchObject({ start: 3, end: 5 });
		const open = ["void m() {", "    // Apply sorting", '    if ("size".equals(mode)) {', "        sort(rows);", "    }", "}"];
		expect(meantRange("A.java", open, ["    // Apply sorting", '    if ("size".equals(mode)) {', "        sort(rows);", "    } else {", "    }"], 4, 4)).toBeUndefined();
	});
	it("not for new lines, nor for lines the range replaces itself", () => {
		expect(repeatedEdge(FILE, ["    sortDown(rows);", "}"], 3, 4)).toBeUndefined();
		expect(repeatedEdge(FILE, FILE.slice(0, 4), 1, 4)).toBeUndefined();
	});
});

describe("missing imports", () => {
	it("go after the last import, once, and never beside one of the same name", () => {
		const t = "package x;\n\nimport java.io.File;\nimport static org.junit.Assert.*;\n\nclass A {}\n";
		expect(addImport(t, "import java.util.List;")).toBe(t.replace("File;\n", "File;\nimport java.util.List;\n"));
		expect(addImport("package x;\n\nclass A {}\n", "import java.util.List;")).toBe("package x;\n\nimport java.util.List;\n\nclass A {}\n");
		expect(addImport("import java.awt.List;\nclass A {}", "import java.util.List;")).toBe("import java.awt.List;\nclass A {}");
	});
	it("a standard class used by its name alone is a missing import, not a missing variable", () => {
		const src = "package x;\nclass A {\n  boolean m(String e) {\n    return Set.of(e).contains(e);\n  }\n}";
		const fix = compileFixHints("[ERROR] /A.java:[4,12] cannot find symbol\n  symbol:   variable Set\n  location: class x.A", () => src)[0]!.fix;
		expect(importsOf(fix)).toEqual(["import java.util.Set;"]);
	});
});

it("rows wrong from one kind of input: a run on another kind is the comparison, not the no-argument run on the same", () => {
	const row = "[beta](https://github.com/acme/beta),beta,1.50 MB";
	const run = (a: string) => `java -cp target/classes com.t.Main${a}`;
	const c = mismatchCause({ command: run(" in/debt.xlsx"), missing: [row], printed: ["[](https://github.com/acme/beta),,0 B"] }, [{ command: run(""), output: row }, { command: run(" repos.csv"), output: row }], "in/debt.xlsx")!;
	expect(c).toMatchObject({ wrongExt: "xlsx", rightIn: { ext: "csv" } });
});

describe("which runs replay-score scores", () => {
	const logs = [["old/a", 1], ["adv-r2/n", 2], ["adv-r3/n", 3]].map(([run, t]) => ({ file: "", run: run as string, t: t as number }));
	const runs = (o: Parameters<typeof chooseLogs>[1]) => chooseLogs(logs, o).map((l) => l.run);
	it("the ones not scored yet, or the newest", () => {
		expect(runs({ scored: { "old/a": 1 } })).toEqual(["adv-r2/n", "adv-r3/n"]);
		expect(runs({ scored: { "old/a": 1, "adv-r2/n": 2, "adv-r3/n": 3 } })).toEqual(["adv-r3/n"]);
		expect(runs({ scored: { "old/a": 1, "adv-r2/n": 2, "adv-r3/n": 2.5 } })).toEqual(["adv-r3/n"]);
		expect(runs({})).toEqual(["adv-r3/n"]);
	});
	it("those named, the newest few, or all on request", () => {
		expect(runs({ only: "adv-r2, old", scored: {} })).toEqual(["old/a", "adv-r2/n"]);
		expect(runs({ last: 2 })).toEqual(["adv-r2/n", "adv-r3/n"]);
		expect(runs({ all: true, scored: { "old/a": 1 } })).toHaveLength(3);
	});
	it("compares with the same runs of the baseline", () => {
		const base = { at: "2026", logs: 9, skipped: [], ungraded: {}, cases: [{ id: "adv-r3/n@4", rule: "edits" as const, pass: true, why: "" }, { id: "old/a@4", rule: "edits" as const, pass: true, why: "" }] };
		expect(baselineFor(base, new Set(["adv-r3/n"]))).toMatchObject({ logs: 1, cases: [{ id: "adv-r3/n@4" }] });
		expect(baselineFor(base, new Set(["new/n"]))).toBeUndefined();
	});
});
