import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentToolContext } from "@cline/shared";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { initialState, reduce } from "../../src/harness/core/projections";
import { judgeRequirement } from "../../src/harness/tools/completionChecks";
import { messageSites, siteForInput, wantedMessage } from "../../src/harness/tools/messageSource";
import { compileFixHints } from "../../src/languages/java/compileHints";
import { emptyCalls } from "../../src/languages/java/unreadRows";
import { createFileTools } from "../../src/tools/fileTools";

// nemotron adv-focus-r29: half the run (T11-T34) went on one message whose place was named wrong.
const MAIN = "src/main/java/x/Main.java";
const src = (message: string, count = "") => `package x;
class Main {
    public static void main(String[] args) {
        for (String arg : args) {
            if (arg.endsWith(".csv")) {
                long lineNo = 1;
                for (Row row : readCsv(arg)) {
                    if (row.size == null) {
                        messages.add(${message});
                        continue;
                    }
                    lineNo++;${count}
                }
            } else if (arg.endsWith(".xlsx")) {
                long lineNo = 1;
                for (Row row : readXlsx(arg)) {
                    messages.add(${message});
                }
            }
        }
        System.out.println("Processed " + n + " names, total size " + total);
        for (String m : messages) System.err.println(m);
    }
    static List<Row> readCsv(String p) {
        String url = parts[0].trim();
        rows.add(new Row(url, null));
        return rows;
    }
    static class Row {
        String url;
        Double size;
    }
}`;
const WITH_LINE = '"File: " + arg + ", line " + lineNo + ": " + row.url';
const REASON = 'output lacks "not-a-size", and one line naming "not-a-size" and "in.csv" and line number 3';
const CMD = "java -cp target/classes x.Main in.csv";

function next(rounds: Array<{ source: string; printed: string }>): string[] {
	let seq = 0;
	let state = initialState();
	const ev = (e: object) => { state = reduce(state, { ...e, seq: ++seq, at: seq, runId: "r" } as SessionEvent); };
	ev({ type: "user.input", text: "go" });
	ev({ type: "task.created", task: { id: "t1", title: "x", acceptance: { kind: "none" }, dependsOn: [], covers: ["r3"], checks: [{ kind: "run", command: CMD, expect: ["not-a-size"] }], status: "pending", evidence: [], runId: "r", steps: [{ id: "s1", text: "Write Main.java", status: "pending", callIds: [], signal: { tool: "write_file", path: MAIN } }] } });
	ev({ type: "requirements.set", keyed: true, requirements: [{ id: "r3", text: "A bad row is skipped with a message naming the file, the line number and the bad value", checks: [], protectedFiles: [] }] });
	return rounds.map(({ source, printed }, i) => {
		ev({ type: "model.response", text: "", toolCalls: [{ callId: `w${i}`, name: "write_file", input: { path: MAIN, content: source } }] });
		ev({ type: "tool.requested", callId: `w${i}`, name: "write_file", input: { path: MAIN, content: source } });
		ev({ type: "tool.finished", callId: `w${i}`, name: "write_file", ok: true, output: `Overwrote ${MAIN} (${source.split("\n").length} lines).` });
		ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true, output: "" });
		ev({ type: "check.result", taskId: "t1", check: 0, command: CMD, ok: false, detail: `${REASON}\nProcessed 2 names, total size 9\n${printed}` });
		ev({ type: "requirement.status", id: "r3", status: "unmet", reason: "x" });
		return nextMoveLine(state, toolInputsByCallId(state), "r")!;
	});
}

describe("a message with the wrong value in it", () => {
	const URL = "File: in.csv, line 2: https://h/eta";
	const lineOf = (s: string, t: string) => s.split("\n").findIndex((l) => l.includes(t)) + 1;
	it("names the line that makes it, the wrong value, and where the right one was lost", () => {
		const s = src(WITH_LINE);
		const said = next([{ source: s, printed: URL }])[0]!;
		expect(said).toContain(`is made at Main.java line ${lineOf(s, "messages.add(")}`);
		expect(said).toContain("`row.url` gives `https://h/eta` there, and `not-a-size` belongs in its place");
		expect(said).toContain(`${lineOf(s, "new Row(")}| rows.add(new Row(url, null));`);
		expect(said).toContain("`lineNo` gives 2 there, and the line number is 3");
	});
	it("never points at another print line, not even after several rounds", () => {
		const s = src(WITH_LINE);
		const found = next(Array.from({ length: 5 }, () => ({ source: s, printed: URL })));
		expect(found[2]).toContain(`The likely place is Main.java line ${lineOf(s, "messages.add(")};`);
		// The message comes from code that cannot be read as this text: no place is named.
		const unknown = next(Array.from({ length: 5 }, () => ({ source: src("describe(arg, row)"), printed: URL })));
		expect(unknown.join("\n")).not.toContain("The likely place is");
	});
	it("says the output changed when it did", () => {
		const said = next([{ source: src('"File: " + arg + ", bad row " + row.url'), printed: "File: in.csv, bad row https://h/eta" }, { source: src(WITH_LINE), printed: URL }])[1]!;
		expect(said).toContain("changed the output (`File: in.csv, bad row https://h/eta` is now `File: in.csv, line 2: https://h/eta`)");
		expect(said).not.toContain("did not change this result");
	});
	it("reads format calls, and tells two branches apart by the input's type", () => {
		const lines = src('String.format("File: %s, line %d: %s", arg, lineNo, row.url)').split("\n");
		const files = [{ path: MAIN, lines }];
		const sites = messageSites(URL, files);
		expect(sites).toHaveLength(2);
		expect(sites[0]!.values.map((v) => v.printed)).toEqual(["in.csv", "2", "https://h/eta"]);
		expect(siteForInput(sites, files, "csv")!.line).toBeLessThan(siteForInput(sites, files, "xlsx")!.line);
		expect(siteForInput(sites, files, undefined)).toBeUndefined();
	});
	it("is only about a check that lacks nothing but the message", () => {
		expect(wantedMessage(REASON)).toEqual({ has: ["not-a-size", "in.csv"], number: 3 });
		expect(wantedMessage(`output lacks "a,b,1 KB", "not-a-size", and one line naming "not-a-size" and "in.csv" and line number 3`)).toBeUndefined();
	});
});

