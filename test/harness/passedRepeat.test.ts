/** What Next says about a passing test that was run again (nemotron tiers-r2-java-slug T12-T16; walk, node-queue). */
import { describe, expect, it } from "vitest";
import { project } from "../../src/harness/core/projections";
import { repeatedCommand, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";

describe("a command run again", () => {
	it("tells a pass from a failure", () => {
		const at = (ok: boolean) => {
			const events = [1, 2].flatMap((n) => [
				{ type: "model.response", text: "", toolCalls: [{ callId: `c${n}`, name: "run_command", input: { command: "npm test" } }], seq: n * 2 - 1, at: 0 },
				{ type: "tool.finished", callId: `c${n}`, name: "run_command", ok, output: ok ? "exit 0" : "exit 1", seq: n * 2, at: 0 },
			]);
			const state = project(events as never);
			return repeatedCommand(state, toolInputsByCallId(state));
		};
		expect(at(true)).toMatchObject({ times: 2, ok: true });
		expect(at(false)).toMatchObject({ times: 2, ok: false });
	});
});
