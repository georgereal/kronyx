/** Next asks for as many files a reply as the model was measured with, and the harness builds once after all of them. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { parseRunControl } from "../../src/harness/control/types";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, SessionEvent, ToolCall } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { wholeStep } from "../../src/context/adapters/harnessProjection";
import { createFsWorkspaceObserver } from "../../src/harness/tools/workspaceObserver";

const LANGS = {
	java: { start: { "pom.xml": "<project><modelVersion>4.0.0</modelVersion><groupId>x</groupId><artifactId>x</artifactId><version>1</version></project>", "src/main/java/Totals.java": "public class Totals {}\n" }, files: ["src/main/java/Totals.java", "src/main/java/Rows.java"], text: (n: number) => `public class ${n ? "Rows" : "Totals"} { int n = ${n + 1}; }\n`, done: "mvn -q test" },
	node: { start: { "package.json": '{"name":"x","type":"module","scripts":{"build":"tsc","test":"node --test"}}', "tsconfig.json": "{}", "src/totals.ts": "export const n = 0;\n" }, files: ["src/totals.ts", "src/rows.ts"], text: (n: number) => `export const n${n} = ${n + 1};\n`, done: "npm test" },
	python: { start: { "requirements.txt": "", "totals.py": "N = 0\n" }, files: ["totals.py", "rows.py"], text: (n: number) => `N${n} = ${n + 1}\n`, done: "python3 -m unittest" },
} as const;

async function run(language: keyof typeof LANGS, files: number | undefined) {
	const l = LANGS[language];
	const root = mkdtempSync(path.join(tmpdir(), "reply-files-"));
	const put = (f: string, t: string) => { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); };
	for (const [f, t] of Object.entries(l.start)) put(f, t);
	try {
		const log = new MemoryEventLog(() => 0);
		let turn = 0;
		let written = 0;
		const requests: string[] = [];
		const both = (): ToolCall[] => { turn++; return l.files.map((f, i) => ({ callId: `c${turn}-${i}`, name: "write_file", input: { path: f, content: `${l.text(i)}${language === "python" ? "#" : "//"} ${turn}\n` } })); };
		const model: ModelPort = { complete: async (r) => {
			requests.push(r.messages.map((m) => (typeof (m as { text?: unknown }).text === "string" ? (m as { text: string }).text : JSON.stringify(m))).join("\n"));
			const usage = { inputTokens: 10, outputTokens: 5, cachedTokens: 0 };
			if (requests.length === 1) return { text: `TASK 1: Sum the rows\nCOVERS: r1\nDO: Change ${l.files[0]} so the totals are summed per row.`, toolCalls: [], usage };
			return requests.length < 5 ? { text: "", toolCalls: both(), usage } : { text: "The totals are summed.", toolCalls: [], usage };
		} };
		const builds: number[] = [];
		await new HarnessLoop({
			runId: "r", sessionId: "s", log, model, workspaceRoot: root, writable: true, limits: { maxTurns: 6 },
			workspaceObserver: createFsWorkspaceObserver(root),
			behavior: { ...defaultBehavior(), control: { ...resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l0-supervised", autonomySource: "run" }), ...(files ? { reply: { files, source: "measured" as const } } : {}) } },
			tools: { specs: () => ["write_file", "read_file", "run_command"].map((name) => ({ name, description: "", inputSchema: { type: "object", properties: {} } })), execute: async (_n: string, input: unknown) => { const i = input as { path: string; content: string }; written++; put(i.path, i.content); return { ok: true, output: `Overwrote ${i.path}.` }; } },
			verifier: { check: async (t: { acceptance: { command: string } }) => { if (written) builds.push(written); return { ok: true, detail: `passed: ${t.acceptance.command}` }; } },
		} as never).run(`Change the totals.\n1. The totals are summed per row.\n2. Add a test for it.\nDone means: \`${l.done}\` passes.`, undefined, undefined, { plan: true });
		return { next: requests.map((q) => q.slice(q.lastIndexOf("Next:"))), builds, events: (await log.read()) as SessionEvent[] };
	} finally { rmSync(root, { recursive: true, force: true }); }
}
const ASK = "Send everything this step needs in this one reply, one call for each file, up to 3 files: the code";

describe.each(["java", "node", "python"] as const)("%s", (language) => {
	it("is asked for the whole step at once, and built after all of its files", async () => {
		const r = await run(language, 3);
		expect(r.next[1]).toContain(ASK);
		expect(r.next[1]).toContain("the test that shows it");
		expect(r.builds.length).toBeGreaterThan(0);
		expect(r.builds.every((n) => n % 2 === 0)).toBe(true);
	});
	it("hears nothing of it at one file a reply", async () => {
		for (const files of [undefined, 1]) for (const n of (await run(language, files)).next) expect(n).not.toContain("in this one reply");
	});
});
it("goes back to one file after two replies in a row with a call that failed", () => {
	let seq = 0;
	const reply = (bad: boolean) => { const id = `c${seq++}`; const c = (n: number) => ({ callId: `${id}-${n}`, name: "write_file", input: { path: `f${n}` } }); const t = (n: number, ok: boolean) => ({ kind: "tool", callId: `${id}-${n}`, name: "write_file", ok, output: "", seq }); return [{ kind: "assistant", text: "", toolCalls: [c(0), c(1)], seq }, t(0, true), t(1, !bad)]; };
	const asks = (...bad: boolean[]) => wholeStep({ replyFiles: 3, messages: bad.flatMap(reply) } as never).includes("in this one reply");
	expect(asks()).toBe(true);
	expect(asks(true)).toBe(true);
	expect(asks(true, false)).toBe(true);
	expect(asks(false, true, true)).toBe(false);
});
it("the setting is kept in the run's control event", () => {
	const control = { ...resolveRunControl({ providerId: "t", modelId: "m", autonomy: "l0-supervised", autonomySource: "run" }), reply: { files: 3, source: "measured" as const } };
	expect(parseRunControl(JSON.parse(JSON.stringify(control))).reply).toEqual({ files: 3, source: "measured" });
	expect(() => parseRunControl({ ...control, reply: { files: 0, source: "measured" } })).toThrow();
});
