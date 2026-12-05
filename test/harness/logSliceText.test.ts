import { describe, expect, it } from "vitest";
import type { ModelPort, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";

const FILE = "src/main/java/com/threadestimator/Config.java (lines 1-3 of 3).\n 1| package com.threadestimator;\n 2| \n 3| public final class Config {}";

describe("log_slice returns the readable tool output, not the event record around it", () => {
	it("a recovered file read comes back as the file text the model originally saw", async () => {
		const tools: ToolPort = {
			specs: () => [{ name: "read_file", description: "", inputSchema: { type: "object" } }],
			execute: async () => ({ ok: true, output: FILE }),
		};
		let turn = 0;
		const model: ModelPort = {
			complete: async () => {
				turn++;
				if (turn === 1) return { text: "", toolCalls: [{ callId: "r1", name: "read_file", input: { path: "Config.java" } }] };
				if (turn === 2) return { text: "", toolCalls: [{ callId: "s1", name: "log_slice", input: { from: 1, to: 1000 } }] };
				return { text: "done", toolCalls: [] };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools });
		await loop.run("read the config");
		const slice = (await log.read()).find((e) => e.type === "tool.finished" && e.callId === "s1");
		const out = slice?.type === "tool.finished" ? slice.output : "";
		expect(out).toContain(FILE);
		expect(out).not.toContain('\\"output\\"');
	});
});
