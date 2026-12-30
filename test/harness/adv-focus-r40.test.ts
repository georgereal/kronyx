/** nemotron adv-focus-r40: the messages of the turns it lost, on the text and files of those turns. */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { writeFilesAt } from "../../eval/filesAt";
import { acceptedInput, knownCause, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { failedTests, failureFinding } from "../../src/context/ingest/testFailures";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce, type HarnessState } from "../../src/harness/core/projections";
import { unitPrecisionConflicts, unitQuantityConflicts } from "../../src/harness/tools/formatContracts";
import { runJavaCheck } from "../../src/languages/java/javaCheck";
import { repeatedPrintCalls } from "../../src/languages/java/lostValue";
import { readRecord, recordTest } from "../../src/languages/java/testRecord";
import { inToolForm } from "../../src/tools/callForm";

const fixture = (name: string) => readFileSync(path.join(__dirname, "fixtures/r40", `${name}.java.txt`), "utf8");
const MAIN = "src/main/java/com/threadestimator/ThreadEstimator.java";
const READER = "src/main/java/com/threadestimator/ExcelReader.java";
const TEST = "src/test/java/com/threadestimator/ThreadEstimatorTest.java";
const workspace = (files: Record<string, string>): string => {
	const root = mkdtempSync(path.join(tmpdir(), "kronyx-r40-"));
	for (const [p, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); writeFileSync(path.join(root, p), text); }
	return root;
};
const stateOf = (events: Array<Record<string, unknown>>): HarnessState => events.reduce((s, e, i) => reduce(s, { seq: i + 1, at: 0, runId: "r", ...e } as unknown as SessionEvent), initialState());

describe("rows printed twice by one call in two forms", () => {
	const others = [{ path: READER, text: fixture("ExcelReader") }];
	it("`reader.read()` and `new ExcelReader(filePath).read()`: the one outside the capture goes", () => {
		const found = repeatedPrintCalls([{ path: MAIN, text: fixture("T8.ThreadEstimator") }], others);
		expect(found).toMatchObject([{ lines: [98, 102], method: "read", drop: { line: 98 } }]);
	});
	it("two readers of two files are two calls", () => {
		const text = fixture("T8.ThreadEstimator").replace("new ExcelReader(filePath).read();", "new ExcelReader(other).read();");
		expect(repeatedPrintCalls([{ path: MAIN, text }], others)).toEqual([]);
	});
});

describe("a list a method makes and returns, and the caller throws away", () => {
	it("is found with the field it hides, and named when the run ended because that field was empty", async () => {
		const text = fixture("T58.ThreadEstimator");
		const found = (await runJavaCheck(workspace({ [MAIN]: text }), [MAIN]))!.filter((f) => f.kind === "result-dropped");
		expect(found.length).toBeGreaterThan(0);
		expect(found[0]).toMatchObject({ path: MAIN, type: expect.stringMatching(/^rows:137$/) });
		const s = stateOf([
			{ type: "requirements.set", requirements: [{ id: "r1", text: "main accepts one or more input paths.", checks: [], protectedFiles: [] }], keyed: true },
			{ type: "task.created", task: { id: "t1", title: "Read", covers: ["r1"], checks: [{ kind: "run", command: "java x.Main a.xlsx", expect: ["a"], exit: "zero" }], acceptance: { kind: "none" }, dependsOn: [], status: "pending", evidence: [], runId: "r", steps: [{ id: "s1", text: "Read", status: "pending", callIds: [] }] } },
			{ type: "java.findings", findings: found },
			{ type: "check.result", taskId: "t1", check: 0, ok: false, command: "java x.Main a.xlsx", detail: "it failed (non-zero exit)\n", stopped: { path: MAIN, line: 92, method: "main", exit: true, values: [], lines: text.split("\n").slice(88, 93) } },
		]);
		const cause = knownCause(s, toolInputsByCallId(s))!.text;
		expect(cause).toMatch(/line 92 because `rows` was empty/);
		expect(cause).toContain("137");
	}, 60_000);
});

const ROWS = ["[alpha](https://github.com/acme/alpha),alpha,512.00 KB", "[beta](https://github.com/acme/beta),beta,1.50 MB", "Processed 2 repos, total size 2.00 MB"];
const RED = `[ERROR] Failures: 
[ERROR]   ThreadEstimatorTest.topN:210 only 2 rows should be printed with --top=2 ==> expected: <2> but was: <3>
[ERROR]   ThreadEstimatorTest.unsupportedExtensionError:284 should report unsupported extension ==> expected: <true> but was: <false>
[ERROR] Tests run: 20, Failures: 2, Errors: 0, Skipped: 0`;

