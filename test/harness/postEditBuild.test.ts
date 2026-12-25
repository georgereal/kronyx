import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelRequest, ModelResponse, ToolCall, ToolPort, ToolResult, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";

const writeSpec: ToolSpec = { name: "write_file", description: "", inputSchema: {} };

/** Scripted model: one response per call; running out of script fails the test. */
function scriptedModel(script: Array<{ text: string; calls: ToolCall[] }>) {
	const requests: ModelRequest[] = [];
	const model: ModelPort = {
		async complete(request) {
			requests.push(request);
			const next = script.shift();
			if (!next) throw new Error("model called more times than scripted");
			return { text: next.text, toolCalls: next.calls, usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } } as ModelResponse;
		},
	};
	return { model, requests };
}

describe("post-edit build check", () => {
	it("still runs the combined build when the tool batch throws after an edit landed", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "postedit-"));
		const javaPath = "src/T.java";
		// Balanced brackets, so the syntax check passes and the build is the check that fails.
		const broken = "class T {\n  void f() { int x = ; }\n}\n";

		const tools: ToolPort = {
			specs: () => [writeSpec],
			execute: async (name, input): Promise<ToolResult> => {
				const { path: rel, content } = input as { path: string; content: string };
				mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
				writeFileSync(path.join(root, rel), content);
				return { ok: true, output: `wrote ${name} ${rel}` };
			},
		};

		const { model, requests } = scriptedModel([
			{ text: "", calls: [{ callId: "w1", name: "write_file", input: { path: javaPath, content: broken } }] },
			{ text: "done", calls: [] },
		]);
		const buildCalls: number[] = [];
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "run-build",
			log,
			model,
			tools,
			workspaceRoot: root,
			postEditCheck: async () => {
				buildCalls.push(1);
				return { ok: false, output: "[ERROR] /T.java:[2,25] illegal start of expression" };
			},
		});

		// The batch errors after the write has already reached disk.
		const internal = loop as unknown as { toolBatch: () => Promise<void> };
		const original = internal.toolBatch.bind(loop);
		internal.toolBatch = async () => {
			await original();
			throw new Error("batch errored after the edit");
		};

		await loop.run("add a parser");

		expect(readFileSync(path.join(root, javaPath), "utf8")).toBe(broken);
		// The build ran once for the batch, even though the batch threw.
		expect(buildCalls).toHaveLength(1);
		const notes = (await log.read()).filter((e) => e.type === "steer.note" && e.rule === "implementation.build");
		expect(notes).toHaveLength(1);
		expect(JSON.stringify(notes[0])).toMatch(/illegal start of expression/);
		// No silent skip: the note is durable before any later model request could read it.
		expect(requests.length).toBeLessThanOrEqual(2);
	});
});

const runSpec: ToolSpec = { name: "run_command", description: "", inputSchema: {} };

describe("post-edit build check: logged outcomes", () => {
	const setup = (script: Array<{ text: string; calls: ToolCall[] }>, check: () => Promise<{ ok: boolean; output: string; command?: string; purged?: number }>) => {
		const root = mkdtempSync(path.join(tmpdir(), "postedit-"));
		const tools: ToolPort = {
			specs: () => [writeSpec],
			execute: async (_name, input): Promise<ToolResult> => {
				const { path: rel, content } = input as { path: string; content: string };
				mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
				writeFileSync(path.join(root, rel), content);
				return { ok: true, output: `wrote ${rel}` };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: scriptedModel(script).model, tools, workspaceRoot: root, postEditCheck: check });
		return { loop, log };
	};

	it("records a passing build, with the command and purged stubs, and sends the model nothing", async () => {
		const { loop, log } = setup(
			[{ text: "", calls: [{ callId: "w1", name: "write_file", input: { path: "src/A.java", content: "class A {}\n" } }] }, { text: "done", calls: [] }],
			async () => ({ ok: true, output: "", command: "mvn -q -DskipTests compile", purged: 1 }),
		);
		await loop.run("x");
		const events = await log.read();
		const checks = events.filter((e) => e.type === "harness.check");
		expect(checks).toHaveLength(1);
		expect(checks[0]).toMatchObject({ check: "build", files: ["src/A.java"], ok: true, command: "mvn -q -DskipTests compile", purged: 1 });
		expect(events.some((e) => e.type === "steer.note" && e.rule === "implementation.build")).toBe(false);
	});

	it("keeps checking and reporting builds after the structure-note cap (solar adv-v1: 25 writes unchecked after T13)", async () => {
		let ran = 0;
		const { loop, log } = setup(
			[{ text: "", calls: [{ callId: "w1", name: "write_file", input: { path: "src/A.java", content: "class A { int x = ; }\n" } }] }, { text: "done", calls: [] }],
			async () => {
				ran++;
				return { ok: false, output: "[ERROR] /A.java:[1,19] illegal start of expression", command: "mvn -q test-compile" };
			},
		);
		(loop as unknown as { structureNotes: number }).structureNotes = 8;
		await loop.run("x");
		expect(ran).toBe(1);
		const events = await log.read();
		expect(events.filter((e) => e.type === "harness.check")[0]).toMatchObject({ check: "build", ok: false });
		expect(events.some((e) => e.type === "steer.note" && e.rule === "implementation.build")).toBe(true);
	});

	it("builds a batch with a syntax error and leaves the error to the build's report", async () => {
		let ran = 0;
		const { loop, log } = setup(
			[{ text: "", calls: [{ callId: "w1", name: "write_file", input: { path: "src/A.java", content: "class A {\n" } }] }, { text: "done", calls: [] }],
			async () => {
				ran++;
				return { ok: false, output: "[ERROR] /src/A.java:[1,10] reached end of file while parsing", command: "mvn -q test-compile" };
			},
		);
		await loop.run("x");
		expect(ran).toBe(1);
		const events = await log.read();
		expect(events.filter((e) => e.type === "harness.check")[0]).toMatchObject({ check: "build", ok: false });
		expect(events.some((e) => e.type === "steer.note" && e.rule === "implementation.syntax")).toBe(false);
		expect(events.some((e) => e.type === "steer.note" && e.rule === "implementation.build")).toBe(true);
	});
});

describe("held results on repeated calls", () => {
	it("keep the cause line and never nest the 'Not re-run' prefix", async () => {
		const cmd = { command: "java -cp target/classes App" };
		const failure = "Error: Unable to initialize main class App\nCaused by: java.lang.NoClassDefFoundError: org/apache/poi/ss/usermodel/Workbook";
		const script = Array.from({ length: 7 }, (_, i) => ({ text: "", calls: [{ callId: `r${i}`, name: "run_command", input: cmd }] }));
		script.push({ text: "done", calls: [] });
		const tools: ToolPort = { specs: () => [runSpec], execute: async () => ({ ok: false, output: failure }) };
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: scriptedModel(script).model, tools });
		await loop.run("run it");
		const outputs = (await log.read()).filter((e) => e.type === "tool.finished").map((e) => String((e as { output?: unknown }).output));
		const held = outputs.filter((o) => o.includes("Not re-run"));
		expect(held.length).toBeGreaterThan(0);
		for (const o of held) {
			expect(o.split("Not re-run").length - 1).toBe(1);
			expect(o).toContain("Caused by: java.lang.NoClassDefFoundError: org/apache/poi/ss/usermodel/Workbook");
		}
	});
});
