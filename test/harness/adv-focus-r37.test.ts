/** nemotron adv-focus-r37 (29 of 36, 71 turns): edits refused for the name of their call, two failing tests lost behind a run
 *  of the third, set-aside work left behind at the pause, three false statements, and causes that were named wrongly. */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { buildHarnessContextProjection, currentStateNote, knownCause, nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { failureFinding, failedTests } from "../../src/context/ingest/testFailures";
import { toResponsesItems } from "../../src/harness/adapters/openai/items";
import type { ModelPort, SessionEvent, ToolCall, ToolPort, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { initialState, reduce } from "../../src/harness/core/projections";
import { filterRuns, standingRuns, testFilter } from "../../src/harness/tools/testScope";
import { fallbackValues, repeatedPrintCalls, saturatingInts } from "../../src/languages/java/lostValue";
import { inToolForm } from "../../src/tools/callForm";
import { createFileTools } from "../../src/tools/fileTools";
import { repairContext } from "../../src/tools/matching";

const MAIN = "src/main/java/x/Main.java";
const READER = "src/main/java/x/CsvReader.java";
const PLAIN = "src/main/java/x/Plain.java";
const TEST = "src/test/java/x/MainTest.java";

/** A log built event by event. */
function log() {
	let seq = 0;
	const evs: SessionEvent[] = [];
	const ev = (e: object) => { evs.push({ ...e, seq: ++seq, at: seq, runId: "r" } as SessionEvent); return seq; };
	const call = (name: string, input: object, ok = true, output = "ok") => {
		const callId = `c${seq}`;
		ev({ type: "model.response", text: "", toolCalls: [{ callId, name, input }] });
		ev({ type: "tool.requested", callId, name, input });
		return ev({ type: "tool.finished", callId, name, ok, output });
	};
	ev({ type: "user.input", text: "go" });
	const state = () => { const s = evs.reduce(reduce, initialState()); return { s, inputs: toolInputsByCallId(s) }; };
	return { ev, call, state };
}

describe("replace_lines with old_text and no line numbers", () => {
	const input = { path: "T.java", old_text: "int a = 1;", new_text: "int a = 2;" };
	it("is an edit_file call; one with line numbers, or without old_text, is not", () => {
		expect(inToolForm("replace_lines", input)).toMatchObject({ name: "edit_file", input: { path: "T.java", edits: [{ old_text: "int a = 1;", new_text: "int a = 2;" }] } });
		expect(inToolForm("replace_lines", { ...input, start_line: null, end_line: null })).toBeDefined();
		expect(inToolForm("replace_lines", { ...input, start_line: 3, end_line: 3 })).toBeUndefined();
		expect(inToolForm("replace_lines", { path: "T.java", new_text: "x" })?.name ?? "replace_lines").toBe("replace_lines");
		expect(inToolForm("edit_file", { path: "T.java", edits: [{ old_text: "a", new_text: "b" }] })).toBeUndefined();
	});
	it("is logged and run as edit_file, and the result says so", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "r37-"));
		writeFileSync(path.join(root, "T.java"), "class T {\n\tint a = 1;\n}\n");
		const file = new Map(createFileTools({ root }).map((t) => [t.name, t as unknown as { execute(i: unknown, c: unknown): Promise<unknown> }]));
		const tools: ToolPort = {
			specs: () => ["edit_file", "replace_lines", "read_file"].map((name) => ({ name, description: "", inputSchema: {} }) as ToolSpec),
			execute: async (name, i) => { try { return { ok: true, output: String(await file.get(name)!.execute(i, {})) }; } catch (e) { return { ok: false, output: (e as Error).message }; } },
		};
		let turn = 0;
		const model: ModelPort = { async complete() { const calls: ToolCall[] = turn++ === 0 ? [{ callId: "a", name: "replace_lines", input }] : []; return { text: calls.length ? "" : "Done.", toolCalls: calls, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const events = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "r", log: events, model, tools, writable: true, workspaceRoot: root, verifier: { check: async () => ({ ok: true, detail: "" }) } } as never).run("go").catch(() => undefined);
		const all = await events.read();
		expect(readFileSync(path.join(root, "T.java"), "utf8")).toContain("int a = 2;");
		const done = all.find((e) => e.type === "tool.finished") as { ok: boolean; output: string };
		expect(done.ok).toBe(true);
		expect(done.output).toMatch(/^Edited T\.java[^\n]*\nThis was sent as replace_lines/);
		expect((all.find((e) => e.type === "model.response") as { toolCalls: ToolCall[] }).toolCalls[0]!.name).toBe("edit_file");
	});
	it("goes back to the provider under the name it ran as", () => {
		const form = inToolForm("replace_lines", input)!;
		const items = toResponsesItems([{ kind: "assistant", text: "", toolCalls: [{ callId: "a", name: form.name, input: form.input }], providerItems: { providerId: "p", modelId: "m", items: [{ type: "function_call", id: "f", call_id: "a", name: "replace_lines", arguments: JSON.stringify(input) }] }, seq: 2 } as never, { kind: "tool", callId: "a", name: form.name, ok: true, output: "ok", seq: 3 } as never], { providerId: "p", modelId: "m" } as never);
		expect(items.find((i) => (i as { type?: string }).type === "function_call")).toMatchObject({ name: "edit_file" });
	});
	it("a line copied with other punctuation, which the edit keeps, is taken from the file", () => {
		const src = "void t() {\n    run();\n    String e = err.toString();\n    int n = 1;\n    check(n);\n}\n";
		const old = "    run();\n    String e = err.toString;\n    int n = 1;";
		const r = repairContext(src, old, old.replace("n = 1", "n = 2"))!;
		expect(r.oldText).toContain("err.toString();");
		expect(r.newText).toBe("    run();\n    String e = err.toString();\n    int n = 2;");
		// Put right in new_text: the same answer. Another word, or a line the edit changes: no guess.
		expect(repairContext(src, old, old.replace("toString;", "toString();").replace("n = 1", "n = 2"))?.newText).toContain("toString();\n    int n = 2;");
		expect(repairContext(src, old, old.replace("toString;", "toString.trim;"))).toBeUndefined();
	});
});

