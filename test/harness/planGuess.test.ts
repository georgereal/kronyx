/** What only the plan expected is no verdict: the model sees both texts and compares them with the request. */
import { describe, expect, it } from "vitest";
import { exitGuess, literalSources } from "../../src/harness/verification/integrity";
import { judgeCheck, judgeRequirement, lackedIn, PLAN_GUESS, runCheckOutcome, type CheckContext } from "../../src/harness/tools/completionChecks";
import type { CompletionCheck } from "../../src/harness/core/contracts/tasks";

type Run = Extract<CompletionCheck, { kind: "run" }>;
const REQUEST = 'Print the total. An empty file prints "no rows".';
const sourced = (c: Run, derived: string[] = []): Run => ({ ...c, sources: literalSources(c, REQUEST, derived), ...(exitGuess(c, REQUEST) ? { exitGuess: true as const } : {}) });
const check = (o: Partial<Run>): Run => sourced({ kind: "run", command: "node report.js a.txt", expect: [], ...o });

describe("the outcome of a run", () => {
	it("only the plan's text missing is a guess, in words that say whose it is", () => {
		const r = runCheckOutcome(check({ expect: ["Total: 25 EUR"] }), true, "total 25");
		expect(r).toMatchObject({ ok: false, guess: true });
		expect(r.reason).toBe('your plan expected "Total: 25 EUR", which the request does not state; the program did not print it');
		expect(lackedIn(r.reason)).toBe("");
	});
	it("a text the request states, or the harness worked out, is still a failure", () => {
		expect(runCheckOutcome(check({ expect: ["no rows"] }), true, "")).toMatchObject({ ok: false, reason: 'output lacks "no rows"' });
		expect(runCheckOutcome(sourced({ kind: "run", command: "x", expect: ["total 25"] }, ["total 25"]), true, "total 24").guess).toBeUndefined();
		expect(runCheckOutcome(check({ expect: ["a,1"], lines: ["a,1"] }), true, "a,2").guess).toBeUndefined();
	});
	it("beside a real failure the guess is named as the plan's, and is not among what is missing", () => {
		const r = runCheckOutcome(check({ expect: ["no rows", "Bye"] }), true, "hello");
		expect(r.guess).toBeUndefined();
		expect(r.reason).toBe('output lacks "no rows"; your plan also expected "Bye", which the request does not state');
		expect(lackedIn(r.reason)).toBe('"no rows"');
		expect(runCheckOutcome(check({ expect: ["Bye"] }), false, "Error: boom", 1).reason).toMatch(/^it failed \(non-zero exit\); your plan also expected/);
	});
	it("a failure exit the request does not speak of is a guess too", () => {
		expect(runCheckOutcome(check({ exit: "nonzero" }), true, "total 0", 0)).toMatchObject({ ok: false, guess: true, reason: `${PLAN_GUESS}a failure exit, which the request does not state; it exited 0` });
		expect(exitGuess({ kind: "run", command: "x", expect: [], exit: "nonzero" }, "A missing file is an error.")).toBe(false);
	});
	it("a check without recorded sources (an older log) is judged as before", () => {
		expect(runCheckOutcome({ kind: "run", command: "x", expect: ["Bye"] }, true, "hello")).toEqual({ ok: false, reason: 'output lacks "Bye"' });
	});
});

describe("the verdict", () => {
	const TEST = "test/report.test.js";
	const ctx = (o: Partial<CheckContext>): CheckContext => ({
		runs: [{ seq: 5, command: "npm test", ok: true, output: "# tests 2\n# pass 2\n# fail 0", masked: false }], lastEditSeq: 3,
		readFile: (f: string) => (f === TEST ? "import test from 'node:test';\ntest('a', () => { assert.equal(1, 1); });" : undefined),
		runResult: () => ({ seq: 6, ok: false, guess: true, detail: `${PLAN_GUESS}"Bye", which the request does not state; the program did not print it\nhello` }),
		writtenTests: [TEST], testsAsked: false, hasTestCommand: true, ...o,
	}) as CheckContext;
	const judge = (o: Partial<CheckContext>) => judgeCheck({ id: "t1" }, 0, check({ expect: ["Bye"] }), ctx(o));
	it("is open until the model has compared, never unmet", () => {
		expect(judge({})).toMatchObject({ status: "open", reason: expect.stringContaining(PLAN_GUESS) });
	});
	it("then the project's tests decide, and only them", () => {
		expect(judge({ saidRight: () => "requirement" }).status).toBe("met");
		expect(judge({ saidRight: () => "requirement", lastEditSeq: 9 }).status).toBe("open");
		expect(judge({ saidRight: () => "requirement", testsAsked: true, writtenTests: [] }).status).toBe("open");
	});
	it("a text answered for another task is out of the way, but the requirement itself is still compared", () => {
		expect(judge({ saidRight: () => "text", workedOn: () => true }).status).toBe("met");
		const v = judge({ saidRight: () => "text", workedOn: () => false });
		expect(v.status).toBe("open");
		expect(v.reason).not.toContain(PLAN_GUESS);
	});
	it("a guess holds nothing open that another check shows", () => {
		const tasks = [{ id: "t1", covers: ["r1"], status: "in_progress" as const, checks: [check({ expect: ["Bye"] }), { kind: "test" as const, file: TEST, name: "*" }] }];
		expect(judgeRequirement({ id: "r1", checks: [], text: "Print the total." }, tasks, ctx({})).status).toBe("met");
		expect(judgeRequirement({ id: "r1", checks: [], text: "Print the total." }, tasks, ctx({ runs: [] })).status).toBe("open");
	});
});
