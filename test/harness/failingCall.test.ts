import { describe, expect, it } from "vitest";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import type { SessionEvent } from "../../src/harness/core/contracts/events";
import { initialState, reduce } from "../../src/harness/core/projections";

const MAIN = "src/main/java/x/Main.java";
const TEST = "src/test/java/x/MainTest.java";
const SRC = `package x;
class MainTest {
	static Result run(String... args) { return new Result(new ProcessBuilder(cmd(args)).start()); }
	@Test
	void top() {
		Result r = run("a.csv", "--top=2");
		assertEquals("big", r.rows.get(0));
	}
}`;
const RED = "tool error: exit 1\n[ERROR] Tests run: 3, Failures: 1, Errors: 0\n[ERROR] x.MainTest.top -- Time elapsed: 0.1 s <<< FAILURE!\norg.opentest4j.AssertionFailedError: expected: <big> but was: <small>\n\tat x.MainTest.top(MainTest.java:7)";

/** Two program requirements with run checks, and one failing test of the run's own. */
function next(o: { r2: "met" | "unmet"; tests?: boolean }) {
	let seq = 0;
	const evs: SessionEvent[] = [];
	const ev = (e: object) => evs.push({ ...e, seq: ++seq, at: seq, runId: "r" } as SessionEvent);
	const call = (callId: string, name: string, input: object, ok: boolean, output: string) => {
		ev({ type: "model.response", text: "", toolCalls: [{ callId, name, input }] });
		ev({ type: "tool.requested", callId, name, input });
		ev({ type: "tool.finished", callId, name, ok, output });
	};
	ev({ type: "user.input", text: "go" });
	const check = (id: string, args: string) => ({ kind: "run", command: `java -cp target/classes x.Main ${args}`, expect: ["big"], for: id });
	const task = (id: string, covers: string[], checks: object[], path: string) => ev({ type: "task.created", task: { id, title: id, acceptance: { kind: "none" }, dependsOn: [], covers, checks, status: "pending", evidence: [], runId: "r", steps: [{ id: `${id}s`, text: `Write ${path}`, status: "pending", callIds: [], signal: { tool: "write_file", path } }] } });
	task("t1", ["r1", "r2"], [check("r1", "a.csv"), check("r2", "a.csv --sort=size --top=2")], MAIN);
	task("t2", ["r3"], [], TEST);
	ev({ type: "requirements.set", keyed: true, requirements: [
		{ id: "r1", text: "Rows are read and the count of dropped rows is reported", checks: [], protectedFiles: [] },
		{ id: "r2", text: "--sort=size prints the largest first; --top=N keeps the first N of them", checks: [], protectedFiles: [] },
		{ id: "r3", text: "Add JUnit tests", checks: [], protectedFiles: [] },
	] });
	call("w1", "write_file", { path: MAIN, content: "package x;\nclass Main {}" }, true, `Wrote ${MAIN}`);
	call("w2", "write_file", { path: TEST, content: SRC }, true, `Wrote ${TEST}`);
	ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true, output: "" });
	ev({ type: "check.result", taskId: "t1", check: 0, command: check("r1", "a.csv").command, ok: true, detail: "" });
	ev({ type: "requirement.status", id: "r1", status: "met", reason: "shown" });
	ev({ type: "requirement.status", id: "r2", status: o.r2, reason: "x" });
	if (o.tests) call("t", "run_command", { command: "mvn -q test 2>&1" }, false, RED);
	const st = evs.reduce(reduce, initialState());
	return nextMoveLine(st, toolInputsByCallId(st), "r")!;
}

describe("nemotron adv-focus-r26", () => {
	it("a failing test, the program shown right: Next holds the test's call and the options it leaves out", () => {
		const line = next({ r2: "met", tests: true });
		expect(line).toMatch(/^Next: the test run/);
		expect(line).toContain('top runs the program at line 6: `Result r = run("a.csv", "--top=2");`');
		expect(line).toContain("It passes only `--top`, not `--sort`");
		expect(line).toContain('r2 says: "--sort=size prints the largest first');
	});

	it("says nothing about the test's call while the program is not shown right", () => {
		expect(next({ r2: "unmet", tests: true })).not.toContain("runs the program at line");
	});
});
