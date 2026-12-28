import { describe, expect, it } from "vitest";
import { errorMarker, ToolErrorTrack } from "../../eval/replayScore";
import type { Message } from "../../src/harness/core/projections";

const toolMsg = (output: string): Message => ({ kind: "tool", callId: "c", name: "edit_file", ok: false, output, seq: 1 });
const ERR = "tool error: These edits would leave src/A.java with 1 `{` open";

describe("replay-score tools rule", () => {
	it("takes the opening words of an error without its label", () => {
		expect(errorMarker(ERR)).toBe("These edits would leave src/A.java with 1 `{` open".slice(0, 40));
		expect(errorMarker("Task t1 is not blocked: its check fails")).toBe("Task t1 is not blocked: its check fails".slice(0, 40));
	});

	it("passes when the error reaches the next request and the call changes", () => {
		const t = new ToolErrorTrack();
		t.failed("r@1", "edit_file", { path: "A.java" }, ERR);
		t.request([toolMsg(ERR)]);
		t.requested("edit_file", { path: "A.java", edits: [] });
		t.end();
		expect(t.cases).toHaveLength(1);
		expect(t.cases[0]!.pass).toBe(true);
	});

	it("fails when the error is missing from the next request", () => {
		const t = new ToolErrorTrack();
		t.failed("r@1", "edit_file", { path: "A.java" }, ERR);
		t.request([]);
		t.end();
		expect(t.cases[0]!.pass).toBe(false);
		expect(t.cases[0]!.why).toBe("error text missing from the next request");
	});

	it("fails when the same call is sent again unchanged", () => {
		const t = new ToolErrorTrack();
		const input = { path: "A.java", start_line: 3 };
		t.failed("r@1", "replace_lines", input, ERR);
		t.request([toolMsg(ERR)]);
		t.requested("replace_lines", { path: "A.java", start_line: 3 });
		expect(t.cases[0]!.pass).toBe(false);
		expect(t.cases[0]!.why).toBe("same call sent again unchanged");
	});

	it("is ungraded when the run ends before the next request", () => {
		const t = new ToolErrorTrack();
		t.failed("r@1", "write_file", {}, ERR);
		t.end();
		expect(t.cases).toHaveLength(0);
		expect(t.ungraded).toBe(1);
	});
});
