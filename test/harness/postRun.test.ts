import { describe, expect, it } from "vitest";
import { runChecks } from "../../eval/postRun";
import type { SessionEvent } from "../../src/harness/core/contracts/events";

const ev = (e: Record<string, unknown>) => e as unknown as SessionEvent;

function run(extra: SessionEvent[]): ReturnType<typeof runChecks> {
	return runChecks({
		events: [
			ev({ type: "harness.control", control: { ruleSet: { id: "default", version: 9, hash: "abc" } } }),
			ev({ type: "run.status", status: "completed" }),
			...extra,
		],
	});
}

describe("post-run checks", () => {
	it("catches a rerun refused after a green verification with no write between (the v22 signature)", () => {
		const checks = run([
			ev({ type: "tool.requested", callId: "c1", name: "run_command" }),
			ev({ type: "shell.plan", callId: "c1", command: "mvn -q test", roles: [{ text: "mvn -q test", role: "verify", writes: [], scratch: [] }] }),
			ev({ type: "tool.finished", callId: "c1", name: "run_command", ok: true, output: "exit 0" }),
			ev({ type: "tool.requested", callId: "c2", name: "run_command" }),
			ev({ type: "shell.plan", callId: "c2", command: "mvn -q test", roles: [{ text: "mvn -q test", role: "verify", writes: [], scratch: [] }] }),
			ev({ type: "tool.finished", callId: "c2", name: "run_command", ok: false, output: "Refused by implementation.verify-before-reconstruction: This verification already failed" }),
		]);
		expect(checks.find((c) => c.id === "tools.no-refusal-after-green")?.pass).toBe(false);
	});

	it("does not flag a refusal after a failure, or after a write", () => {
		const refusal = (callId: string) => [
			ev({ type: "tool.requested", callId, name: "run_command" }),
			ev({ type: "shell.plan", callId, command: "mvn -q test", roles: [{ text: "mvn -q test", role: "verify", writes: [], scratch: [] }] }),
			ev({ type: "tool.finished", callId, name: "run_command", ok: false, output: "Refused by implementation.verify-before-reconstruction: x" }),
		];
		const failedBefore = run([
			ev({ type: "tool.requested", callId: "f", name: "run_command" }),
			ev({ type: "shell.plan", callId: "f", command: "mvn -q test", roles: [{ text: "mvn -q test", role: "verify", writes: [], scratch: [] }] }),
			ev({ type: "tool.finished", callId: "f", name: "run_command", ok: false, output: "exit 1" }),
			...refusal("r"),
		]);
		expect(failedBefore.find((c) => c.id === "tools.no-refusal-after-green")?.pass).toBe(true);
		const writtenBetween = run([
			ev({ type: "tool.requested", callId: "g", name: "run_command" }),
			ev({ type: "shell.plan", callId: "g", command: "mvn -q test", roles: [{ text: "mvn -q test", role: "verify", writes: [], scratch: [] }] }),
			ev({ type: "tool.finished", callId: "g", name: "run_command", ok: true, output: "exit 0" }),
			ev({ type: "tool.requested", callId: "w", name: "write_file" }),
			ev({ type: "tool.finished", callId: "w", name: "write_file", ok: true, output: "ok" }),
			...refusal("r2"),
		]);
		expect(writtenBetween.find((c) => c.id === "tools.no-refusal-after-green")?.pass).toBe(true);
	});

	it("marks command checks not applicable on a log that predates shell.plan", () => {
		const checks = run([]);
		expect(checks.find((c) => c.id === "commands.planned")?.applicable).toBe(false);
	});
});

describe("functional evals", () => {
	it("a scenario with no functional checks says so instead of passing silently", async () => {
		const { runChecks } = await import("../../eval/postRun");
		const checks = runChecks({ events: [], scenarioId: "no-such-scenario", workspace: __dirname });
		const fn = checks.find((c) => c.id === "functional.registered");
		expect(fn?.applicable).toBe(false);
		expect(checks.some((c) => c.category === "functional" && c.kind === "functional")).toBe(false);
	});
	it("the CSV-input scenario runs the program, and a workspace that cannot build fails one check saying so", async () => {
		const { runChecks } = await import("../../eval/postRun");
		const checks = runChecks({ events: [], scenarioId: "threadestimator-csv-input", workspace: __dirname });
		const fn = checks.filter((c) => c.kind === "functional");
		expect(fn.map((c) => c.id)).toEqual(["functional.program builds and runs"]);
		expect(fn[0]).toMatchObject({ pass: false });
	}, 300_000);

	it("a completed run whose functional checks fail is flagged as completed-not-done", async () => {
		const { runChecks } = await import("../../eval/postRun");
		const checks = runChecks({ events: [ev({ type: "run.status", status: "completed" })], scenarioId: "threadestimator-csv-input", workspace: __dirname });
		expect(checks.find((c) => c.id === "stop.completed-not-done")).toMatchObject({ applicable: true, pass: false });
	}, 300_000);
});

