/** A small project in three languages and a scripted model that works on it through the real loop, for tests of what is
 *  shared by all of them. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, SessionEvent, ToolCall } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { createFsWorkspaceObserver } from "../../src/harness/tools/workspaceObserver";
import { testSummary } from "../../src/languages/testSummary";
import { createFileTools } from "../../src/tools/fileTools";

export interface Stack { name: string; code: string; test: string; files: Record<string, string>; good: string; bad: string; tests: string; command: string; red: string; lost: [string, number, number, string] }
const js = (body: string) => `export class RangeFault extends Error {}\nexport function span(a, b) {\n\tif (a > b) {\n\t\tthrow new RangeFault("order");\n\t}\n${body}}\n`;
const py = (body: string) => `class RangeFault(Exception):\n    pass\n\n\ndef span(a, b):\n    if a > b:\n        raise RangeFault("order")\n${body}`;
const java = (body: string) => `package x;\npublic class Span {\n\tstatic int span(int a, int b) {\n\t\tif (a > b) {\n\t\t\tthrow new RangeFault("order");\n\t\t}\n${body}\t}\n}\n`;
export const STACKS: Stack[] = [
	{
		name: "JavaScript", code: "src/span.js", test: "test/span.test.js", command: "npm test",
		files: { "package.json": JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test" } }), "src/span.js": "export function span(a, b) {\n\treturn 0;\n}\n", "test/span.test.js": "import { test } from \"node:test\";\ntest(\"old one\", () => {});\n" },
		good: js("\treturn b - a;\n"), bad: js("").replace("RangeFault", "OtherFault").replace("RangeFault(", "OtherFault("),
		tests: "import { test } from \"node:test\"; import assert from \"node:assert\"; import { span } from \"../src/span.js\";\ntest(\"old one\", () => {});\ntest(\"counts the span\", () => { assert.strictEqual(span(1, 4), 3); });\n",
		red: "TAP version 13\n# Subtest: old one\nok 1 - old one\n  ---\n  duration_ms: 0.3\n  type: 'test'\n  ...\n# Subtest: counts the span\nnot ok 2 - counts the span\n  ---\n  duration_ms: 0.6\n  type: 'test'\n  location: '%ROOT%/test/span.test.js:3:1'\n  failureType: 'testCodeFailure'\n  error: |-\n    Expected values to be strictly equal:\n    \n    undefined !== 3\n    \n  code: 'ERR_ASSERTION'\n  name: 'AssertionError'\n  expected: 3\n  operator: 'strictEqual'\n  stack: |-\n    TestContext.<anonymous> (file://%ROOT%/test/span.test.js:3:40)\n    Test.runInAsyncScope (node:async_hooks:214:14)\n  ...\n1..2\n# tests 2\n# suites 0\n# pass 1\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 43.9",
		lost: ["src/span.js", 5, 6, "\t}"],
	},
	{
		name: "Python", code: "span.py", test: "tests/test_span.py", command: "python3 -m unittest",
		files: { "span.py": "def span(a, b):\n    return 0\n", "tests/__init__.py": "", "tests/test_span.py": "import unittest\n\n\nclass SpanTest(unittest.TestCase):\n    def test_old_one(self):\n        pass\n" },
		good: py("    return b - a\n"), bad: py("").replaceAll("RangeFault", "OtherFault"),
		tests: "import unittest\n\n\nclass SpanTest(unittest.TestCase):\n    def test_old_one(self):\n        pass\n\n    def test_counts_the_span(self):\n        self.assertEqual(span(1, 4), 3)\n",
		red: "F.\n======================================================================\nFAIL: test_counts_the_span (tests.test_span.SpanTest.test_counts_the_span)\n----------------------------------------------------------------------\nTraceback (most recent call last):\n  File \"%ROOT%/tests/test_span.py\", line 9, in test_counts_the_span\n    self.assertEqual(span(1, 4), 3)\nAssertionError: None != 3\n\n----------------------------------------------------------------------\nRan 2 tests in 0.001s\n\nFAILED (failures=1)",
		lost: ["span.py", 7, 8, "        raise RangeFault(\"order\")"],
	},
	{
		name: "Java", code: "src/main/java/x/Span.java", test: "src/test/java/x/SpanTest.java", command: "mvn -q test",
		files: { "pom.xml": "<project><artifactId>x</artifactId></project>", "src/main/java/x/Span.java": "package x;\npublic class Span {\n\tstatic int span(int a, int b) {\n\t\treturn 0;\n\t}\n}\n", "src/test/java/x/SpanTest.java": "package x;\nclass SpanTest {\n\t@Test\n\tvoid oldOne() {\n\t}\n}\n" },
		good: java("\t\treturn b - a;\n"), bad: java("").replaceAll("RangeFault", "OtherFault"),
		tests: "package x;\nclass SpanTest {\n\t@Test\n\tvoid oldOne() {\n\t}\n\t@Test\n\tvoid countsTheSpan() {\n\t\tassertEquals(3, Span.span(1, 4));\n\t}\n}\n",
		red: "[ERROR] Tests run: 2, Failures: 1, Errors: 0, Skipped: 0, Time elapsed: 0.05 s <<< FAILURE! -- in x.SpanTest\n[ERROR] x.SpanTest.countsTheSpan -- Time elapsed: 0.01 s <<< FAILURE!\norg.opentest4j.AssertionFailedError: expected: <3> but was: <0>\n\tat x.SpanTest.countsTheSpan(SpanTest.java:8)\n\n[INFO] Results:\n[ERROR] Failures: \n[ERROR]   SpanTest.countsTheSpan:8 expected: <3> but was: <0>\n[ERROR] Tests run: 2, Failures: 1, Errors: 0, Skipped: 0",
		lost: ["src/main/java/x/Span.java", 6, 7, "\t\t}"],
	},
];
const TASK = (s: Stack) => `Write span.\n1. \`span\` gives the distance from a to b. When a is larger, it throws a \`RangeFault\`; the message names the order. Add a test.\nDone means: \`${s.command}\` passes.`;

/** The real file tools. */
const toolPort = (root: string) => {
	const tools = createFileTools({ root });
	const names = ["write_file", "read_file", "replace_lines"];
	return {
		specs: () => names.map((name) => ({ name, description: "", inputSchema: { type: "object", properties: {} } })),
		execute: async (name: string, input: unknown, id: string) => {
			try { return { ok: true, output: String(await tools.find((t) => t.name === name)!.execute(input as never, { toolCallId: id, metadata: {} } as never)) }; } catch (e) { return { ok: false, output: (e as Error).message }; }
		},
	};
};

