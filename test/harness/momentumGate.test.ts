import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { analyze } from "../../src/harness/report/runAnalysis";

const ev = (seq: number, e: Record<string, unknown>) => ({ seq, at: seq, runId: "r", ...e }) as unknown as SessionEvent;
const greenBoard = (startSeq: number) => [
	ev(startSeq, { type: "task.created", task: { id: "t1", title: "x", acceptance: { kind: "none" }, dependsOn: [], status: "pending", steps: [{ id: "s1", text: "s", status: "pending", callIds: [] }], evidence: [] } }),
	ev(startSeq + 1, { type: "step.updated", taskId: "t1", stepId: "s1", to: "done", callIds: [] }),
];
const momentumOf = (events: SessionEvent[]) => analyze({ outcome: { status: "completed" }, events, wallMs: 1 }).steering.momentumFiresWhenGreen;

describe("completion momentum gate", () => {
	it("fails when green is followed by work and no momentum note fires", () => {
		const events = [...greenBoard(1), ev(3, { type: "model.response", turn: 1, text: "", toolCalls: [] })];
		expect(momentumOf(events)).toBe(false);
	});

	it("passes when a refused completion (write-evidence challenge) takes the turn after green", () => {
		const events = [...greenBoard(1), ev(3, { type: "stop.refused", openTaskIds: [] }), ev(4, { type: "model.response", turn: 1, text: "", toolCalls: [] })];
		expect(momentumOf(events)).toBe(true);
	});

	it("passes when momentum fires on green", () => {
		const events = [...greenBoard(1), ev(3, { type: "steer.note", rule: "completion.momentum", text: "" }), ev(4, { type: "model.response", turn: 1, text: "", toolCalls: [] })];
		expect(momentumOf(events)).toBe(true);
	});
});
