import { describe, expect, it } from "vitest";
import type { ModelPort, ToolPort, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { parsePlan } from "../../src/harness/defaults/planning";

describe("caught failures are surfaced, not swallowed", () => {
	it("a planner step that cannot be parsed is reported as dropped, and the rest of the plan is kept", () => {
		const reply = JSON.stringify({
			tasks: [{ id: "t1", title: "Edit", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "read it" }, { id: "s2", text: 42 }] }],
		});
		const plan = parsePlan(reply);
		expect(plan?.tasks[0]?.steps.map((s) => s.id)).toEqual(["s1"]);
		expect(plan?.dropped?.some((d) => /task 1 step 2/.test(d))).toBe(true);
	});

	it("a failing list_plans call is recorded as harness.error and the run still completes", async () => {
		const specs: ToolSpec[] = [
			{ name: "list_plans", description: "", inputSchema: { type: "object" } },
			{ name: "read_file", description: "", inputSchema: { type: "object" } },
		];
		const tools: ToolPort = {
			specs: () => specs,
			execute: async (name) => {
				if (name === "list_plans") throw new Error("plans index is corrupt");
				return { ok: true, output: "content" };
			},
		};
		const plannerReply = JSON.stringify({ tasks: [{ id: "t1", title: "Read", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "read it" }] }] });
		let calls = 0;
		const model: ModelPort = {
			complete: async () => (++calls === 1 ? { text: plannerReply, toolCalls: [] } : { text: "done", toolCalls: [] }),
		};
		const log = new MemoryEventLog(() => 1);
		const outcome = await new HarnessLoop({ runId: "r", log, model, tools, writable: true }).run("x", undefined, undefined, { plan: true });
		const errors = (await log.read()).filter((e) => e.type === "harness.error");
		expect(outcome.status).not.toBe("failed");
		expect(errors).toContainEqual(expect.objectContaining({ site: "plans.list", message: "plans index is corrupt" }));
	});
});
