import { describe, expect, it } from "vitest";
import { inferRunIntent } from "../../src/harness/planning/taskIntent";
import { parsePlan } from "../../src/harness/defaults/planning";

describe("run deliverable intent", () => {
	it("classifies implementation, operation, and answer asks by requested end product", () => {
		expect(inferRunIntent("improve the Excel reader and support formula values", { writable: true })).toBe("implementation");
		expect(inferRunIntent("run the test suite and report failures", { writable: true })).toBe("operation");
		expect(inferRunIntent("explore the repository and explain the architecture", { writable: true })).toBe("answer");
	});

	it("implementation wins mixed analysis-plus-change asks", () => {
		expect(inferRunIntent("analyze the failure and fix it", { writable: true })).toBe("implementation");
	});

	it("parses planner-supplied deliverable intent", () => {
		const parsed = parsePlan(JSON.stringify({
			deliverable: "answer",
			tasks: [{ id: "t1", title: "Survey", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Read the workspace files" }] }],
		}));
		expect(parsed?.intent).toBe("answer");
	});
});
