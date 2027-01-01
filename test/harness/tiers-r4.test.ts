/** Fixes from the five simple projects (nemotron tiers-r4) and from the walks with recorded replies (npm run eval:walk). */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, SessionEvent, ToolCall } from "../../src/harness/core/contracts";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop, textToolCall, withoutSuggestions } from "../../src/harness/core/loop";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { symbolGroundingRules } from "../../src/harness/defaults/symbolGrounding";
import { judgeRequirement, type CheckContext } from "../../src/harness/tools/completionChecks";
import { detectProjectTestCommand } from "../../src/harness/tools/projectTest";
import { extractRequirements, latestTelling, provesFail, provesPass, type CheckRun } from "../../src/harness/tools/requirements";
import { CUT_OFF_MARK, cutOffByReader, verificationOutcomeHidden } from "../../src/harness/tools/verification";
import { failedBuildMove, requestedClassMove } from "../../src/context/adapters/harnessProjection";
import { initialState } from "../../src/harness/core/projections";
import { buildErrors } from "../../src/languages";
import { sharedState, signatureIn } from "../../src/languages/java/sharedMethod";
import { newAssertions } from "../../eval/projects";

const inFolder = <T,>(files: Record<string, string>, use: (root: string) => T): T => {
	const root = mkdtempSync(path.join(tmpdir(), "tiers-r4-"));
	const done = () => rmSync(root, { recursive: true, force: true });
	for (const [f, t] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); }
	const out = use(root);
	if (out instanceof Promise) return out.finally(done) as T;
	done();
	return out;
};

describe("a method that a framework calls", () => {
	const M = signatureIn("Room getRoomByName(String name)")!;
	const app = { path: "x/App.java", text: "@SpringBootApplication\npublic class App {\n  public static void main(String[] a) { SpringApplication.run(App.class, a); }\n}" };
	const at = (body: string) => sharedState([app, { path: "x/RoomController.java", text: `@RestController\npublic class RoomController {\n${body}\n}` }], M, "x/App.java").status;
	it("is in use: nothing in the project calls it, and nothing has to", () => {
		expect(at('  @GetMapping("/rooms/{name}")\n  public Room getRoomByName(@PathVariable("name") String name) {\n    return null;\n  }')).toBe("ok");
	});
	it("an annotation of the language says nothing about who calls it", () => {
		expect(at("  @Deprecated\n  public Room getRoomByName(String name) {\n    return null;\n  }")).toBe("unused");
	});
});

describe("a test run that its reader cut off", () => {
	it("head, grep -m and sed q stop it; its own failure lines still count", () => {
		for (const c of ["mvn test | head -5", "npm test 2>&1 | head -1", "mvn test | grep -m 1 Tests", "npm test | sed 5q"]) expect([c, cutOffByReader(c, "")]).toEqual([c, true]);
		for (const c of ["mvn test", "mvn test | tail -5", "mvn test; ls | head", "ls | head -3", "mvn test | grep FAIL"]) expect([c, cutOffByReader(c, "")]).toEqual([c, false]);
		expect(cutOffByReader("mvn test | head -40", "[ERROR] COMPILATION ERROR")).toBe(false);
	});
	it("proves nothing, and takes nothing back that an earlier run showed", () => {
		const pass: CheckRun = { seq: 1, command: "mvn test", ok: true, output: "Tests run: 3, Failures: 0, Errors: 0\nBUILD SUCCESS" };
		const cut: CheckRun = { seq: 2, command: "mvn test | head -1", ok: true, output: `exit 0\n[INFO] Scanning\n(${CUT_OFF_MARK})` };
		expect(verificationOutcomeHidden(cut.output)).toBe(true);
		expect([provesPass(cut), provesFail(cut)]).toEqual([false, false]);
		expect(latestTelling([pass, cut])).toBe(pass);
	});
});

