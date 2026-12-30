import { describe, expect, it } from "vitest";
import { parseCompletionCheck, type SessionEvent } from "../../src/harness/core/contracts";
import { project } from "../../src/harness/core/projections";
import { auditFailure, fileInvocation, literalSources, testDiagnosis } from "../../src/harness/verification/integrity";
import { runCheckOutcome } from "../../src/harness/tools/completionChecks";

describe("verification integrity", () => {
	it.each(["with no options", "(no --format)", "(no sort/top)", "without flags"])("removes %s only after known file operands", (note) => {
		for (const exe of ["x.Main", "transform.py", "report.js"]) {
			const command = `build && run ${exe} inputs/a.tsv b.json`;
			const raw = `${command} ${note}`;
			const files = ["inputs/a.tsv", "b.json"];
			expect(fileInvocation(raw, exe, files, "")).toBe(command);
			expect(fileInvocation(raw, exe, files, raw)).toBe(raw);
			expect(fileInvocation(raw, exe, [], "")).toBe(raw);
			for (const suffix of [`"${note}"`, `${note} | head`, `-- ${note}`, `'title ${note}'`]) {
				const literal = command + " " + suffix;
				expect(fileInvocation(literal, exe, files, "")).toBe(literal);
			}
		}
	});
	it("records each assertion independently and ignores model-supplied provenance", () => {
		const check = { kind: "run" as const, command: "node app.js", expect: ["total 25", "ready", "HTTP 422"] };
		const sources = literalSources(check, "print ready", ["total 25"]);
		expect(sources).toEqual(["derived", "request", "proposal"]);
		const stored = { ...check, sources, message: { has: ["bad input"], number: 4 } };
		expect(parseCompletionCheck(stored, "input")).toEqual(check);
		expect(parseCompletionCheck(stored, "event", true)).toEqual(stored);
		expect(auditFailure(stored, ["HTTP 422"])).toContain("unconfirmed");
		expect(auditFailure(stored, ["total 25"])).toBeUndefined();
		expect(runCheckOutcome(stored, true, "total 25 ready").ok).toBe(false);
	});
	it("distinguishes repeated fixture and process failures from new failures", () => {
		const fixture = "FileNotFoundError: input.json";
		const stopped = "The test process ended before reporting";
		expect(testDiagnosis(fixture, fixture)).toContain("working directory");
		expect(testDiagnosis(stopped, stopped)).toContain("exit status");
		expect(testDiagnosis(fixture, stopped)).toBeUndefined();
		expect(testDiagnosis(fixture, "FileNotFoundError: old.json")).toBeUndefined();
	});
	it("a busy check cannot evict another check of the same command", () => {
		const events = [{ type: "requirements.set", requirements: [{ id: "r1", text: "go" }], keyed: true },
			...Array.from({ length: 46 }, (_, i) => ({ type: "check.result", taskId: "t", check: i ? 1 : 0, command: "go test", ok: i > 0, detail: "result" }))];
		const state = project(events.map((event, seq) => ({ ...event, seq: seq + 1, at: 0, runId: "r" })) as SessionEvent[]);
		expect(state.requirements?.checkHistory?.filter((h) => h.key === "t#0")).toHaveLength(1);
		expect(state.requirements?.checkHistory?.filter((h) => h.key === "t#1")).toHaveLength(40);
	});
});

describe("structured run output", () => {
	const check = { kind: "run" as const, command: "python report.py", expect: ['{"page":1,"records":["A","B"]}'] };
	it("compares complete JSON objects independently of key order and preserves array order and string case", () => {
		const good = '{"records": ["A", "B"], "page": 1}';
		expect(runCheckOutcome(check, true, good).ok).toBe(true);
		expect(runCheckOutcome(check, false, good).ok).toBe(false);
		expect(runCheckOutcome(check, true, '{"page":1,"records":["a","B"]}').ok).toBe(false);
		expect(runCheckOutcome(check, true, '{"page":1,"records":["B","A"]}').ok).toBe(false);
	});
	it("keeps text fragments and large identifiers distinct", () => {
		expect(runCheckOutcome({ ...check, expect: ["READY"] }, true, "server ready").ok).toBe(true);
		expect(runCheckOutcome({ ...check, expect: ['{"id":9007199254740993}'] }, true, '{"id":9007199254740992}').ok).toBe(false);
	});
});

it("replaces only proposal literals on the precise independently specified invocation", async () => {
	const { groundedCheck } = await import("../../src/harness/verification/integrity");
	const check = { kind: "run" as const, command: "node report.js a", expect: ["required", "guessed", "known"], sources: ["request" as const, "proposal" as const, "derived" as const] };
	const host = { checks: [{ id: "example", requirement: "r1", scope: "a", domain: "values" as const, revision: () => "fixture",
		invocation: { command: check.command, expectedOutput: ["actual"], exitCode: 0 }, assertions: [{ field: "value", rule: { kind: "equal" as const, expected: "actual" } }] }], providers: {} };
	expect(groundedCheck(check, "r1", host).expect).toEqual(["required", "known", "actual"]);
	expect(groundedCheck(check, "r2", host)).toBe(check);
	const other = { ...check, command: "node report.js b" };
	expect(groundedCheck(other, "r1", host)).toBe(other);
});
