import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts/events";
import { callTarget, greenReverifiesOf, stuckStreaksOf, summarizeWaste } from "../../src/harness/report/waitStreaks";

const resp = (turn: number, calls: Array<{ id: string; name: string; input: unknown }>, inputTokens = 1000): SessionEvent =>
	({ type: "model.response", turn, text: "", toolCalls: calls.map((c) => ({ callId: c.id, name: c.name, input: c.input })), usage: { inputTokens, outputTokens: 10, cachedTokens: 0 } }) as unknown as SessionEvent;
const fin = (callId: string, ok: boolean): SessionEvent => ({ type: "tool.finished", callId, name: "run_command", ok, output: "" }) as unknown as SessionEvent;
const read = (turn: number, id: string, path: string, start = 1): SessionEvent => resp(turn, [{ id, name: "read_file", input: { path, start_line: start } }]);
const mvn = (turn: number, id: string, command: string): SessionEvent => resp(turn, [{ id, name: "run_command", input: { command } }]);

describe("wasted-turn metrics", () => {
	it("matches the same target across line ranges and flag variants, not the model's wording", () => {
		expect(callTarget("read_file", { path: "src/A.java", start_line: 1 })).toBe(callTarget("read_file", { path: "src/A.java", start_line: 90 }));
		expect(callTarget("run_command", { command: "cd /x && mvn -q compile 2>&1 | tail" })).toBe(callTarget("run_command", { command: "mvn compile" }));
	});

	it("flags a no-write streak that re-reads one file, however the model words it", () => {
		const ev = [
			read(1, "a", "src/main/java/A.java"),
			read(2, "b", "src/main/java/A.java", 50),
			resp(3, [{ id: "c", name: "search_files", input: { pattern: "x" } }]),
			read(4, "d", "src/main/java/A.java", 120),
			resp(5, [{ id: "e", name: "edit_file", input: { path: "src/main/java/A.java" } }]),
		];
		const streaks = stuckStreaksOf(ev);
		expect(streaks).toHaveLength(1);
		expect(streaks[0]).toMatchObject({ startTurn: 1, turns: 4, repeatTurns: 2, top: { count: 3 } });
		expect(streaks[0]!.repeatInputTokens).toBe(2000);
	});

	it("does not flag a varied exploration streak", () => {
		const ev = [read(1, "a", "A.java"), read(2, "b", "B.java"), read(3, "c", "C.java"), mvn(4, "d", "mvn test")];
		expect(stuckStreaksOf(ev)).toHaveLength(0);
	});

	it("counts a verification pass repeated after a pass with no write", () => {
		const ev = [
			mvn(1, "v1", "mvn test"), fin("v1", true),
			mvn(2, "v2", "mvn -q test 2>&1 | tail"), fin("v2", true),
			resp(3, [{ id: "w", name: "edit_file", input: { path: "A.java" } }]),
			mvn(4, "v3", "mvn test"), fin("v3", true),
		];
		const g = greenReverifiesOf(ev);
		expect(g.count).toBe(1);
		expect(summarizeWaste(ev).greenReverifies).toBe(1);
	});
});
