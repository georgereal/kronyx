import { describe, expect, it } from "vitest";
import { defaultBehavior, type HarnessBehavior } from "../../src/harness/core/behavior";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import type { ModelPort, ToolPort } from "../../src/harness/core/contracts";

const BUILD = "BUILD FAILURE\n[ERROR] /w/src/test/java/CSVReaderTest.java:[41,22] unreported exception java.lang.Exception; must be caught or declared to be thrown";

describe("a repeated call runs, and its result says that it is the same as before", () => {
	it("the result comes whole, with that line in front", async () => {
		let n = 0;
		const port: ModelPort = {
			async complete() {
				n++;
				return { text: "", toolCalls: n <= 5 ? [{ callId: `c${n}`, name: "run_command", input: { command: "mvn test" } }] : [] };
			},
		};
		const tools: ToolPort = { specs: () => [{ name: "run_command", description: "", inputSchema: {} }], execute: async () => ({ ok: false, output: BUILD }) };
		const behavior: HarnessBehavior = {
			...defaultBehavior(),
			loopControl: { ...defaultBehavior().loopControl, detect: () => "repeat" },
		};
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "r1", log, model: port, tools, behavior }).run("go");
		const finished = (await log.read()).filter((e) => e.type === "tool.finished") as Array<{ output: string }>;
		const later = finished.slice(1).map((e) => e.output).find((o) => /^It ran again, with the same result as before/.test(o));
		expect(later).toBeDefined();
		expect(later).toContain("CSVReaderTest.java:[41,22]");
		expect(later).not.toMatch(/^Blocked/);
	});
});
