/** A request that needs a package the project has never used: it is looked up before the plan and shown once, the first code
 *  on it is asked for small, and an added package is looked up when it is there. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, SessionEvent, ToolCall } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { createFsWorkspaceObserver } from "../../src/harness/tools/workspaceObserver";

async function run(installed: boolean) {
	const root = mkdtempSync(path.join(tmpdir(), "new-library-"));
	const put = (f: string, t: string) => { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); };
	const install = () => {
		put("package.json", JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test" }, dependencies: { ledgerly: "^3.0.0" } }));
		put("node_modules/ledgerly/package.json", '{"name":"ledgerly","version":"3.2.0","types":"index.d.ts"}');
		put("node_modules/ledgerly/index.d.ts", "export interface Store { get(key: string): string; }\nexport declare function openStore(path: string): Store;\nexport declare class LedgerBook { constructor(store: Store); append(n: number): void; }\n");
	};
	put("package.json", JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test" } }));
	put("src/totals.js", "export const total = (rows) => rows.reduce((a, b) => a + b, 0);\n");
	if (installed) install();
	try {
		const log = new MemoryEventLog(() => 0);
		const write = (callId: string, file: string, content: string): { text: string; call: ToolCall } => ({ text: "", call: { callId, name: "write_file", input: { path: file, content } } });
		const said: Array<{ text: string; call?: ToolCall }> = [
			{ text: "TASK 1: Keep the totals\nCOVERS: r1\nDO: Keep each total in a LedgerBook of ledgerly, in src/totals.js." },
			...(installed ? [] : [{ text: "", call: { callId: "i1", name: "run_command", input: { command: "npm install ledgerly" } } }]),
			write("w1", "src/totals.js", 'import { LedgerBook, openStore } from "ledgerly";\nexport const total = (rows) => new LedgerBook(openStore("a")).append(rows.length);\n'),
		];
		const requests: string[] = [];
		const model: ModelPort = { complete: async (r) => { requests.push(r.messages.map((m) => (typeof (m as { text?: unknown }).text === "string" ? (m as { text: string }).text : JSON.stringify(m))).join("\n")); const s = said.shift() ?? { text: "Each total is kept in the ledger now." }; return { text: s.text, toolCalls: s.call ? [s.call] : [], usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 } }; } };
		const loop = new HarnessLoop({
			runId: "r", sessionId: "s", log, model, workspaceRoot: root, writable: true, limits: { maxTurns: 8 },
			workspaceObserver: createFsWorkspaceObserver(root),
			behavior: { ...defaultBehavior(), control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l0-supervised", autonomySource: "run" }) },
			tools: { specs: () => ["write_file", "read_file", "run_command"].map((name) => ({ name, description: "", inputSchema: { type: "object", properties: {} } })), execute: async (name: string, input: unknown) => { if (name === "run_command") { install(); return { ok: true, output: "added 1 package" }; } const i = input as { path: string; content: string }; put(i.path, i.content); return { ok: true, output: `Overwrote ${i.path}.` }; } },
			verifier: { check: async (t: { acceptance: { command: string } }) => ({ ok: true, detail: `passed: ${t.acceptance.command}` }) },
		} as never);
		await loop.run("Add to src/totals.js.\n1. Each total is kept with ledgerly, in a LedgerBook.\nDone means: `npm test` passes.", undefined, undefined, { plan: true });
		const events = await log.read() as SessionEvent[];
		return { requests, guides: events.flatMap((e, i) => (e.type === "steer.note" && e.rule === "library.guide" ? [i] : [])), events };
	} finally { rmSync(root, { recursive: true, force: true }); }
}
const next = (r: string) => r.slice(r.lastIndexOf("Next:"));

describe("a package the project has never used", () => {
	it("is shown before the plan, once and whole, until the end", async () => {
		const r = await run(true);
		expect(r.guides).toHaveLength(1);
		expect(r.requests.length).toBeGreaterThan(2);
		for (const q of r.requests) {
			expect(q.split("New to this project: `LedgerBook` from ledgerly 3.2.0")).toHaveLength(2);
			expect(q).toContain("append(n: number): void");
			expect(q).toContain("`Store` comes from `openStore(path)`.");
		}
	});
	it("is begun small, until code is written", async () => {
		const r = await run(true);
		expect(next(r.requests[1]!)).toContain("`LedgerBook` is new to this project");
		expect(next(r.requests[1]!)).toContain("Start with the smallest piece of this step that runs");
		expect(next(r.requests[2]!)).not.toContain("smallest piece");
	});
	it("is looked up when it has been added in the run", async () => {
		const r = await run(false);
		expect(r.guides).toHaveLength(1);
		expect(r.requests[1]).not.toContain("New to this project: ");
		expect(r.requests[2]).toContain("New to this project: `LedgerBook` from ledgerly 3.2.0");
	});
});
