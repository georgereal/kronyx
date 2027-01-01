/** Code that still uses what an edit took away is named in Next, in every language, until it is changed (PLAN-032). */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, SessionEvent } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { extractRequirements } from "../../src/harness/tools/requirements";
import { FILTER_HID_OUTCOME_NOTE } from "../../src/harness/tools/verification";
import { createFsWorkspaceObserver } from "../../src/harness/tools/workspaceObserver";
import { testSummary } from "../../src/languages/testSummary";

type Reply = string | { write: [file: string, content: string] } | { run: string };
async function run(files: Record<string, string>, request: string, given: Reply[]) {
	const replies = [...given];
	const root = mkdtempSync(path.join(tmpdir(), "excel-3-"));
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


const plan = (file: string) => `TASK 1: Rename the method\nCOVERS: r1\nDO: Rename the method in ${file}.`;
const CASES = [
	{
		name: "Node", home: "src/order.js", user: "src/report.js", names: ["getCust", "customer"],
		files: {
			"package.json": '{"name":"x","type":"module","scripts":{"test":"node --test"}}',
			"src/order.js": "export class Order {\n\tgetCust() {\n\t\treturn \"Ann\";\n\t}\n}\n",
			"src/report.js": 'import { Order } from "./order.js";\nexport function report() {\n\treturn new Order().getCust();\n}\n',
			"test/order.test.js": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { Order } from "../src/order.js";\ntest("made", () => { assert.ok(new Order()); });\n',
		},
	},
	{
		name: "Python", home: "order.py", user: "report.py", names: ["get_cust", "customer"],
		files: {
			"README.md": "Run the tests: `python3 -m unittest discover -s tests -t .`\n",
			"order.py": "class Order:\n    def get_cust(self):\n        return 'Ann'\n",
			"report.py": "def report(order):\n    return order.get_cust()\n",
			"tests/__init__.py": "",
			"tests/test_order.py": "import unittest\nfrom order import Order\n\n\nclass OrderTest(unittest.TestCase):\n    def test_made(self):\n        self.assertTrue(Order())\n",
		},
	},
	{
		name: "Java", home: "src/main/java/a/Order.java", user: "src/main/java/a/Report.java", names: ["getCust", "customer"],
		files: {
			"src/main/java/a/Order.java": "package a;\npublic class Order {\n\tpublic String getCust() {\n\t\treturn \"Ann\";\n\t}\n}\n",
			"src/main/java/a/Report.java": "package a;\npublic class Report {\n\tString report(Order o) {\n\t\treturn o.getCust();\n\t}\n}\n",
		},
	},
];

describe("code that still uses the old form", () => {
	for (const c of CASES) it(`${c.name}: is named with its line, also where the tests are green, and no longer once it is changed`, async () => {
		const [old, now] = c.names as [string, string];
		const files = c.files as unknown as Record<string, string>;
		const r = await run(files, `1. Rename \`Order.${old}()\` to \`Order.${now}()\`. The old name goes.\n`, [
			plan(c.home), { write: [c.home, files[c.home]!.replace(old, now)] }, { write: [c.user, files[c.user]!.replace(old, now)] },
		]);
		if (process.env.SHOW) console.log(JSON.stringify(r.next, null, 1), r.events.map((e) => e.type + ((e as {status?: string}).status ?? "") + ((e as {reason?: string}).reason ?? "") + (e.type === "harness.error" ? e.message : "")).join(" "));
		const facts = r.events.find((e) => e.type === "run.facts");
		expect(facts?.type === "run.facts" && facts.text).toContain(`Where the code uses what the request names:\n\`Order.${old}()\` (${c.home}):\n  ${c.user}:`);
		expect(r.next[2]).toContain(`\`Order.${old}()\` is no longer in ${c.home.split("/").pop()}, and this line still uses it:\n  ${c.user}:`);
		expect(r.next[2]!.match(/^Next:/gm)).toHaveLength(1);
		expect(r.next[3]).not.toContain("is no longer in");
		expect(r.events.filter((e) => e.type === "callers.left").map((e) => (e.type === "callers.left" ? e.changes.length : -1))).toEqual([1, 0]);
	});
});

it("a list of one point has a requirement, and a question in one has none", () => {
	expect(extractRequirements("1. Rename `a()` to `b()`. The old name goes.\n").map((r) => r.text)).toEqual(["Rename `a()` to `b()`. The old name goes."]);
	expect(extractRequirements("- What does `a()` do?")).toEqual([]);
});
