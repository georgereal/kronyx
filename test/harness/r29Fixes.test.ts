import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isCallInput, unitPrecisionConflicts } from "../../src/harness/tools/formatContracts";
import { droppedStatements } from "../../src/tools/fileTools";
import { repairPlan, splitPlan } from "../../src/harness/planning/planChecks";
import { leftoversIn, leftoversNote } from "../../src/harness/tools/leftovers";
import { findRowDrop, gateHolds, javaClasspath, parseProbe, probeCommand, renderRowProbe } from "../../src/languages/java/rowDrop";
import { compileFixHints } from "../../src/languages/java/compileHints";
import { asksForTests, isTestWritingStep } from "../../src/harness/tools/requirementCheck";
import { repeatedCommand } from "../../src/context/adapters/harnessProjection";

const at = (line: string, lit: string) => line.indexOf(`"${lit}"`);

describe("r29: the precision rule reads only expected output", () => {
	it("a literal passed to the code under test is input, not an expectation", () => {
		const call = `assertEquals(512 * 1024, parseFilesize("512KB"));`;
		expect(isCallInput(call, at(call, "512KB"))).toBe(true);
		const expects = `assertEquals("512.00 KB", formatSize(524288));`;
		expect(isCallInput(expects, at(expects, "512.00 KB"))).toBe(false);
		const contains = `assertTrue(out.contains("1.50 MB"));`;
		expect(isCallInput(contains, at(contains, "1.50 MB"))).toBe(false);
	});

	it("no precision conflict from a parser test (r29 T26)", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "r29-"));
		const dir = path.join(root, "src/test/java/x");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "XTest.java"), [
			`class XTest {`,
			`  @Test void parse() { assertEquals(512 * 1024, X.parseFilesize("512KB")); }`,
			`  @Test void fmt() { assertEquals("512.00 KB", X.format(524288)); }`,
			`}`,
		].join("\n"));
		expect(unitPrecisionConflicts(root)).toEqual([]);
	});
});

describe("r29: replace_lines says what it removed", () => {
	it("names statements the replaced lines held that new_text does not (T33)", () => {
		const old = [
			`        Row theta = rows.stream().filter(r -> r.name.equals("theta")).findFirst().orElse(null);`,
			`        assertNotNull(theta, "theta row");`,
			`        assertEquals(700 * 1024, theta.filesize);`,
			`    }`,
		];
		const msg = droppedStatements(old, [`        Row theta = find(rows, "theta");`, `    }`]);
		expect(msg).toContain("2 statements");
		expect(msg).toContain("assertNotNull(theta");
		expect(msg).toContain("assertEquals(700 * 1024");
		expect(msg).not.toContain("Row theta");
	});

	it("a changed line is not a dropped one", () => {
		expect(droppedStatements([`int x = foo(a);`], [`int x = foo(b);`])).toBe("");
		expect(droppedStatements([`}`, ``], [])).toBe("");
	});
});

describe("r29: a task that writes code and tests splits", () => {
	it("moves the tests step into its own task after the code (t1 covered r1–r8, T26 tests while r1 failed)", () => {
		const reqs = [
			{ id: "r1", text: "Accept multiple input files (.csv or .xlsx)" },
			{ id: "r2", text: "Deduplicate rows by githuburl" },
			{ id: "r8", text: "Add JUnit tests for dedupe and sorting" },
		];
		const tasks = [{
			id: "t1",
			title: "Implement",
			covers: ["r1", "r2", "r8"],
			dependsOn: [] as string[],
			checks: [] as never[],
			acceptance: { kind: "none" as const },
			steps: [
				{ text: "Rewrite ThreadEstimator.java main to parse CLI args, read CSV/XLSX inputs" },
				{ text: "Write JUnit tests in ThreadEstimatorTest.java for dedupe, sorting, --top", signal: { tool: "write_file", path: "src/test/java/com/x/ThreadEstimatorTest.java" } },
				{ text: "Verify mvn -q compile && mvn -q test passes" },
			],
		}];
		let n = 0;
		const out = splitPlan(reqs, tasks, (b) => `${b}${++n > 1 ? n : ""}`, (t) => asksForTests(t) || isTestWritingStep(t), isTestWritingStep, "src/main/java/com/x/ThreadEstimator.java");
		const t1 = out.tasks.find((t) => t.id === "t1")!;
		const tests = out.tasks.find((t) => t.covers?.includes("r8") && t.id !== "t1")!;
		expect(tests).toBeTruthy();
		expect(t1.covers).not.toContain("r8");
		expect(t1.steps.some((s) => /JUnit/.test(s.text))).toBe(false);
		expect(tests.steps[0]!.text).toMatch(/JUnit/);
		expect(tests.dependsOn).not.toContain("t1"); // r36: the tests task starts with the code and closes on its own check
		expect(tests.checks).toEqual([{ kind: "test", file: "src/test/java/com/x/ThreadEstimatorTest.java", name: "*" }]);
		expect(out.repairs.join(" ")).toMatch(/tests step moved/);
	});
});