describe("what the program printed in a failing test", () => {
	const [top, ext] = failedTests(RED);
	const asks = (l: string) => (l.startsWith("Processed") ? "r6" : undefined);
	it("names the counted line that is no row", () => {
		const said = failureFinding(top!, { from: 1, to: 9, count: 2, files: [] } as never, { right: true, asks, recorded: { stream: "stdout", lines: ROWS } })!;
		expect(said).toContain("3. Processed 2 repos, total size 2.00 MB");
		expect(said).toContain("Count the rows without it.");
		expect(failureFinding(top!, { from: 1, to: 9, count: 2, files: [] } as never, { right: true, asks })).toBeUndefined();
	});
	it("says a stream was empty, and that the file has an accepted name", () => {
		expect(failureFinding(ext!, { from: 1, to: 9, text: "unsupported file extension", files: [] } as never, { right: true, asks, recorded: { stream: "stderr", lines: [] } })).toMatch(/printed nothing on stderr/);
		const s = stateOf([{ type: "requirements.set", requirements: [{ id: "r1", text: "Each path is chosen by extension: .csv uses a CSV reader, .xlsx uses the existing ExcelReader; any other extension is a clear error with non-zero exit.", checks: [], protectedFiles: [] }], keyed: true }]);
		const run = (name: string) => ({ args: ["--top=2", name], files: [], stdout: "", stderr: "" });
		expect(acceptedInput(s, run("/tmp/test-1.csv"), "should report unsupported extension")).toMatch(/ends in `\.csv`, which r1 accepts.*Correct the test/s);
		expect(acceptedInput(s, run("/tmp/test-1.xyz"), "should report unsupported extension")).toBe("");
	});
	it("reads a record, and only starts one for a test run it can limit to one test", async () => {
		const b = (t: string) => Buffer.from(t).toString("base64");
		expect(readRecord(`P\nA\t${b("--top=2")}\nF\t${b("a.csv")}\t${b("x,y\n")}\nO\t${b("one ")}\nO\t${b("two\n")}\nE\t${b("bad\n")}\n`)).toEqual({ args: ["--top=2"], files: [{ name: "a.csv", text: "x,y\n" }], stdout: "one two\n", stderr: "bad\n" });
		expect(await recordTest("ant test", "x.Main", { cls: "MainTest", name: "a" })).toBeUndefined();
		expect(await recordTest("mvn -q compile", "x.Main", { cls: "MainTest", name: "a" })).toBeUndefined();
	});
});

describe("edits and facts", () => {
	it("a line-number edit sent as edit_file is a replace_lines", () => {
		expect(inToolForm("edit_file", { path: MAIN, start_line: "21", end_line: "42", new_text: "int a;" })).toMatchObject({ name: "replace_lines", input: { path: MAIN, start_line: 21, end_line: 42, new_text: "int a;" } });
		expect(inToolForm("edit_file", { path: MAIN, edits: [{ old_text: "a", new_text: "b" }], start_line: 1, end_line: 2 })?.name ?? "edit_file").toBe("edit_file");
	});
	it("the message of an assertion over two lines is no expected value", () => {
		const said = `assertTrue(result.stdout.contains("[alpha](https://github.com/acme/alpha),alpha,1.50 MB"),
            "alpha should be second (1.5 MB)");
        assertTrue(result.stdout.contains("[beta](https://github.com/acme/beta),beta,512.00 KB"),
            "beta should be third (512 KB)");`;
		expect(unitPrecisionConflicts(workspace({ [TEST]: said }))).toEqual([]);
		expect(unitQuantityConflicts(workspace({ [TEST]: said }))).toEqual([]);
		// A second expectation over two lines still counts.
		expect(unitPrecisionConflicts(workspace({ [TEST]: `${said}\nassertTrue(\n    out.contains("gamma,2 KB"));` }))).toHaveLength(1);
	});
	it("a run's files are made again from its log", async () => {
		const root = workspace({ "A.java": "class A {\n    int a = 1;\n}\n" });
		const call = (seq: number, name: string, input: unknown, ok = true) => [{ type: "model.response", seq, toolCalls: [{ callId: `c${seq}`, name, input }] }, { type: "tool.finished", seq: seq + 1, callId: `c${seq}`, name, ok, output: "done" }];
		const events = [...call(1, "edit_file", { path: "A.java", edits: [{ old_text: "a = 1", new_text: "a = 2" }] }), ...call(3, "write_file", { path: "B.java", content: "class B {}\n" }), ...call(5, "write_file", { path: "C.java", content: "x" }, false)];
		expect(await writeFilesAt(events as never, root)).toEqual({ wrote: ["A.java", "B.java"], unknown: [] });
		expect(readFileSync(path.join(root, "A.java"), "utf8")).toContain("a = 2");
	});
});