export type Said = { text: string; call?: ToolCall };
/** Runs a scripted model, once for each message in `then` too, and returns the last Next of each request. `verdict` answers the harness's own test runs. */
export async function play(s: Stack, said: Said[], verdict: (n: number) => { ok: boolean; detail: string }, maxTurns = 10, task = TASK(s), then: readonly string[] = []) {
	const root = mkdtempSync(path.join(tmpdir(), "tiers-r7-"));
	const put = (f: string, t: string) => { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); };
	for (const [f, t] of Object.entries(s.files)) put(f, t);
	try {
		const log = new MemoryEventLog(() => 0);
		const next: string[] = [];
		let checks = 0;
		const model: ModelPort = { complete: async (r) => {
			const all = r.messages.map((m) => ("text" in m ? m.text : "output" in m ? m.output : "")).join("\n");
			next.push(all.slice(all.lastIndexOf("Next: ")));
			const x = said.shift() ?? { text: "DONE r1" };
			return { text: x.text, toolCalls: x.call ? [x.call] : [], usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 } };
		} };
		for (const [i, ask] of [task, ...then].entries()) {
		const loop = new HarnessLoop({
			runId: i ? `r${i + 1}` : "r", sessionId: "s", log, model, workspaceRoot: root, writable: true, limits: { maxTurns },
			workspaceObserver: createFsWorkspaceObserver(root),
			behavior: { ...defaultBehavior(), control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l0-supervised", autonomySource: "run" }) },
			tools: toolPort(root),
			verifier: { check: async () => { const v = verdict(checks++); return { ...v, detail: testSummary(v.detail.replaceAll("%ROOT%", root)) }; } },
		} as never);
		if (i) await loop.recover();
		await loop.run(ask, undefined, undefined, { plan: true });
		}
		const events = await log.read() as SessionEvent[];
		return { events, next, status: [...events].reverse().find((e) => e.type === "run.status") as { status: string }, met: events.filter((e) => e.type === "requirement.status" && (e as never as { id: string }).id === "r1").at(-1) as never as { status: string } | undefined };
	} finally { rmSync(root, { recursive: true, force: true }); }
}
export const plan = (s: Stack): Said => ({ text: `REUSE: none\nSHARED: none\nRISK: none\nTASK 1: Write span\nCOVERS: r1\nDO: Write span in \`${s.code}\` and a test in \`${s.test}\`.` });
let ids = 0;
export const write = (file: string, content: string): Said => ({ text: "", call: { callId: `w${ids++}`, name: "write_file", input: { path: file, content } } });
export const lines = (file: string, start: number, end: number, text: string): Said => ({ text: "", call: { callId: `l${ids++}`, name: "replace_lines", input: { path: file, start_line: start, end_line: end, new_text: text } } });
export const GREEN = { ok: true, detail: "passed\n# tests 2\n# pass 2\n# fail 0" };
