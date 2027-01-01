/** Fixes from nemotron excel-focus-r6 (stopped at T22, 22 of 33): seven red tests, in a test file the model never opened, were never followed. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nextMoveLine, testFilesIn, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, SessionEvent } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { FILTER_HID_OUTCOME_NOTE } from "../../src/harness/tools/verification";
import { createFsWorkspaceObserver } from "../../src/harness/tools/workspaceObserver";
import { testSummary } from "../../src/languages/testSummary";

type Reply = string | { write: [file: string, content: string] } | { run: string };
async function run(files: Record<string, string>, request: string, given: Reply[]) {
	const replies = [...given];
	const root = mkdtempSync(path.join(tmpdir(), "excel-r5-"));
	const put = (f: string, t: string) => { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); };
	for (const [f, t] of Object.entries(files)) put(f, t);
	const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } as NodeJS.ProcessEnv;
	delete env.NODE_TEST_CONTEXT;
	const sh = async (command: string) => { const since = Date.now(); const r = spawnSync("sh", ["-c", command], { cwd: root, encoding: "utf8", env }); return { ok: r.status === 0, output: testSummary(`exit ${r.status}\n${r.stdout}${r.stderr}`, { root, since }) }; };
	const log = new MemoryEventLog(() => 0);
	const stop = new AbortController();
	const next: string[] = [];
	const model: ModelPort = { complete: async () => {
		const state = project(await log.read() as SessionEvent[]);
		next.push(nextMoveLine(state, toolInputsByCallId(state), "r") ?? "");
		const m = replies.shift();
		if (m === undefined) stop.abort();
		const calls = m === undefined || typeof m === "string" ? [] : "write" in m ? [{ callId: `c${next.length}`, name: "write_file", input: { path: m.write[0], content: m.write[1] } }] : [{ callId: `c${next.length}`, name: "run_command", input: { command: m.run } }];
		return { text: typeof m === "string" ? m : "", toolCalls: calls, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
	} };
	try {
		await new HarnessLoop({
			runId: "r", sessionId: "s", log, model, workspaceRoot: root, writable: true, signal: stop.signal, workspaceObserver: createFsWorkspaceObserver(root),
			behavior: { ...defaultBehavior(), planReview: "off", control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l0-supervised", autonomySource: "run" }) },
			tools: { specs: () => ["write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: { type: "object", properties: {} } })), execute: async (name: string, input: unknown) => { const i = input as { path: string; content: string; command: string }; if (name === "run_command") { const r = await sh(i.command); return /\| grep/.test(i.command) && r.output.trim() === "exit 1" ? { ok: false, output: `exit 1\n(${FILTER_HID_OUTCOME_NOTE})` } : r; } put(i.path, i.content); return { ok: true, output: `Overwrote ${i.path} (${i.content.split("\n").length - 1} lines).` }; } },
			verifier: new CommandVerifier(sh),
		} as never).run(request, undefined, undefined, { plan: true });
		const events = await log.read() as SessionEvent[];
		return { next, events, state: project(events) };
	} finally { rmSync(root, { recursive: true, force: true }); }
}

/** Over 4,000 characters: the facts only name a test file of that length until the tests come up. */
const longJs = `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { size } from "../src/size.js";\ntest("prints", () => {\n\tconst text = size(500);\n\tassert.ok(text.startsWith("500"));\n});\n${Array.from({ length: 60 }, (_, i) => `test("prints number ${i} as it did", () => {\n\tassert.ok(size(${i}).length > 0);\n});\n`).join("")}`;
const longPy = `import unittest\nfrom size import size\n\n\nclass SizeTest(unittest.TestCase):\n    def test_prints(self):\n        text = size(500)\n        self.assertTrue(text.startswith("500"))\n${Array.from({ length: 60 }, (_, i) => `\n    def test_number_${i}(self):\n        self.assertTrue(len(size(${i})) > 0)\n`).join("")}`;
const cases = [
	["Node", { "package.json": '{"name":"x","type":"module","scripts":{"test":"node --test"}}', "src/size.js": "export function size(kb) {\n\treturn `${kb.toFixed(2)} KB`;\n}\n", "test/size.test.js": longJs }, "src/size.js", "export function size(kb) {\n\tconst shown = kb / 1000;\n\treturn `${shown.toFixed(2)} MB`;\n}\n", "npm test", "test/size.test.js"],
	["Python", { "size.py": 'def size(kb):\n    return f"{kb:.2f} KB"\n', "tests/__init__.py": "", "tests/test_size.py": longPy }, "size.py", 'def size(kb):\n    shown = kb / 1000\n    return f"{shown:.2f} MB"\n', "python3 -m unittest", "tests/test_size.py"],
] as const;

describe.each(cases)("%s: a failing test in a file the model never opened", (_l, files, code, wrong, command, test) => {
	it("is followed, and Next shows its code and the values", async () => {
		const ask = `Rework how sizes are printed in ${code}.\n1. \`size\` prints large sizes in MB. Add a test.\nDone means: \`${command}\` passes.`;
		const r = await run({ ...files }, ask, [`TASK 1: Print MB\nCOVERS: r1\nDO: Change ${code}.`, { write: [code, wrong] }, { run: command }]);
		const facts = r.state.messages.find((m) => m.kind === "user" && m.factsFiles?.length);
		expect(facts?.kind === "user" && facts.factsFiles?.some((f) => f.path === test)).toBe(true);
		const red = r.state.messages.flatMap((m) => (m.kind === "tool" && m.name === "run_command" ? [m.output] : [])).at(-1)!;
		expect(testFilesIn(r.state, toolInputsByCallId(r.state), red)).toEqual([test]);
		expect(r.events.some((e) => e.type === "test.followed")).toBe(true);
		expect(r.next.at(-1)).toMatch(/shown = 0\.5/);
	}, 60_000);
});
