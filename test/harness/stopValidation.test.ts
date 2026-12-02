import { describe, expect, it } from "vitest";
import type { ModelPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { createFileTools } from "../../src/tools/fileTools";
import { createHarnessToolPort } from "../../src/harness/tools/toolPort";
import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Model that asks once for `sleep N` then would finish — the abort lands mid-command. */
function sleepModel(seconds: number): ModelPort {
	let asked = false;
	return {
		complete: async () => {
			if (!asked) {
				asked = true;
				return { text: "", toolCalls: [{ callId: "c1", name: "run_command", input: { command: `sleep ${seconds}; echo done`, timeout_seconds: seconds + 5 } }] };
			}
			return { text: "finished", toolCalls: [] };
		},
	};
}

describe("stop latency validation — the real user-stop shape", () => {
	it("measures how long stop takes when a slow run_command is in flight", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "stop-val-"));
		const tools = createFileTools({ root, onFileChanged: () => {} });
		const toolPort = createHarnessToolPort({ tools, hidden: new Set(), check: async () => "allow", confirm: async () => true });
		const controller = new AbortController();
		const loop = new HarnessLoop({
			runId: "r", log: new MemoryEventLog(() => 1),
			model: sleepModel(5), tools: toolPort, signal: controller.signal,
		});
		const started = Date.now();
		const running = loop.run("x");
		// let the command start executing, then hit stop — the user shape
		await new Promise((r) => setTimeout(r, 300));
		controller.abort();
		const outcome = await running;
		const elapsed = Date.now() - started;
		console.log(`[stop-validation] abort at ~300ms, run ended at ${elapsed}ms — outcome ${outcome.status}/${outcome.reason}`);
		// VALIDATION OUTPUT, not a pass/fail contract yet: if stop propagated into
		// tool execution this is <1s; if the command runs to completion it's ~5s.
		expect(outcome.status).toBe("paused");
		// Stop propagates into the command's process tree: the run ends within a
		// second of the abort, not when the 5s sleep would have finished.
		expect(elapsed).toBeLessThan(1500);
	});
});

describe("finish.write-evidence — hollow convergence is challenged", () => {
	const readThenWriteModel = (): { port: ModelPort; calls: string[] } => {
		const calls: string[] = [];
		let phase = 0;
		return {
			calls,
			port: {
				complete: async () => {
					if (phase === 0) {
						phase = 1;
						calls.push("read");
						return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "a.txt" } }] };
					}
					if (phase === 1) {
						// Stop attempt with zero write evidence — the refusal re-enters
						// the model loop, and only then does the model implement.
						phase = 2;
						calls.push("stop-attempt");
						return { text: "nothing left to do", toolCalls: [] };
					}
					if (phase === 2) {
						phase = 3;
						calls.push("write");
						return { text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: "a.txt", content: "x" } }] };
					}
					return { text: "done", toolCalls: [] };
				},
			},
		};
	};

	const filePort = (root: string) => {
		const tools = createFileTools({ root, onFileChanged: () => {} });
		return createHarnessToolPort({ tools, hidden: new Set(), check: async () => "allow" as const, confirm: async () => true });
	};

	it("refuses a write-free finish in a write-mode run, then accepts real work", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "wev-"));
		const { port } = readThenWriteModel();
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: port, tools: filePort(root), writable: true, nudgeWrites: true, limits: { maxTurns: 20 } });
		const outcome = await loop.run("implement the feature");
		const events = await log.read();
		const challenge = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "finish.write-evidence");
		expect(challenge.length).toBe(1);
		expect(outcome.status).toBe("completed");
	});

	it("does not fire when write evidence exists", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "wev-"));
		let wrote = false;
		const model: ModelPort = {
			complete: async () => {
				if (!wrote) {
					wrote = true;
					return { text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: "a.txt", content: "x" } }] };
				}
				return { text: "done", toolCalls: [] };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: filePort(root), writable: true, nudgeWrites: true, limits: { maxTurns: 20 } });
		await loop.run("implement");
		const events = await log.read();
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "finish.write-evidence").length).toBe(0);
	});

	it("never fires in read-only mode or without the host intent signal", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "wev-"));
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: { complete: async () => ({ text: "done", toolCalls: [] }) }, tools: filePort(root), writable: false, limits: { maxTurns: 20 } });
		await loop.run("survey the code");
		const events = await log.read();
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "finish.write-evidence").length).toBe(0);
	});
});

