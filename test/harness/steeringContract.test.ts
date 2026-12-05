import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { callFingerprint } from "../../src/harness/core/canonical";
import { longestNegativeStreak, steeringGates } from "../../src/harness/report/steering";

const ev = (e: Record<string, unknown>) => e as unknown as SessionEvent;
const gate = (events: SessionEvent[], prefix: string) => steeringGates(events).find((g) => g.name.startsWith(prefix));
const requested = (callId: string, name: string, input: unknown) => ev({ type: "tool.requested", callId, name, input });
const verdict = (level: string, reason: string, fingerprint: string) => ev({ type: "loop.verdict", level, reason, fingerprint });

describe("steering firing contract", () => {
	it("a refused stop that gives the model another turn passes", () => {
		const events = [ev({ type: "stop.refused", openTaskIds: ["t1"] }), ev({ type: "model.response", turn: 2 }), ev({ type: "run.status", status: "completed" })];
		expect(gate(events, "every stop refusal")?.pass).toBe(true);
	});

	it("a refusal whose next model request the provider rejected still gave the model its turn", () => {
		const events = [ev({ type: "stop.refused", openTaskIds: [] }), ev({ type: "model.request" }), ev({ type: "run.status", status: "failed", reason: "Invalid prompt: flagged" })];
		expect(gate(events, "every stop refusal")?.pass).toBe(true);
	});

	it("a refusal followed directly by a completed run is a silent stop", () => {
		const events = [ev({ type: "stop.refused", openTaskIds: ["t1"] }), ev({ type: "run.status", status: "completed" })];
		expect(gate(events, "every stop refusal")?.pass).toBe(false);
	});

	it("refusals within the budget pass; a fourth in one segment fails", () => {
		const three = [1, 2, 3].map(() => ev({ type: "stop.refused", openTaskIds: [] }));
		expect(gate(three, "stop refusals")?.pass).toBe(true);
		const four = [1, 2, 3, 4].map(() => ev({ type: "stop.refused", openTaskIds: [] }));
		expect(gate(four, "stop refusals")?.pass).toBe(false);
		const resumed = [...three, ev({ type: "run.status", status: "running" }), ...three];
		expect(gate(resumed, "stop refusals")?.pass).toBe(true);
	});

	it("judges the flagged call, not the stored fingerprint, so older artifact formats still check out", () => {
		const input = { command: "npm test" };
		const events = [requested("c1", "run_command", input), requested("c2", "run_command", input), verdict("warn", "repeat", "run_command:{\"command\":\"npm test\"}"), requested("c3", "run_command", input)];
		expect(gate(events, "repeat flags")?.pass).toBe(true);
	});

	it("a repeat flag with an identical earlier call is supported", () => {
		const input = { path: "a.js" };
		const events = [requested("c1", "read_file", input), verdict("warn", "repeat", callFingerprint("read_file", input)), requested("c2", "read_file", input)];
		expect(gate(events, "repeat flags")?.pass).toBe(true);
	});

	it("a repeat flag with no precedent is a false positive", () => {
		const events = [requested("c1", "read_file", { path: "a.js" }), verdict("warn", "repeat", callFingerprint("read_file", { path: "b.js" })), requested("c2", "read_file", { path: "b.js" })];
		expect(gate(events, "repeat flags")?.pass).toBe(false);
	});

	it("repeated reads of one file support a reread flag even when the calls differ", () => {
		const reads = [1, 2, 3].map((i) => requested(`r${i}`, "read_file", { path: "big.js", start_line: i, end_line: i + 1 }));
		const fp = callFingerprint("read_file", { path: "big.js", start_line: 9, end_line: 10 });
		expect(gate([...reads, verdict("block", "repeat", fp), requested("c9", "read_file", { path: "big.js", start_line: 9, end_line: 10 })], "repeat flags")?.pass).toBe(true);
	});

	it("steering density is bounded per turn", () => {
		const notes = (n: number) => Array.from({ length: n }, () => ev({ type: "steer.note", rule: "x", text: "" }));
		const turns = Array.from({ length: 2 }, () => ev({ type: "model.response", turn: 1 }));
		expect(gate([...turns, ...notes(11)], "steering density")?.pass).toBe(true);
		expect(gate([...turns, ...notes(12)], "steering density")?.pass).toBe(false);
	});

	it("counts a miss streak across interleaved reads, and breaks it on a search hit", () => {
		const miss = (i: number) => ev({ type: "tool.finished", callId: `m${i}`, name: "search_files", ok: true, output: "No matches.", envelope: { outcome: "negative" } });
		const read = (i: number) => ev({ type: "tool.finished", callId: `r${i}`, name: "read_file", ok: true, output: "x", envelope: { outcome: "positive" } });
		const hit = ev({ type: "tool.finished", callId: "h", name: "search_files", ok: true, output: "a.js:1: x", envelope: { outcome: "positive" } });
		expect(longestNegativeStreak([miss(1), read(1), miss(2), read(2), miss(3), read(3), miss(4), read(4), miss(5)])).toBe(5);
		expect(longestNegativeStreak([miss(1), miss(2), hit, miss(3)])).toBe(2);
		expect(longestNegativeStreak([miss(1), miss(2), ev({ type: "tool.finished", callId: "l", name: "list_files", ok: true, output: "a", envelope: { outcome: "positive" } }), miss(3)])).toBe(2);
	});

	it("a continuation's repeat flag may rest on precedent from the earlier steps of the session", () => {
		const input = { path: "calculator.js" };
		const history = [requested("h1", "read_file", input), requested("h2", "read_file", input)];
		const step = [verdict("warn", "repeat", callFingerprint("read_file", input)), requested("c3", "read_file", input)];
		expect(steeringGates(step, history).find((g) => g.name.startsWith("repeat flags"))?.pass).toBe(true);
		expect(steeringGates(step).find((g) => g.name.startsWith("repeat flags"))?.pass).toBe(false);
	});

	it("a re-read after an edit to the same file is not supported by the reads before the edit", () => {
		const read = { path: "src/ExcelReader.java" };
		const events = [
			requested("r1", "read_file", read), requested("r2", "read_file", read),
			requested("e1", "file_editor", { command: "str_replace", path: "src/ExcelReader.java" }),
			verdict("warn", "repeat", callFingerprint("read_file", read)), requested("r3", "read_file", read),
		];
		expect(gate(events, "repeat flags")?.pass).toBe(false);
	});

	it("a re-read after an edit to a different file keeps its precedent", () => {
		const read = { path: "src/ExcelReader.java" };
		const events = [
			requested("r1", "read_file", read), requested("r2", "read_file", read),
			requested("e1", "file_editor", { command: "str_replace", path: "src/Config.java" }),
			verdict("warn", "repeat", callFingerprint("read_file", read)), requested("r3", "read_file", read),
		];
		expect(gate(events, "repeat flags")?.pass).toBe(true);
	});

	it("a file_editor view is not an edit and does not reset reread precedent", () => {
		const view = { command: "view", path: "src/ExcelReader.java" };
		const events = [
			requested("r1", "read_file", { path: "src/ExcelReader.java" }),
			requested("v1", "file_editor", view),
			verdict("warn", "repeat", callFingerprint("file_editor", view)),
			requested("v2", "file_editor", view),
		];
		expect(gate(events, "repeat flags")?.pass).toBe(true);
	});
});
