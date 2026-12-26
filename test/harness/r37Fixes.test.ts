/**
 * nemotron adv-tdd-r37 (2026-12-26), option 1: once the program compiles, Next names the open test step even while
 * the functional checks still fail. In r37 every Next from T2 to T34 pointed at the main class; `t1_r8 s2` (write the
 * JUnit tests) was in progress from T1 and never named, so ThreadEstimatorTest.java was never written.
 */
import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce } from "../../src/harness/core/projections";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";

const MAIN = "src/main/java/com/threadestimator/ThreadEstimator.java";
const TEST = "src/test/java/com/threadestimator/ThreadEstimatorTest.java";
const SRC = "package com.threadestimator;\n\npublic class ThreadEstimator {\n    public static void main(String[] args) {\n        System.out.println(\"ok\");\n    }\n}\n";

describe("r37: the open test step is named once the program compiles", () => {
	const build = (opts: { greenBuild: boolean; testStepOpen: boolean; requirementUnmet?: boolean }) => {
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const task = (id: string, status: string, steps: object[], covers: string[] = []) => ({ id, title: id, acceptance: { kind: "none" }, dependsOn: [], covers, checks: [], status, evidence: [], steps, runId: "r" });
		const evs = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "task.created", task: task("t1", "pending", [{ id: "s1", text: "Rewrite ThreadEstimator.java main", signal: { tool: "write_file", path: MAIN }, status: "pending", callIds: [] }], ["r1"]) }),
			ev({ type: "task.updated", id: "t1", to: "in_progress" }),
			ev({ type: "step.updated", taskId: "t1", stepId: "s1", to: "in_progress", callIds: [] }),
		];
		if (opts.testStepOpen) {
			evs.push(ev({ type: "task.created", task: task("t1_r8", "pending", [{ id: "s2", text: "Write JUnit tests for dedupe and sorting in ThreadEstimatorTest.java", signal: { tool: "write_file", path: TEST }, status: "pending", callIds: [] }], ["r8"]) }));
			evs.push(ev({ type: "task.updated", id: "t1_r8", to: "in_progress" }));
			evs.push(ev({ type: "step.updated", taskId: "t1_r8", stepId: "s2", to: "in_progress", callIds: [] }));
		}
		// The request's numbered requirement r1 is unmet: a functional check fails (nemotron r37: r1, r3, r5 unmet for 30 turns).
		if (opts.requirementUnmet) {
			evs.push(ev({ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "Accept multiple input files", checks: [], protectedFiles: [] }] as never }));
			evs.push(ev({ type: "requirement.status", id: "r1", status: "unmet", reason: "`java com.threadestimator.ThreadEstimator repos.csv`: it failed (non-zero exit); output lacks 512.00 KB" }));
		}
		const input = { path: MAIN, content: SRC };
		evs.push(ev({ type: "model.response", text: "", toolCalls: [{ callId: "w1", name: "write_file", input }] }));
		evs.push(ev({ type: "tool.requested", callId: "w1", name: "write_file", input }));
		evs.push(ev({ type: "tool.finished", callId: "w1", name: "write_file", ok: true, output: `Wrote ${MAIN}` }));
		evs.push(ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: opts.greenBuild, output: opts.greenBuild ? "" : "[ERROR] x" }));
		// A passing build closes the write step that the build covers (the loop's awaitingGreen rule).
		if (opts.greenBuild) evs.push(ev({ type: "step.updated", taskId: "t1", stepId: "s1", to: "done", callIds: ["w1"] }));
		const st = evs.reduce(reduce, initialState());
		return nextMoveLine(st, toolInputsByCallId(st), "r")!;
	};

	it("the program compiles and the test step is open: Next names the test step, not the main class", () => {
		const next = build({ greenBuild: true, testStepOpen: true });
		expect(next).toMatch(/^Next: t1_r8 s2 /);
		expect(next).toMatch(/ThreadEstimatorTest\.java/);
	});

	it("r37 condition: a requirement is unmet and the program compiles: the unmet requirement comes first (review of r39)", () => {
		const next = build({ greenBuild: true, testStepOpen: true, requirementUnmet: true });
		expect(next).toMatch(/^Next: r1 is not met/);
	});

	it("a failed build still leads with the build fix, not the tests", () => {
		const next = build({ greenBuild: false, testStepOpen: true });
		expect(next).not.toMatch(/t1_r8 s2/);
	});

	it("no open test step: nothing changes", () => {
		const next = build({ greenBuild: true, testStepOpen: false });
		expect(next).not.toMatch(/t1_r8 s2/);
	});
});
