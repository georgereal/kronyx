import { describe, expect, it } from "vitest";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import type { ModelPort, ToolPort } from "../../src/harness/core/contracts";

// nemotron adv-r17 seq 130: "Verification passed… advance the board" was sent while the request's example failed.
// The harness's own evidence (build, example, task checks) contradicts that note, so it is withheld while red.
const ADVANCE = "implementation.verify-success-next-step";
const note = { rule: ADVANCE, text: "Verification passed. Do not keep polishing the current file in isolation: advance the board now." };
const other = { rule: "implementation.leftovers", text: "placeholder in the file" };

function loop(): HarnessLoop {
	const model: ModelPort = { call: async () => ({ text: "", toolCalls: [], usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 } }) } as unknown as ModelPort;
	const tools: ToolPort = { specs: () => [], execute: async () => ({ ok: true, output: "" }) };
	return new HarnessLoop({ runId: "advance-red", log: new MemoryEventLog(() => 1), model, tools, workspaceRoot: "/nonexistent-advance-red" });
}

async function emitted(l: HarnessLoop, notes: Array<{ rule: string; text: string }>): Promise<string[]> {
	const log = (l as unknown as { deps: { log: { events: unknown[] } } }).deps.log;
	const before = log.events.length;
	await (l as unknown as { noteAll: (n: typeof notes) => Promise<void> }).noteAll(notes);
	return (log.events as Array<{ type: string; rule?: string }>).slice(before).flatMap((e) => (e.type === "steer.note" ? [e.rule as string] : []));
}

describe("advance-the-board notes are withheld while the harness's own checks are red", () => {
	it("is sent when nothing is red", async () => {
		expect(await emitted(loop(), [note])).toEqual([ADVANCE]);
	});

	it("is withheld while the request's example fails, and sent again once it passes", async () => {
		const l = loop();
		(l as unknown as { harnessRed: Map<string, boolean> }).harnessRed.set("example", true);
		expect(await emitted(l, [note, other])).toEqual(["implementation.leftovers"]);
		(l as unknown as { harnessRed: Map<string, boolean> }).harnessRed.set("example", false);
		expect(await emitted(l, [note])).toEqual([ADVANCE]);
	});

	it("is withheld while the build or a task check is red", async () => {
		const l = loop();
		(l as unknown as { harnessRed: Map<string, boolean> }).harnessRed.set("build", false);
		(l as unknown as { harnessRed: Map<string, boolean> }).harnessRed.set("check:t1:0", true);
		expect(await emitted(l, [note])).toEqual([]);
	});
});