describe("r29: debug prints are leftovers", () => {
	it("a DEBUG print the run added holds the step (T25)", () => {
		const text = `class A {\n  void m(String ext) {\n    System.err.println("DEBUG: ext=" + ext);\n    System.out.println("Processed");\n  }\n}`;
		const found = leftoversIn("src/main/java/A.java", text, "");
		expect(found.map((f) => f.kind)).toEqual(["debug"]);
		expect(leftoversNote("A.java", found)).toMatch(/1 debug print.*delete the debug prints/is);
		// One the file had before the run is not the run's.
		expect(leftoversIn("src/main/java/A.java", text, `    System.err.println("DEBUG: ext=" + ext);`)).toEqual([]);
	});
});

const R29_LOOP = [
	"package com.threadestimator;",
	"public class ThreadEstimator {",
	"    static java.util.List<Row> read(String inputFile) {",
	"        java.util.List<Row> rows = new java.util.ArrayList<>();",
	"        String output = buf.toString();",
	"        for (String line : output.split(\"\\\\R\")) {",
	"            if (line.isBlank()) continue;",
	"            String outputLine = line;",
	"double rawSize = parseFormattedSizeBack(outputLine);",
	"            if (rawSize >= 0) {",
	"                rows.add(new Row(line, line, (long) rawSize));",
	"            }",
	"        }",
	"        return rows;",
	"    }",
	"    static double parseFormattedSizeBack(String formatted) {",
	"        return -1;",
	"    }",
	"}",
].join("\n");

describe("r29: where the rows are dropped", () => {
	it("finds the loop, the call and the gate in r29's code", () => {
		const site = findRowDrop("src/main/java/com/threadestimator/ThreadEstimator.java", R29_LOOP)!;
		expect(site).toMatchObject({ className: "com.threadestimator.ThreadEstimator", loopLine: 6, method: "parseFormattedSizeBack", callLine: 9, resultVar: "rawSize", gateLine: 10, gate: "rawSize >= 0", gateKind: "keep", silent: true, declLine: 16 });
		expect(site.rowVars).toEqual(["line", "outputLine"]);
		expect(gateHolds(site, "-1.0")).toBe(false);
		expect(gateHolds(site, "524288.0")).toBe(true);
	});

	it("a skip with a message is not silent; a continue-gate is a drop", () => {
		const text = R29_LOOP.replace("            if (rawSize >= 0) {\n                rows.add(new Row(line, line, (long) rawSize));\n            }", "            if (rawSize < 0) { System.err.println(\"bad \" + line); continue; }\n            rows.add(new Row(line, line, (long) rawSize));");
		const site = findRowDrop("X.java", text)!;
		expect(site).toMatchObject({ gate: "rawSize < 0", gateKind: "drop", silent: false });
	});

	it("builds a probe command on the check's classpath and reads its answers", () => {
		const site = findRowDrop("src/main/java/com/threadestimator/ThreadEstimator.java", R29_LOOP)!;
		const cp = javaClasspath(`mvn -q compile && java -cp "target/classes:$(cat target/cp.txt)" com.threadestimator.ThreadEstimator repos.csv`);
		expect(cp).toBe(`"target/classes:$(cat target/cp.txt)"`);
		const cmd = probeCommand(site, ["[a](u),a,512.00 KB", "512.00 KB"], cp);
		expect(cmd).toContain(`getDeclaredMethod("parseFormattedSizeBack", String.class)`);
		expect(cmd).toContain(`"[a](u),a,512.00 KB", "512.00 KB"`);
		expect(parseProbe("noise\nKRONYX_PROBE 0 -1.0\nKRONYX_PROBE 1 524288.0\n", 2)).toEqual(["-1.0", "524288.0"]);
	});

	it("says where the rows went, with the measured value", () => {
		const text = renderRowProbe({
			path: "src/main/java/com/threadestimator/ThreadEstimator.java", method: "parseFormattedSizeBack", declLine: 206, loopLine: 181,
			loopText: `for (String line : output.split("\\\\R")) {`, callLine: 184, callText: "double rawSize = parseFormattedSizeBack(outputLine);",
			gateLine: 185, gate: "rawSize >= 0", gateKind: "keep", silent: true, expected: 4,
			inputs: [{ value: "[alpha](https://github.com/acme/alpha),alpha,512.00 KB", returned: "-1.0", kept: false }, { value: "512.00 KB", returned: "524288.0", kept: true }],
		});
		expect(text).toContain("none of the 4 rows");
		expect(text).toContain("line 185 keeps a row only when `rawSize >= 0`");
		expect(text).toContain("it returned -1.0, so line 185 drops it");
		expect(text).toContain("Read 4, kept 0, and a dropped row prints no message");
		expect(text).toContain("On `512.00 KB` alone it returns 524288.0, which the condition keeps");
	});
});

