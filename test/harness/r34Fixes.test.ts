/**
 * nemotron adv-r34 (2026-12-26). Turns 2–8: the plan's step "Create ReportGenerator class" was pending, and Next
 * said only "Nothing in this file declares ReportGenerator". javac reports a class used as a receiver
 * (`ReportGenerator.generate(…)`) as `symbol: variable ReportGenerator`, and the fallback hint has that wording.
 * The planned-class move must read both forms.
 */
import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce } from "../../src/harness/core/projections";
import { nextMoveLine, noOpEditFix, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";

describe("r34: a class used as a receiver is the planned class, not an error in the caller", () => {
	const MAIN = "src/main/java/com/threadestimator/ThreadEstimator.java";
	const SRC = "package com.threadestimator;\n\npublic class ThreadEstimator {\n    public static void main(String[] args) {\n        String filePath = args[0];\n        ReportGenerator.generate(filePath, args);\n    }\n}\n";
	const FAIL = `[ERROR] /ws/${MAIN}:[6,9] cannot find symbol\n  symbol:   variable ReportGenerator\n  location: class com.threadestimator.ThreadEstimator\n`;
	const HINT = "Nothing in this file declares `ReportGenerator`, and javac finds no `ReportGenerator` in scope on line 6. Use a name the file declares, or declare `ReportGenerator` first.";

	const build = (steps: Array<{ id: string; text: string; signal?: { tool: string; path?: string } }>) => {
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const task = (id: string, s: (typeof steps)[number]) => ({ id, title: id, acceptance: { kind: "none" }, dependsOn: [], status: "pending", evidence: [], steps: [{ ...s, status: "pending", callIds: [] }], runId: "r" });
		const input = { path: MAIN, content: SRC };
		const evs = [
			ev({ type: "user.input", text: "go" }),
			...steps.map((s, i) => ev({ type: "task.created", task: task(`t${i + 1}`, s) })),
			ev({ type: "model.response", text: "", toolCalls: [{ callId: "w1", name: "write_file", input }] }),
			ev({ type: "tool.requested", callId: "w1", name: "write_file", input }),
			ev({ type: "tool.finished", callId: "w1", name: "write_file", ok: true, output: `Wrote ${MAIN}` }),
		];
		const check = ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q compile", ok: false, output: FAIL });
		evs.push(check, ev({ type: "compile.hints", forSeq: check.seq, hints: [{ path: MAIN, line: 6, error: "cannot find symbol", fix: HINT }] }));
		const st = evs.reduce(reduce, initialState());
		return nextMoveLine(st, toolInputsByCallId(st), "r")!;
	};

	it("names the step that creates the receiver class when the hint is the local fallback", () => {
		const next = build([
			{ id: "s1", text: "Rewrite ThreadEstimator.java to delegate to ReportGenerator", signal: { tool: "write_file", path: MAIN } },
			{ id: "s1", text: "Create ReportGenerator class with the merge logic" },
		]);
		expect(next).toContain("your plan creates it (t2 s1: Create ReportGenerator class");
	});
});

describe("r34: the A/B arm is part of the run's control record", () => {
	it("harness.control names the minimal arm, and the default run has none", async () => {
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const { defaultBehavior } = await import("../../src/harness/core/behavior");
		const { MemoryEventLog } = await import("../../src/harness/core/eventLog");
		const { resolveRunControl } = await import("../../src/harness/control/resolve");
		const control = resolveRunControl({ providerId: "openrouter", modelId: "nvidia/nemotron-3.5-lightning" });
		const run = async (arm?: "minimal") => {
			const log = new MemoryEventLog(() => 1);
			const model = { async complete() { return { text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } } as never; } };
			const loop = new HarnessLoop({ runId: "arm", log, model, tools: { specs: () => [], execute: async () => ({ ok: true, output: "" }) }, behavior: { ...defaultBehavior(), control, ...(arm ? { experimentArm: arm } : {}) } } as never);
			await loop.run("say done");
			const ev = (await log.read()).find((e) => e.type === "harness.control") as { control: { arm?: string } } | undefined;
			return ev?.control.arm;
		};
		expect(await run("minimal")).toBe("minimal");
		expect(await run()).toBeUndefined();
	});
});

describe("r34: a no-op edit after a green build names the next move, not only 'change the lines'", () => {
	it("answers with the Next line the request holds", () => {
		const MAIN = "src/main/java/x/Main.java";
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const input = { path: MAIN, content: "class Main {}\n" };
		const evs = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "task.created", task: { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], status: "pending", evidence: [], steps: [{ id: "s1", text: "Make --top=N print the top N rows", status: "pending", callIds: [] }], runId: "r" } }),
			ev({ type: "model.response", text: "", toolCalls: [{ callId: "w1", name: "write_file", input }] }),
			ev({ type: "tool.requested", callId: "w1", name: "write_file", input }),
			ev({ type: "tool.finished", callId: "w1", name: "write_file", ok: true, output: `Wrote ${MAIN}` }),
			ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q compile", ok: true, output: "" }),
		];
		const st = evs.reduce(reduce, initialState());
		const fix = noOpEditFix(st, toolInputsByCallId(st), MAIN, 3, 3, [], "r");
		expect(fix).toMatch(/^The build passed, so these lines are not what fails\. /);
	});
});

import { repeatedCommand } from "../../src/context/adapters/harnessProjection";
describe("r34: an identical re-send answered 'Not re-run' still counts as a repeat", () => {
	it("the second identical check with no change between is named", () => {
		const CMD = "mvn -q compile && java com.threadestimator.ThreadEstimator repos.csv";
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const call = (id: string) => [
			ev({ type: "model.response", text: "", toolCalls: [{ callId: id, name: "run_command", input: { command: CMD } }] }),
			ev({ type: "tool.requested", callId: id, name: "run_command", input: { command: CMD } }),
		];
		const evs = [
			ev({ type: "user.input", text: "go" }),
			...call("c1"),
			ev({ type: "tool.finished", callId: "c1", name: "run_command", ok: false, output: "exit 2\nError reading file: repos.csv" }),
			...call("c2"),
			ev({ type: "tool.finished", callId: "c2", name: "run_command", ok: true, output: "Not re-run: this is the result of your identical earlier call, unchanged. exit 2" }),
		];
		const st = evs.reduce(reduce, initialState());
		const r = repeatedCommand(st, toolInputsByCallId(st));
		expect(r?.times).toBeGreaterThanOrEqual(2);
	});
});
