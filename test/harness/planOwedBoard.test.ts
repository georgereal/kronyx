import { describe, expect, it } from "vitest";
import { initialState, type HarnessState, type Message } from "../../src/harness/core/projections";
import { planOwedNow, taskBoard } from "../../src/context/adapters/harnessProjection";
import { emptyLedger } from "../../src/harness/core/taskLedger";

const withBoard = (messages: Message[]): HarnessState => {
	const ledger = emptyLedger();
	ledger.tasks.inv1 = { id: "inv1", title: "Explore", status: "done", steps: [], acceptance: { kind: "none" }, dependsOn: [], evidence: [] } as never;
	ledger.order = ["inv1"];
	return { ...initialState(), ledger, messages };
};

describe("plan request on the board", () => {
	it("stays in the board until a task_replace succeeds", () => {
		const owed = withBoard([{ kind: "system", text: "plan", rule: "plan.owed", seq: 5 } as Message]);
		expect(planOwedNow(owed)).toBe(true);
		expect(taskBoard(owed) ?? "").toContain("No implementation plan exists yet");
		expect(taskBoard(owed) ?? "").toContain("inv1");
		const replaced = withBoard([
			{ kind: "system", text: "plan", rule: "plan.owed", seq: 5 } as Message,
			{ kind: "tool", callId: "c", name: "task_replace", ok: true, output: "ok", seq: 9 } as Message,
		]);
		expect(planOwedNow(replaced)).toBe(false);
		expect(taskBoard(replaced) ?? "").not.toContain("No implementation plan");
	});
});

describe("plan request names the task's requirements", () => {
	it("restates the numbered requirements under the plan request", () => {
		const task = "Add CSV input.\nRequirements:\n1. ThreadEstimator.main accepts an optional input path.\n2. Format chosen by extension.\nDone means: build green.";
		const state = withBoard([
			{ kind: "user", text: task, seq: 1 } as Message,
			{ kind: "system", text: "plan", rule: "plan.owed", seq: 5 } as Message,
		]);
		const board = taskBoard(state) ?? "";
		expect(board).toContain("Requirements from the task");
		expect(board).toContain("  1. ThreadEstimator.main accepts an optional input path.");
		expect(board).toContain("  2. Format chosen by extension.");
		expect(board).not.toContain("Done means");
	});
});

describe("requirements show whenever the board has no code-changing step", () => {
	const task = "Add CSV input.\nRequirements:\n1. Accept an optional input path.\n2. Format chosen by extension.";
	it("shows the requirements on a reconnaissance-only board, without plan.owed", () => {
		const state = withBoard([{ kind: "user", text: task, seq: 1 } as Message]);
		const board = taskBoard(state) ?? "";
		expect(board).toContain("has no step that changes code yet");
		expect(board).toContain("  1. Accept an optional input path.");
	});
	it("does not show them once a write-signaled step exists", () => {
		const ledger = emptyLedger();
		ledger.tasks.t1 = { id: "t1", title: "Implement", status: "pending", acceptance: { kind: "none" }, dependsOn: [], evidence: [], steps: [{ id: "s1", text: "Edit X", status: "pending", callIds: [], signal: { tool: "edit_file", path: "X.java" } }] } as never;
		ledger.order = ["t1"];
		const state = { ...initialState(), ledger, messages: [{ kind: "user", text: task, seq: 1 } as Message] };
		expect(taskBoard(state) ?? "").not.toContain("Requirements from the task");
	});
});