it("a tagged no-argument check keeps its requirement from reading as met", () => {
	const text = "main accepts input paths. With no arguments it uses the default input.";
	const check = (command: string) => ({ kind: "run" as const, for: "r1", command, expect: ["x"], exit: "zero" as const });
	const tasks = [{ id: "t1", covers: ["r1"], checks: [check(CMD)], status: "done" }, { id: "noargs", covers: ["r1"], checks: [check("java -cp target/classes x.Main")], status: "pending" }];
	const ctx = { lastEdit: 1, runResult: (id: string) => ({ seq: 5, exitCode: 0, ok: id === "t1", detail: id === "t1" ? "" : 'output lacks "x"' }), builds: [], tests: [] };
	expect(judgeRequirement({ id: "r1", checks: [], text }, tasks as never, ctx as never).status).toBe("unmet");
	expect(readFileSync("src/harness/core/loop.ts", "utf8")).toContain('checks: [{ kind: "run", for: covers, command: run, expect: printed');
});

describe("a number object where another type is needed", () => {
	const hint = (line: string, msg: string, cause = "") => compileFixHints(`[ERROR] /w/A.java:[4,10] ${msg}${cause ? `\n[ERROR]     ${cause}` : ""}`, () => `import java.util.*;\nclass A {\n  void m() {\n    ${line}\n  }\n}`).map((h) => h.fix).join("\n");
	it("gives a line that compiles, never the failing one", () => {
		const cast = 'System.out.println(row.name + "," + (long)row.size);';
		const said = hint(cast, "incompatible types: java.lang.Double cannot be converted to long");
		expect(said).toContain('becomes `System.out.println(row.name + "," + row.size.longValue());`');
		expect(said).not.toContain(cast);
		expect(hint("rows.sort((a, b) -> Integer.compare(b.size, a.size));", "incompatible types: java.lang.Double cannot be converted to int")).toContain("becomes `rows.sort((a, b) -> Double.compare(b.size, a.size));`");
		expect(hint("long t = rows.stream().mapToLong(r -> r.size).sum();", "incompatible types: bad return type in lambda expression", "java.lang.Double cannot be converted to long")).toContain("Change line 4 to `double t = rows.stream().mapToDouble(r -> r.size).sum();`");
	});
	it("says a line it cannot correct is the one that fails", () => {
		expect(hint('int x = "a";', "incompatible types: java.lang.String cannot be converted to int")).toContain("The line as it is now fails");
	});
});

it("the suggested range sent with the text as well is an ordinary edit", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "r29-"));
	try {
		writeFileSync(path.join(root, "demo.ts"), "one();\ntwo();\nthree();\n");
		const tools = createFileTools({ root });
		const ctx = { agentId: "test", iteration: 1 } as AgentToolContext;
		const tool = (name: string) => tools.find((t) => t.name === name)!;
		await tool("read_file").execute({ path: "demo.ts" }, ctx);
		const log = new MemoryEventLog(() => 1);
		const calls = [
			{ name: "replace_lines", callId: "both", input: { path: "demo.ts", start_line: 2, end_line: 2, new_text: "changed();", reuse_call_id: "earlier" } },
			{ name: "replace_lines", callId: "none", input: { path: "demo.ts", start_line: 1, end_line: 1, new_text: "", reuse_call_id: "earlier" } },
		];
		await new HarnessLoop({
			runId: "r", log, writable: true, workspaceRoot: root, limits: { maxTurns: 3 },
			model: { complete: async () => { const call = calls.shift(); return { text: call ? "" : "Done", toolCalls: call ? [call] : [] }; } },
			tools: { specs: () => [{ name: "replace_lines", description: "", inputSchema: {} }], execute: async (name, input) => ({ ok: true, output: String(await tool(name).execute(input as never, ctx)) }) },
		}).run("Update demo.ts");
		// The empty text beside a reference that resolves to nothing deletes nothing.
		expect(readFileSync(path.join(root, "demo.ts"), "utf8")).toBe("one();\nchanged();\nthree();\n");
	} finally { rmSync(root, { recursive: true, force: true }); }
});

it("a call to a method with no code in it is named", () => {
	const file = (body: string) => `class Main {\n    public static void main(String[] args) {\n        if (args.length == 0) {\n            process("in");\n            return;\n        }\n    }\n    private static void process(String p) {\n${body}\n    }\n}`;
	expect(emptyCalls(MAIN, file("        // no longer needed"))[0]).toContain("`main` calls `process(…)` at line 4, and that method (lines 8-10) holds no code");
	expect(emptyCalls(MAIN, file("        read(p);"))).toEqual([]);
	expect(emptyCalls(MAIN, "class Row {}")).toEqual([]);
});
