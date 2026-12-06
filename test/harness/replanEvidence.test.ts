import { describe, expect, it } from "vitest";
import type { ToolCall } from "../../src/harness/core/contracts";
import type { Ledger } from "../../src/harness/core/taskLedger";
import { replanEvidenceRules } from "../../src/harness/defaults/replanEvidence";
import { tightSteeringPolicy } from "../../src/harness/behaviors/tightSteering";
import { solarSteeringPolicy } from "../../src/harness/behaviors/solarSteering";
import { builtinRules, type RegisteredRule } from "../../src/harness/defaults/steering";

const call = (name: string, input: unknown): ToolCall => ({ callId: `${name}-1`, name, input });
const ledger = (): Ledger => ({
	order: ["t1"],
	tasks: {
		t1: {
			id: "t1",
			title: "Do the work",
			acceptance: { kind: "none" },
			dependsOn: [],
			status: "in_progress",
			steps: [
				{ id: "s1", text: "edit the reader", status: "pending", callIds: [] },
				{ id: "s2", text: "verify", status: "pending", callIds: [] },
			],
			evidence: [],
		},
	},
	verified: [],
});

const before = (rules: RegisteredRule[], c: ToolCall, l: Ledger) =>
	Promise.all(rules.filter((r) => r.point === "beforeTool").map((r) => (r.rule as { decide: (c: unknown) => unknown }).decide({ call: c, ledger: l }) as Promise<{ kind: string; reason?: string }>));
const after = (rules: RegisteredRule[], c: ToolCall, ok: boolean, output?: string, l?: Ledger) =>
	Promise.all(rules.filter((r) => r.point === "afterTool").map((r) => (r.rule as { decide: (c: unknown) => unknown }).decide({ call: c, ok, output, ledger: l ?? ledger() }) as Promise<{ kind: string }>));
const denied = async (rules: RegisteredRule[], c: ToolCall, l: Ledger) => (await before(rules, c, l)).find((d) => d.kind === "deny");

describe("replan.needs-evidence", () => {
	it("always allows the run's first task_replace", async () => {
		const rules = replanEvidenceRules();
		expect(await denied(rules, call("task_replace", { tasks: [] }), ledger())).toBeUndefined();
	});

	it("denies a second task_replace with no intervening work", async () => {
		const rules = replanEvidenceRules();
		await after(rules, call("task_replace", {}), true, "Plan replaced (p2)");
		const deny = await denied(rules, call("task_replace", { tasks: [] }), ledger());
		expect(deny?.reason).toContain("No work has happened since your last plan replacement");
		expect(deny?.reason).toContain('t1/s1 "edit the reader"');
	});

	it("allows after an intervening successful write", async () => {
		const rules = replanEvidenceRules();
		await after(rules, call("task_replace", {}), true, "ok");
		await after(rules, call("edit_file", { path: "src/a.java" }), true, "Edited src/a.java");
		expect(await denied(rules, call("task_replace", { tasks: [] }), ledger())).toBeUndefined();
	});

	it("allows after a FAILED verification run — a failing build is new evidence — and quotes its first error", async () => {
		const rules = replanEvidenceRules();
		await after(rules, call("task_replace", {}), true, "ok");
		await after(rules, call("run_command", { command: "mvn test" }), false, "exit 1\nMain.java:[9,3] error: cannot find symbol");
		const deny = await denied(rules, call("task_replace", { tasks: [] }), ledger());
		expect(deny).toBeUndefined();
		// A further replace with no work after this verification is denied with the error.
		await after(rules, call("task_replace", {}), true, "ok");
		const deny2 = await denied(rules, call("task_replace", { tasks: [] }), ledger());
		expect(deny2?.reason).toContain("The last build failed with:");
		expect(deny2?.reason).toContain("cannot find symbol");
	});

	it("a refused verification does not count as work", async () => {
		const rules = replanEvidenceRules();
		await after(rules, call("task_replace", {}), true, "ok");
		await after(rules, call("run_command", { command: "mvn test" }), false, "Refused by evidence.negative: not yet");
		expect(await denied(rules, call("task_replace", { tasks: [] }), ledger())).toBeTruthy();
	});

	it("profile scoping: solar + tight policies include it, default does not", () => {
		const ids = (rules: RegisteredRule[]) => rules.map((r) => r.rule.id);
		expect(ids(solarSteeringPolicy({ writable: true, runId: "r" }))).toContain("replan.needs-evidence");
		expect(ids(tightSteeringPolicy({ writable: true, runId: "r" }))).toContain("replan.needs-evidence");
		expect(ids(builtinRules())).not.toContain("replan.needs-evidence");
	});
});
