/** nemotron adv-focus-r41: what went wrong in a run that finished, on the text and files of those turns. */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { knownCause, lostValues, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { fixedValueReason, fixedValues } from "../../src/harness/tools/fixedValues";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce } from "../../src/harness/core/projections";
import { inputWriter } from "../../src/languages/java/testInput";
import { inToolForm } from "../../src/tools/callForm";
import { createFileTools, noteShownLines } from "../../src/tools/fileTools";
import { repairContext } from "../../src/tools/matching";

const TESTS = readFileSync(path.join(__dirname, "fixtures/r41/ThreadEstimatorTest.java.txt"), "utf8");
const HELPER = `private static void writeCsv(Path path, String... headerAndRows) throws IOException {
        try (BufferedWriter wr = Files.newBufferedWriter(path)) {
            // First line is the header
            wr.write(headerAndRows[0]);
            wr.newLine();
            // Remaining lines are data rows: githuburl,reponame,filesize
            for (int i = 1; i < headerAndRows.length; i += 3) {
                if (i + 2 < headerAndRows.length) {
                    wr.write(headerAndRows[i] + "," + headerAndRows[i + 1] + "," + headerAndRows[i + 2]);
                    wr.newLine();
                }
            }
        }
    }`;
const COMMENT = "/** Helper: write a CSV with header headerAndRows[0] and data rows */\n    ";
const FIXED = HELPER.replace("int i = 1;", "int i = 3;");

describe("a value of the input written into the program", () => {
	const input = "url,name,size\nhttps://g/a,a,512KB\nhttps://g/eta,eta,not-a-size\n";
	const src = (literal: string) => [{ path: "src/Main.java", text: `class Main {\n  // "not-a-size" is skipped\n  String bad = ${literal};\n}\n` }];
	it("is found by its text, and shown by a run whose output stays the same", () => {
		const [v, ...more] = fixedValues(["not-a-size", "[a](https://g/a),a,512.00 KB"], input, "a row whose size cannot be parsed is skipped", src('"not-a-size"'));
		expect(more).toEqual([]);
		expect(v).toMatchObject({ value: "not-a-size", changed: "not-a-sizex", line: 3 });
		expect(v!.copy).toBe(input.replace("not-a-size", "not-a-sizex"));
		const out = "row a\nSkipped eta: 'not-a-size'";
		expect(fixedValueReason(v!, "in.csv", out, out)).toMatch(/written into the program.*Main\.java line 3/);
		expect(fixedValueReason(v!, "in.csv", out, out.replace("not-a-size", "not-a-sizex"))).toBeUndefined();
	});
	it("raises no question for a value the request names, a header, or code that does not hold it", () => {
		expect(fixedValues(["not-a-size"], input, "report not-a-size rows", src('"not-a-size"'))).toEqual([]);
		expect(fixedValues(["name"], input, "", src('"name"'))).toEqual([]);
		expect(fixedValues(["not-a-size"], input, "", src("raw"))).toEqual([]);
	});
});

describe("the helper that wrote a test's input", () => {
	it("is named with its lines and the call", () => {
		const w = inputWriter(TESTS, "dedupesAreDropped", "/tmp/x/repos.csv")!;
		expect(w).toMatchObject({ method: "writeCsv", line: 87, given: ["githuburl", "reponame", "filesize", "https://github.com/acme/alpha", "alpha", "512KB"] });
		expect(TESTS.split("\n")[w.from - 1]).toContain("void writeCsv(");
		expect(TESTS.split("\n")[w.to - 1]).toBe("    }");
		// Two calls write c.csv: which one is meant is not known.
		expect(inputWriter(TESTS, "dedupesAcrossMultipleFiles", "c.csv")).toBeUndefined();
	});
	it("says how the values were split, and nothing about a file that came out even", () => {
		const given = ["githuburl", "reponame", "filesize", "https://g/alpha", "alpha", "512KB"];
		const said = lostValues(given, ["githuburl", "reponame,filesize,https://g/alpha"], "repos.csv");
		expect(said).toContain("line 1 of repos.csv got 1 value and line 2 got 3 values");
		expect(said).toContain("`alpha`, `512KB` were not written");
		expect(lostValues(given, ["githuburl,reponame,filesize", "https://g/alpha,alpha,512KB"], "repos.csv")).toBe("");
		expect(lostValues(given, ["something", "else,here,now"], "repos.csv")).toBe("");
	});
});

