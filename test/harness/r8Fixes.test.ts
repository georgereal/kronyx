/** Request fixes from the nemotron adv-v10-plan-r8 audit: a build that passed on IDE stub classes, `test-compile`
 *  counted as a test run, a new test file "resolved" to the main program, a contract note from an unrelated test,
 *  missing standard imports, a held step the next move did not explain, a whole re-read of a just-written file,
 *  header capitals in the data facts, no check of the bad-row message, and a task whose check runs a program
 *  another task writes. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelRequest, ModelResponse, SessionEvent, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop, WRITE_COPY_PREFIX } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { initialState, reduce } from "../../src/harness/core/projections";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { confirmJvmPass, ideStubClasses } from "../../src/tools/staleBuild";
import { runsTests } from "../../src/harness/tools/requirementCheck";
import { resolveStepPaths } from "../../src/harness/tools/pathResolve";
import { existingTestContracts } from "../../src/harness/tools/formatContracts";
import { missingJdkImports } from "../../src/languages/java/jdkImports";
import { printedRowsFacts } from "../../src/harness/tools/outputFormat";

const STUB = (msg: string) => Buffer.concat([Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 1]), Buffer.from(`Unresolved compilation problem: \n\t${msg}`), Buffer.from([0, 7, 0])]);

describe("a pass on IDE stub classes is not a pass", () => {
	const root = () => {
		const r = mkdtempSync(path.join(tmpdir(), "stub-"));
		mkdirSync(path.join(r, "target/classes/x"), { recursive: true });
		return r;
	};

	it("a stub written during a passing build sends the build round again; a clean rerun passes", async () => {
		const r = root();
		writeFileSync(path.join(r, "target/classes/x/Main.class"), STUB("Syntax error on token \"=\", VariableDeclaratorId expected"));
		let runs = 0;
		const out = await confirmJvmPass(r, async () => (runs++, { ok: true, output: "" }));
		expect(runs).toBe(1);
		expect(out.result?.ok).toBe(true);
		expect(out.note).toContain("IDE-compiled class file(s) with compile errors");
		expect(ideStubClasses(r)).toEqual([]);
	});

	it("a stub that comes back on the rerun makes the build fail, with the error the stub carries", async () => {
		const r = root();
		writeFileSync(path.join(r, "target/classes/x/Main.class"), STUB("Syntax error on token \"=\""));
		const out = await confirmJvmPass(r, async () => {
			mkdirSync(path.join(r, "target/classes/x"), { recursive: true });
			writeFileSync(path.join(r, "target/classes/x/Main.class"), STUB("Syntax error on token \"=\""));
			return { ok: true, output: "" };
		});
		expect(out.result?.ok).toBe(false);
		expect(out.stubErrors).toContain("Syntax error on token \"=\"");
	});

	it("no stub: nothing changes", async () => {
		expect(await confirmJvmPass(root(), async () => ({ ok: true, output: "" }))).toEqual({});
	});
});

describe("small fixes", () => {
	it("test-compile runs no tests", () => {
		expect(runsTests("mvn -q test-compile")).toBe(false);
		expect(runsTests("mvn test")).toBe(true);
		expect(runsTests("mvn surefire:test")).toBe(true);
		expect(runsTests("mvn -Dtest=X test")).toBe(true);
	});

	it("a write step's new test file is not resolved to the main program", () => {
		const steps = [{ text: "Create src/test/java/x/MainTest.java with tests", signal: { tool: "write_file", path: "src/test/java/x/MainTest.java" } }];
		const out = resolveStepPaths(steps, ["src/main/java/x/Main.java"]);
		expect(out.steps[0]!.signal!.path).toBe("src/test/java/x/MainTest.java");
		expect(out.steps[0]!.text).toContain("MainTest.java");
		// A read step still gets the near match.
		expect(resolveStepPaths([{ text: "Read Readr.java", signal: { tool: "read_file", path: "Readr.java" } }], ["src/main/java/x/Reader.java"]).steps[0]!.signal!.path).toBe("src/main/java/x/Reader.java");
	});

	it("a literal in a test of another class does not pin the written file", () => {
		const r = mkdtempSync(path.join(tmpdir(), "contract-"));
		mkdirSync(path.join(r, "src/test/java/x"), { recursive: true });
		writeFileSync(path.join(r, "src/test/java/x/ReaderTest.java"), 'class ReaderTest { String[] s = {"1.5 MB"}; }\n');
		writeFileSync(path.join(r, "src/test/java/x/MainTest.java"), 'class MainTest { String s = "1.5 MB"; }\n');
		const facts = { symbols: [], quoted: ["1.5 MB"], sizes: [] };
		expect(existingTestContracts(r, facts, 4, "src/main/java/x/Main.java").map((f) => f.path)).toEqual(["src/test/java/x/MainTest.java"]);
	});

	it("a missing standard class names its import", () => {
		const out = "[ERROR] /ws/Main.java:[163,14] cannot find symbol\n  symbol:   class BufferedReader\n  location: class x.Main\n[ERROR] /ws/Main.java:[170,9] cannot find symbol\n  symbol:   class Widget";
		expect(missingJdkImports(out)).toEqual(["import java.io.BufferedReader;"]);
	});

	it("header capitals do not break the printed-rows facts", () => {
		const r = mkdtempSync(path.join(tmpdir(), "caps-"));
		mkdirSync(path.join(r, "src/main/java/x"), { recursive: true });
		writeFileSync(path.join(r, "src/main/java/x/Reader.java"), 'class Reader { private String formatFilesize(double bytes) { if (bytes <= 0) return "0 B"; final String[] units = {"B", "KB", "MB", "GB", "TB"}; int u = 0; double size = bytes; while (size >= 1024 && u < units.length - 1) { size /= 1024; u++; } if (u == 0) { return String.format("%.0f %s", size, units[u]); } return String.format("%.2f %s", size, units[u]); }\n void read() { String formattedSize = formatFilesize(filesize); System.out.printf("[%s](%s),%s,%s\\n", reponame, githuburl, reponame, formattedSize); } }\n');
		writeFileSync(path.join(r, "a.csv"), "githuburl,reponame,filesize\nhttps://github.com/acme/alpha,alpha,512KB\n");
		writeFileSync(path.join(r, "weird.csv"), "GitHubURL,RepoName,FileSize\nhttps://github.com/acme/zeta,zeta,3GB\n");
		const facts = printedRowsFacts(r, ["src/main/java/x/Reader.java"], ["a.csv", "weird.csv"]) ?? "";
		expect(facts).toContain("weird.csv: [zeta](https://github.com/acme/zeta),zeta,3.00 GB");
		expect(facts).not.toContain("undefined");
	});
});

describe("the next move explains a held step", () => {
	let seq = 0;
	const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
	const call = (callId: string, name: string, input: unknown, output: string, ok = true): SessionEvent[] => [
		ev({ type: "model.response", text: "", toolCalls: [{ callId, name, input }] }),
		ev({ type: "tool.requested", callId, name, input }),
		ev({ type: "tool.finished", callId, name, ok, output }),
	];
	it("leftovers holding a step after a good build: delete just those lines", () => {
		seq = 0;
		const MAIN = "src/main/java/x/Main.java";
		const task = { id: "t2", title: "Main", acceptance: { kind: "none" }, dependsOn: [], status: "pending", evidence: [], runId: "r",
			steps: [{ id: "s1", text: "Rewrite Main.java", status: "pending", callIds: [], signal: { tool: "write_file", path: MAIN } }] };
		const st = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "task.created", task }),
			...call("w1", "write_file", { path: MAIN, content: "x" }, `Wrote ${MAIN}`),
			ev({ type: "steer.note", rule: "implementation.leftovers", text: `${MAIN} now has 2 comment lines of working-out (reasoning written into the file):\n  104: // Actually, let's rethink\n  137: // Let me reparse\nReplace each placeholder…` }),
			ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true }),
		].reduce(reduce, initialState());
		expect(nextMoveLine(st, toolInputsByCallId(st), "r")).toBe("Next: the step for Main.java stays open only because lines 104, 137 hold working-out or placeholders. Delete or replace just those lines (replace_lines), change nothing else; the build already passed.");
	});
});

const MAIN = "src/main/java/x/Main.java";
const TASK = `Extend Main to read CSV input. Reader.java stays unchanged. Requirements:
1. A row in repos.csv whose filesize cannot be parsed is skipped, and a message naming the file, the line number and the bad value goes to stderr.
2. mvn -q compile succeeds and mvn test passes.`;

function run(script: ToolCall[][]) {
	const root = mkdtempSync(path.join(tmpdir(), "r8fixes-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	writeFileSync(path.join(root, "pom.xml"), "<project></project>");
	writeFileSync(path.join(root, MAIN), "package x;\npublic class Main {\n  public static void main(String[] args) { }\n}\n");
	writeFileSync(path.join(root, "src/main/java/x/Reader.java"), 'package x;\npublic class Reader {\n  private String formatFilesize(double bytes) {\n    if (bytes <= 0) return "0 B";\n    final String[] units = {"B", "KB", "MB", "GB", "TB"};\n    int u = 0;\n    double size = bytes;\n    while (size >= 1024 && u < units.length - 1) { size /= 1024; u++; }\n    if (u == 0) { return String.format("%.0f %s", size, units[u]); }\n    return String.format("%.2f %s", size, units[u]);\n  }\n  public void read() { String formattedSize = formatFilesize(filesize); System.out.printf("[%s](%s),%s,%s\\n", reponame, githuburl, reponame, formattedSize); }\n}\n');
	writeFileSync(path.join(root, "repos.csv"), "githuburl,reponame,filesize\nhttps://github.com/acme/alpha,alpha,512KB\nhttps://github.com/acme/eta,eta,not-a-size\n");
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
			if (name === "read_file") return { ok: true, output: `${i.path} (lines 1-1 of 1)\n1| x` };
			return { ok: true, output: "[INFO] BUILD SUCCESS" };
		},
	};
	const verifier = new CommandVerifier(async () => ({ ok: true, output: "[INFO] BUILD SUCCESS" }));
	const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" });
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({ runId: "r", log, model, tools, verifier, workspaceRoot: root, writable: true, behavior: { ...defaultBehavior(), control, planner: { plan: async () => ({ tasks: [], continueIds: [] }) } } });
	return { loop, log };
}

describe("plan repairs from facts", () => {
	it("the bad-row requirement gets a check on its message, and a task running the main program waits for its writer", async () => {
		const plan: ToolCall = { callId: "p1", name: "task_replace", input: { tasks: [
			{ id: "t1", title: "CSV reader", covers: ["r1"], acceptance: { kind: "none" }, checks: [{ kind: "run", command: "java x.Main repos.csv", expect: ["[alpha](https://github.com/acme/alpha),alpha,512.00 KB"] }],
				steps: [{ id: "s1", text: "Create `src/main/java/x/CsvReader.java`", signal: { tool: "write_file", path: "src/main/java/x/CsvReader.java" } }] },
			{ id: "t2", title: "Main", covers: ["r2"], acceptance: { kind: "none" }, checks: [{ kind: "build", command: "mvn -q compile" }],
				steps: [{ id: "s1", text: "Rewrite `Main.java`", signal: { tool: "write_file", path: MAIN } }] },
		] } };
		const { loop, log } = run([[plan]]);
		await loop.run(TASK, undefined, undefined, { plan: true });
		const created = (await log.read()).filter((e): e is Extract<SessionEvent, { type: "task.created" }> => e.type === "task.created").map((e) => e.task);
		const t1 = created.find((t) => t.id === "t1")!;
		expect(t1.dependsOn).toContain("t2");
		// r15: the message names the bad row's line, and the file's valid rows still print. r31: the line number in any
		// wording, on the line that names the file and the value.
		expect(t1.checks?.at(-1)).toMatchObject({ kind: "run", expect: ["not-a-size", "repos.csv", "[alpha](https://github.com/acme/alpha),alpha,512.00 KB"], message: { has: ["not-a-size", "repos.csv"], number: 3 } });
	});

	it("a check that passes an option without the value the request always gives it is removed (solar adv-focus-r23)", async () => {
		const request = `${TASK}\n3. --order=size prints the largest first; --quiet prints nothing.`;
		const kept = ["repos.csv --order=size", "repos.csv --order size", "repos.csv --quiet"].map((a) => `java x.Main ${a}`);
		const plan: ToolCall = { callId: "p1", name: "task_replace", input: { tasks: [{ id: "t1", title: "Main", covers: ["r1", "r2", "r3"], acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Rewrite `Main.java`", signal: { tool: "write_file", path: MAIN } }],
			checks: [...kept, "java x.Main --order"].map((command) => ({ kind: "run", command, expect: ["input order: alpha, beta"] })) }] } };
		const { loop, log } = run([[plan]]);
		await loop.run(request, undefined, undefined, { plan: true });
		const events = await log.read();
		const commands = events.flatMap((e) => (e.type === "task.created" ? e.task.checks ?? [] : [])).flatMap((c) => (c.kind === "run" ? [c.command] : []));
		for (const k of kept) expect(commands).toContain(k);
		expect(commands).not.toContain("java x.Main --order");
		expect(JSON.stringify(events)).toContain("the request gives that option a value every time");
	});
	it("a whole read of the file just written is answered with where its copy is, once", async () => {
		const plan: ToolCall = { callId: "p1", name: "task_replace", input: { tasks: [{ id: "t1", title: "Main", covers: ["r1", "r2"], acceptance: { kind: "none" },
			steps: [{ id: "s1", text: "Rewrite `Main.java`", signal: { tool: "write_file", path: MAIN } }] }] } };
		const content = "package x;\npublic class Main {\n  public static void main(String[] args) { System.out.println(1); }\n}\n";
		const { loop, log } = run([[plan], [{ callId: "w1", name: "write_file", input: { path: MAIN, content } }], [{ callId: "r1", name: "read_file", input: { path: MAIN } }], [{ callId: "r2", name: "read_file", input: { path: MAIN } }]]);
		await loop.run(TASK, undefined, undefined, { plan: true });
		const done = (await log.read()).filter((e): e is Extract<SessionEvent, { type: "tool.finished" }> => e.type === "tool.finished" && e.name === "read_file");
		expect(done[0]!.output.startsWith(`${WRITE_COPY_PREFIX}${MAIN} (4 lines)`)).toBe(true);
		expect(done[1]!.output.startsWith(WRITE_COPY_PREFIX)).toBe(false);
	});
});
