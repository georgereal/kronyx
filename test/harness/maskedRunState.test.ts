import { describe, expect, it } from "vitest";
import { initialState, type HarnessState, type Message } from "../../src/harness/core/projections";
import { currentStateNote } from "../../src/context/adapters/harnessProjection";

const user = (text: string, seq: number): Message => ({ kind: "user", text, seq });
const ask = (callId: string, name: string, input: unknown, seq: number): Message =>
	({ kind: "assistant", text: "", toolCalls: [{ callId, name, input }], seq }) as Message;
const result = (callId: string, name: string, output: string, seq: number, ok = true): Message =>
	({ kind: "tool", callId, name, ok, output, seq }) as Message;
const stateWith = (messages: Message[]): HarnessState => ({ ...initialState(), messages });

describe("exit-masked build runs stay in Current state", () => {
	it("a masked compile shows its output and an exit-masked label, not a pass", () => {
		const cmd = "mvn -q compile 2>&1 | tail -30; echo \"EXIT: ${PIPESTATUS[0]}\"";
		const out = "[ERROR] /src/main/java/A.java:[12,5] cannot find symbol\nEXIT: 1";
		const state = stateWith([
			user("fix it", 1),
			ask("c1", "run_command", { command: cmd }, 2),
			result("c1", "run_command", out, 3, true),
		]);
		const note = currentStateNote(state, new Map([["c1", { command: cmd }]])) ?? "";
		expect(note).toContain("EXIT MASKED");
		expect(note).not.toContain("PASSED");
		expect(note).toContain("cannot find symbol");
	});

	it("an unmasked passing build is still reported as PASSED", () => {
		const cmd = "mvn -q test";
		const state = stateWith([
			user("fix it", 1),
			ask("c1", "run_command", { command: cmd }, 2),
			result("c1", "run_command", "Tests run: 3, Failures: 0", 3, true),
		]);
		const note = currentStateNote(state, new Map([["c1", { command: cmd }]])) ?? "";
		expect(note).toContain("PASSED");
		expect(note).not.toContain("EXIT MASKED");
	});
});
