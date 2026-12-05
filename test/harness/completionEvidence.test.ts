import { describe, expect, it } from "vitest";
import type { ModelPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { createFileTools } from "../../src/tools/fileTools";
import { createHarnessToolPort } from "../../src/harness/tools/toolPort";
import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const filePort = (root: string) => {
	const tools = createFileTools({ root, onFileChanged: () => {} });
	return createHarnessToolPort({ tools, hidden: new Set(), check: async () => "allow" as const, confirm: async () => true });
};

/** The solar failure shape: one read, then only tool calls written as text (nothing ever runs). */
const textOnlyAfterRead = (): ModelPort => {
	let turn = 0;
	return {
		complete: async () => {
			turn++;
			if (turn === 1) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "a.txt" } }] };
			return { text: '{"name":"read_file","args":{"path":"a.txt"}}', toolCalls: [] };
		},
	};
};

describe("completion requires write evidence or a real answer (solar fix-then-run)", () => {
	it("a run that never writes and never answers pauses instead of completing", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "cev-"));
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model: textOnlyAfterRead(), tools: filePort(root), writable: true, nudgeWrites: true, limits: { maxTurns: 30 } });
		const outcome = await loop.run("implement the feature");
		expect(outcome.status).toBe("paused");
		expect(outcome.reason).toMatch(/no write evidence/);
		const events = await log.read();
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "finish.no-evidence")).toBe(true);
	});

	it("a real 'nothing needed to change' answer still completes after the challenge", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "cev-"));
		let turn = 0;
		const model: ModelPort = {
			complete: async () => {
				turn++;
				if (turn === 1) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "a.txt" } }] };
				if (turn === 2) return { text: "", toolCalls: [] };
				return { text: "a.txt already contains the requested value, so nothing needed to change.", toolCalls: [] };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: filePort(root), writable: true, nudgeWrites: true, limits: { maxTurns: 30 } });
		const outcome = await loop.run("check the value");
		expect(outcome.status).toBe("completed");
	});

	it("tracks evidence by what a call did: a read-only shell call is not work, a mutating one is", async () => {
		const run = async (command: string) => {
			const root = mkdtempSync(path.join(os.tmpdir(), "cev-"));
			let turn = 0;
			const model: ModelPort = {
				complete: async () => {
					turn++;
					if (turn === 1) return { text: "", toolCalls: [{ callId: "c1", name: "run_command", input: { command } }] };
					return { text: "", toolCalls: [] };
				},
			};
			const log = new MemoryEventLog(() => 1);
			const loop = new HarnessLoop({ runId: "r", log, model, tools: filePort(root), writable: true, nudgeWrites: true, limits: { maxTurns: 30 } });
			return loop.run("do the task");
		};
		expect((await run("cat /dev/null")).status).toBe("paused");
		expect((await run("echo done > out.txt")).status).toBe("completed");
	});
});

describe("intent-only text is not an answer", () => {
	it("a turn that only announces the next step pauses the run instead of completing", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "cev-"));
		let turn = 0;
		const model: ModelPort = {
			complete: async () => {
				turn++;
				if (turn === 1) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "a.txt" } }] };
				return { text: "I'll start by reproducing the compile errors and mapping the source tree.", toolCalls: [] };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: filePort(root), writable: true, nudgeWrites: true, limits: { maxTurns: 30 } });
		const outcome = await loop.run("implement the change");
		expect(outcome.status).toBe("paused");
		expect(outcome.reason).toMatch(/no write evidence/);
	});

	it("a real answer that happens to start with 'Let me' still completes when it reports a result", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "cev-"));
		let turn = 0;
		const model: ModelPort = {
			complete: async () => {
				turn++;
				if (turn === 1) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "a.txt" } }] };
				if (turn === 2) return { text: "", toolCalls: [] };
				return { text: "Let me summarise: a.txt already holds the value, so nothing needed to change.", toolCalls: [] };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: filePort(root), writable: true, nudgeWrites: true, limits: { maxTurns: 30 } });
		const outcome = await loop.run("check the value");
		expect(outcome.status).toBe("completed");
	});
});

describe("open write work with no evidence does not complete by blocking", () => {
	it("pauses at the refusal budget with the work still open, instead of blocking it and completing", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "cev-"));
		const plan = JSON.stringify({ tasks: [{ id: "t1", title: "Implement the change", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "write the change", signal: { tool: "write_file", path: "a.txt" } }] }] });
		let turn = 0;
		const model: ModelPort = {
			complete: async () => {
				turn++;
				if (turn === 1) return { text: plan, toolCalls: [] };
				return { text: "Here is what I found and what should change.", toolCalls: [] };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: filePort(root), writable: true, nudgeWrites: true, limits: { maxTurns: 30 } });
		// Plan mode is where the open investigation board is adopted, so this is the run shape that blocked solar's work.
		const outcome = await loop.run("implement the change", undefined, undefined, { plan: true });
		expect(outcome.status).toBe("paused");
		expect(outcome.reason).toMatch(/no write evidence/);
		const events = await log.read();
		expect(events.some((e) => e.type === "task.updated" && (e as { to?: string }).to === "blocked")).toBe(false);
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "finish.no-evidence")).toBe(true);
	});
});
