/**
 * What the harness says about a red test in a Node or Python library whose faulty line is known. A correct library gets one
 * fault; a scripted model writes it and its test, and the loop does what it does after any edit. No model, no cost.
 *
 *   npm run lib-faults [-- --only=<text>] [--set=second]
 *
 * shown: the changed line is in Next, with the values it had when the test ran. silent: it is not. wrong: Next says the test is
 * what to correct. unseen: the tests passed.
 */
import { testSummary } from "../src/languages/testSummary";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { nextMoveLine, toolInputsByCallId } from "../src/context/adapters/harnessProjection";
import { resolveRunControl } from "../src/harness/control/resolve";
import type { ModelPort, SessionEvent, ToolCall } from "../src/harness/core/contracts";
import { defaultBehavior } from "../src/harness/core/behavior";
import { MemoryEventLog } from "../src/harness/core/eventLog";
import { HarnessLoop } from "../src/harness/core/loop";
import { project } from "../src/harness/core/projections";
import { CommandVerifier } from "../src/harness/defaults/verifier";
import { shellExec } from "../src/harness/tools/exec";
import { LIBRARIES, SECOND, type Library } from "./faults/library";

interface Result { id: string; verdict: "shown" | "silent" | "wrong" | "unseen"; chars: number; next: string }
const sh = async (cwd: string, command: string) => { const since = Date.now(); const r = await shellExec(cwd, undefined, process.argv.includes("--test-results=reports") ? "reports" : "text")(command); return { ...r, output: testSummary(r.output, { root: cwd, since, run: r.tests }) }; };

async function judge(lib: Library, fault: [string, string]): Promise<Result> {
	const js = lib.file.endsWith(".js");
	const command = js ? "npm test" : "python3 -m unittest discover -s tests";
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lib-fault-"));
	const put = (f: string, t: string) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), t); };
	const id = `${lib.id}: ${fault[0].trim()} -> ${fault[1].trim()}`;
	if (lib.source.split(fault[0]).length < 2) throw new Error(`${id}: not in the source`);
	const faulty = lib.source.replace(fault[0], () => fault[1]);
	try {
		if (js) put("package.json", JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test" } }));
		else put("tests/__init__.py", "");
		put(lib.file, js ? "export {};\n" : "\n");
		const call = (name: string, input: unknown): ToolCall => ({ callId: name + Math.random(), name, input });
		const moves: ToolCall[] = [
			call("task_replace", { tasks: [{ id: "t1", title: "Write it", covers: ["r1"], checks: [{ kind: "test", file: lib.test, name: "*" }], acceptance: { kind: "none" }, steps: [{ id: "s1", text: `Write ${lib.file}`, signal: { tool: "write_file", path: lib.file } }, { id: "s2", text: `Write ${lib.test}`, signal: { tool: "write_file", path: lib.test } }] }] }),
			call("write_file", { path: lib.file, content: faulty }),
			call("write_file", { path: lib.test, content: lib.tests }),
			call("run_command", { command }),
		];
		let next = "";
		const log = new MemoryEventLog(() => 0);
		const stop = new AbortController();
		const model: ModelPort = { complete: async () => {
			const move = moves.shift();
			if (!move) { const state = project(await log.read() as SessionEvent[]); next = nextMoveLine(state, toolInputsByCallId(state), "r") ?? ""; stop.abort(); }
			return { text: "", toolCalls: move ? [move] : [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
		} };
		await new HarnessLoop({
			runId: "r", sessionId: "s", log, model, workspaceRoot: root, writable: true, signal: stop.signal,
			behavior: { ...defaultBehavior(), planReview: "off", control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" }) },
			tools: { specs: () => ["write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: { type: "object", properties: {} } })), execute: async (name: string, input: unknown) => {
				const i = input as { path: string; content: string; command: string };
				if (name === "run_command") return sh(root, i.command);
				const was = fs.existsSync(path.join(root, i.path));
				put(i.path, i.content);
				return { ok: true, output: `${was ? "Overwrote" : "Created"} ${i.path} (${i.content.split("\n").length - 1} lines).` };
			} },
			verifier: new CommandVerifier((c: string) => sh(root, c)),
		} as never).run(`Write the library.\n1. \`${lib.file}\` does what its tests ask for. Add tests for it.\nDone means: \`${command}\` passes.`);
		const at = lib.source.slice(0, lib.source.indexOf(fault[0])).split("\n").length;
		const line = faulty.split("\n")[at - 1]!.trim();
		const file = path.basename(lib.file).replace(/\.\w+$/, "");
		const named = next.includes(line) || new RegExp(`${file}(?:\\.\\w+)?(?: line |:)${at}\\b`).test(next);
		const verdict = !/red/.test(next) ? "unseen" : named ? "shown" : /correct the test|Fix the test/.test(next) ? "wrong" : "silent";
		return { id, verdict, chars: next.length, next };
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
}

async function main(): Promise<void> {
	delete process.env.NODE_TEST_CONTEXT;
	const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
	const only = arg("only");
	const cases = (arg("set") === "second" ? SECOND : LIBRARIES).flatMap((l) => l.faults.map((f) => [l, f] as const)).filter(([l, f]) => !only || `${l.id} ${f[0]}`.includes(only));
	const out: Result[] = new Array(cases.length);
	let at = 0;
	await Promise.all(Array.from({ length: 4 }, async () => { while (at < cases.length) { const i = at++; out[i] = await judge(...cases[i]!); } }));
	for (const r of out) console.log(`${r.verdict.padEnd(7)} ${String(r.chars).padStart(5)}  ${r.id.replace(/\n/g, "\\n")}${only ? `\n${r.next}\n` : ""}`);
	const n = (v: Result["verdict"]) => out.filter((r) => r.verdict === v).length;
	console.log(`\nshown ${n("shown")} · silent ${n("silent")} · wrong ${n("wrong")} · unseen ${n("unseen")} of ${out.length}`);
}
void main();