const FULL = `tool error: exit 1
[ERROR] Failures:
[ERROR]   MainTest.sort:7 first ==> expected: <true> but was: <false>
[ERROR]   MainTest.top:12 rows ==> expected: <2> but was: <3>
[INFO]
[ERROR] Tests run: 5, Failures: 2, Errors: 0, Skipped: 0`;
const ONE = `tool error: exit 1
[ERROR] Failures:
[ERROR]   MainTest.sort:7 first ==> expected: <true> but was: <false>
[INFO]
[ERROR] Tests run: 1, Failures: 1, Errors: 0, Skipped: 0`;

describe("a run of one test", () => {
	it("reads the filter, and which tests it takes in", () => {
		expect(testFilter("mvn -q test -Dtest=MainTest#sort 2>&1 | tail -5")).toBe("MainTest#sort");
		expect(testFilter("mvn -q test")).toBeUndefined();
		const sort = { cls: "MainTest", name: "sort" };
		for (const f of ["MainTest#sort", "MainTest", "x.MainTest#top+sort", "Main*", "MainTest.sort", "sort"]) expect(filterRuns(f, sort), f).toBe(true);
		for (const f of ["MainTest#top", "OtherTest", "!MainTest", "MainTest#sorted"]) expect(filterRuns(f, sort), f).toBe(false);
	});
	it("replaces runs of that test only; a run of all of them replaces everything", () => {
		const run = (seq: number, command: string, ok: boolean, output = ok ? "" : ONE) => ({ seq, command, ok, output, family: "mvn test" });
		const seqs = (...r: ReturnType<typeof run>[]) => standingRuns(r).map((x) => x.seq);
		expect(seqs(run(1, "mvn test", false, FULL), run(2, "mvn test -Dtest=MainTest#sort", false), run(3, "mvn test -Dtest=MainTest#sort", true))).toEqual([1, 3]);
		expect(seqs(run(1, "mvn test", false, FULL), run(2, "mvn test -Dtest=MainTest#sort", true), run(3, "mvn test", true))).toEqual([3]);
		// Did not compile: any later run that reached the tests shows that is over.
		expect(seqs(run(1, "mvn test -Dtest=MainTest#top", false, "COMPILATION ERROR"), run(2, "mvn test -Dtest=MainTest#sort", true))).toEqual([2]);
	});
	const after = (ok: boolean) => {
		const l = log();
		l.ev({ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "Add JUnit tests", checks: [], protectedFiles: [] }] });
		l.ev({ type: "task.created", task: { id: "t1", title: "Tests", acceptance: { kind: "none" }, dependsOn: [], covers: ["r1"], checks: [], status: "pending", evidence: [], runId: "r", steps: [{ id: "s", text: "Write the tests", status: "pending", callIds: [] }] } });
		l.call("write_file", { path: TEST, content: "package x;\nclass MainTest {}" }, true, `Wrote ${TEST}`);
		l.call("run_command", { command: "mvn -q test" }, false, FULL);
		l.call("edit_file", { path: TEST, edits: [{ old_text: "a", new_text: "b" }] }, true, `Edited ${TEST}: applied 1 of 1 edits.`);
		l.call("run_command", { command: "mvn -q test -Dtest=MainTest#sort" }, ok, ok ? "" : ONE);
		for (let i = 0; i < 3; i++) l.call("read_file", { path: "pom.xml" }, true, "<project/>");
		return l.state();
	};
	it("failing: the other failure of the whole run stays in Next, and its output in the request", () => {
		const { s, inputs } = after(false);
		expect(nextMoveLine(s, inputs, "r")).toContain("Also failing in the last run of all the tests, from before your later edits, and not run again: top (line 12).");
		const sent = JSON.stringify(buildHarnessContextProjection(s, [], "sys", "r").messages);
		expect(sent).toContain("MainTest.top:12 rows");
		expect(currentStateNote(s, inputs)).toContain("Run on its own after that: sort still fails");
	});
	it("passing: Next goes on with the other failure, and not with the one that passed", () => {
		const { s, inputs } = after(true);
		const line = nextMoveLine(s, inputs, "r")!;
		expect(line).toContain("passes, and it ran only what it names. The last run of all the tests");
		expect(line).toContain("1 test fails");
		expect(line).toContain("MainTest.top:12");
		expect(line).not.toContain("MainTest.sort:7");
	});
});