describe("post-run diagnosis: notes are facts, refusals are earned, limit stops ask", async () => {
	const { diagnosisChecks, FIXED_IN_BUILD } = await import("../../eval/postRunDiagnosis");
	let seq = 0;
	const e = (x: Record<string, unknown>) => ev({ seq: ++seq, ...x });
	const control = (buildId: number) => e({ type: "harness.control", control: { provenance: { buildId: String(buildId) } } });
	const NEW = FIXED_IN_BUILD["notes.api-gap-real"]! + 1;
	const OLD = FIXED_IN_BUILD["stop.limit-asks"]! - 1;
	const write = (callId: string, p: string, content: string) => [
		e({ type: "tool.requested", callId, name: "write_file", input: { path: p, content } }),
		e({ type: "tool.finished", callId, name: "write_file", ok: true, output: "ok" }),
	];
	const build = (callId: string, ok: boolean, output: string) => [
		e({ type: "tool.requested", callId, name: "run_command", input: { command: "mvn -q compile" } }),
		e({ type: "tool.finished", callId, name: "run_command", ok, output }),
	];
	const OWN_ERRORS = "[ERROR] /ws/src/A.java:[3,9] cannot find symbol\n  symbol:   variable length\n  location: variable rest of type java.lang.String\n[ERROR] /ws/src/A.java:[4,9] incompatible types: java.lang.String[] cannot be converted to java.lang.String";
	const get = (checks: ReturnType<typeof diagnosisChecks>, id: string) => checks.find((c) => c.id === id)!;

	it("fails a lookup note on a build whose errors are the model's own code, on a build that has the fix", () => {
		const events = [control(NEW), ...write("w", "src/A.java", "package p;\nclass A {}"), ...build("b", false, OWN_ERRORS), e({ type: "steer.note", rule: "research.suggest", text: "…" })];
		expect(get(diagnosisChecks(events), "notes.api-gap-real")).toMatchObject({ kind: "harness", applicable: true, pass: false });
	});

	it("measures the same defect on an older run without failing it", () => {
		const events = [control(OLD), ...write("w", "src/A.java", "package p;\nclass A {}"), ...build("b", false, OWN_ERRORS), e({ type: "steer.note", rule: "research.suggest", text: "…" })];
		const c = get(diagnosisChecks(events), "notes.api-gap-real");
		expect(c).toMatchObject({ kind: "audit", pass: false });
		expect(c.detail).toContain("predates the fix");
	});

	it("flags an own type named as unconfirmed, and an evidence refusal for a file written before a passing check", () => {
		const events = [
			control(NEW),
			...write("w", "src/Repo.java", "package p;\nrecord Repo(String url) {}"),
			e({ type: "steer.note", rule: "implementation.symbol-grounding", text: "This write references Repo — no language-intelligence call …" }),
			e({ type: "verifier.result", ok: true }),
			e({ type: "tool.requested", callId: "u", name: "task_update", input: {} }),
			e({ type: "tool.finished", callId: "u", name: "task_update", ok: false, output: 's1 "Write Repo" (needs write_file src/Repo.java)' }),
		];
		const checks = diagnosisChecks(events);
		expect(get(checks, "notes.own-type-unflagged").pass).toBe(false);
		expect(get(checks, "steps.write-evidence").pass).toBe(false);
	});

	it("passes a token-ceiling stop that asked, and fails one that paused without asking", () => {
		const asked = [control(NEW), e({ type: "model.response" }), e({ type: "user.question", about: "continue", questions: [{ question: "Continue?" }] }), e({ type: "run.status", status: "paused", reason: "budget: 3000k input tokens" })];
		const silent = [control(NEW), e({ type: "model.response" }), e({ type: "run.status", status: "paused", reason: "budget: 3000k input tokens" })];
		expect(get(diagnosisChecks(asked), "stop.limit-asks").pass).toBe(true);
		expect(get(diagnosisChecks(silent), "stop.limit-asks")).toMatchObject({ kind: "harness", pass: false });
	});

	it("fails a test-conflict note built on an assertion message", () => {
		const events = [control(NEW), e({ type: "steer.note", rule: "implementation.test-conflict", text: 'Change your new expectations to match:\n  - src/T.java:108: assertTrue(a > b, "512KB should come before 2KB");' })];
		expect(get(diagnosisChecks(events), "notes.test-conflict-real").pass).toBe(false);
	});
});

describe("refusal after green ignores masked exits", () => {
	it("a masked 'pass' followed by a refusal is not a refusal after green", () => {
		const checks = run([
			ev({ type: "tool.requested", callId: "c1", name: "run_command" }),
			ev({ type: "shell.plan", callId: "c1", command: 'mvn -o test | head -30; echo "done"', roles: [{ text: "mvn -o test", role: "verify", writes: [], scratch: [] }] }),
			ev({ type: "tool.finished", callId: "c1", name: "run_command", ok: true, output: "Tests run: 3, Failures: 1\ndone" }),
			ev({ type: "tool.requested", callId: "c2", name: "run_command" }),
			ev({ type: "shell.plan", callId: "c2", command: "mvn -o test", roles: [{ text: "mvn -o test", role: "verify", writes: [], scratch: [] }] }),
			ev({ type: "tool.finished", callId: "c2", name: "run_command", ok: false, output: "Refused by implementation.verify-before-reconstruction: x" }),
		]);
		expect(checks.find((c) => c.id === "tools.no-refusal-after-green")?.pass).toBe(true);
	});
});

it("the harness's own later test run counts as the last one", () => {
	const red = [ev({ type: "tool.requested", callId: "c1", name: "run_command", input: { command: "mvn -q test" } }), ev({ type: "tool.finished", callId: "c1", name: "run_command", ok: false, output: "exit 1" })];
	const last = (extra: SessionEvent[]) => run([...red, ...extra]).find((c) => c.id === "tests.last-run-green")!.pass;
	expect(last([])).toBe(false);
	expect(last([ev({ type: "verifier.result", taskId: "t1", ok: true, detail: "the harness ran `mvn test`: all tests pass" })])).toBe(true);
	expect(last([ev({ type: "verifier.result", taskId: "t1", ok: true, detail: "passed: java x.Main a.csv\nrow" })])).toBe(false);
});
