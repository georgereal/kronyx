/** Fixes from the third round of simple projects (nemotron tiers-r6): all solved, with turns lost to the harness. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, SessionEvent, ToolCall } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { testFileFor, testFileNamed, testFileWritten } from "../../src/harness/planning/planChecks";
import { parsePlanText } from "../../src/harness/planning/planText";
import { createFsWorkspaceObserver } from "../../src/harness/tools/workspaceObserver";

describe("where the tests of a file go", () => {
	it("is the project's own test file for it", () => {
		expect(testFileFor("src/paginate.js", ["src/paginate.js", "test/paginate.test.js"])).toBe("test/paginate.test.js");
		expect(testFileFor("src/rows.ts", ["src/rows.spec.ts", "src/b.spec.ts"])).toBe("src/rows.spec.ts");
		expect(testFileFor("app/words.py", ["tests/words_test.py"])).toBe("tests/words_test.py");
		expect(testFileFor("src/main/java/x/A.java", ["src/test/java/x/ATests.java"])).toBe("src/test/java/x/ATests.java");
		expect(testFileFor("b/src/util.js", ["a/test/util.test.js", "b/test/util.test.js"])).toBe("b/test/util.test.js");
	});
	it("else follows where the project keeps its tests", () => {
		expect(testFileFor("src/new.js", ["test/paginate.test.js"])).toBe("test/new.test.js");
		expect(testFileFor("src/new.ts", ["src/rows.spec.ts"])).toBe("src/new.spec.ts");
		expect(testFileFor("src/api/new.js", ["test/a.test.js", "test/api/b.test.js"])).toBe("test/api/new.test.js");
		expect(testFileFor("src/a/new.js", ["src/b/__tests__/x.test.js"])).toBe("src/a/__tests__/new.test.js");
		expect(testFileFor("app/new.py", ["app/tests/test_x.py"])).toBe("app/tests/test_new.py");
	});
	it("else is the language's usual place, whatever other languages have", () => {
		expect(testFileFor("src/new.js", ["tests/test_x.py"])).toBe("src/new.test.js");
		expect(testFileFor("words.py")).toBe("tests/test_words.py");
		expect(testFileFor("src/main/java/x/A.java", ["src/test/java/x/BTest.java"])).toBe("src/test/java/x/ATest.java");
	});
	it("is the file a step names", () => {
		const files = ["src/main/java/x/Durations.java", "src/test/java/x/DurationsTest.java", "test/paginate.test.js"];
		expect(testFileNamed("Add two assertEquals lines to DurationsTest: `assertEquals(1, 1)`", files)).toBe(files[1]);
		expect(testFileNamed("Extend `paginate.test.js`.", files)).toBe(files[2]);
		expect(testFileNamed("Test Durations and paginate", files)).toBeUndefined();
		expect(testFileWritten("Add two assertEquals lines to DurationsTest: `assertEquals(\"1m 0s\", Durations.format(60))`.", files)).toBe(files[1]);
		expect(testFileWritten("Change >= in Durations.java and add a case to DurationsTest", files)).toBeUndefined();
		expect(testFileWritten("Change the boundary so DurationsTest passes", files)).toBeUndefined();
	});
});

const REPLIES = JSON.parse(readFileSync("test/fixtures/plan-replies-untitled.json", "utf8")) as Record<string, string>;
describe("a plan without a task line", () => {
	it("is read from its fields, as both recorded replies were meant", () => {
		const one = parsePlanText(REPLIES["node-pages-1"]!, { args: false })!;
		expect(one.tasks).toHaveLength(1);
		expect(one.tasks[0]).toMatchObject({ id: "t1", covers: ["r1"], title: expect.stringContaining("Add a test case in `test/paginate.test.js`") });
		expect(one.analysis.risk).not.toContain("First task");
		const two = parsePlanText(REPLIES["node-pages-2"]!, { args: false })!;
		expect(two.tasks).toHaveLength(1);
		expect(two.tasks[0]!.title).toBe("fix `pages` and `next` in `paginate`");
		expect(two.tasks[0]!.steps[0]!.text).toContain("Math.ceil(items.length / size)");
	});
	it("begins a new task at each COVERS that follows work", () => {
		expect(parsePlanText("COVERS: r1\nDO: Read the file.\nCOVERS: r2\nDO: Sort the rows.", { args: false })!.tasks.map((t) => [t.id, t.title, t.covers])).toEqual([["t1", "Read the file", ["r1"]], ["t2", "Sort the rows", ["r2"]]]);
	});
	it("is still no plan when nothing says what to do", () => {
		expect(parsePlanText("REUSE: a\nRISK: b\nCHECK: `npm test` -> \"ok\"", { args: false })).toBeUndefined();
		expect(parsePlanText("I will fix the page count now.", { args: false })).toBeUndefined();
	});
});

const FIXED = "export const pages = (n, size) => Math.ceil(n / size);\n";
/** One requirement, a plan without a task line, the code, then the test. The harness has to do the rest. */
async function run() {
	const root = mkdtempSync(path.join(tmpdir(), "tiers-r6-"));
	const put = (f: string, t: string) => { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); };
	put("package.json", JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test" } }));
	put("src/pages.js", "export const pages = (n, size) => Math.floor(n / size);\n");
	put("test/pages.test.js", "import { test } from \"node:test\";\ntest(\"counts\", () => {});\n");
	try {
		const log = new MemoryEventLog(() => 0);
		const write = (callId: string, file: string, content: string): { text: string; call: ToolCall } => ({ text: "", call: { callId, name: "write_file", input: { path: file, content } } });
		const said: Array<{ text: string; call?: ToolCall }> = [
			{ text: "First task: count the last page\nCOVERS: r1\nDO: Change Math.floor to Math.ceil in src/pages.js." },
			write("w1", "src/pages.js", FIXED),
			write("w2", "test/pages.test.js", "import { test } from \"node:test\";\ntest(\"counts\", () => {});\ntest(\"counts the last page\", () => { if (pages(21, 10) !== 3) throw new Error(); });\n"),
		];
		const offered: string[][] = [];
		const model: ModelPort = { complete: async (r) => { offered.push(r.tools.map((t) => t.name)); const s = said.shift() ?? { text: "The last page is counted now, and a test shows it." }; return { text: s.text, toolCalls: s.call ? [s.call] : [], usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 } }; } };
		const ran: string[] = [];
		const loop = new HarnessLoop({
			runId: "r", sessionId: "s", log, model, workspaceRoot: root, writable: true, limits: { maxTurns: 12 },
			workspaceObserver: createFsWorkspaceObserver(root),
			behavior: { ...defaultBehavior(), control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l0-supervised", autonomySource: "run" }) },
			tools: { specs: () => ["write_file", "read_file", "run_command"].map((name) => ({ name, description: "", inputSchema: { type: "object", properties: {} } })), execute: async (_: string, input: unknown) => { const i = input as { path: string; content: string }; put(i.path, i.content); return { ok: true, output: `Overwrote ${i.path} (1 lines).` }; } },
			verifier: { check: async (t: { acceptance: { command: string } }) => { ran.push(t.acceptance.command); return { ok: true, detail: `passed: ${t.acceptance.command}\n# tests 2\n# pass 2\n# fail 0` }; } },
		} as never);
		await loop.run("Fix the page count in src/pages.js.\n1. The last page is counted. Add a test.\nDone means: `npm test` passes.", undefined, undefined, { plan: true });
		const events = await log.read() as SessionEvent[];
		return { events, offered, ran, text: JSON.stringify(events), status: [...events].reverse().find((e) => e.type === "run.status"), notes: events.flatMap((e) => (e.type === "steer.note" ? [e.rule] : [])) };
	} finally { rmSync(root, { recursive: true, force: true }); }
}

describe("a request with one requirement", () => {
	it("is driven like any other: no plan sent back, no board tools, and the harness runs the tests", async () => {
		const r = await run();
		expect(r.status).toMatchObject({ status: "completed" });
		expect(r.notes).not.toContain("plan.returned");
		expect(r.text).not.toContain("src/pages.test.js");
		expect(r.offered).toHaveLength(4);
		for (const tools of r.offered.slice(1)) expect(tools.filter((t) => t.startsWith("task_"))).toEqual([]);
		// Before any change, for the code, and for the new test; the model asks for none of them.
		expect(r.ran).toEqual(["npm test", "npm test", "npm test"]);
		expect(r.text).not.toMatch(/run the build/);
		expect(r.notes.filter((n) => n === "completion.momentum")).toHaveLength(1);
	});
});
