/** History stays whole from the last finished task on; a finished task's history takes its short form; a request that is
 *  nearly full moves the boundary on. */
import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce, type Message } from "../../src/harness/core/projections";
import { buildHarnessContextProjection, countMessagesTokens, historyBoundary, KEPT_CAP_CHARS } from "../../src/context/adapters/harnessProjection";
import { inputBudgetForWindow } from "../../src/context/budget/allocate";

let seq = 0;
const ev = (e: object): SessionEvent => ({ ...e, seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
const turn = (id: string, name: string, input: unknown, output: string, text = "", ok = true): SessionEvent[] => [
	ev({ type: "model.response", text, toolCalls: [{ callId: id, name, input }] }),
	ev({ type: "tool.requested", callId: id, name, input }),
	ev({ type: "tool.finished", callId: id, name, ok, output }),
];
const task = (id: string): SessionEvent => ev({ type: "task.created", task: { id, title: id, status: "pending", acceptance: { kind: "none" }, steps: [], evidence: [], dependsOn: [] } });
const to = (id: string, status: string): SessionEvent => ev({ type: "task.updated", id, to: status });
const stateOf = (events: SessionEvent[]) => events.reduce(reduce, initialState());
const build = (events: SessionEvent[], window = 256_000) => buildHarnessContextProjection(stateOf(events), [], "", "r", inputBudgetForWindow(window)).messages;
const out = (ms: Message[], id: string) => (ms.find((m) => m.kind === "tool" && m.callId === id) as Extract<Message, { kind: "tool" }>).output;
const said = (ms: Message[], id: string) => (ms.find((m) => m.kind === "assistant" && m.toolCalls.some((c) => c.callId === id)) as Extract<Message, { kind: "assistant" }>).text;
const log = (word: string) => `${word} started\n${Array.from({ length: 200 }, (_, i) => `${word} line ${i} of the output`).join("\n")}`;
const thought = (word: string) => `First, ${word}. ${"Then I weigh the other way of doing it. ".repeat(100)}`;

/** `n` turns of task t1, then (closed) t1 done and t2 up with `n` more. */
const events = (n: number, closed: boolean): SessionEvent[] => {
	seq = 0;
	const list = [ev({ type: "user.input", text: "go" }), task("t1"), task("t2"), to("t1", "in_progress")];
	for (let i = 0; i < n; i++) list.push(...turn(`a${i}`, "run_command", { command: `./show ${i}` }, log(`a${i}`), thought(`a${i}`)));
	if (!closed) return list;
	list.push(to("t1", "done"), to("t2", "in_progress"));
	for (let i = 0; i < n; i++) list.push(...turn(`b${i}`, "run_command", { command: `./show b${i}` }, log(`b${i}`), thought(`b${i}`)));
	return list;
};

describe("history is kept by task", () => {
	it("keeps every reply and result of the task that is up, past ten turns", () => {
		const ms = build(events(14, false));
		for (let i = 0; i < 14; i++) {
			expect(out(ms, `a${i}`)).toBe(log(`a${i}`));
			expect(said(ms, `a${i}`)).toBe(thought(`a${i}`));
		}
	});

	it("shortens a finished task, and keeps the turn that finished it", () => {
		const list = events(6, true);
		expect(historyBoundary(stateOf(list))).toBe(list.filter((e) => e.type === "model.response")[5]!.seq);
		const ms = build(list);
		expect(said(ms, "a0")).toBe("First, a0.");
		expect(out(ms, "a0").length).toBeLessThan(400);
		expect(out(ms, "a5")).toBe(log("a5"));
		expect(out(ms, "b0")).toBe(log("b0"));
		expect(said(ms, "b0")).toBe(thought("b0"));
	});

	it("rewrites nothing already sent while the task goes on", () => {
		const list = events(12, true);
		const ends = list.flatMap((e, i) => (e.type === "tool.finished" && e.callId.startsWith("b") ? [i + 1] : []));
		const history = (n: number) => build(list.slice(0, n)).filter((m) => m.kind !== "system").map((m) => JSON.stringify(m));
		for (const [a, b] of ends.slice(0, -1).map((e, i) => [e, ends[i + 1]!] as const)) expect(history(b).slice(0, history(a).length)).toEqual(history(a));
	});

	it("still drops a copy of a file that has changed, and caps a very long result", () => {
		seq = 0;
		const body = (v: string) => ["class A {", ...Array.from({ length: 60 }, (_, i) => `  int ${v}${i};`), "}"].map((l, i) => `${i + 1}| ${l}`).join("\n");
		const read = (v: string) => `src/A.java (lines 1-62 of 62).\n${body(v)}`;
		const echo = (v: string) => `Edited src/A.java: applied 1 edit.\nCurrent content of src/A.java (lines 1-62 of 62):\n${body(v)}`;
		const long = "z".repeat(KEPT_CAP_CHARS + 5000);
		const ms = build([
			ev({ type: "user.input", text: "go" }), task("t1"), to("t1", "in_progress"),
			...turn("r1", "read_file", { path: "src/A.java" }, read("old")),
			...turn("e1", "edit_file", { path: "src/A.java", edits: [{ old_text: "old", new_text: "mid" }] }, echo("mid")),
			...turn("e2", "edit_file", { path: "src/A.java", edits: [{ old_text: "mid", new_text: "fresh" }] }, echo("fresh")),
			...turn("big", "run_command", { command: "./show all" }, long),
			...turn("last", "run_command", { command: "./show one" }, "one"),
		]);
		expect(out(ms, "r1")).not.toContain("int old");
		expect(out(ms, "e1")).not.toContain("int mid");
		expect(out(ms, "e2")).toContain("int fresh59");
		expect(out(ms, "big").length).toBeLessThan(1000);
	});

	it("moves the boundary on when the request is nearly full, ten turns at a time", () => {
		const list = events(36, false);
		const whole = countMessagesTokens(build(list, 1_000_000));
		const window = Math.round(whole * 1.2);
		const ms = build(list, window);
		expect(countMessagesTokens(ms)).toBeLessThan(inputBudgetForWindow(window).inputTokens * 0.7);
		expect(out(ms, "a0").length).toBeLessThan(400);
		expect(out(ms, "a35")).toBe(log("a35"));
		expect(out(ms, "a30")).toBe(log("a30"));
	});
});