describe("Java that loses a value", () => {
	const reader = `package x;
class CsvReader {
	void read(java.io.PrintStream out, String line) {
		String[] p = line.split(",");
		long bytes = size(p[2]);
		out.printf("%s,%d%n", p[1], bytes);
	}
	static long size(String t) {
		try {
			return Math.round(Float.parseFloat(t) * 1024);
		} catch (NumberFormatException e) {
			return 0L;
		}
	}
}`;
	const main = `package x;
class Main {
	static void rows(String p) {
		for (Row row : list) {
			if (row.bytes < 0) {
				continue;
			}
		}
	}
	static void load(String p) throws Exception {
		Plain r = new Plain(p);
		r.print();
		java.io.PrintStream old = System.out;
		System.setOut(new java.io.PrintStream(buf));
		try {
			r.print();
		} finally {
			System.setOut(old);
		}
	}
}`;
	const plain = "package x;\nclass Plain {\n\tpublic void print() {\n\t\tSystem.out.println(1);\n\t}\n}";
	it("Math.round of a float, and a cast of a decimal number; not of a double", () => {
		expect(saturatingInts([{ path: READER, text: reader }])).toMatchObject([{ line: 10, fixed: "return Math.round(Double.parseDouble(t) * 1024);" }]);
		const of = (line: string) => saturatingInts([{ path: MAIN, text: `class A {\n\tlong f(double d, float g, int n) {\n\t\t${line}\n\t}\n}` }]).map((p) => p.fixed);
		expect(of("return Math.round(d * 1024);")).toEqual([]);
		expect(of("return Math.round(g * 1.5);")).toEqual([]);
		expect(of("return Math.round(g * 1024);")).toEqual(["return Math.round((double) g * 1024);"]);
		expect(of("return (int) (d * 1024);")).toEqual(["return (long) (d * 1024);"]);
		expect(of("return (int) n;")).toEqual([]);
	});
	it("a fixed number for a text it cannot read, with the test that number does not meet", () => {
		expect(fallbackValues([{ path: READER, text: reader }, { path: MAIN, text: main }])).toMatchObject([{ method: "size", value: 0, lines: [12], tests: [{ path: MAIN, line: 5 }] }]);
		expect(fallbackValues([{ path: READER, text: reader.replace("return 0L;", "return -1;") }, { path: MAIN, text: main }])[0]).toMatchObject({ value: -1, tests: [] });
	});
	it("one printing call made twice, and which one to delete; not in two branches, not a method that does not print", () => {
		const files = [{ path: MAIN, text: main }];
		const others = [{ path: PLAIN, text: plain }];
		expect(repeatedPrintCalls(files, others)).toMatchObject([{ lines: [12, 16], method: "print", prints: { path: PLAIN, line: 4 }, drop: { line: 12 } }]);
		expect(repeatedPrintCalls([{ path: MAIN, text: main.replace("\t\tr.print();\n\t\tjava", "\t\tif (p == null) {\n\t\t\tr.print();\n\t\t} else if (p.isEmpty()) {\n\t\t\tr.print();\n\t\t}\n\t\tjava").replace("\t\t\tr.print();\n\t\t} finally", "\t\t\tq();\n\t\t} finally") }], others)).toEqual([]);
		expect(repeatedPrintCalls(files, [{ path: PLAIN, text: plain.replace("System.out.println(1)", "count++") }])).toEqual([]);
	});

	/** The program above, one failing check, and the project's facts. */
	const failing = (detail: string, o: { reader?: string; stderr?: string } = {}) => {
		const l = log();
		l.ev({ type: "run.facts", text: `Project facts\n\n${PLAIN} (lines 1-6 of 6):\n${plain.split("\n").map((x, i) => `${i + 1}| ${x}`).join("\n")}\n\nbad.csv (lines 1-3 of 3):\n1| url,name,size\n2| http://a,alpha,1\n3| http://e,eta,not-a-size\n`, files: [] });
		const check = (id: string) => ({ kind: "run", command: `java -cp target/classes x.Main bad.csv${id === "r2" ? " --top=1" : ""}`, expect: [], for: id, ...(id === "r1" ? { message: { has: ["not-a-size", "bad.csv"], number: 3 } } : {}) });
		l.ev({ type: "requirements.set", keyed: true, requirements: ["r1", "r2"].map((id) => ({ id, text: `Rows ${id}`, checks: [], protectedFiles: [] })) });
		l.ev({ type: "task.created", task: { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], covers: ["r1", "r2"], checks: [check("r1"), check("r2")], status: "pending", evidence: [], runId: "r", steps: [{ id: "s", text: "Write it", status: "pending", callIds: [] }] } });
		l.call("write_file", { path: MAIN, content: main }, true, `Wrote ${MAIN}`);
		l.call("write_file", { path: READER, content: o.reader ?? reader }, true, `Wrote ${READER}`);
		l.ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true });
		for (const i of [0, 1]) l.ev({ type: "check.result", taskId: "t1", check: i, command: check(`r${i + 1}`).command, ok: false, detail, ...(o.stderr ? { stderr: o.stderr } : {}) });
		l.ev({ type: "requirement.status", id: "r1", status: "unmet", reason: "x" });
		return l.state();
	};
	it("the unreadable row that was printed: which one, as what, and where that comes from", () => {
		const { s, inputs } = failing('output lacks "not-a-size"\n[alpha](http://a),alpha,1 B\n[eta](http://e),eta,0 B');
		const c = knownCause(s, inputs)!;
		expect(c.keys).toEqual(["t1#0", "t1#1"]);
		expect(c.text).toContain('`not-a-size` (bad.csv line 3) cannot be read, and the program prints its row as a good one: "[eta](http://e),eta,0 B"');
		expect(c.text).toContain("`size` in CsvReader.java line 12 (`return 0L;`) answers `0`");
		expect(c.text).toContain("Main.java line 5 `if (row.bytes < 0) {` is the program's test for a bad value");
		expect(nextMoveLine(s, inputs, "r")).toContain("answers `0`");
	});
	it("no place is named when the text does not show one, and nothing when the row was left out", () => {
		const { s, inputs } = failing('output lacks "not-a-size"\n[eta](http://e),eta,7 B');
		expect(knownCause(s, inputs)!.text).toMatch(/^`not-a-size`.*could not be told from the text/);
		const gone = failing('output lacks "not-a-size"\n[alpha](http://a),alpha,1 B\nskipped eta http://e: not-a-size');
		expect(knownCause(gone.s, gone.inputs)).toBeUndefined();
		// The message that it was left out is not the row, on its own stream or with both in one (adv-focus-r41 T10-T19).
		const said = failing('output lacks "not-a-size"\n[alpha](http://a),alpha,1 B\nSkipped eta in http://e: bad size value');
		expect(knownCause(said.s, said.inputs)).toBeUndefined();
		const err = failing('output lacks "not-a-size"\n[alpha](http://a),alpha,1 B\neta http://e 0', { stderr: "eta http://e 0" });
		expect(knownCause(err.s, err.inputs)).toBeUndefined();
	});
	it("a number held at the largest int is followed to the rounding, through a printed text", () => {
		const { s, inputs } = failing('output lacks "http://a,alpha,2147483648"\nhttp://a,alpha,2147483647');
		const text = knownCause(s, inputs)!.text;
		expect(text).toContain("CsvReader.java line 10: `return Math.round(Float.parseFloat(t) * 1024);` → `return Math.round(Double.parseDouble(t) * 1024);`");
		const other = failing('output lacks "http://a,alpha,2147483648"\nhttp://a,alpha,2147483647', { reader: reader.replace("Float.parseFloat", "Double.parseDouble") });
		expect(knownCause(other.s, other.inputs)).toBeUndefined();
	});
	it("rows printed twice: both calls, and the one to delete", () => {
		const { s, inputs } = failing('"[alpha](http://a),alpha,1 B" printed 2 times, expected once\n[alpha](http://a),alpha,1 B\n[alpha](http://a),alpha,1 B');
		expect(knownCause(s, inputs)!.text).toMatch(/`r\.print\(\);` stands in Main\.java at lines 12 and 16.*Plain\.java line 4.*Delete line 12: it runs before line 14/s);
	});
});

