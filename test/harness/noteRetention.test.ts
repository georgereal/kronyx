/** Note retention by kind (src/context/ingest/noteKinds.ts): errors stay in full while work is open, steer notes
 *  become markers after NOTE_KEEP_TURNS, fact notes leave history for the Facts block. */
import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce, type Message } from "../../src/harness/core/projections";
import { buildHarnessContextProjection, NOTE_KEEP_TURNS } from "../../src/context/adapters/harnessProjection";
import { inputBudgetForWindow } from "../../src/context/budget/allocate";

let seq = 0;
const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
const turn = (callId: string, name: string, input: unknown, output: string): SessionEvent[] => [
	ev({ type: "model.response", text: `Let me run ${name}. ${"I will check what happens next before I decide on the next step. ".repeat(3)}`, toolCalls: [{ callId, name, input }] }),
	ev({ type: "tool.requested", callId, name, input }),
	ev({ type: "tool.finished", callId, name, ok: true, output }),
];
const note = (rule: string, text: string): SessionEvent => ev({ type: "steer.note", rule, text });
const openTask = (): SessionEvent =>
	ev({
		type: "task.created",
		task: { id: "t1", title: "work", acceptance: { kind: "command", command: "mvn test" }, dependsOn: [], status: "pending", steps: [{ id: "s1", text: "do it", status: "pending", callIds: [] }], evidence: [] },
	});
function messages(events: SessionEvent[]): Message[] {
	const state = events.reduce(reduce, initialState());
	return buildHarnessContextProjection(state, [], "", "r", inputBudgetForWindow(256_000)).messages;
}
const noteFor = (ms: Message[], rule: string) => ms.find((m): m is Extract<Message, { kind: "system" }> => m.kind === "system" && m.rule === rule);
const later = (n: number): SessionEvent[] => Array.from({ length: n }, (_, i) => turn(`r${i}`, "read_file", { path: `f${i}` }, "ok")).flat();

describe("note retention by kind", () => {
	it("an error note stays in full for as long as work is open", () => {
		seq = 0;
		const text = "[ERROR] /ws/src/main/java/x/R.java:[44,66] cannot find symbol";
		const base = [ev({ type: "user.input", text: "go" }), openTask(), note("implementation.build", text), ...later(NOTE_KEEP_TURNS + 6)];
		expect(noteFor(messages(base), "implementation.build")?.text).toBe(text);
	});

	it("an error note becomes a marker once no work is open", () => {
		seq = 0;
		const text = "[ERROR] /ws/src/main/java/x/R.java:[44,66] cannot find symbol";
		const base = [ev({ type: "user.input", text: "go" }), note("implementation.build", text), ...later(NOTE_KEEP_TURNS + 1)];
		expect(noteFor(messages(base), "implementation.build")?.text).toMatch(/^\[earlier harness note \(implementation\.build\)/);
	});

	it("a steer note becomes a marker after its turns even while work is open", () => {
		seq = 0;
		const text = "Finish is not allowed yet: the plan still has open steps.";
		const base = [ev({ type: "user.input", text: "go" }), openTask(), note("finish.open-work", text), ...later(NOTE_KEEP_TURNS + 1)];
		expect(noteFor(messages(base), "finish.open-work")?.text).toMatch(/^\[earlier harness note/);
	});

	it("a fact note leaves the history and does not appear as a system note", () => {
		seq = 0;
		const base = [ev({ type: "user.input", text: "go" }), openTask(), note("implementation.test-conflict", "Your tests spell KB at two precisions."), ...later(1)];
		expect(noteFor(messages(base), "implementation.test-conflict")).toBeUndefined();
	});
});
