/** What the harness looks up after a failed command reaches the model's next request, and leaves it once it is settled. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, SessionEvent, ToolCall } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop, SAME_FAILURE_PAUSE } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { testSummary } from "../../src/languages/testSummary";

type Move = [name: string, input: Record<string, unknown>];
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT"));

/** Runs the moves for real; `next` holds what Next said before each and at the end. */
async function run(files: Record<string, string>, request: string, moves: Move[], looks?: "off") {
	const root = mkdtempSync(path.join(tmpdir(), "looks-"));
	const put = (f: string, t: string) => { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); };
	for (const [f, t] of Object.entries(files)) put(f, t);
	if (files["package.json"]?.includes("vitest")) symlinkSync(path.join(__dirname, "../../node_modules"), path.join(root, "node_modules"));
	const sh = async (command: string) => { const since = Date.now(); const r = spawnSync("sh", ["-c", command], { cwd: root, encoding: "utf8", env: ENV }); return { ok: r.status === 0, output: testSummary(`exit ${r.status}\n${r.stdout}${r.stderr}`, { root, since }) }; };
	const log = new MemoryEventLog(() => 0);
	const stop = new AbortController();
	const next: string[] = [];
	const model: ModelPort = { complete: async () => {
		const state = project(await log.read() as SessionEvent[]);
		next.push(nextMoveLine(state, toolInputsByCallId(state), "r") ?? "");
		const m = moves.shift();
		if (!m) stop.abort();
		const call: ToolCall[] = m ? [{ callId: `c${next.length}`, name: m[0], input: m[1] }] : [];
		return { text: "", toolCalls: call, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
	} };
	try {
		await new HarnessLoop({
			runId: "r", sessionId: "s", log, model, workspaceRoot: root, writable: true, signal: stop.signal,
			behavior: { ...defaultBehavior(), planReview: "off", ...(looks ? { looks } : {}), control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" }) },
			tools: { specs: () => ["write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: { type: "object", properties: {} } })), execute: async (name: string, input: unknown) => {
				const i = input as { path: string; content: string; command: string };
				if (name === "run_command") return sh(i.command);
				const was = existsSync(path.join(root, i.path));
				put(i.path, i.content);
				return { ok: true, output: `${was ? "Overwrote" : "Created"} ${i.path} (${i.content.split("\n").length - 1} lines).` };
			} },
			verifier: new CommandVerifier(sh),
		} as never).run(request);
		return { next, events: await log.read() as SessionEvent[] };
	} finally { rmSync(root, { recursive: true, force: true }); }
}

const PROJECT = { "package.json": '{"type":"module","scripts":{"test":"node --test"}}', "rows.js": "export const size = (r) => r.length;\n", "app.js": "console.log('old');\n" };
const APP = (name: string): Move => ["write_file", { path: "app.js", content: `import { ${name} } from './rows.js';\nconsole.log(${name}([1, 2]));\n` }];
const RUN: Move = ["run_command", { command: "node app.js" }];
const ASK = "Print the size.\n1. `node app.js` prints 2.\nDone means: `node app.js` passes.";

it("shows what was looked up in the next request, and drops it with the fix", async () => {
	const r = await run(PROJECT, ASK, [APP("sise"), RUN, APP("size"), RUN]);
	const at = r.next.findIndex((n) => n.includes("The harness looked this up"));
	expect(at).toBeGreaterThan(0);
	expect(r.next[at]).toContain("`rows.js` exports `size`. The nearest to `sise` is `size`.");
	expect(r.next.at(-1)).not.toContain("looked this up");
	expect(r.events.filter((e) => e.type === "look.result")).toHaveLength(1);
});

it("looks up nothing when it is off, as in a replay", async () => {
	const r = await run(PROJECT, ASK, [APP("sise"), RUN], "off");
	expect(r.events.some((e) => e.type === "look.result")).toBe(false);
	expect(r.next.join("\n")).not.toContain("looked this up");
});

it("a test that passes when the same command runs again is said to come and go", async () => {
	const test = "import test from 'node:test';\nimport assert from 'node:assert';\nimport { existsSync, writeFileSync } from 'node:fs';\nimport { size } from './rows.js';\ntest('counts', () => {\n  const n = size(existsSync('seen') ? [1, 2] : [1]);\n  writeFileSync('seen', '');\n  assert.equal(n, 2);\n});\n";
	const r = await run(PROJECT, "Test the size.\n1. `rows.js` gives the size. Add tests for it.\nDone means: `node --test` passes.", [["task_replace", { tasks: [{ id: "t1", title: "Test the size", covers: ["r1"], checks: [{ kind: "test", file: "rows.test.js", name: "*" }], acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Write rows.test.js", signal: { tool: "write_file", path: "rows.test.js" } }] }] }], ["write_file", { path: "rows.test.js", content: test }], ["run_command", { command: "node --test" }]]);
	expect(r.events.find((e) => e.type === "test.followed")).toMatchObject({ passed: true, test: "counts" });
	expect(r.next.join("\n")).toMatch(/ran the same command again on the same code: it passed\. counts fails only sometimes/);
});

const PLAN = (file: string): Move => ["task_replace", { tasks: [{ id: "t1", title: "Test the size", covers: ["r1"], checks: [{ kind: "test", file, name: "*" }], acceptance: { kind: "none" }, steps: [{ id: "s1", text: `Write ${file}`, signal: { tool: "write_file", path: file } }] }] }];
const TEST_ASK = "Test the size.\n1. `rows.js` gives the size. Add tests for it.\nDone means: `node --test` passes.";
const RED = "import test from 'node:test';\nimport assert from 'node:assert';\nimport { size } from './rows.js';\ntest('counts', () => { assert.equal(size([1]), 2); });\n";

it("a Python test beside the code is followed, and one that fails only after another shows what it was given", async () => {
	const test = "import unittest\nfrom rows import size\n\nROWS = [1, 2]\n\n\nclass RowsTest(unittest.TestCase):\n    def test_a_empties(self):\n        ROWS.clear()\n        self.assertEqual(size(ROWS), 0)\n\n    def test_counts(self):\n        self.assertEqual(size(ROWS), 2)\n";
	const r = await run({ "rows.py": "def size(rows):\n    return len(rows)\n" }, "Test the size.\n1. `size` in `rows.py` gives the number of rows. Add tests for it.\nDone means: `python3 -m unittest` passes.", [PLAN("test_rows.py"), ["write_file", { path: "test_rows.py", content: test }], ["run_command", { command: "python3 -m unittest" }]]);
	expect(r.events.find((e) => e.type === "test.followed")).toMatchObject({ test: "test_counts" });
	expect(r.next.join("\n")).toContain("size(rows = [])");
});

it("a vitest test that fails only after another is said to pass by itself", async () => {
	const pkg = { "package.json": '{"type":"module","scripts":{"test":"vitest run"},"devDependencies":{"vitest":"*"}}', "rows.js": "export const size = (r) => r.length;\n" };
	const test = "import { expect, test } from 'vitest';\nimport { size } from './rows.js';\nconst rows = [1, 2];\ntest('empties', () => { rows.length = 0; expect(size(rows)).toBe(0); });\ntest('counts', () => {\n  expect(size(rows)).toBe(2);\n});\n";
	const r = await run(pkg, "Test the size.\n1. `rows.js` gives the size. Add tests for it.\nDone means: `npm test` passes.", [PLAN("rows.test.js"), ["write_file", { path: "rows.test.js", content: test }], ["run_command", { command: "npm test" }]]);
	expect(r.events.find((e) => e.type === "test.followed")).toMatchObject({ passed: true, alone: true, test: "counts" });
	expect(r.next.join("\n")).toContain("passes when it runs by itself");
	expect(r.next.join("\n")).not.toContain("fails only sometimes");
}, 60_000);

it("the same red command without a change is answered for some turns before the run stops to ask", async () => {
	const go = async (n: number) => (await run(PROJECT, TEST_ASK, [PLAN("rows.test.js"), ["write_file", { path: "rows.test.js", content: RED }], ...Array.from({ length: n }, (): Move => ["run_command", { command: "node --test" }])])).events;
	const asked = (events: SessionEvent[]) => JSON.stringify(events).includes("stopped and waiting");
	expect(asked(await go(SAME_FAILURE_PAUSE - 1))).toBe(false);
	expect(asked(await go(SAME_FAILURE_PAUSE + 1))).toBe(true);
});
