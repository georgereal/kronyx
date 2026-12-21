import { describe, expect, it } from "vitest";
import type { HookRule } from "../../src/harness/core/contracts";
import { emptyLedger, type Ledger } from "../../src/harness/core/taskLedger";
import { callServesPlan, divergenceCount, isDivergenceCandidate, softMatchStep, softSignalMatch } from "../../src/harness/core/divergence";
import { builtinRules, type SteerContext } from "../../src/harness/defaults/steering";

const RUN = "r1";
const call = (name: string, input: unknown = {}) => ({ callId: "c", name, input }) as never;

const ledgerWith = (tasks: Record<string, unknown>, verified: string[] = []): Ledger => {
	const ledger = emptyLedger();
	for (const [id, t] of Object.entries(tasks)) {
		ledger.tasks[id] = { runId: RUN, status: "in_progress", dependsOn: [], steps: [], evidence: [], acceptance: { kind: "none" }, title: id, ...(t as Record<string, unknown>) } as never;
		ledger.order.push(id);
	}
	ledger.verified = verified;
	return ledger;
};

const planTask = (steps: unknown[] = [{ id: "s1", text: "write pom", status: "pending", callIds: [], signal: { tool: "write_file", path: "pom.xml" } }]) => ({
	id: "t1", title: "t1", planId: "p1", origin: "plan", acceptance: { kind: "command", command: "npm test" },
	steps,
});

describe("callServesPlan", () => {
	it("hits on a signal-matching write and misses off-plan work", () => {
		const ledger = ledgerWith({ t1: planTask() });
		expect(callServesPlan(ledger, RUN, call("write_file", { path: "pom.xml" }))).toBe(true);
		expect(callServesPlan(ledger, RUN, call("edit_file", { path: "pom.xml" }))).toBe(true); // write-ish interchange
		expect(callServesPlan(ledger, RUN, call("run_command", { command: "sed -i s/a/b/ pom.xml" }))).toBe(false);
		expect(callServesPlan(ledger, RUN, call("write_file", { path: "other.ts" }))).toBe(false);
	});

	it("treats verification commands serving a command acceptance as on-plan", () => {
		const ledger = ledgerWith({ t1: planTask() });
		expect(callServesPlan(ledger, RUN, call("run_command", { command: "npm test" }))).toBe(true);
		expect(callServesPlan(ledger, RUN, call("run_command", { command: "ls -la" }))).toBe(false);
	});
});

describe("softSignalMatch / softMatchStep", () => {
	it("matches a mutating shell command naming the signal's artifact", () => {
		const ledger = ledgerWith({ t1: planTask() });
		const step = { text: "write pom", signal: { tool: "write_file", path: "pom.xml" } };
		expect(softSignalMatch(step, call("run_command", { command: "sed -i 's/a/b/' pom.xml" }))).toBe(true);
		expect(softSignalMatch(step, call("run_command", { command: "rm -rf dist" }))).toBe(false);
		const hit = softMatchStep(ledger, RUN, call("run_command", { command: "sed -i 's/a/b/' pom.xml" }));
		expect(hit?.taskId).toBe("t1");
		expect(hit?.step.id).toBe("s1");
	});
});

describe("divergenceCount", () => {
	const divergence = (planId?: string) => ({ id: "x", origin: "divergence", planId, status: "done", acceptance: { kind: "none" }, steps: [] });
	it("counts per plan epoch; plan-less episodes count toward every epoch", () => {
		const ledger = ledgerWith({
			t1: planTask(),
			x1: divergence("p1"), x2: divergence("p1"), x3: divergence(), x4: { ...divergence("p2") },
		});
		expect(divergenceCount(ledger, RUN)).toBe(4);
		expect(divergenceCount(ledger, RUN, "p1")).toBe(3); // x1, x2, plan-less x3
		expect(divergenceCount(ledger, RUN, "p2")).toBe(2); // x4, plan-less x3
	});
});

describe("isDivergenceCandidate", () => {
	it("accepts write/run tools, rejects reads and task tools", () => {
		expect(isDivergenceCandidate(call("write_file", { path: "a.ts" }))).toBe(true);
		expect(isDivergenceCandidate(call("run_command", { command: "sed -i s/a/b/ a.ts" }))).toBe(true);
		expect(isDivergenceCandidate(call("run_command", { command: "cat a.ts" }))).toBe(false);
		expect(isDivergenceCandidate(call("read_file", { path: "a.ts" }))).toBe(false);
		expect(isDivergenceCandidate(call("task_update", { id: "t1", status: "done" }))).toBe(false);
	});
});

describe("board.divergence-cap", () => {
	const capRule = () =>
		builtinRules({ writable: true, runId: RUN }).find((r) => r.rule.id === "board.divergence-cap")!.rule as HookRule<SteerContext["beforeTool"]>;
	const ctx = (ledger: Ledger, name: string, input: unknown): SteerContext["beforeTool"] =>
		({ call: call(name, input), ledger, outcomes: {} }) as never;
	const divergenceTasks = (n: number, planId = "p1") =>
		Object.fromEntries(Array.from({ length: n }, (_, i) => [`x${i + 1}`, { id: `x${i + 1}`, origin: "divergence", planId, status: "done", acceptance: { kind: "none" }, steps: [] }]));

	it("allows below the cap, and at the cap only notes off-plan work — never denies it", async () => {
		const rule = capRule();
		const below = ledgerWith({ t1: planTask(), ...divergenceTasks(3) });
		expect(await rule.decide(ctx(below, "write_file", { path: "other.ts" }))).toEqual({ kind: "allow" });
		const at = ledgerWith({ t1: planTask(), ...divergenceTasks(4) });
		const first = await rule.decide(ctx(at, "write_file", { path: "other.ts" }));
		expect(first.kind).toBe("note");
		expect(first.kind === "note" && first.text).toContain("task_replace");
		// One note per plan epoch; later off-plan calls simply run.
		expect((await rule.decide(ctx(at, "write_file", { path: "other.ts" }))).kind).toBe("allow");
	});

	it("still allows on-plan calls at the cap", async () => {
		const rule = capRule();
		const at = ledgerWith({ t1: planTask(), ...divergenceTasks(4) });
		expect(await rule.decide(ctx(at, "write_file", { path: "pom.xml" }))).toEqual({ kind: "allow" });
	});

	it("re-licenses after a replan (new plan epoch)", async () => {
		const rule = capRule();
		const replanned = ledgerWith({
			t1: planTask(),
			...divergenceTasks(4, "p1"),
			t2: { id: "t2", title: "t2", planId: "p2", origin: "plan", acceptance: { kind: "none" }, steps: [] },
		});
		// Re-licensed means never denied (a step-less new plan may add the one-time "replace the sketch" note).
		expect((await rule.decide(ctx(replanned, "write_file", { path: "other.ts" }))).kind).not.toBe("deny");
	});

	it("is absent without a runId", () => {
		const ids = builtinRules({ writable: true }).map((r) => r.rule.id);
		expect(ids).not.toContain("board.divergence-cap");
	});
});
