import { describe, expect, it } from "vitest";
import { buildContext } from "../../src/harness/defaults/context";
import { initialState, type FileChangeRecord, type HarnessState, type Message } from "../../src/harness/core/projections";
import { currentStateNote, executionStateNote, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";

const tools = [{ name: "read_file", description: "", inputSchema: {} }];
const user = (text: string, seq: number): Message => ({ kind: "user", text, seq });
const ask = (callId: string, name: string, input: unknown, seq: number): Message =>
	({ kind: "assistant", text: "", toolCalls: [{ callId, name, input }], seq }) as Message;
const result = (callId: string, name: string, output: string, seq: number, ok = true): Message =>
	({ kind: "tool", callId, name, ok, output, seq }) as Message;
const readOut = (path: string, a: number, b: number, n: number, body: string[]) =>
	`${path} (lines ${a}-${b} of ${n}).\n${body.map((l, i) => `${a + i}| ${l}`).join("\n")}`;
const stateWith = (messages: Message[], fileChanges: FileChangeRecord[]): HarnessState => ({ ...initialState(), messages, fileChanges });
const outputOf = (state: HarnessState, callId: string): string => {
	const ctx = buildContext(state, tools, "sys");
	const m = ctx.messages.find((x) => x.kind === "tool" && (x as { callId?: string }).callId === callId);
	return m && m.kind === "tool" ? m.output : "";
};
const OLD = ["public class A {", "  int f() { return 1; }", "}"];
const NEW_TEXT = "public class A {\n  int f() { return 2; }\n}\n";

describe("context follows observed file changes", () => {
	it("the latest whole-file read is updated in place with the current text, naming the change", () => {
		const state = stateWith(
			[user("fix A", 1), ask("r1", "read_file", { path: "A.java" }, 2), result("r1", "read_file", readOut("A.java", 1, 3, 3, OLD), 3), ask("c1", "run_command", { command: "python3 fix.py" }, 4), result("c1", "run_command", "exit 0", 5)],
			[{ seq: 6, callId: "c1", changes: [{ path: "A.java", kind: "modified", content: NEW_TEXT }] }],
		);
		const out = outputOf(state, "r1");
		expect(out).toContain("updated: changed on disk at seq 6 (by your run_command call)");
		expect(out).toContain("2|   int f() { return 2; }");
		expect(out).not.toContain("return 1");
	});

	it("a change made outside the run, or unsaved in the editor, is named as such", () => {
		const base: Message[] = [user("look", 1), ask("r1", "read_file", { path: "A.java" }, 2), result("r1", "read_file", readOut("A.java", 1, 3, 3, OLD), 3)];
		expect(outputOf(stateWith(base, [{ seq: 4, changes: [{ path: "A.java", kind: "modified", content: NEW_TEXT }] }]), "r1")).toContain("outside your calls");
		expect(outputOf(stateWith(base, [{ seq: 4, changes: [{ path: "A.java", kind: "modified", content: NEW_TEXT, unsaved: true }] }]), "r1")).toContain("unsaved edits in the editor");
	});

	it("range reads, older duplicates, deletions and uncaptured content become stale pointers", () => {
		const msgs: Message[] = [
			user("fix A", 1),
			ask("r1", "read_file", { path: "A.java", start_line: 2, end_line: 2 }, 2),
			result("r1", "read_file", readOut("A.java", 2, 2, 3, [OLD[1]!]), 3),
		];
		expect(outputOf(stateWith(msgs, [{ seq: 4, callId: "x", changes: [{ path: "A.java", kind: "modified", content: NEW_TEXT }] }]), "r1")).toMatch(/^\[stale read: A\.java changed on disk at seq 4/);
		const whole: Message[] = [user("fix A", 1), ask("r1", "read_file", { path: "A.java" }, 2), result("r1", "read_file", readOut("A.java", 1, 3, 3, OLD), 3)];
		expect(outputOf(stateWith(whole, [{ seq: 4, callId: "x", changes: [{ path: "A.java", kind: "modified" }] }]), "r1")).toMatch(/^\[stale read: .*read it again/);
		expect(outputOf(stateWith(whole, [{ seq: 4, callId: "x", changes: [{ path: "A.java", kind: "deleted" }] }]), "r1")).toMatch(/^\[stale read: A\.java was deleted at seq 4/);
	});

	it("a re-read after the change is current: nothing is rewritten", () => {
		const state = stateWith(
			[
				user("fix A", 1),
				ask("r1", "read_file", { path: "A.java" }, 2),
				result("r1", "read_file", readOut("A.java", 1, 3, 3, OLD), 3),
				ask("r2", "read_file", { path: "A.java" }, 5),
				result("r2", "read_file", readOut("A.java", 1, 3, 3, NEW_TEXT.trimEnd().split("\n")), 6),
			],
			[{ seq: 4, callId: "c1", changes: [{ path: "A.java", kind: "modified", content: NEW_TEXT }] }],
		);
		expect(outputOf(state, "r2")).toContain("return 2");
		expect(outputOf(state, "r2")).not.toContain("updated:");
		// The older read follows the ordinary supersede rules (tiny reads are left as they are).
		expect(outputOf(state, "r1")).not.toContain("updated:");
	});

	it("Current state and Execution state count observed changes; unsaved buffers are not build-visible", () => {
		const msgs: Message[] = [user("fix A", 1), ask("c1", "run_command", { command: "python3 fix.py" }, 2), result("c1", "run_command", "exit 0", 3)];
		const state = stateWith(msgs, [{ seq: 4, callId: "c1", changes: [{ path: "A.java", kind: "modified" }] }]);
		expect(currentStateNote(state, toolInputsByCallId(state))).toContain("Changed since the last build/test: A.java");
		expect(executionStateNote(state)).toContain("A.java");
		const unsaved = stateWith(msgs, [{ seq: 4, changes: [{ path: "B.java", kind: "modified", unsaved: true }] }]);
		expect(currentStateNote(unsaved, toolInputsByCallId(unsaved)) ?? "").not.toContain("B.java");
	});
});
