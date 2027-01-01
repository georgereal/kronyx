/** A plan that needs a library the project does not have: looked up, asked about where the user did not name it, added before
 *  any code, then shown. In a Node, a Python and a Maven project; no network and nothing installed. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, SessionEvent, ToolCall } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { createFsWorkspaceObserver } from "../../src/harness/tools/workspaceObserver";

const LANGS = {
	node: { name: "ledgerly", code: "src/totals.js", files: { "package.json": '{"name":"x","type":"module"}', "src/totals.js": "export const total = 0;\n" }, manifest: ["package.json", '{"name":"x","type":"module","dependencies":{"ledgerly":"^3.2.0"}}'], add: "run `npm install ledgerly@3.2.0`", said: { "https://registry.npmjs.org/ledgerly/latest": '{"name":"ledgerly","version":"3.2.0","description":"Keeps a ledger."}' }, extra: { "node_modules/ledgerly/package.json": '{"name":"ledgerly","version":"3.2.0","types":"index.d.ts"}', "node_modules/ledgerly/index.d.ts": "export declare class LedgerBook { constructor(path: string); append(n: number): void; }\n" } },
	python: { name: "ledgerly", code: "totals.py", files: { "requirements.txt": "", "totals.py": "TOTAL = 0\n" }, manifest: ["requirements.txt", "ledgerly==3.2.0\n"], add: "add the line `ledgerly==3.2.0` to requirements.txt", said: { "https://pypi.org/pypi/ledgerly/json": '{"info":{"name":"ledgerly","version":"3.2.0","summary":"Keeps a ledger."}}' }, extra: {} },
	java: { name: "com.acme:ledgerly", code: "src/main/java/Totals.java", files: { "pom.xml": "<project><dependencies></dependencies></project>", "src/main/java/Totals.java": "public class Totals {}\n" }, manifest: ["pom.xml", "<project><dependencies><dependency><groupId>com.acme</groupId><artifactId>ledgerly</artifactId><version>3.2.0</version></dependency></dependencies></project>"], add: "add to <dependencies> in pom.xml: `<dependency><groupId>com.acme</groupId><artifactId>ledgerly</artifactId><version>3.2.0</version></dependency>`", said: { "https://repo1.maven.org/maven2/com/acme/ledgerly/maven-metadata.xml": "<metadata><versions><version>3.2.0</version></versions></metadata>" }, extra: {} },
} as const;

interface Options { request?: string; lines?: string; answer?: string; adds?: boolean; offline?: boolean; turns?: number }
async function run(language: keyof typeof LANGS, o: Options = {}) {
	const l = LANGS[language];
	const root = mkdtempSync(path.join(tmpdir(), "missing-library-"));
	const put = (f: string, t: string) => { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); };
	for (const [f, t] of Object.entries(l.files)) put(f, t);
	try {
		const log = new MemoryEventLog(() => 0);
		const requests: string[] = [];
		const asked: string[] = [];
		const write = (callId: string, file: string, content: string): ToolCall => ({ callId, name: "write_file", input: { path: file, content } });
		const model: ModelPort = { complete: async (r) => {
			requests.push(r.messages.map((m) => (typeof (m as { text?: unknown }).text === "string" ? (m as { text: string }).text : JSON.stringify(m))).join("\n"));
			const usage = { inputTokens: 10, outputTokens: 5, cachedTokens: 0 };
			const n = requests.length;
			if (n === 1) return { text: `REUSE: nothing\n${o.lines ?? `LIBRARY: ${l.name} for keeping the totals`}\nTASK 1: Keep the totals\nCOVERS: r1\nDO: Change ${l.code} so each total is kept.`, toolCalls: [], usage };
			if (n === 2 && o.adds !== false) return { text: "", toolCalls: [write("m", l.manifest[0], l.manifest[1])], usage };
			if (n < 8 && o.adds === false) return { text: "", toolCalls: [{ callId: `r${n}`, name: "read_file", input: { path: l.code, start_line: n } }], usage };
			return { text: "Done.", toolCalls: [], usage };
		} };
		await new HarnessLoop({
			runId: "r", sessionId: "s", log, model, workspaceRoot: root, writable: true, limits: { maxTurns: o.turns ?? 3 },
			workspaceObserver: createFsWorkspaceObserver(root),
			packageRegistry: async (url: string) => { asked.push(url); if (o.offline) return undefined; const t = (l.said as Record<string, string>)[url]; return t ? { status: 200, text: t } : { status: 404, text: "" }; },
			...(o.answer === undefined ? {} : { answerQuestion: async () => o.answer }),
			behavior: { ...defaultBehavior(), control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l0-supervised", autonomySource: "run" }) },
			tools: { specs: () => ["write_file", "read_file", "run_command"].map((name) => ({ name, description: "", inputSchema: { type: "object", properties: {} } })), execute: async (name: string, input: unknown) => { const i = input as { path: string; content: string }; if (name === "write_file") { put(i.path, i.content); for (const [f, t] of Object.entries(l.extra)) put(f, t); } return { ok: true, output: name === "write_file" ? `Overwrote ${i.path}.` : "x" }; } },
			verifier: { check: async (t: { acceptance: { command: string } }) => ({ ok: true, detail: `passed: ${t.acceptance.command}` }) },
		} as never).run(o.request ?? `Change the totals.\n1. Each total is kept with ${l.name}.\n2. The code stays small.`, undefined, undefined, { plan: true });
		const events = (await log.read()) as SessionEvent[];
		return { next: requests.map((q) => q.slice(q.lastIndexOf("Next:"))), requests, asked, events, state: project(events), steps: events.flatMap((e) => (e.type === "library.step" ? [`${e.name} ${e.status}`] : [])), questions: events.flatMap((e) => (e.type === "user.question" ? e.questions.map((q) => q.question) : [])) };
	} finally { rmSync(root, { recursive: true, force: true }); }
}
const PLAIN = "Change the totals.\n1. Each total is kept in a ledger.\n2. The code stays small.";

describe.each(["node", "python", "java"] as const)("%s", (language) => {
	const l = LANGS[language];
	it("one the request names is added first, without a question, and then left alone", async () => {
		const r = await run(language);
		expect(r.asked).toEqual(Object.keys(l.said));
		expect(r.questions.join()).not.toContain("adds a library");
		expect(r.next[1]).toContain(`the plan uses \`${l.name}\`, which this project does not have yet. Add it before any code uses it: ${l.add}`);
		expect(r.steps).toEqual([`${l.name} needed`, `${l.name} added`]);
		expect(r.next[2]).not.toContain("does not have yet");
		// Naming the library is not the work: the task it is for stays up.
		expect(r.requests[2]).toContain("- t1 [work on this one now]");
	});
	it("one only the model chose is the user's to allow: the run waits, and a no is kept", async () => {
		const waits = await run(language, { request: PLAIN });
		expect(waits.questions).toEqual([expect.stringContaining(`\`${l.name}\` 3.2.0`)]);
		expect(waits.state.run).toMatchObject({ status: "paused", reason: "question" });
		expect(waits.next).toHaveLength(1);
		// An unattended host's answer lets it go on; nobody said no.
		const goes = await run(language, { request: PLAIN, answer: "Use your best judgment." });
		expect(goes.next[1]).toContain(l.add);
	});
	it("without an answer from the registry it is added without a version, and that is said", async () => {
		const r = await run(language, { offline: true });
		expect(r.next[1]).toContain("was not reached, so its version is not looked up");
		expect(r.next[1]).not.toContain("3.2.0");
	});
	it("a name that does not exist is a fact beside the work, not a step", async () => {
		const r = await run(language, { lines: `LIBRARY: ${language === "java" ? "com.acme:" : ""}ledgerlyy for the totals` });
		expect(r.steps).toEqual([expect.stringContaining("ledgerlyy unknown")]);
		expect(r.requests[1]).toContain("has no library `");
		expect(r.next[1]).not.toContain("does not have yet");
	});
	it("is not asked for without end", async () => {
		const r = await run(language, { adds: false, turns: 8 });
		expect(r.steps.at(-1)).toBe(`${l.name} left`);
		expect(r.next.at(-1)).not.toContain("does not have yet");
	});
});

it("what it offers is shown once it is there", async () => {
	const r = await run("node", { lines: "LIBRARY: ledgerly for keeping the totals in a LedgerBook" });
	expect(r.requests[1]).not.toContain("append(n: number)");
	expect(r.requests[2]).toContain("append(n: number): void");
});

it("the user's no leaves the library out, and the work goes on without it", async () => {
	const { events } = await run("node", { request: PLAIN });
	const after = (text: string) => project([...events, { ...events.at(-1)!, type: "user.input", text, prompt: text, seq: events.at(-1)!.seq + 1 } as unknown as SessionEvent]).libraries!.ledgerly!.status;
	expect([after("No, use what we have"), after("use sqlite instead"), after("yes"), after("go ahead")]).toEqual(["declined", "declined", "needed", "needed"]);
});

it("what only the user can give is asked for without asking for the key itself, and never made up", async () => {
	const lines = "FROM USER: the key of the report server";
	const waits = await run("node", { lines });
	expect(waits.questions).toEqual([expect.stringMatching(/only you can give: the key of the report server\. Where does the program find it[\s\S]*do not paste a key/)]);
	const goes = await run("node", { lines, answer: "Use your best judgment.", adds: false, turns: 3 });
	expect(goes.next[1]).toContain("Only the user can give this, and it is not here yet: the key of the report server. Read it from the environment");
});
