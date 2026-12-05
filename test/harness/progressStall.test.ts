import { describe, expect, it } from "vitest";
import type { ModelPort, ToolPort, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop, NO_PROGRESS_NOTE_TURNS, NO_PROGRESS_PAUSE_TURNS } from "../../src/harness/core/loop";

const specs: ToolSpec[] = [
	{ name: "read_file", description: "", inputSchema: { type: "object" } },
	{ name: "write_file", description: "", inputSchema: { type: "object" } },
];
const tools: ToolPort = { specs: () => specs, execute: async (name) => ({ ok: true, output: name === "write_file" ? "wrote" : "content" }) };

/** Reads a different file each turn (so no repeat fires), with an optional edit at a given turn, then a final answer. */
function scripted(turns: number, editAt?: number): ModelPort {
	let turn = 0;
	return {
		complete: async () => {
			turn++;
			if (turn > turns) return { text: "done", toolCalls: [] };
			if (turn === editAt) return { text: "", toolCalls: [{ callId: `w${turn}`, name: "write_file", input: { path: "a.txt", content: "x" } }] };
			return { text: "", toolCalls: [{ callId: `r${turn}`, name: "read_file", input: { path: `f${turn}.txt` } }] };
		},
	};
}

describe("write-mode runs that stop making progress", () => {
	it("tells the model at the note threshold and pauses the run at the pause threshold", async () => {
		const log = new MemoryEventLog(() => 1);
		const outcome = await new HarnessLoop({ runId: "r", log, model: scripted(100), tools, writable: true }).run("change the file");
		const events = await log.read();
		expect(outcome.status).toBe("paused");
		expect(outcome.reason).toMatch(/^no progress: \d+ turns without an edit or state-changing command$/);
		const note = events.find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "progress.idle");
		expect(note).toBeDefined();
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "progress.stalled")).toBe(true);
		expect(NO_PROGRESS_PAUSE_TURNS).toBeGreaterThan(NO_PROGRESS_NOTE_TURNS);
	});

	it("an early edit resets the idle count, so a run that keeps reading after it is not paused", async () => {
		const log = new MemoryEventLog(() => 1);
		const outcome = await new HarnessLoop({ runId: "r", log, model: scripted(NO_PROGRESS_PAUSE_TURNS - 5, 2), tools, writable: true }).run("change the file");
		expect(outcome.status).toBe("completed");
	});

	it("does not apply to read-only runs", async () => {
		const log = new MemoryEventLog(() => 1);
		const outcome = await new HarnessLoop({ runId: "r", log, model: scripted(NO_PROGRESS_PAUSE_TURNS + 5), tools, writable: false }).run("explain the file");
		expect(outcome.status).not.toBe("paused");
	});
});
