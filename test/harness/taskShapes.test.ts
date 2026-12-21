import { describe, expect, it } from "vitest";

// Shape tolerance for task payloads (nemotron r9: tasks sent as a JSON string, acceptance as a bare command).
import { parseTaskReplaceInput } from "../../src/harness/core/taskLedger";
import { parseAcceptance } from "../../src/harness/core/contracts/tasks";
describe("task payload shape tolerance", () => {
	it("accepts a bare verification command as the acceptance check", () => {
		expect(parseAcceptance("mvn -q compile && mvn test")).toEqual({ kind: "command", command: "mvn -q compile && mvn test" });
	});
	it("still rejects prose as an acceptance check", () => {
		expect(() => parseAcceptance("program accepts an optional path argument")).toThrow();
	});
	it("accepts a task list sent as a JSON string", () => {
		const raw = JSON.stringify([{ id: "t1", title: "x", acceptance: { kind: "none" }, dependsOn: [], steps: [{ id: "s1", text: "do it" }] }]);
		expect(parseTaskReplaceInput({ tasks: raw }).tasks[0]?.id).toBe("t1");
	});
});