describe("tests the request asks for", () => {
	const last = (t: string) => extractRequirements(t).filter((r) => r.id !== "done").at(-1)?.text;
	it("are a requirement wherever the request says so", () => {
		expect(last("`pages` drops the last page. Fix it. Add a test that shows it.\nDone means: `npm test` passes.")).toMatch(/Add a test/);
		expect(last("Add tests for both.\n1. One.\n2. Two.\nDone means: `npm test` passes.")).toMatch(/Add tests/);
		expect(last("1. One.\n2. Two.\nDone means: `npm test` passes.")).toBe("Two.");
	});
	const src = "class RoomsTest {\n  @Test void listsAll() { assertEquals(1, 1); }\n}";
	const judge = (text: string, name: string, over: Partial<CheckContext> = {}) => judgeRequirement({ id: "r1", text, checks: [] } as never, [{ id: "t1", status: "in_progress", covers: ["r1"], checks: [{ kind: "test", file: "src/test/java/RoomsTest.java", name }] }], {
		runs: [{ seq: 9, command: "mvn test", ok: true, output: "Tests run: 1, Failures: 0, Errors: 0\nBUILD SUCCESS" }], lastEditSeq: 5, readFile: () => src, writtenTests: ["src/test/java/RoomsTest.java"], runResult: () => undefined, ...over,
	}).status;
	it("a test name that only the plan made up holds nothing back", () => {
		expect(judge("Add tests for the rooms.", "listingTheRooms")).toBe("met");
		expect(judge("Add a test `listingTheRooms`.", "listingTheRooms")).toBe("open");
		expect(judge("Add tests for the rooms.", "listingTheRooms", { writtenTests: [] })).toBe("open");
	});
	it("the grader counts a new assertion in a test that was there, not a reworded one", () => {
		const now = (body: string) => inFolder({ "a/src/test/T.java": "assertEquals(1, f(1));", "b/src/test/T.java": body }, (r) => newAssertions(path.join(r, "a"), path.join(r, "b")));
		expect([now("assertEquals(1, f(1));\nassertEquals(2, f(2));"), now("assertEquals(3, f(1));")]).toEqual([1, 0]);
	});
});

it("a Python project whose code is in a package has a test command", () => {
	inFolder({ "README.md": "", "rooms/__init__.py": "", "tests/__init__.py": "", "tests/test_rooms.py": "import unittest\n" }, (root) => expect(detectProjectTestCommand(root)).toBe("python3 -m unittest discover -s tests"));
	inFolder({ "README.md": "" }, (root) => expect(detectProjectTestCommand(root)).toBeUndefined());
});

describe("the suggestions block the system prompt asks for", () => {
	const specs = [{ name: "task_create", inputSchema: { type: "object", properties: { id: {}, title: {}, steps: {} }, required: ["title"] } }];
	const block = "All tests pass.\n\n```suggestions\n[{\"title\": \"Add divide\", \"id\": \"inv3\"}]\n```";
	it("is no tool call written as text", () => {
		expect(textToolCall(block, specs)).toBeUndefined();
		expect(withoutSuggestions(block).trim()).toBe("All tests pass.");
	});
	it("a call beside it still is", () => expect(textToolCall(`{"title": "x", "id": "t1"}\n${block}`, specs)).toBe("task_create"));
});

describe("names no build has confirmed", () => {
	const rule = symbolGroundingRules().find((r) => r.point === "beforeTool")!.rule;
	const decide = (file: string, available: string[]) => (rule.decide as (c: unknown) => { kind: string })({ call: { callId: "c", name: "write_file", input: { path: file, content: "x = Counter(words)\nWorkbook.open(p);\nnew Workbook(p);" } }, available: new Set(available) }).kind;
	it("are only named where a build would, and where there is a tool to look them up", () => {
		expect(decide("a/App.java", ["search_symbols"])).toBe("note");
		expect(decide("a/App.java", ["read_file"])).toBe("allow");
		expect(decide("wordtool.py", ["search_symbols"])).toBe("allow");
	});
});

