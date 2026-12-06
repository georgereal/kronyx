import { describe, expect, it } from "vitest";
import { checkpointRecoveryRules } from "../../src/harness/defaults/checkpointRecovery";
import type { CheckpointProvider } from "../../src/harness/core/policies/checkpoint";
import type { HookRule } from "../../src/harness/core/contracts";
import type { SteerContext } from "../../src/harness/defaults/steering";
import { emptyLedger } from "../../src/harness/core/taskLedger";

function fakeCheckpoint(): CheckpointProvider & { snapshots: string[]; restores: string[] } {
	const snapshots: string[] = [];
	const restores: string[] = [];
	return {
		snapshots,
		restores,
		async snapshot(label) {
			snapshots.push(label);
			return `cp${snapshots.length}`;
		},
		async restore(id) {
			restores.push(id);
			return true;
		},
	};
}

const afterCtx = (name: string, input: unknown, ok: boolean, output = ""): SteerContext["afterTool"] => ({
	call: { callId: `${name}-x`, name, input },
	ok,
	output,
	ledger: emptyLedger(),
});

const fail = (lines: number) => Array.from({ length: lines }, (_, i) => `[ERROR] src/A.java:[${i + 1},1] cannot find symbol`).join("\n");

describe("checkpointRecoveryRules", () => {
	const rules = (checkpoint: CheckpointProvider, opts?: { growingFailureThreshold?: number }) => {
		const registered = checkpointRecoveryRules(checkpoint, opts);
		return {
			snapshotOnGreen: registered.find((r) => r.rule.id === "checkpoint.snapshot-on-green")!.rule as HookRule<SteerContext["afterTool"]>,
			offerRollback: registered.find((r) => r.rule.id === "checkpoint.offer-rollback")!.rule as HookRule<SteerContext["afterTool"]>,
		};
	};

	it("snapshots on a passing verification command", async () => {
		const checkpoint = fakeCheckpoint();
		const { snapshotOnGreen } = rules(checkpoint);
		const decision = await snapshotOnGreen.decide(afterCtx("run_command", { command: "mvn test" }, true, ""));
		expect(decision).toEqual({ kind: "allow" });
		expect(checkpoint.snapshots).toHaveLength(1);
		expect(checkpoint.snapshots[0]).toContain("mvn test");
	});

	it("does not snapshot on a non-verification or masked command", async () => {
		const checkpoint = fakeCheckpoint();
		const { snapshotOnGreen } = rules(checkpoint);
		await snapshotOnGreen.decide(afterCtx("run_command", { command: "ls -la" }, true, ""));
		await snapshotOnGreen.decide(afterCtx("run_command", { command: "mvn test; echo done" }, true, ""));
		expect(checkpoint.snapshots).toHaveLength(0);
	});

	it("rolls back after a worsening failure and reports success", async () => {
		const checkpoint = fakeCheckpoint();
		const { snapshotOnGreen, offerRollback } = rules(checkpoint, { growingFailureThreshold: 1 });
		await snapshotOnGreen.decide(afterCtx("run_command", { command: "mvn test" }, true, ""));
		await offerRollback.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(2)));
		const second = await offerRollback.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(5)));
		expect(second.kind).toBe("note");
		expect(second.kind === "note" && second.text).toContain("restored to the last state that passed verification");
		expect(checkpoint.restores).toEqual(["cp1"]);
	});

	it("never rolls back without a prior green checkpoint", async () => {
		const checkpoint = fakeCheckpoint();
		const { offerRollback } = rules(checkpoint, { growingFailureThreshold: 1 });
		await offerRollback.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(2)));
		const second = await offerRollback.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(5)));
		expect(second).toEqual({ kind: "allow" });
		expect(checkpoint.restores).toHaveLength(0);
	});

	it("does not roll back on a non-worsening or stable failure trend", async () => {
		const checkpoint = fakeCheckpoint();
		const { snapshotOnGreen, offerRollback } = rules(checkpoint, { growingFailureThreshold: 2 });
		await snapshotOnGreen.decide(afterCtx("run_command", { command: "mvn test" }, true, ""));
		await offerRollback.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(3)));
		const second = await offerRollback.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(3)));
		expect(second).toEqual({ kind: "allow" });
		expect(checkpoint.restores).toHaveLength(0);
	});

	it("reports honestly when restore is unavailable", async () => {
		const checkpoint: CheckpointProvider = {
			async snapshot() {
				return "cp1";
			},
			async restore() {
				return false;
			},
		};
		const { snapshotOnGreen, offerRollback } = rules(checkpoint, { growingFailureThreshold: 1 });
		await snapshotOnGreen.decide(afterCtx("run_command", { command: "mvn test" }, true, ""));
		await offerRollback.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(2)));
		const second = await offerRollback.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(5)));
		expect(second.kind).toBe("note");
		expect(second.kind === "note" && second.text).toContain("unavailable here");
	});
});