describe("edits that say clearly what they mean", () => {
	it("an old_text under a comment the file does not have", () => {
		const r = repairContext(TESTS, COMMENT + HELPER, COMMENT + FIXED)!;
		expect(TESTS.split(r.oldText)).toHaveLength(2);
		expect(TESTS.replace(r.oldText, () => r.newText)).toContain("for (int i = 3; i < headerAndRows.length");
		// The file has a comment of its own there: which one stays is the model's to say.
		expect(repairContext(TESTS.replace("    private static void writeCsv", "    /** Other. */\n    private static void writeCsv"), COMMENT + HELPER, COMMENT + FIXED)?.note ?? "").not.toMatch(/began with a comment/);
	});
	it("a whole method sent for lines inside another one", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "kronyx-r41-"));
		mkdirSync(path.join(root, "src"));
		writeFileSync(path.join(root, "src/T.java"), TESTS);
		noteShownLines(root, "src/T.java", 1, TESTS.split("\n").length);
		const tool = createFileTools({ root }).find((t) => t.name === "replace_lines")!;
		const send = (text: string) => (tool as unknown as { execute(i: unknown, c: unknown): Promise<string> }).execute({ path: "src/T.java", start_line: 103, end_line: 112, new_text: text }, {});
		// Another signature is another method: written where it was sent, and the file no longer reads.
		expect(await send(FIXED.replace("Path path, String... headerAndRows", "Path path"))).toMatch(/The edit is written, and .*undo_edit/);
		await (createFileTools({ root }).find((t) => t.name === "undo_edit") as unknown as { execute(i: unknown, c: unknown): Promise<string> }).execute({ path: "src/T.java" }, {});
		expect(readFileSync(path.join(root, "src/T.java"), "utf8")).toBe(TESTS);
		expect(await send(COMMENT + FIXED)).toMatch(/whole of `writeCsv`/);
		const now = readFileSync(path.join(root, "src/T.java"), "utf8");
		expect(now.match(/void writeCsv\(/g)).toHaveLength(1);
		expect(now).toContain("int i = 3;");
		expect(now).toContain(TESTS.split("\n").slice(102, 112).join("\n"));
	});
	const root = "/private/var/folders/3q31mh/40000gn/T/kronyx-ws-izz";
	const w = { root, files: [], read: () => undefined, exists: () => false };
	it("a mistyped path to the workspace, only for commands that read and only when it is not there", () => {
		const cmd = (command: string, x: object = w) => (inToolForm("run_command", { command }, x as never)?.input.command);
		const typed = "/var/folders/3q31mh/40000gn_T/kronyx-ws-izz";
		expect(cmd(`cat ${typed}/repos.csv 2>/dev/null; ls -la ${typed}/`)).toBe(`cat ${root}/repos.csv 2>/dev/null; ls -la ${root}/`);
		expect(cmd(`rm -rf ${typed}/target`)).toBeUndefined();
		expect(cmd(`cat ${typed}/a`, { ...w, exists: () => true })).toBeUndefined();
		expect(cmd("cat /somewhere/else/entirely/kronyx-ws-izz/a")).toBeUndefined();
		expect(cmd(`cat ${root}/a`)).toBeUndefined();
	});
	it("a line range given backwards is read the right way round", () => {
		expect(inToolForm("read_file", { path: "a", start_line: 98, end_line: 45 })).toMatchObject({ input: { start_line: 45, end_line: 98 } });
		expect(inToolForm("read_file", { path: "a", start_line: 45, end_line: 98 })).toBeUndefined();
	});
});

it("a message that says too little is traced to the line that prints it, also when the run was recorded", () => {
	const MAIN = "src/main/java/x/Main.java";
	const main = 'package x;\nclass Main {\n  void read() {\n    rows.add(new Row(url, name, size));\n  }\n  void show(Row row) {\n    System.err.println("Skipped " + row.name + " in " + row.url + ": bad value");\n  }\n  record Row(String url, String name, long size) {}\n}\n';
	const err = "Skipped eta in http://e: bad value";
	const events = [
		{ type: "run.facts", text: "Project facts\n\nbad.csv (lines 1-3 of 3):\n1| url,name,size\n2| http://a,alpha,1\n3| http://e,eta,not-a-size\n", files: [] },
		{ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "A bad row is reported", checks: [], protectedFiles: [] }] },
		{ type: "task.created", task: { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], covers: ["r1"], checks: [{ kind: "run", command: "java x.Main bad.csv", expect: ["not-a-size", "bad.csv"], message: { has: ["not-a-size", "bad.csv"], number: 3 }, for: "r1" }], status: "pending", evidence: [], runId: "r", steps: [{ id: "s", text: "Write it", status: "pending", callIds: [] }] } },
		{ type: "model.response", turn: 1, text: "", toolCalls: [{ callId: "c1", name: "write_file", input: { path: MAIN, content: main } }] },
		{ type: "tool.finished", callId: "c1", name: "write_file", ok: true, output: `Wrote ${MAIN}` },
		{ type: "check.result", taskId: "t1", check: 0, command: "java x.Main bad.csv", ok: false, stderr: err, traced: "The harness followed the row.", detail: `output lacks "not-a-size", "bad.csv", and one line naming "not-a-size" and "bad.csv" and line number 3\n[alpha](http://a),alpha,1 B\n${err}` },
	];
	const s = events.reduce((st, e, i) => reduce(st, { seq: i + 1, at: 0, runId: "r", ...e } as unknown as SessionEvent), initialState());
	const text = knownCause(s, toolInputsByCallId(s))!.text;
	expect(text).toContain("is made at Main.java line 7");
	expect(text).toContain("not as fixed text (`not-a-size` is the text of the row's `size` column)");
	expect(text).toMatch(/passed in and kept there:\nMain\.java +4\| rows\.add\(new Row/);
	expect(text).not.toContain("printed as a good one");
});