describe("the end of a run", () => {
	const TASK = "Do it.\n1. One is there.\nDone means: `mvn test` passes.";
	const go = async (closing: Array<{ text: string; call?: ToolCall }>) => inFolder({ "pom.xml": "<project/>", "src/main/java/Main.java": "class Main {}\n" }, async (root) => {
		const said = [
			{ text: "", call: { callId: "plan", name: "task_replace", input: { tasks: [{ id: "t1", title: "One", covers: ["r1"], checks: [{ kind: "run", command: "java Main", expect: ["one"] }], acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Write Main.java", signal: { tool: "write_file", path: "src/main/java/Main.java" } }] }] } } },
			{ text: "", call: { callId: "w", name: "write_file", input: { path: "src/main/java/Main.java", content: "class Main { int a; }\n" } } },
			...closing,
		];
		const offered: string[][] = [];
		const model: ModelPort = { complete: async (r) => { offered.push(r.tools.map((t) => t.name)); const s = said.shift() ?? { text: "" }; return { text: s.text, toolCalls: "call" in s && s.call ? [s.call as ToolCall] : [], usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 } }; } };
		const log = new MemoryEventLog(() => 0);
		const loop = new HarnessLoop({
			runId: "r", sessionId: "s", log, model, workspaceRoot: root, writable: true,
			behavior: { ...defaultBehavior(), planReview: "off", control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" }) },
			tools: { specs: () => [{ name: "write_file", description: "", inputSchema: { type: "object", properties: {} } }], execute: async (_name: string, input: unknown) => { const i = input as { path: string; content: string }; writeFileSync(path.join(root, i.path), i.content); return { ok: true, output: `Overwrote ${i.path} (1 lines).` }; } },
			verifier: new CommandVerifier(async (c: string) => ({ ok: true, output: c.startsWith("java") ? "one" : "Tests run: 1, Failures: 0, Errors: 0\nBUILD SUCCESS" })) as never,
		} as never);
		await loop.run(TASK);
		const events = await log.read() as SessionEvent[];
		return { offered, events, status: [...events].reverse().find((e) => e.type === "run.status"), left: said.length };
	});
	it("an empty reply, or a call, in the closing turn: the summary is asked for once more", async () => {
		const empty = await go([{ text: "" }, { text: "Main has one." }]);
		expect(empty.status).toMatchObject({ status: "completed" });
		expect(empty.left).toBe(0);
		const never = await go([{ text: "" }, { text: "" }, { text: "" }, { text: "" }, { text: "" }]);
		expect(never.status).toMatchObject({ status: "completed" });
		expect(never.left).toBeGreaterThan(0);
	});
	it("the tests the harness runs before the stop count: none are \"not passed\" beside them", async () => {
		const r = await go([{ text: "Main has one." }]);
		expect(r.events.filter((e) => e.type === "steer.note" && /has not passed/.test(e.text))).toEqual([]);
	});
	it("one summary is enough", async () => {
		const r = await go([{ text: "Main has one." }, { text: "again" }]);
		expect(r.status).toMatchObject({ status: "completed" });
		expect(r.left).toBe(1);
	});
});

describe("a build that fails on what is not written yet", () => {
	const out = "/w/src/test/java/x/PlanTest.java:9: error: cannot find symbol\n    assertThrows(PlanException.class, () -> plan());\n                 ^\n  symbol:   class PlanException\n  location: class PlanTest\n1 error";
	const fixes = [{ path: "src/test/java/x/PlanTest.java", line: 9, fix: "No dependency of this build and no file of this project declares a class `PlanException`. If it is a JDK class, import it; otherwise line 9 needs a type that exists." }];
	const state = (ask: string) => ({ ...initialState(), requirements: { items: [{ id: "r1", text: ask, checks: [], protects: [] }], status: {}, checks: {} } }) as never;
	it("a class the request asks for is the work, not a mistake in the test", () => {
		const said = requestedClassMove(state("A loop throws a `PlanException`."), "`./gradlew test`", buildErrors(out), fixes);
		expect(said).toContain("`PlanException`, which the request asks for, is not written yet");
		expect(said).toContain("PlanTest.java can stay as it is");
	});
	it("a name the request does not have says nothing", () => expect(requestedClassMove(state("A loop is an error."), "x", buildErrors(out), fixes)).toBeUndefined());
	it("a run cut down by a filter does not hide the errors that the build before it named", () => {
		const s = { ...initialState(), harnessBuilds: [{ seq: 3, ok: false, command: "./gradlew compileTestJava -q", output: out }], messages: [
			{ kind: "tool", callId: "c", name: "run_command", ok: false, output: "tool error: exit 1\n> Check your code and dependencies to fix the compilation error(s)\nBUILD FAILED in 4s", seq: 5 },
		] } as never;
		expect(failedBuildMove(s, new Map([["c", { command: "./gradlew test 2>&1 | tail -5" }]]), 0)).toContain("PlanTest.java");
	});
});
