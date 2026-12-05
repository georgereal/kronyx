import { describe, expect, it } from "vitest";
import type { SessionEvent, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { callFingerprint } from "../../src/harness/core/canonical";
import { DEFAULT_LOOP_DETECTOR } from "../../src/harness/core/contracts";
import { detect } from "../../src/harness/defaults/loopControl";
import type { ModelPort, ToolPort } from "../../src/harness/core/contracts";

const readSpec: ToolSpec = { name: "read_file", description: "", inputSchema: { type: "object" } };
const tools: ToolPort = { specs: () => [readSpec], execute: async () => ({ ok: true, output: "file body " + "x".repeat(500) }) };

/** One read per model turn, the same path twice, with other turns between — as in solar's run. */
const scriptedReads = (paths: string[]): ModelPort => {
	let turn = 0;
	return {
		complete: async () => {
			turn++;
			if (turn <= paths.length) return { text: "", toolCalls: [{ callId: `r${turn}`, name: "read_file", input: { path: paths[turn - 1] } }] };
			return { text: "done", toolCalls: [] };
		},
	};
};

describe("re-reads of collapsed results are recovery, not repeats", () => {
	it("a re-read after the earlier result collapsed to a pointer is not flagged", async () => {
		const log = new MemoryEventLog(() => 1);
		const paths = ["a.java", "b.java", "c.java", "d.java", "e.java", "f.java", "a.java"];
		const loop = new HarnessLoop({ runId: "r", log, model: scriptedReads(paths), tools, behavior: defaultBehavior() });
		await loop.run("read the files");
		const events = (await log.read()) as SessionEvent[];
		const verdicts = events.filter((e) => e.type === "loop.verdict" && e.level !== "none");
		expect(verdicts).toHaveLength(0);
	});

	it("a same-turn repeat of a read the model still holds is still flagged", () => {
		const fp = callFingerprint("read_file", { path: "a.java" });
		const history = [
			{ callId: "x1", fingerprint: fp, resultHash: "h" },
			{ callId: "x2", fingerprint: fp, resultHash: "h" },
		];
		expect(detect(history, fp, DEFAULT_LOOP_DETECTOR)).toBe("repeat");
	});
});
