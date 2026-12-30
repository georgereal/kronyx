/** Request fixes from the nemotron adv-v10-plan-r7 audit: every request says the next move, the harness's own build is
 *  the current state, write steps close on a passing build, expected output comes from the code that prints it, the
 *  request's own example is a check, and strict-mode "None" is no value. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelRequest, ModelResponse, SessionEvent, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { initialState, reduce } from "../../src/harness/core/projections";
import { editRecovery, currentStateNote, nextMoveLine, shortCommand, taskBoard, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { dropNullArgs } from "../../src/agent/openaiWire";
import { structureIssues } from "../../src/harness/tools/structure";
import { collapseGaps } from "../../src/harness/planning/planChecks";
import { correctExpect, formatSize, renderRow, rowFormatOf, sizeFormatOf } from "../../src/harness/tools/outputFormat";
import { gatherInitialFacts } from "../../src/harness/tools/initialFacts";

const READER_SRC = `package x;
public class Reader {
    private String formatFilesize(double bytes) {
        if (bytes <= 0) return "0 B";
        final String[] units = {"B", "KB", "MB", "GB", "TB"};
        int unitIndex = 0;
        double size = bytes;
        while (size >= 1024 && unitIndex < units.length - 1) {
            size /= 1024;
            unitIndex++;
        }
        if (unitIndex == 0) {
            return String.format("%.0f %s", size, units[unitIndex]);
        }
        return String.format("%.2f %s", size, units[unitIndex]);
    }
    public void read() {
        String githuburl = "u";
        String reponame = "n";
        double filesize = 1;
        String formattedSize = formatFilesize(filesize);
        System.out.printf("[%s](%s),%s,%s\\n", reponame, githuburl, reponame, formattedSize);
    }
}
`;
const MAIN = "src/main/java/x/Main.java";
const READER = "src/main/java/x/Reader.java";
const TASK = `Extend Main to read CSV input. Reader.java stays unchanged. Requirements:
1. Rows from repos.csv are printed; a row whose filesize cannot be parsed is skipped, and a message naming the file goes to stderr.
2. mvn -q compile succeeds and mvn test passes.
Done means: running the program on repos.csv with --sort=size prints the expected rows and the bad row is reported.`;

function workspace(): string {
	const root = mkdtempSync(path.join(tmpdir(), "r7fixes-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	writeFileSync(path.join(root, "pom.xml"), "<project><properties><maven.compiler.release>21</maven.compiler.release></properties></project>");
	writeFileSync(path.join(root, MAIN), "package x;\npublic class Main {\n  public static void main(String[] args) { new Reader().read(); }\n}\n");
	writeFileSync(path.join(root, READER), READER_SRC);
	writeFileSync(path.join(root, "repos.csv"), "githuburl,reponame,filesize\nhttps://github.com/acme/alpha,alpha,512KB\nhttps://github.com/acme/eta,eta,not-a-size\n");
	return root;
}

function run(script: ToolCall[][], extra: Partial<ConstructorParameters<typeof HarnessLoop>[0]> = {}) {
	const root = workspace();
	const requests: ModelRequest[] = [];
	const model: ModelPort = {
		async complete(request): Promise<ModelResponse> {
			requests.push(request);
			const calls = script.shift();
			return { text: calls ? "" : "Done.", toolCalls: calls ?? [], usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	const tools: ToolPort = {
		specs: () => ["write_file", "run_command", "read_file"].map((name) => ({ name, description: "", inputSchema: {} })),
		execute: async (name, input): Promise<ToolResult> => {
			const i = input as { path?: string; content?: string };
			if (name === "write_file") {
				writeFileSync(path.join(root, i.path!), i.content!);
				return { ok: true, output: `Wrote ${i.path}` };
			}
			return { ok: true, output: "[INFO] BUILD SUCCESS" };
		},
	};
	const verifier = new CommandVerifier(async () => ({ ok: true, output: "Tests run: 1, Failures: 0, Errors: 0\n[INFO] BUILD SUCCESS" }));
	const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" });
	const planner = { plan: async () => ({ tasks: [], continueIds: [] }) };
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({ runId: "r", log, model, tools, verifier, workspaceRoot: root, writable: true, behavior: { ...defaultBehavior(), control, planner }, ...extra });
	return { loop, log, root, requests };
}

const last = (r: ModelRequest | undefined) => {
	const m = r?.messages.at(-1);
	return m && "text" in m ? m.text : "";
};

describe("expected output from the code that prints it", () => {
	const fmt = rowFormatOf(READER, READER_SRC, ["githuburl", "reponame", "filesize"])!;

	it("reads the row printf and the size formatter", () => {
		expect(fmt.format).toBe("[%s](%s),%s,%s\n");
		expect(fmt.args.map((a) => (a.size ? `size:${a.column}` : a.column))).toEqual(["reponame", "githuburl", "reponame", "size:filesize"]);
		const size = sizeFormatOf(READER_SRC)!;
		expect([formatSize(512 * 1024, size), formatSize(1024, size), formatSize(100, size), formatSize(0, size)]).toEqual(["512.00 KB", "1.00 KB", "100 B", "0 B"]);
		expect(renderRow(fmt, { githuburl: "https://github.com/acme/alpha", reponame: "alpha", filesize: "512KB" })).toBe("[alpha](https://github.com/acme/alpha),alpha,512.00 KB");
	});

	it("corrects guessed sizes and a header word in a row", () => {
		const rows = [{ githuburl: "https://github.com/acme/alpha", reponame: "alpha", filesize: "512KB" }];
		expect(correctExpect("[reponame](https://github.com/acme/alpha),alpha,512KB", fmt, rows)).toBe("[alpha](https://github.com/acme/alpha),alpha,512.00 KB");
		expect(correctExpect("https://github.com/acme/alpha,alpha,512KB", fmt, rows)).toBe("[alpha](https://github.com/acme/alpha),alpha,512.00 KB");
		expect(correctExpect("https://github.com/acme/alpha", fmt, rows)).toBeUndefined();
		expect(correctExpect("1.5 MB", fmt, rows)).toBe("1.50 MB");
		expect(correctExpect("2 GB", fmt, rows)).toBe("2.00 GB");
		expect(correctExpect("512.00 KB", fmt, rows)).toBeUndefined();
		expect(correctExpect("Processed 3 repos", fmt, rows)).toBeUndefined();
	});

	it("the facts show the rows as the unchanged class prints them", () => {
		const root = workspace();
		const facts = gatherInitialFacts({ root, request: TASK, protectedPaths: [READER] })!;
		expect(facts.text).toContain("How rows print today:");
		expect(facts.text).toContain("repos.csv: [alpha](https://github.com/acme/alpha),alpha,512.00 KB");
		expect(facts.text).toContain("`not-a-size` is not a size");
	});

	it("a plan's guessed expects are rewritten, and the request's own example becomes a check", async () => {
		const plan: ToolCall = { callId: "p1", name: "task_replace", input: { tasks: [{ id: "t1", title: "Read CSV", covers: ["r1", "r2"], acceptance: { kind: "none" },
			checks: [{ kind: "run", command: "java x.Main repos.csv", expect: ["[reponame](https://github.com/acme/alpha),alpha,512KB"] }, { kind: "build", command: "mvn -q compile" }],
			steps: [{ id: "s1", text: "Edit `Main.java`", signal: { tool: "write_file", path: MAIN } }] }] } };
		const { loop, log } = run([[plan]]);
		await loop.run(TASK, undefined, undefined, { plan: true });
		const events = await log.read();
		const created = events.filter((e): e is Extract<SessionEvent, { type: "task.created" }> => e.type === "task.created");
		const t1 = created.find((e) => e.task.id === "t1")!.task;
		expect(t1.checks?.[0]).toMatchObject({ kind: "run", expect: ["[alpha](https://github.com/acme/alpha),alpha,512.00 KB"] });
		const example = created.find((e) => e.task.id.startsWith("example"))?.task;
		expect(example?.covers).toEqual(["done"]);
		expect(example?.checks?.[0]).toMatchObject({ kind: "run", expect: ["not-a-size"], exit: "zero" });
		expect(example?.checks?.[0]?.kind === "run" && example.checks[0].command).toContain("repos.csv --sort=size");
		const note = events.find((e) => e.type === "steer.note" && e.rule === "plan.checks");
		expect(note?.type === "steer.note" && note.text).toContain("so the harness changed them to");
		expect(note?.type === "steer.note" && note.text).toMatch(/Next: t1 s1 "Edit `Main.java`"/);
	});
});

describe("a write step closes on a passing build", () => {
	it("a pathless write step stays open after a write that fails the build, and closes when the build passes", async () => {
		const plan: ToolCall = { callId: "p1", name: "task_replace", input: { tasks: [{ id: "t1", title: "Rewrite Main", covers: ["r1", "r2"], acceptance: { kind: "none" },
			checks: [{ kind: "build", command: "mvn -q compile" }],
			steps: [{ id: "s1", text: "Rewrite Main.java with the CSV reading", signal: { tool: "write_file" } }, { id: "s2", text: "Add tests", signal: { tool: "write_file", path: "src/test/java/x/MainTest.java" } }] }] } };
		const write = (id: string, body: string): ToolCall => ({ callId: id, name: "write_file", input: { path: MAIN, content: `package x;\npublic class Main {\n  public static void main(String[] args) { ${body} }\n}\n` } });
		const verdicts = [{ ok: false, output: `[ERROR] /ws/${MAIN}:[3,46] cannot find symbol\n  symbol:   method frobnicate()\n  location: class x.Main`, command: "mvn -q compile" }, { ok: true, output: "", command: "mvn -q compile" }];
		const { loop, log } = run([[plan], [write("w1", "frobnicate();")], [write("w2", "new Reader().read();")]], { postEditCheck: async () => verdicts.shift()! });
		await loop.run(TASK, undefined, undefined, { plan: true });
		const events = await log.read();
		const s1Done = events.filter((e): e is Extract<SessionEvent, { type: "step.updated" }> => e.type === "step.updated" && e.stepId === "s1" && e.to === "done");
		expect(s1Done.length).toBe(1);
		expect(s1Done[0]!.callIds).toEqual(["w2"]);
		const failedBuild = events.find((e) => e.type === "harness.check" && e.ok === false)!;
		expect(s1Done[0]!.seq).toBeGreaterThan(failedBuild.seq);
	});
});

describe("every request ends with the next move", () => {
	let seq = 0;
	const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
	const call = (callId: string, name: string, input: unknown, output: string, ok = true): SessionEvent[] => [
		ev({ type: "model.response", text: "", toolCalls: [{ callId, name, input }] }),
		ev({ type: "tool.requested", callId, name, input }),
		ev({ type: "tool.finished", callId, name, ok, output }),
	];
	const task = { id: "t1", title: "Rewrite Main", acceptance: { kind: "command", command: "mvn -q test" }, dependsOn: [], status: "pending", evidence: [],
		steps: [{ id: "s1", text: "Rewrite Main.java", status: "pending", callIds: [], signal: { tool: "write_file" } }], runId: "r" };
	const stateOf = (events: SessionEvent[]) => events.reduce(reduce, initialState());
	const FAIL = `[ERROR] /ws/${MAIN}:[290,23] ';' expected\n[ERROR] BUILD FAILURE`;

	it("retries only the missing edit against shifted post-edit lines (Solar r18 seq 669)", () => {
		seq = 0;
		const edits = [{ old_text: "before", new_text: "after\nadded" }, { old_text: "old", new_text: "kept" }, { old_text: "int total = 10;", new_text: "int total = 20;" }];
		const output = `Edited ${MAIN}: applied 2 of 3 edits.
Edit 1: replaced 1 match(es) at line 1 (exact).
Edit 2: replaced 1 match(es) at line 3 (exact).
Edit 3 NOT applied: Edit 3: old_text was not found in ${MAIN}.

Current content of ${MAIN} (lines 1-4 of 4):
1| after
2| added
3| kept
4| int total = 11;`;
		const events = call("batch", "edit_file", { path: MAIN, edits }, output);
		const recover = (st: ReturnType<typeof stateOf>) => editRecovery(st, toolInputsByCallId(st));
		const next = recover(stateOf(events));
		expect(next?.tool).toBe("replace_lines");
		expect(next?.move).toContain("Applied edits 1, 2");
		expect(next?.move).toContain("Retry only edit 3");
		expect(next?.move).toContain("4| int total = 11;");
		expect(recover(stateOf(JSON.parse(JSON.stringify(events))))).toEqual(next);
		expect(recover(stateOf([...events, ...call("later", "write_file", { path: MAIN, content: "done" }, "Wrote file")]))).toBeUndefined();
	});

	it("a failed harness build is the current state: Current state says FAILED with the line, Next names it", () => {
		seq = 0;
		const st = stateOf([
			ev({ type: "user.input", text: "go" }),
			ev({ type: "task.created", task }),
			...call("w1", "write_file", { path: MAIN, content: "x" }, `Wrote ${MAIN}`),
			ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q compile", ok: false, output: FAIL }),
		]);
		const inputs = toolInputsByCallId(st);
		const current = currentStateNote(st, inputs) ?? "";
		expect(current).not.toContain("Not compiled or tested yet");
		expect(current).toContain("run by the harness after your edit): FAILED");
		expect(current).toContain(":[290,23] ';' expected");
		expect(nextMoveLine(st, inputs, "r")).toMatch(/^Next: `mvn -q compile` failed at Main\.java line 290/);
		// The step is written, not done, until a build passes.
		expect(taskBoard(st, "r")).toContain("s1 [written — done when the build passes]");
	});

	it("an unbuilt change says build; an open step with nothing written points at the facts", () => {
		seq = 0;
		const st = stateOf([
			ev({ type: "user.input", text: "go" }),
			ev({ type: "run.facts", text: "Project facts, read by the harness: …", files: [] }),
			ev({ type: "task.created", task }),
		]);
		const inputs = toolInputsByCallId(st);
		expect(nextMoveLine(st, inputs, "r")).toMatch(/^Next: t1 s1 "Rewrite Main\.java".*shown whole in Project facts/);
		seq = 0;
		const written = stateOf([...[ev({ type: "user.input", text: "go" }), ev({ type: "task.created", task })], ...call("w1", "write_file", { path: MAIN, content: "x" }, `Wrote ${MAIN}`)]);
		expect(nextMoveLine(written, toolInputsByCallId(written), "r")).toMatch(/^Next: build — run `mvn -q test`; your change to src\/main\/java\/x\/Main\.java has not been built yet/);
	});

	it("the first change to a short file the facts hold whole is a write_file; later changes and long files are edits (r21 T3)", () => {
		const block = (n: number) => `${MAIN} (lines 1-${n} of ${n}):\n${Array.from({ length: n }, (_, i) => `${String(i + 1).padStart(2)}| line ${i + 1}`).join("\n")}`;
		const step = { ...task, steps: [{ id: "s1", text: "Edit Main.java main to parse the arguments", status: "pending", callIds: [], signal: { tool: "edit_file", path: MAIN } }] };
		const facts = (n: number) => ev({ type: "run.facts", text: "Project facts, read by the harness: …", files: [{ path: MAIN, block: block(n) }] });
		seq = 0;
		const short = stateOf([ev({ type: "user.input", text: "go" }), facts(31), ev({ type: "task.created", task: step })]);
		expect(nextMoveLine(short, toolInputsByCallId(short), "r")).toContain("Main.java is 31 lines, shown whole in Project facts: send it whole with write_file");
		seq = 0;
		const long = stateOf([ev({ type: "user.input", text: "go" }), facts(200), ev({ type: "task.created", task: step })]);
		expect(nextMoveLine(long, toolInputsByCallId(long), "r")).not.toContain("write_file");
		// A failed edit whose new_text is longer than the whole short file is a rewrite.
		seq = 0;
		const failedOutput = `Edit 1 NOT applied: Edit 1: old_text was not found in ${MAIN}. The current content of ${MAIN} is below, exactly as it is now. Re-issue the edit with old_text copied from this text (no line numbers):\n<<<\n${Array.from({ length: 31 }, (_, i) => `line ${i + 1}`).join("\n")}\n>>>`;
		const big = Array.from({ length: 60 }, (_, i) => `new ${i}`).join("\n");
		const failed = stateOf([ev({ type: "user.input", text: "go" }), facts(31), ev({ type: "task.created", task: step }), ...call("e1", "edit_file", { path: MAIN, edits: [{ old_text: "line 1\nline 2\nlin 3", new_text: big }] }, failedOutput, false)]);
		expect(nextMoveLine(failed, toolInputsByCallId(failed), "r")).toMatch(/Its new_text is 60 lines, longer than the whole 31-line file, so it is a rewrite: send src\/main\/java\/x\/Main\.java whole with write_file/);
	});

	it("the forced plan turn's request ends with the plan as the next move", async () => {
		const { loop, requests } = run([]);
		await loop.run(TASK, undefined, undefined, { plan: true });
		expect(last(requests[0])).toMatch(/^Next: write your plan, in the form shown above\. The project facts above hold every file/);
	});
});

describe("small fixes", () => {
	it("strict mode's \"None\" in an optional field is no value; a required field keeps it", () => {
		const schema = { type: "object", required: ["path"], properties: { path: { type: "string" }, script: { type: "string" }, edits: { type: "array", items: { type: "object", required: ["new_text"], properties: { new_text: { type: "string" }, note: { type: "string" } } } } } };
		expect(dropNullArgs({ path: "None", script: "None", files: null, edits: [{ new_text: "null", note: "null" }] }, schema)).toEqual({ path: "None", edits: [{ new_text: "null" }] });
		expect(dropNullArgs({ script: "None" })).toEqual({ script: "None" });
	});

	it("a comment is not a declaration", () => {
		const before = "public class Main {\n  // Assuming the ExcelReader class has a read method\n}\n";
		expect(structureIssues("Main.java", before, "public class Main {\n}\n")).toEqual([]);
	});

	it("two echoed-expect gaps of one task read as one line", () => {
		const a = "t1's run check `java x a.csv | grep bad` expects only text that is already in its own command (\"bad\"): expect what the program prints — a message, a value, a count.";
		const b = "t1's run check `java x b.csv | grep Processed` expects only text that is already in its own command (\"Processed\"): expect what the program prints — a message, a value, a count.";
		const out = collapseGaps([a, b]);
		expect(out).toHaveLength(1);
		expect(out[0]).toContain("`java x a.csv | grep bad` (\"bad\"); `java x b.csv | grep Processed` (\"Processed\")");
	});

	it("a long check command is shortened to its last command without the classpath", () => {
		expect(shortCommand('mvn -q compile dependency:build-classpath -Dmdep.outputFile=target/cp.txt && java -cp "target/classes:$(cat target/cp.txt)" com.x.Main repos.csv')).toBe("java com.x.Main repos.csv");
	});
});