it("a text found only inside a longer word is said to be the test's mistake", () => {
	const [f] = failedTests("[ERROR]   MainTest.bad:9 out: [theta](u),theta,1\n[alpha](u),alpha,2\n ==> expected: <false> but was: <true>");
	const at = { from: 8, to: 10, text: "eta", not: true, shown: true, said: "out: ", files: [] } as never;
	expect(failureFinding(f!, at, { right: true, asks: () => undefined })).toContain("finds it inside the word `theta`");
	const [g] = failedTests("[ERROR]   MainTest.bad:9 out: [eta](u),eta,1\n[alpha](u),alpha,2\n ==> expected: <false> but was: <true>");
	expect(failureFinding(g!, at, { right: true, asks: () => undefined })).toContain("and the output has `[eta](u),eta,1`");
});

it("a line of the file that leaves a string open is not put back over the model's correction", () => {
	const file = 'void t() {\n    int before = 1;\n    String csv = "a,b\\n\n    int after = 2;\n}\n';
	const line = 'String csv = "a,b\\n"';
	const fix = repairContext(file, `int before = 1;\n    ${line}\n    int after = 2;`, `int before = 1;\n    ${line}\n        + "1,2\\n";\n    int after = 3;`)!;
	expect(file).toContain(fix.oldText);
	expect(fix.newText).toContain(`${line}\n        + "1,2`);
	expect(fix.note).toContain("the line from new_text went in");
});
