import { describe, expect, it } from "vitest";
import { acceptanceProblem, applyLedgerEvent, blockedTasks, checkRemove, checkTransition, emptyLedger, LedgerError, openTasks, parseTaskStepAddInput, type Ledger } from "../../src/harness/core/taskLedger";
import type { EventBody, Task } from "../../src/harness/core/contracts";

const task = (id: string, dependsOn: string[] = []): Task => ({ id, title: id, acceptance: { kind: "command", command: "npm test" }, dependsOn, status: "pending", steps: [], evidence: [] });
const apply = (ledger: Ledger, body: EventBody & { runId?: string }) => applyLedgerEvent(ledger, body);
const withTasks = (...tasks: Task[]): Ledger => tasks.reduce((l, t) => apply(l, { type: "task.created", task: t }), emptyLedger());
const verified = (ledger: Ledger, id: string): Ledger => apply(ledger, { type: "verifier.result", taskId: id, ok: true, detail: "passed" });

describe("task ledger rules", () => {
	it("refuses a dependency on a task that does not exist", () => {
		const ledger = emptyLedger();
		expect(() => apply(ledger, { type: "task.created", task: task("b", ["missing"]) })).toThrow(LedgerError);
	});

	it("blocks a task from starting until its dependencies are done", () => {
		const ledger = withTasks(task("a"), task("b", ["a"]));
		const check = checkTransition(ledger, "b", "in_progress");
		expect(check).toMatchObject({ ok: false, code: "invalid" });
		expect(check.ok === false && check.message).toMatch(/waits for a/);
	});

	it("requires a passing acceptance check before a task can be done", () => {
		const ledger = apply(withTasks(task("a")), { type: "task.updated", id: "a", to: "in_progress" });
		expect(checkTransition(ledger, "a", "done")).toMatchObject({ ok: false, code: "needs_verification" });
		expect(checkTransition(verified(ledger, "a"), "a", "done")).toEqual({ ok: true });
	});

	it("allows only regression reopening from done, never removal or other transitions", () => {
		let ledger = apply(withTasks(task("a")), { type: "task.updated", id: "a", to: "in_progress" });
		ledger = apply(verified(ledger, "a"), { type: "task.updated", id: "a", to: "done" });
		expect(checkTransition(ledger, "a", "in_progress")).toEqual({ ok: true });
		expect(checkTransition(ledger, "a", "blocked")).toMatchObject({ ok: false, code: "invalid" });
	});

	it("a later failing verdict unverifies the task", () => {
		let ledger = verified(withTasks(task("a")), "a");
		expect(ledger.verified).toEqual(["a"]);
		ledger = apply(ledger, { type: "verifier.result", taskId: "a", ok: false, detail: "regressed" });
		expect(ledger.verified).toEqual([]);
	});

	it("protects a completed task from removal", () => {
		let ledger = apply(withTasks(task("a")), { type: "task.updated", id: "a", to: "in_progress" });
		ledger = apply(verified(ledger, "a"), { type: "task.updated", id: "a", to: "done" });
		expect(() => apply(ledger, { type: "task.removed", id: "a" })).toThrow(/protected/);
		expect(ledger.order).toEqual(["a"]);
	});

	it("refuses to remove a task that another task depends on", () => {
		const ledger = withTasks(task("a"), task("b", ["a"]));
		expect(checkRemove(ledger, "a")).toMatchObject({ ok: false, code: "invalid" });
	});

	it("reports open tasks, treating blocked as terminal", () => {
		let ledger = withTasks(task("a"), task("b"));
		ledger = apply(ledger, { type: "task.updated", id: "b", to: "in_progress" });
		ledger = apply(ledger, { type: "task.updated", id: "b", to: "blocked" });
		expect(openTasks(ledger)).toEqual(["a"]);
		expect(blockedTasks(ledger)).toEqual(["b"]);
	});

	it("retires a blocked task when a replacement board supersedes it", () => {
		// nano ghost-hunt (PLAN-022 1.3): the model blocked inv1, then task_replace tried blocked → stale.
		let ledger = apply(withTasks(task("a")), { type: "task.updated", id: "a", to: "blocked" });
		expect(checkTransition(ledger, "a", "stale")).toEqual({ ok: true });
		ledger = apply(ledger, { type: "task.updated", id: "a", to: "stale" });
		expect(ledger.tasks["a"]?.status).toBe("stale");
	});

	it("refuses a task that does not start as pending", () => {
		expect(() => apply(emptyLedger(), { type: "task.created", task: { ...task("a"), status: "done" } })).toThrow(/pending/);
	});

	it("stamps tasks with their run's id and scopes open tasks to a run", () => {
		let ledger = apply(emptyLedger(), { type: "task.created", task: task("a"), runId: "run-1" });
		ledger = apply(ledger, { type: "task.created", task: task("b"), runId: "run-2" });
		expect(ledger.tasks["a"]?.runId).toBe("run-1");
		expect(ledger.tasks["b"]?.runId).toBe("run-2");
		expect(openTasks(ledger, "run-1")).toEqual(["a"]);
		expect(openTasks(ledger, "run-2")).toEqual(["b"]);
		expect(openTasks(ledger)).toEqual(["a", "b"]);
	});

	it("adopts a prior run's task into the current run, keeping its progress", () => {
		let ledger = apply(emptyLedger(), { type: "task.created", task: task("a"), runId: "run-1" });
		ledger = apply(ledger, { type: "task.updated", id: "a", to: "in_progress" });
		ledger = apply(ledger, { type: "task.adopted", id: "a", runId: "run-2" });
		expect(ledger.tasks["a"]?.runId).toBe("run-2");
		expect(ledger.tasks["a"]?.adoptedFrom).toBe("run-1");
		expect(ledger.tasks["a"]?.status).toBe("in_progress");
		expect(openTasks(ledger, "run-1")).toEqual([]);
		expect(openTasks(ledger, "run-2")).toEqual(["a"]);
		// A finished or blocked task can't be adopted.
		let done = apply(emptyLedger(), { type: "task.created", task: task("a"), runId: "run-1" });
		done = apply(done, { type: "task.updated", id: "a", to: "in_progress" });
		done = apply(verified(done, "a"), { type: "task.updated", id: "a", to: "done" });
		expect(() => apply(done, { type: "task.adopted", id: "a", runId: "run-2" })).toThrow(LedgerError);
	});
});

describe("task_step_add signal", () => {
	it("keeps a declared signal so mid-run steps can auto-close", () => {
		const { step } = parseTaskStepAddInput({ taskId: "t1", id: "s9", text: "verify it", signal: { tool: "run_command", path: undefined } });
		expect(step.signal).toEqual({ tool: "run_command" });
	});
});

describe("acceptanceProblem", () => {
	it("rejects test-skipping acceptance commands — they prove compilation at most", () => {
		for (const command of ["mvn -DskipTests test", "mvn test -Dmaven.test.skip=true", "gradle build -x test", "./gradlew build -x test", "mvn -DskipTests=true verify"]) {
			expect(acceptanceProblem(command), command).toBeTruthy();
		}
	});

	it("rejects constant-output acceptance hidden behind a shell wrapper", () => {
		expect(acceptanceProblem("bash -lc 'echo Implementation started'")).toBeTruthy();
		expect(acceptanceProblem('sh -c "true"')).toBeTruthy();
	});

	it("accepts failure-closed test-running acceptance commands", () => {
		for (const command of ["mvn test", "mvn -o -q test", "npm test", "! grep -q forbidden src/x.java && mvn test"]) {
			expect(acceptanceProblem(command), command).toBeUndefined();
		}
	});
});
