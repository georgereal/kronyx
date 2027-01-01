/** Request fixes from the nemotron adv-v10-plan-r9 audit: the plan turn spent the whole 32k output allowance on
 *  reasoning at effort low, a plan whose steps name a class but no file got no step signals, a false
 *  "investigation sketch" note about a real plan, and eight near-identical baseline-check lines in the plan note. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelRequest, ModelResponse, SessionEvent, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { chatRequestBody } from "../../src/harness/adapters/openai/chat/body";
import { responsesRequestBody } from "../../src/harness/adapters/openai/responses/body";

const MAIN = "src/main/java/x/Main.java";
const TASK = `Extend Main to read CSV input. Requirements:
1. main accepts input paths as CLI arguments and reads each .csv file.
2. --sort=size sorts rows by size descending.
3. mvn -q compile succeeds and mvn test passes.`;

function run(script: Array<ToolCall[] | "silent">, outputTokens = 10) {
	const root = mkdtempSync(path.join(tmpdir(), "r9fixes-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	writeFileSync(path.join(root, "pom.xml"), "<project></project>");
	writeFileSync(path.join(root, MAIN), "package x;\npublic class Main {\n  public static void main(String[] args) { }\n}\n");
	writeFileSync(path.join(root, "repos.csv"), "githuburl,reponame,filesize\nhttps://github.com/acme/alpha,alpha,512KB\n");
	const requests: ModelRequest[] = [];
	const model: ModelPort = {
		async complete(request): Promise<ModelResponse> {
			requests.push(request);
			const calls = script.shift();
			if (calls === "silent") return { text: "", toolCalls: [], usage: { inputTokens: 100, outputTokens: request.maxOutputTokens ?? 32000, cachedTokens: 0 } };
			return { text: calls ? "" : "Done.", toolCalls: calls ?? [], usage: { inputTokens: 100, outputTokens, cachedTokens: 0 } };
		},
	};
	const tools: ToolPort = {
		specs: () => ["write_file", "run_command", "read_file"].map((name) => ({ name, description: "", inputSchema: {} })),
		execute: async (name, input): Promise<ToolResult> => {
			const i = input as { path?: string; content?: string };
			if (name === "write_file") {
				writeFileSync(path.join(root, i.path!), i.content!);
				return { ok: true, output: `Wrote ${i.path}` };
			}
			return { ok: true, output: "[INFO] BUILD SUCCESS" };
		},
	};
	const verifier = new CommandVerifier(async () => ({ ok: true, output: "[INFO] BUILD SUCCESS" }));
	const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" });
	const log = new MemoryEventLog(() => 1);
	const base = defaultBehavior();
	const behavior = {
		...base,
		control,
		context: { ...base.context, outputReserveTokens: 32000 },
		thinking: { plan: "low" as const, afterEmpty: "minimal" as const, planOutputTokens: 6000 },
		planner: { plan: async () => ({ tasks: [], continueIds: [] }) },
	};
	const loop = new HarnessLoop({ runId: "r", log, model, tools, verifier, workspaceRoot: root, writable: true, behavior });
	return { loop, log, requests };
}

const created = async (log: MemoryEventLog) => (await log.read()).filter((e): e is Extract<SessionEvent, { type: "task.created" }> => e.type === "task.created").map((e) => e.task);

describe("the plan turn's output is capped, not only hinted", () => {
	it("plan turns carry the profile's cap; a silent turn at that cap is read as truncated", async () => {
		const plan: ToolCall = { callId: "p1", name: "task_replace", input: { tasks: [{ id: "t1", title: "Main", covers: ["r1", "r2", "r3"], acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Rewrite `Main.java`" }] }] } };
		const { loop, log, requests } = run(["silent", [plan]]);
		await loop.run(TASK, undefined, undefined, { plan: true });
		expect(requests[0]!.maxOutputTokens).toBe(6000);
		expect(requests[1]!.maxOutputTokens).toBe(6000);
		const notes = (await log.read()).filter((e): e is Extract<SessionEvent, { type: "steer.note" }> => e.type === "steer.note" && e.rule === "provider.output-truncated");
		expect(notes[0]!.text).toContain("whole 6000-token output allowance");
		// After the plan lands, the turn's cap is the reserve again.
		expect(requests[2]?.maxOutputTokens).toBeUndefined();
		const logged = (await log.read()).find((e) => e.type === "model.request") as { controls?: { maxOutputTokens?: number } };
		expect(logged.controls?.maxOutputTokens).toBe(6000);
	});

	it("the ports send the lower of the turn's cap and the configured one", () => {
		const config = { providerId: "openrouter", modelId: "m", baseUrl: "https://openrouter.ai/api/v1", apiKey: "k", maxOutputTokens: 32000 } as never;
		const req = (cap?: number): ModelRequest => ({ system: "s", messages: [], tools: [], ...(cap ? { maxOutputTokens: cap } : {}) }) as unknown as ModelRequest;
		expect(chatRequestBody(config, req(6000)).max_tokens).toBe(6000);
		expect(chatRequestBody(config, req()).max_tokens).toBe(32000);
		expect(chatRequestBody(config, req(64000)).max_tokens).toBe(32000);
		expect(responsesRequestBody(config, req(6000)).max_output_tokens).toBe(6000);
	});
});

describe("a step naming a class resolves to its file", () => {
	it("title-only tasks naming a workspace class get a write signal on that file", async () => {
		const plan: ToolCall = { callId: "p1", name: "task_replace", input: { tasks: [
			{ id: "1", title: "Extend Main to accept CLI arguments", covers: ["r1"], acceptance: { kind: "none" }, steps: [] },
			{ id: "2", title: "Implement --sort=size", covers: ["r2"], acceptance: { kind: "none" }, steps: [] },
		] } };
		const { loop, log } = run([[plan]]);
		await loop.run(TASK, undefined, undefined, { plan: true });
		const tasks = await created(log);
		expect(tasks.find((t) => t.id === "1")!.steps[0]!.signal).toMatchObject({ path: MAIN });
		// A step naming no class gets no invented file.
		expect(tasks.find((t) => t.id === "2")!.steps[0]!.signal?.path).toBeUndefined();
	});
});

describe("the plan note is short and true", () => {
	it("tasks with only the baseline check are held to the project's tests, in one line; no sketch note about a real plan", async () => {
		const plan: ToolCall = { callId: "p1", name: "task_replace", input: { tasks: [
			{ id: "1", title: "CLI args", covers: ["r1"], acceptance: { kind: "command", command: "mvn -q compile && mvn -q test" }, steps: [{ id: "s1", text: "Parse CLI args" }] },
			{ id: "2", title: "Sorting", covers: ["r2"], acceptance: { kind: "command", command: "mvn -q compile && mvn -q test" }, steps: [{ id: "s1", text: "Sort rows" }] },
		] } };
		const write: ToolCall = { callId: "w1", name: "write_file", input: { path: "src/main/java/x/Other.java", content: "package x;\nclass Other {}\n" } };
		const { loop, log } = run([[plan], [write]]);
		await loop.run(TASK, undefined, undefined, { plan: true });
		const events = await log.read();
		const notes = events.filter((e): e is Extract<SessionEvent, { type: "steer.note" }> => e.type === "steer.note");
		expect(notes.some((n) => n.text.includes("investigation sketch"))).toBe(false);
		const planNote = notes.find((n) => n.rule === "plan.checks");
		expect(planNote!.text.match(/so the project's tests do/g)!.length).toBe(1);
		expect(planNote!.text).not.toContain("already passed before any change");
	});
});

describe("symbol grounding reads code, not prose", () => {
	it("names only in comments and strings are not candidates", async () => {
		const { undeclaredSymbols } = await import("../../src/harness/defaults/symbolGrounding");
		const text = 'class A {\n  // Skip rows only for CSV; for XLSX we rely on ExcelReader\n  void f() { System.err.println("Error reading XLSX file"); Widget.make(); }\n}\n';
		const out = undeclaredSymbols(text, text);
		expect(out).not.toContain("CSV");
		expect(out).not.toContain("XLSX");
		expect(out).toContain("Widget");
	});
});

describe("the profile's default effort covers turns no phase names", () => {
	it("turns after the plan and first write carry thinking.default", async () => {
		const plan: ToolCall = { callId: "p1", name: "task_replace", input: { tasks: [{ id: "t1", title: "Main", covers: ["r1", "r2", "r3"], acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Rewrite `Main.java`" }] }] } };
		const write: ToolCall = { callId: "w1", name: "write_file", input: { path: MAIN, content: "package x;\npublic class Main { public static void main(String[] a) { } }\n" } };
		const { loop, requests } = run([[plan], [write], [{ callId: "c1", name: "run_command", input: { command: "mvn -q compile" } }]]);
		(loop as unknown as { behavior: { thinking: object } }).behavior.thinking = { plan: "none", firstWrite: "none", afterEmpty: "none", default: "none" };
		await loop.run(TASK, undefined, undefined, { plan: true });
		expect(requests.slice(0, 4).map((r) => r.reasoningEffort)).toEqual(["none", "none", "none", "none"]);
	});
});

describe("the third read names the harness's own failed build", () => {
	it("after a failed post-edit build, the repeated-read answer quotes its error, not 'no build has run'", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "r11-"));
		mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
		writeFileSync(path.join(root, "pom.xml"), "<project></project>");
		writeFileSync(path.join(root, MAIN), "package x;\npublic class Main {}\n");
		const bad = "package x;\npublic class Main {\n  void f(String e) {\n    if (e.isEmpty()) {\n    } else \".x\".equals(e) {\n    }\n  }\n}\n";
		const script: ToolCall[][] = [
			[{ callId: "w1", name: "write_file", input: { path: MAIN, content: bad } }],
			...[1, 2, 3].map((i) => [{ callId: `r${i}`, name: "read_file", input: { path: MAIN, start_line: 1, end_line: 8 } }]),
		];
		const model: ModelPort = { async complete(): Promise<ModelResponse> { const calls = script.shift(); return { text: calls ? "" : "Done.", toolCalls: calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools: ToolPort = {
			specs: () => ["write_file", "read_file"].map((name) => ({ name, description: "", inputSchema: {} })),
			execute: async (name, input): Promise<ToolResult> => {
				const i = input as { path: string; content?: string };
				if (name === "write_file") { writeFileSync(path.join(root, i.path), i.content!); return { ok: true, output: `Wrote ${i.path}` }; }
				return { ok: true, output: `${i.path} (lines 1-8 of 8)\n${bad.split("\n").map((l, n) => `${n + 1}| ${l}`).join("\n")}` };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools, workspaceRoot: root, writable: true,
			postEditCheck: async () => ({ ok: false, command: "mvn -q test-compile", output: `[ERROR] ${root}/src/main/java/x/Main.java:[5,16] ';' expected` }),
			behavior: { ...defaultBehavior(), planner: { plan: async () => ({ tasks: [], continueIds: [] }) } } });
		await loop.run("Fix Main.");
		const outs = (await log.read()).filter((e): e is Extract<SessionEvent, { type: "tool.finished" }> => e.type === "tool.finished" && e.name === "read_file").map((e) => e.output);
		const third = outs.find((o) => o.includes("times and it has not changed"));
		expect(third).toBeDefined();
		expect(third).not.toContain("No build or test has run yet");
		expect(third).toContain("';' expected");
		expect(third).toContain(">5|");
	});
});
