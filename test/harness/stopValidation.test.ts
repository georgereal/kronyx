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