describe("tool.text — args-only tool-call leaks are steered", () => {
	it("steers when the model writes bare JSON args instead of a real call", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "ttxt-"));
		const tools = createFileTools({ root, onFileChanged: () => {} });
		const toolPort = createHarnessToolPort({ tools, hidden: new Set(), check: async () => "allow" as const, confirm: async () => true });
		let phase = 0;
		// nano's exact failure shape: prose intent + bare argument object, no tool name
		const model: ModelPort = {
			complete: async () => {
				if (phase++ === 0) {
					return { text: 'Proceeding to apply these edits.{"path":"src/main/java/ExcelReader.java","start_line":1,"end_line":60}', toolCalls: [] };
				}
				return { text: "understood, finishing", toolCalls: [] };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: toolPort, writable: true, limits: { maxTurns: 10 } });
		await loop.run("implement the feature");
		const events = await log.read();
		const notes = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "tool.text");
		expect(notes.length).toBeGreaterThan(0);
		expect((notes[0] as { text?: string }).text).toContain("read_file");
	});

	it("does not fire on ordinary prose or real tool turns", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "ttxt-"));
		const tools = createFileTools({ root, onFileChanged: () => {} });
		const toolPort = createHarnessToolPort({ tools, hidden: new Set(), check: async () => "allow" as const, confirm: async () => true });
		const model: ModelPort = { complete: async () => ({ text: "The config uses JSON like {\"debug\": true} — nothing unusual.", toolCalls: [] }) };
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: toolPort, writable: true, limits: { maxTurns: 10 } });
		await loop.run("explain the config");
		const events = await log.read();
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "tool.text").length).toBe(0);
	});
});

	it("steers mixed responses: real calls execute but leaked text calls are flagged", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "ttxt-"));
		const tools = createFileTools({ root, onFileChanged: () => {} });
		const toolPort = createHarnessToolPort({ tools, hidden: new Set(), check: async () => "allow" as const, confirm: async () => true });
		let phase = 0;
		const model: ModelPort = {
			complete: async () => {
				if (phase++ === 0) {
					// solar's shape: a real call plus further intended calls leaked as text
					return { text: 'orienting first <|tool_call:start|>name="search_files" <|tool_arg:start|>name="pattern" string="x"', toolCalls: [{ callId: "c1", name: "list_files", input: { path: "." } }] };
				}
				return { text: "done", toolCalls: [] };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: toolPort, writable: true, limits: { maxTurns: 10 } });
		await loop.run("implement the feature");
		const events = await log.read();
		const notes = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "tool.text");
		expect(notes.length).toBe(1);
		expect((notes[0] as { text?: string }).text).toContain("never ran");
		// and the real call still executed
		expect(events.some((e) => e.type === "tool.finished" && (e as { name?: string }).name === "list_files")).toBe(true);
	});

	it("steers the gemini-native tool_code/default_api leak shape", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "ttxt-"));
		const tools = createFileTools({ root, onFileChanged: () => {} });
		const toolPort = createHarnessToolPort({ tools, hidden: new Set(), check: async () => "allow" as const, confirm: async () => true });
		let phase = 0;
		const model: ModelPort = {
			complete: async () => {
				if (phase++ === 0) {
					// exact production specimen, seq852 of the gemini verification run
					return { text: "tool_code\nprint(default_api.task_step_update(status='done', taskId='inv22', stepId='s1'))\n", toolCalls: [] };
				}
				return { text: "done", toolCalls: [] };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: toolPort, writable: true, limits: { maxTurns: 10 } });
		await loop.run("verify the work");
		const events = await log.read();
		const notes = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "tool.text");
		expect(notes.length).toBeGreaterThan(0);
		expect((notes[0] as { text?: string }).text).toContain("task_step_update");
	});