describe("r29: a method another class declares", () => {
	it("tells the test to call ThreadEstimator's static method instead of declaring a copy (T29–T34)", () => {
		const files: Record<string, string> = {
			"src/test/java/com/threadestimator/ThreadEstimatorTest.java": "package com.threadestimator;\nclass ThreadEstimatorTest {\n  void t() {\n    long v = parseFilesize(\"512KB\");\n  }\n}\n",
			"src/main/java/com/threadestimator/ThreadEstimator.java": "package com.threadestimator;\npublic class ThreadEstimator {\n  static long parseFilesize(String s) {\n    return 0;\n  }\n}\n",
		};
		const out = `[ERROR] /w/src/test/java/com/threadestimator/ThreadEstimatorTest.java:[4,14] cannot find symbol\n[ERROR]   symbol:   method parseFilesize(java.lang.String)\n[ERROR]   location: class com.threadestimator.ThreadEstimatorTest`;
		const read = (p: string) => files[Object.keys(files).find((k) => p.endsWith(k))!];
		const hints = compileFixHints(out, read, 6, Object.keys(files));
		const fix = hints.map((h) => h.fix).join(" ");
		expect(fix).toContain("ThreadEstimator.parseFilesize(");
		expect(fix).toMatch(/Do not declare a copy here/);
	});
});

describe("r29: the same command twice", () => {
	it("is named when its output did not change and nothing was edited (T11–T13)", () => {
		const cmd = "java -cp target/classes com.x.Main repos.csv";
		const tool = (seq: number, callId: string) => ({ kind: "tool", seq, callId, name: "run_command", ok: true, output: "exit 0 (in 1.2s)\n" });
		const state = { messages: [tool(1, "a"), { kind: "tool", seq: 2, callId: "r", name: "read_file", ok: true, output: "x" }, { ...tool(3, "b"), output: "exit 0 (in 0.9s)\n" }], fileChanges: [] } as never;
		const inputs = new Map<string, unknown>([["a", { command: cmd }], ["b", { command: cmd }], ["r", { path: "A.java" }]]);
		expect(repeatedCommand(state, inputs)).toEqual({ command: cmd, times: 2 });
		const edited = { messages: [tool(1, "a"), { kind: "tool", seq: 2, callId: "w", name: "edit_file", ok: true, output: "ok" }, tool(3, "b")], fileChanges: [] } as never;
		inputs.set("w", { path: "A.java", edits: [{ old_text: "a", new_text: "b" }] });
		expect(repeatedCommand(edited, inputs)).toBeUndefined();
	});
});

describe("r29: split runs again after repair", () => {
	it("a tests requirement repair joined to the code task ends in its own task", () => {
		const reqs = [
			{ id: "r1", text: "main accepts one or more input paths as CLI arguments", checks: [], protects: [] },
			{ id: "r2", text: "Rows from all inputs are merged and deduplicated by githuburl", checks: [], protects: [] },
			{ id: "r8", text: "Add JUnit tests for dedupe, sorting, --top, and the malformed-row skip", checks: [], protects: [] },
		];
		const t1 = {
			id: "t1", title: "Implement", covers: ["r1", "r2"], dependsOn: [] as string[], acceptance: { kind: "none" as const },
			steps: [
				{ text: "Rewrite ThreadEstimator.java main to parse CLI args and merge rows" },
				{ text: "Write JUnit tests in ThreadEstimatorTest.java for dedupe, sorting, --top, and malformed-row skip", signal: { tool: "write_file", path: "src/test/java/x/ThreadEstimatorTest.java" } },
			],
		};
		const tests = { isTestsRequirement: (t: string) => asksForTests(t) || isTestWritingStep(t), isTestStep: isTestWritingStep };
		const first = splitPlan(reqs, [t1], (b) => b, tests.isTestsRequirement, isTestWritingStep);
		expect(first.tasks).toHaveLength(1);
		const repaired = repairPlan(reqs as never, first.tasks, tests);
		expect(repaired.tasks[0]!.covers).toContain("r8");
		const again = splitPlan(reqs, repaired.tasks, (b) => b, tests.isTestsRequirement, isTestWritingStep);
		const own = again.tasks.find((t) => t.id !== "t1" && t.covers?.includes("r8"))!;
		expect(own.dependsOn).not.toContain("t1"); // r36
		expect(again.tasks.find((t) => t.id === "t1")!.covers).not.toContain("r8");
	});
});
