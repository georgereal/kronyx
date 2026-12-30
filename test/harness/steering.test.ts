import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { HookRule } from "../../src/harness/core/contracts";
import { emptyLedger } from "../../src/harness/core/taskLedger";
import { builtinRules, SteeringError, SteeringRegistry, type SteerContext } from "../../src/harness/defaults/steering";

const beforeTool = (call = { callId: "c", name: "read", input: {} }): SteerContext["beforeTool"] => ({ call, ledger: emptyLedger(), outcomes: {} });
const rule = (id: string, order: number, decide: () => unknown): HookRule<unknown> => ({ id, point: "beforeTool", order, decide: decide as HookRule<unknown>["decide"] });

describe("steering registry", () => {
	it("runs rules in order and keeps every note", async () => {
		const reg = new SteeringRegistry();
		reg.add("beforeTool", rule("second", 20, () => ({ kind: "note", text: "b" })));
		reg.add("beforeTool", rule("first", 10, () => ({ kind: "note", text: "a" })));
		const result = await reg.run("beforeTool", beforeTool());
		expect(result.verdict).toEqual({ kind: "allow" });
		expect(result.notes).toEqual([
			{ rule: "first", text: "a" },
			{ rule: "second", text: "b" },
		]);
	});

	it("lets deny override ask and allow regardless of order", async () => {
		const reg = new SteeringRegistry();
		reg.add("beforeTool", rule("asks", 1, () => ({ kind: "ask", question: "ok?" })));
		reg.add("beforeTool", rule("denies", 9, () => ({ kind: "deny", reason: "no" })));
		reg.add("beforeTool", rule("allows", 0, () => ({ kind: "allow" })));
		const result = await reg.run("beforeTool", beforeTool());
		expect(result.verdict).toEqual({ kind: "deny", rule: "denies", reason: "no" });
	});

	it("treats ask as the verdict when nothing denies", async () => {
		const reg = new SteeringRegistry();
		reg.add("beforeTool", rule("asks", 1, () => ({ kind: "ask", question: "run it?" })));
		expect((await reg.run("beforeTool", beforeTool())).verdict).toEqual({ kind: "ask", rule: "asks", question: "run it?" });
	});

	it("only runs rules registered at the requested point", async () => {
		const reg = new SteeringRegistry();
		reg.add("onStop", rule("elsewhere", 0, () => ({ kind: "deny", reason: "never" })));
		expect((await reg.run("beforeTool", beforeTool())).verdict).toEqual({ kind: "allow" });
	});

	it("wraps a throwing rule in SteeringError naming the rule", async () => {
		const reg = new SteeringRegistry();
		reg.add("beforeTool", rule("broken", 0, () => {
			throw new Error("boom");
		}));
		const err = await reg.run("beforeTool", beforeTool()).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(SteeringError);
		expect((err as SteeringError).message).toMatch(/broken.*boom/);
	});

	it("rejects a duplicate rule id and can unregister a rule", async () => {
		const reg = new SteeringRegistry();
		const off = reg.add("beforeTool", rule("once", 0, () => ({ kind: "allow" })));
		expect(() => reg.add("beforeTool", rule("once", 1, () => ({ kind: "allow" })))).toThrow(/already registered/);
		off();
		expect(reg.ids("beforeTool")).toEqual([]);
	});
});

describe("plan.discipline rule", () => {
	const rule = () => builtinRules().find((r) => r.rule.id === "plan.discipline")!.rule as HookRule<SteerContext["beforeTool"]>;
	const attachments = ["plans/threadestimator-new-features.md"];
	const ctx = (name: string, input: unknown, withAttachments = true): SteerContext["beforeTool"] => ({
		call: { callId: "c", name, input },
		ledger: emptyLedger(),
		outcomes: {},
		...(withAttachments ? { attachments } : {}),
	});

	it("is inactive without attachments", async () => {
		const r = rule();
		expect(await r.decide(ctx("list_plans", {}, false))).toEqual({ kind: "allow" });
		expect(await r.decide(ctx("read_plan", { slug: "other-plan" }, false))).toEqual({ kind: "allow" });
	});

	it("advises once on the first plan-space call, then refuses", async () => {
		const r = rule();
		const first = await r.decide(ctx("list_plans", {}));
		expect(first).toMatchObject({ kind: "note" });
		expect(first.kind === "note" && first.text).toContain("threadestimator-new-features.md");
		// the goose chase continues after the warning — refused
		expect(await r.decide(ctx("read_plan", { slug: "some-other-plan" }))).toMatchObject({ kind: "deny" });
		expect(await r.decide(ctx("list_plans", {}))).toMatchObject({ kind: "deny" });
	});

	it("permits re-reading the attached document itself, always", async () => {
		const r = rule();
		await r.decide(ctx("list_plans", {})); // consume the one advisory
		expect(await r.decide(ctx("read_plan", { slug: "threadestimator-new-features" }))).toEqual({ kind: "allow" });
		expect(await r.decide(ctx("read_file", { path: "plans/threadestimator-new-features.md" }))).toEqual({ kind: "allow" });
	});

	it("governs reads of other plan documents but never ordinary files", async () => {
		const r = rule();
		await r.decide(ctx("list_plans", {})); // consume the one advisory
		expect(await r.decide(ctx("read_file", { path: "plans/older-plan.md" }))).toMatchObject({ kind: "deny" });
		expect(await r.decide(ctx("read_file", { path: "src/main/App.java" }))).toEqual({ kind: "allow" });
		expect(await r.decide(ctx("search_files", { query: "x" }))).toEqual({ kind: "allow" });
	});
});

describe("list.repeat rule", () => {
	const rule = () => builtinRules().find((r) => r.rule.id === "list.repeat")!.rule as HookRule<SteerContext["beforeTool"]>;
	const lctx = (input: unknown): SteerContext["beforeTool"] => ({ call: { callId: "c", name: "list_files", input }, ledger: emptyLedger(), outcomes: {} });

	it("denies a repeat of the same path+recursive listing, allows variations", async () => {
		const r = rule();
		expect(await r.decide(lctx({ path: "." }))).toEqual({ kind: "allow" });
		// Same listing requested again — max_entries doesn't change a flat result.
		const denied = await r.decide(lctx({ path: ".", max_entries: 3000 }));
		expect(denied).toMatchObject({ kind: "deny" });
		expect(denied.kind === "deny" && denied.reason).toContain("recursive");
		// A recursive listing or a different path is a different call.
		expect(await r.decide(lctx({ path: ".", recursive: true }))).toEqual({ kind: "allow" });
		expect(await r.decide(lctx({ path: "src" }))).toEqual({ kind: "allow" });
		// Other tools pass through.
		expect(await r.decide(beforeTool({ callId: "c", name: "read_file", input: {} }))).toEqual({ kind: "allow" });
	});

	it("re-allows a listing after a mutating call may have changed it", async () => {
		const r = rule();
		await r.decide(lctx({ path: "." }));
		expect(await r.decide(lctx({ path: "." }))).toMatchObject({ kind: "deny" });
		// A write between the two lists makes the re-list legitimate again.
		await r.decide(beforeTool({ callId: "w", name: "write_file", input: { path: "a.ts" } }));
		expect(await r.decide(lctx({ path: "." }))).toEqual({ kind: "allow" });
		// A task-board call does not reset it.
		await r.decide(beforeTool({ callId: "t", name: "task_step_update", input: {} }));
		expect(await r.decide(lctx({ path: "." }))).toMatchObject({ kind: "deny" });
	});

	it("leaves other reads alone — the read cache dedupes them", async () => {
		const r = rule();
		const rctx = (input: unknown): SteerContext["beforeTool"] => ({ call: { callId: "c", name: "read_file", input }, ledger: emptyLedger(), outcomes: {} });
		expect(await r.decide(rctx({ path: "package.json" }))).toEqual({ kind: "allow" });
		expect(await r.decide(rctx({ path: "package.json" }))).toEqual({ kind: "allow" });
	});
});


describe("step.grounding evidence classes", () => {
	const rule = () => builtinRules({ writable: true }).find((r) => r.rule.id === "step.grounding")!.rule as HookRule<SteerContext["beforeTool"]>;
	const ledgerWith = (step: { id: string; text: string; signal?: { tool: string } }) => {
		const ledger = emptyLedger();
		ledger.tasks["t1"] = {
			id: "t1", title: "task", status: "in_progress", acceptance: { kind: "none" }, dependsOn: [], evidence: [],
			steps: [{ id: step.id, text: step.text, status: "in_progress", ...(step.signal ? { signal: step.signal as never } : {}) }],
		} as never;
		ledger.order.push("t1");
		return ledger;
	};
	const ctx = (ledger: ReturnType<typeof ledgerWith>, callIds: string[], shapes: Record<string, "write" | "command">): SteerContext["beforeTool"] => ({
		call: { callId: "c", name: "task_step_update", input: { taskId: "t1", stepId: "s1", status: "done", callIds } },
		ledger, outcomes: {}, callShapes: shapes,
	});

	it("refuses implementation steps proven only by reads", async () => {
		const r = rule();
		const ledger = ledgerWith({ id: "s1", text: "Implement the divide function in calculator.js" });
		const denied = await r.decide(ctx(ledger, ["c1", "c2"], {}));
		expect(denied).toMatchObject({ kind: "deny" });
		expect(denied.kind === "deny" && denied.reason).toContain("implementation");
		// write evidence in the window closes it
		expect(await r.decide(ctx(ledger, ["c1"], { c1: "write" }))).toEqual({ kind: "allow" });
		// command evidence also satisfies mutation
		expect(await r.decide(ctx(ledger, ["c1"], { c1: "command" }))).toEqual({ kind: "allow" });
	});

	it("enforces write-signaled and run-signaled steps by class", async () => {
		const r = rule();
		const wl = ledgerWith({ id: "s1", text: "write the file", signal: { tool: "write_file" } });
		expect(await r.decide(ctx(wl, ["c1"], { c1: "command" }))).toMatchObject({ kind: "deny" });
		expect(await r.decide(ctx(wl, ["c1"], { c1: "write" }))).toEqual({ kind: "allow" });
		const rl = ledgerWith({ id: "s1", text: "run tests", signal: { tool: "run_command" } });
		expect(await r.decide(ctx(rl, ["c1"], { c1: "write" }))).toMatchObject({ kind: "deny" });
		expect(await r.decide(ctx(rl, ["c1"], { c1: "command" }))).toEqual({ kind: "allow" });
	});

	it("a shell call observed to write files is write evidence (r28: a heredoc rewrite was called 'all reads')", async () => {
		const r = rule();
		const wl = ledgerWith({ id: "s1", text: "write the file", signal: { tool: "write_file" } });
		const observed = (callIds: string[], written: string[]): SteerContext["beforeTool"] => ({ ...ctx(wl, callIds, { c1: "command" }), observedWriteCalls: new Set(written) });
		expect(await r.decide(observed(["c1"], ["c1"]))).toEqual({ kind: "allow" });
		// A command that wrote nothing stays command evidence only.
		expect(await r.decide(observed(["c1"], []))).toMatchObject({ kind: "deny" });
	});

	it("leaves analysis steps on the any-evidence floor", async () => {
		const r = rule();
		const ledger = ledgerWith({ id: "s1", text: "Survey the workspace structure" });
		expect(await r.decide(ctx(ledger, ["c1"], {}))).toEqual({ kind: "allow" });
	});

	it("empty-window denials name the proof shape the step expects", async () => {
		const r = rule();
		// investigation step: reads are the proof — the message that would have
		// prevented gemini's board-gaming spiral
		const inv = ledgerWith({ id: "s1", text: "Review the existing implementation" });
		const invDeny = await r.decide(ctx(inv, [], {}));
		expect(invDeny.kind).toBe("deny");
		expect(invDeny.kind === "deny" && invDeny.reason).toContain("read the relevant files");
		// implementation step: writes are the proof
		const imp = ledgerWith({ id: "s1", text: "Implement the rejection report" });
		const impDeny = await r.decide(ctx(imp, [], {}));
		expect(impDeny.kind === "deny" && impDeny.reason).toContain("edits");
		// run-signaled step: the command is the proof
		const run = ledgerWith({ id: "s1", text: "verify with tests", signal: { tool: "run_command" } });
		const runDeny = await r.decide(ctx(run, [], {}));
		expect(runDeny.kind === "deny" && runDeny.reason).toContain("run the command");
	});
});

describe("implementation.verify-before-reconstruction", () => {
	const rules = () => {
		const registered = builtinRules({ writable: true });
		return {
			before: registered.find((r) => r.rule.id === "implementation.verify-before-reconstruction")!.rule as HookRule<SteerContext["beforeTool"]>,
			after: registered.find((r) => r.rule.id === "implementation.verify-before-reconstruction.state")!.rule as HookRule<SteerContext["afterTool"]>,
			failureRepair: registered.find((r) => r.rule.id === "implementation.verify-failure-repair")!.rule as HookRule<SteerContext["afterTool"]>,
			verifySuccess: registered.find((r) => r.rule.id === "implementation.verify-success-next-step")!.rule as HookRule<SteerContext["afterTool"]>,
		};
	};
	const beforeCtx = (name: string, input: unknown, turn: number): SteerContext["beforeTool"] => ({
		call: { callId: `${name}-${turn}`, name, input },
		ledger: emptyLedger(),
		outcomes: {},
		turn,
	});
	const afterCtx = (name: string, input: unknown, ok: boolean, turn: number, output = ""): SteerContext["afterTool"] => ({
		call: { callId: `${name}-${turn}`, name, input },
		ok,
		output,
		ledger: emptyLedger(),
		turn,
	});

	it("refuses post-write reconstruction until a failure-closed verification command runs", async () => {
		const { before, after } = rules();
		await after.decide(afterCtx("write_file", { path: "src/A.java", content: "class A {}" }, true, 1));
		// Same response batch: the model could not yet have seen the steering feedback.
		expect(await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 1))).toEqual({ kind: "allow" });
		// Guidance is a one-time note; the read itself is allowed.
		const guided = await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 2));
		expect(guided).toMatchObject({ kind: "note" });
		expect(guided.kind === "note" && guided.text).toContain("compiled or tested");
		expect(await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 3))).toEqual({ kind: "allow" });
		// A masked compound command is not acceptable evidence: it runs with a note (since nemotron adv-v10-plan-r21) and
		// its exit counts as neither pass nor failure, so the failure-closed run below is still what the rule waits for.
		expect(await before.decide(beforeCtx("run_command", { command: "mvn test; echo done" }, 2))).toMatchObject({ kind: "note" });
		// A failure-closed verification command is allowed, and even a failing run
		// clears the obligation because its errors are the edit specification.
		expect(await before.decide(beforeCtx("run_command", { command: "mvn test" }, 2))).toEqual({ kind: "allow" });
		await after.decide(afterCtx("run_command", { command: "mvn test" }, false, 2));
		// Bounded re-reads per failed-verification cycle: three targeted reads are
		// legitimate repair context; the fourth is substitution and refused.
		expect(await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 3))).toEqual({ kind: "allow" });
		await after.decide(afterCtx("read_file", { path: "src/A.java" }, true, 3));
		expect(await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 4))).toEqual({ kind: "allow" });
		await after.decide(afterCtx("read_file", { path: "src/A.java" }, true, 4));
		expect(await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 5))).toEqual({ kind: "allow" });
		await after.decide(afterCtx("read_file", { path: "src/A.java" }, true, 5));
		// Past the re-read budget the read is answered with a one-time note, then reads proceed.
		const secondRead = await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 6));
		expect(secondRead).toMatchObject({ kind: "note" });
		expect(secondRead.kind === "note" && secondRead.text).toContain("smallest edit");
		expect(await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 7))).toEqual({ kind: "allow" });
		const rerun = await before.decide(beforeCtx("run_command", { command: "mvn test" }, 6));
		expect(rerun).toMatchObject({ kind: "deny" });
		expect(rerun.kind === "deny" && rerun.reason).toContain("no successful edit");
	});

	it("a shell script's observed write to a source file counts as a landed edit (solar adv-v1 T44–T49)", async () => {
		const { before, after } = rules();
		await after.decide(afterCtx("write_file", { path: "src/A.java", content: "class A {}" }, true, 1));
		await after.decide(afterCtx("run_command", { command: "mvn test" }, false, 2));
		expect(await before.decide(beforeCtx("run_command", { command: "mvn test" }, 3))).toMatchObject({ kind: "deny" });
		// A python heredoc rewrites the test file: the shape says "shell", the observer says "write".
		await after.decide({ ...afterCtx("run_command", { command: "python3 - <<'EOF'\nopen(p,'w').write(s)\nEOF" }, true, 3), observedWrites: ["src/test/java/ATest.java"] });
		expect(await before.decide(beforeCtx("run_command", { command: "mvn test" }, 4))).toEqual({ kind: "allow" });
	});

	it("a fixture the failing tests read is a change: the rerun is allowed (csv-input run, 2026-12-27)", async () => {
		const { before, after } = rules();
		await after.decide(afterCtx("write_file", { path: "src/A.java", content: "class A {}" }, true, 1));
		await after.decide(afterCtx("run_command", { command: "mvn -q test 2>&1" }, false, 2));
		await after.decide(afterCtx("write_file", { path: "src/test/resources/repos.csv", content: "a,b" }, true, 3));
		expect(await before.decide(beforeCtx("run_command", { command: "mvn -q test 2>&1" }, 4))).toEqual({ kind: "allow" });
	});

	it("an observed write to a non-source file does not re-arm the rerun", async () => {
		const { before, after } = rules();
		await after.decide(afterCtx("write_file", { path: "src/A.java", content: "class A {}" }, true, 1));
		await after.decide(afterCtx("run_command", { command: "mvn test" }, false, 2));
		await after.decide({ ...afterCtx("run_command", { command: "echo x > notes.txt" }, true, 3), observedWrites: ["notes.txt"] });
		expect(await before.decide(beforeCtx("run_command", { command: "mvn test" }, 4))).toMatchObject({ kind: "deny" });
	});

	it("shell commands after a write are answered with a one-time note, never refused", async () => {
		const { before, after } = rules();
		await after.decide(afterCtx("write_file", { path: "src/A.java", content: "class A {}" }, true, 1));
		const shell = await before.decide(beforeCtx("run_command", { command: "rm -f src/Placeholder.java && cat src/A.java" }, 2));
		expect(shell).toMatchObject({ kind: "note" });
		expect(shell.kind === "note" && shell.text).toContain("compiled or tested");
		expect(await before.decide(beforeCtx("run_command", { command: "cat src/A.java" }, 3))).toEqual({ kind: "allow" });
	});

	it("names the board's acceptance command in the post-write verification refusal", async () => {
		const { before, after } = rules();
		const ledger = {
			order: ["t1"],
			tasks: {
				t1: {
					id: "t1", title: "Implement streaming", acceptance: { kind: "command" as const, command: "mvn -q package && mvn -q test" }, dependsOn: [], status: "in_progress" as const,
					steps: [{ id: "s1", text: "write the reader", status: "pending" as const, callIds: [], signal: { tool: "write_file", path: "src/A.java" } }],
					evidence: [],
				},
			},
			verified: [],
		};
		await after.decide({ ...afterCtx("write_file", { path: "src/A.java", content: "class A {}" }, true, 1), ledger });
		const guided = await before.decide({ ...beforeCtx("read_file", { path: "src/A.java" }, 2), ledger });
		expect(guided).toMatchObject({ kind: "note" });
		expect(guided.kind === "note" && guided.text).toContain("compiled or tested");
	});

	it("rejects empty implementation source files as placeholder progress", async () => {
		const { before } = rules();
		const empty = await before.decide(beforeCtx("write_file", { path: "src/Placeholder.java", content: "" }, 1));
		expect(empty).toMatchObject({ kind: "deny" });
		expect(empty.kind === "deny" && empty.reason).toContain("not implementation progress");
		expect(await before.decide(beforeCtx("write_file", { path: "src/Real.java", content: "class Real {}" }, 1))).toEqual({ kind: "allow" });
	});

	it("does not say the code is unbuilt when the harness has built it (nemotron adv-focus-r37)", async () => {
		const { before, after } = rules();
		await after.decide(afterCtx("write_file", { path: "src/A.java", content: "class A {}" }, true, 1));
		expect(await before.decide({ ...beforeCtx("read_file", { path: "src/A.java" }, 2), builtByHarness: true })).toEqual({ kind: "allow" });
		expect(await before.decide({ ...beforeCtx("run_command", { command: "ls" }, 2), builtByHarness: true })).toEqual({ kind: "allow" });
		expect(await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 2))).toMatchObject({ kind: "note" });
	});

	it("does not create a compile obligation for documentation writes or failed writes", async () => {
		const { before, after } = rules();
		await after.decide(afterCtx("write_file", { path: "docs/readme.md", content: "docs" }, true, 1));
		expect(await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 2))).toEqual({ kind: "allow" });
		await after.decide(afterCtx("write_file", { path: "src/A.java", content: "class A {}" }, false, 2));
		expect(await before.decide(beforeCtx("read_file", { path: "src/A.java" }, 3))).toEqual({ kind: "allow" });
	});

	it("turns a failed verification into a smallest-error repair instruction", async () => {
		const { failureRepair } = rules();
		const output = "[ERROR] /repo/src/A.java:[110,1] class, interface, enum, or record expected\n[ERROR] more";
		const decision = await failureRepair.decide(afterCtx("run_command", { command: "mvn test" }, false, 2, output));
		expect(decision.kind).toBe("note");
		expect(decision.kind === "note" && decision.text).toContain("smallest edit");
		expect(decision.kind === "note" && decision.text).toContain("class, interface, enum, or record expected");
		expect(await failureRepair.decide(afterCtx("run_command", { command: "mvn test" }, true, 3, ""))).toEqual({ kind: "allow" });
	});

	it("integration-progress enforcement arms only after a write plus passing verification, then disarms on integration", async () => {
		const { before, after } = rules();
		const ledger = {
			order: ["t1"],
			tasks: {
				t1: {
					id: "t1", title: "Implement streaming", acceptance: { kind: "command" as const, command: "mvn test" }, dependsOn: [], status: "in_progress" as const,
					steps: [{ id: "s2", text: "Wire ExcelReader.read() through the streaming path", status: "pending" as const, callIds: [], signal: { tool: "edit_file", path: "src/main/java/com/threadestimator/ExcelReader.java" } }],
					evidence: [],
				},
			},
			verified: [],
		};
		const helperInput = { path: "src/main/java/com/threadestimator/XlsxRowStream.java", content: "class XlsxRowStream {}" };
		const integrationInput = { path: "src/main/java/com/threadestimator/ExcelReader.java", edits: [{ old_text: "x", new_text: "y" }] };

		// A baseline compile pass before any implementation write must not arm the
		// gate — helper creation is a legitimate implementation start.
		await after.decide({ ...afterCtx("run_command", { command: "mvn test" }, true, 1), ledger });
		const firstHelper = await before.decide({ ...beforeCtx("write_file", helperInput, 2), ledger });
		expect(firstHelper).toEqual({ kind: "allow" });

		// The helper write lands, then verification passes: the helper compiles, so
		// further helper-only expansion is refused until integration starts.
		await after.decide({ ...afterCtx("write_file", helperInput, true, 2), ledger });
		await after.decide({ ...afterCtx("run_command", { command: "mvn test" }, true, 3), ledger });
		const polish = await before.decide({ ...beforeCtx("write_file", helperInput, 4), ledger });
		// Helper polishing is a note, not a refusal: the change lands and the next target is named.
		expect(polish).toMatchObject({ kind: "note" });
		expect(polish.kind === "note" && polish.text).toContain("ExcelReader.java");
		expect(polish.kind === "note" && polish.text).not.toMatch(/not progress|has not been built/);
		const integration = await before.decide({ ...beforeCtx("edit_file", integrationInput, 4), ledger });
		expect(integration).toEqual({ kind: "allow" });

		// Once the integration write lands, the gate disarms permanently:
		// post-integration repair must be free to edit the helper again.
		await after.decide({ ...afterCtx("edit_file", integrationInput, true, 4), ledger });
		await after.decide({ ...afterCtx("run_command", { command: "mvn test" }, true, 5), ledger });
		const repair = await before.decide({ ...beforeCtx("write_file", helperInput, 6), ledger });
		expect(repair).toEqual({ kind: "allow" });
	});

	it("points a passing verification at the next write-signaled board step", async () => {
		const { verifySuccess } = rules();
		const ledger = {
			order: ["t1"],
			tasks: {
				t1: {
					id: "t1", title: "Implement streaming", acceptance: { kind: "command" as const, command: "mvn test" }, dependsOn: [], status: "in_progress" as const,
					steps: [{ id: "s2", text: "Wire ExcelReader.read() through the streaming path", status: "pending" as const, callIds: [], signal: { tool: "edit_file", path: "src/main/java/com/threadestimator/ExcelReader.java" } }],
					evidence: [],
				},
			},
			verified: [],
		};
		const decision = await verifySuccess.decide({ ...afterCtx("run_command", { command: "mvn test" }, true, 4), ledger });
		expect(decision.kind).toBe("note");
		expect(decision.kind === "note" && decision.text).toContain("ExcelReader.java");
		expect(decision.kind === "note" && decision.text).toContain("smallest integrating edit");
	});

});

describe("implementation.error-trend (PLAN-024 6.2)", () => {
	const rule = () => builtinRules({ writable: true }).find((r) => r.rule.id === "implementation.error-trend")!.rule as HookRule<SteerContext["afterTool"]>;
	const afterCtx = (name: string, input: unknown, ok: boolean, output = ""): SteerContext["afterTool"] => ({
		call: { callId: `${name}-x`, name, input },
		ok,
		output,
		ledger: emptyLedger(),
	});
	const fail = (lines: number) => Array.from({ length: lines }, (_, i) => `[ERROR] src/A.java:[${i + 1},1] cannot find symbol`).join("\n");

	it("stays silent on a single failure and on a passing verification", async () => {
		const r = rule();
		expect(await r.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(1)))).toEqual({ kind: "allow" });
		expect(await r.decide(afterCtx("run_command", { command: "mvn test" }, true, ""))).toEqual({ kind: "allow" });
	});

	it("notes a recurring identical failure", async () => {
		const r = rule();
		await r.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(2)));
		const second = await r.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(2)));
		expect(second.kind).toBe("note");
		expect(second.kind === "note" && second.text).toContain("recurred");
	});

	it("notes a growing failure without blaming the edit for errors a syntax error had hidden", async () => {
		const r = rule();
		await r.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(2)));
		const worse = await r.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(5)));
		expect(worse.kind).toBe("note");
		expect(worse.kind === "note" && worse.text).toContain("does not say the last edit was wrong");
	});

	it("resets the trend once verification passes", async () => {
		const r = rule();
		await r.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(2)));
		await r.decide(afterCtx("run_command", { command: "mvn test" }, true, ""));
		// A fresh single failure after a pass is not yet a trend.
		expect(await r.decide(afterCtx("run_command", { command: "mvn test" }, false, fail(2)))).toEqual({ kind: "allow" });
	});

	it("ignores masked or refused verification output", async () => {
		const r = rule();
		expect(await r.decide(afterCtx("run_command", { command: "mvn test; echo done" }, false, fail(2)))).toEqual({ kind: "allow" });
		expect(await r.decide(afterCtx("run_command", { command: "mvn test" }, false, "Refused by implementation.verify-before-reconstruction: ..."))).toEqual({ kind: "allow" });
	});
});

describe("implementation.verify-starvation (PLAN-024 6.4)", () => {
	const starvingLedger = (verified: string[] = []) => ({
		order: ["t1"],
		tasks: {
			t1: {
				id: "t1", title: "Implement streaming", acceptance: { kind: "command" as const, command: "mvn test" }, dependsOn: [], status: "in_progress" as const,
				steps: [{ id: "s1", text: "wire it", status: "pending" as const, callIds: [], signal: { tool: "edit_file", path: "src/A.java" } }],
				evidence: [],
			},
		},
		verified,
	});
	// The before/after pair share closure state only within one builtinRules()
	// call — build them together.
	const pair = () => {
		const rules = builtinRules({ writable: true });
		return {
			before: rules.find((r) => r.rule.id === "implementation.verify-starvation")!.rule as HookRule<SteerContext["beforeTool"]>,
			after: rules.find((r) => r.rule.id === "implementation.verify-starvation.state")!.rule as HookRule<SteerContext["afterTool"]>,
		};
	};
	const write = { callId: "w", name: "write_file", input: { path: "src/A.java", content: "class A {}" } };
	const bctx = (ledger: ReturnType<typeof starvingLedger>): SteerContext["beforeTool"] => ({ call: write, ledger: ledger as never, outcomes: {} });
	const actx = (name: string, input: unknown, ok: boolean, output = "", ledger?: ReturnType<typeof starvingLedger>): SteerContext["afterTool"] => ({
		call: { callId: `${name}-x`, name, input },
		ok,
		output,
		ledger: (ledger ?? starvingLedger()) as never,
	});

	it("stays silent below the threshold and with no starving task", async () => {
		const { before: b, after: a } = pair();
		const ledger = starvingLedger();
		for (let i = 0; i < 10; i++) await a.decide(actx("write_file", write.input, true, "", ledger));
		expect(await b.decide(bctx(ledger))).toEqual({ kind: "allow" });
		// acceptance-none tasks never starve — they self-verify on close.
		const noneLedger = starvingLedger();
		(noneLedger.tasks.t1 as { acceptance: { kind: string } }).acceptance = { kind: "none" };
		for (let i = 0; i < 40; i++) await a.decide(actx("write_file", write.input, true, "", noneLedger));
		expect(await b.decide(bctx(noneLedger))).toEqual({ kind: "allow" });
	});

	it("denies mutation past the threshold and names the closure path", async () => {
		const { before: b, after: a } = pair();
		const ledger = starvingLedger();
		for (let i = 0; i < 35; i++) await a.decide(actx("write_file", write.input, true, "", ledger));
		const denied = await b.decide(bctx(ledger));
		expect(denied.kind).toBe("deny");
		expect(denied.kind === "deny" && denied.reason).toContain("task_update");
		// Verification commands and task tools stay open — closure must remain reachable.
		expect(await b.decide({ call: { callId: "v", name: "run_command", input: { command: "mvn test" } }, ledger: ledger as never, outcomes: {} })).toEqual({ kind: "allow" });
	});

	it("resets when the task lands in ledger.verified", async () => {
		const { before: b, after: a } = pair();
		const ledger = starvingLedger();
		for (let i = 0; i < 35; i++) await a.decide(actx("write_file", write.input, true, "", ledger));
		expect((await b.decide(bctx(ledger))).kind).toBe("deny");
		// The acceptance check ran and passed — t1 is verified now.
		const verifiedLedger = starvingLedger(["t1"]);
		await a.decide(actx("task_update", { id: "t1", status: "done" }, true, "", verifiedLedger));
		for (let i = 0; i < 5; i++) await a.decide(actx("write_file", write.input, true, "", verifiedLedger));
		expect(await b.decide(bctx(verifiedLedger))).toEqual({ kind: "allow" });
	});

	it("resets when a task_update→done attempt reaches the acceptance check", async () => {
		const { before: b, after: a } = pair();
		const ledger = starvingLedger();
		for (let i = 0; i < 35; i++) await a.decide(actx("write_file", write.input, true, "", ledger));
		expect((await b.decide(bctx(ledger))).kind).toBe("deny");
		// Failed acceptance still counts as engagement — the verifier ran.
		await a.decide(actx("task_update", { id: "t1", status: "done" }, false, "Acceptance check failed for t1: mvn test exited 1", ledger));
		for (let i = 0; i < 10; i++) await a.decide(actx("write_file", write.input, true, "", ledger));
		expect(await b.decide(bctx(ledger))).toEqual({ kind: "allow" });
	});
});

describe("implementation.verify-starvation — repairs of a named failure (csv-solar-v13)", () => {
	const ledger = () => ({
		order: ["t1"],
		tasks: {
			t1: {
				id: "t1", title: "Implement", acceptance: { kind: "command" as const, command: "mvn test" }, dependsOn: [], status: "in_progress" as const,
				steps: [{ id: "s1", text: "wire it", status: "pending" as const, callIds: [], signal: { tool: "edit_file", path: "src/A.java" } }],
				evidence: [],
			},
		},
		verified: [] as string[],
	});
	const pair = () => {
		const rules = builtinRules({ writable: true });
		return {
			before: rules.find((r) => r.rule.id === "implementation.verify-starvation")!.rule as HookRule<SteerContext["beforeTool"]>,
			after: rules.find((r) => r.rule.id === "implementation.verify-starvation.state")!.rule as HookRule<SteerContext["afterTool"]>,
		};
	};
	const COMPILE = "[ERROR] /w/src/main/java/com/x/ThreadEstimator.java:[21,13] incompatible types: missing return value";
	it("refuses an unrelated edit past the threshold, but lets the named file be repaired", async () => {
		const { before: b, after: a } = pair();
		const l = ledger();
		for (let i = 0; i < 40; i++) await a.decide({ call: { callId: `w${i}`, name: "write_file", input: { path: "src/B.java", content: "x" } }, ok: true, output: "", ledger: l as never });
		await a.decide({ call: { callId: "c", name: "run_command", input: { command: "mvn -q compile" } }, ok: false, output: COMPILE, ledger: l as never });
		const other = await b.decide({ call: { callId: "o", name: "write_file", input: { path: "src/B.java", content: "y" } }, ledger: l as never, outcomes: {} } as never);
		expect(other.kind).toBe("deny");
		const repair = await b.decide({ call: { callId: "r", name: "edit_file", input: { path: "src/main/java/com/x/ThreadEstimator.java", edits: [] } }, ledger: l as never, outcomes: {} } as never);
		expect(repair).toEqual({ kind: "allow" });
	});

	it("the named-file exemption ends when a verification passes", async () => {
		const { before: b, after: a } = pair();
		const l = ledger();
		for (let i = 0; i < 40; i++) await a.decide({ call: { callId: `w${i}`, name: "write_file", input: { path: "src/B.java", content: "x" } }, ok: true, output: "", ledger: l as never });
		await a.decide({ call: { callId: "c", name: "run_command", input: { command: "mvn -q compile" } }, ok: false, output: COMPILE, ledger: l as never });
		await a.decide({ call: { callId: "c2", name: "run_command", input: { command: "mvn -q compile" } }, ok: true, output: "BUILD SUCCESS", ledger: l as never });
		const after = await b.decide({ call: { callId: "w9", name: "write_file", input: { path: "src/main/java/com/x/ThreadEstimator.java", content: "z" } }, ledger: l as never, outcomes: {} } as never);
		expect(after.kind).toBe("deny");
	});
});

describe("implementation.verify-starvation — 2m-r1 regressions", () => {
	const ledgerWith = (status: "pending" | "in_progress", evidence: string[] = []) => ({
		order: ["t1"],
		tasks: {
			t1: {
				id: "t1", title: "Implement streaming", acceptance: { kind: "command" as const, command: "mvn test" }, dependsOn: [], status,
				steps: [{ id: "s1", text: "wire it", status: "pending" as const, callIds: [], signal: { tool: "edit_file", path: "src/A.java" } }],
				evidence,
			},
		},
		verified: [] as string[],
	});
	const pair = () => {
		const rules = builtinRules({ writable: true });
		return {
			before: rules.find((r) => r.rule.id === "implementation.verify-starvation")!.rule as HookRule<SteerContext["beforeTool"]>,
			after: rules.find((r) => r.rule.id === "implementation.verify-starvation.state")!.rule as HookRule<SteerContext["afterTool"]>,
		};
	};
	const write = { callId: "w", name: "write_file", input: { path: "src/A.java", content: "class A {}" } };
	const after = (ledger: unknown): SteerContext["afterTool"] => ({ call: write, ok: true, output: "", ledger: ledger as never });

	it("a pending task never starves — no work has been done under it", async () => {
		const { before: b, after: a } = pair();
		const ledger = ledgerWith("pending");
		for (let i = 0; i < 40; i++) await a.decide(after(ledger));
		expect(await b.decide({ call: write, ledger: ledger as never, outcomes: {} })).toEqual({ kind: "allow" });
	});

	it("a failed verdict recorded by the harness counts as engagement before the next call", async () => {
		const { before: b, after: a } = pair();
		const ledger = ledgerWith("in_progress");
		for (let i = 0; i < 35; i++) await a.decide(after(ledger));
		expect((await b.decide({ call: write, ledger: ledger as never, outcomes: {} })).kind).toBe("deny");
		// The harness ran the acceptance check itself (it failed): evidence grew.
		const checked = ledgerWith("in_progress", ["exit 1: Tests run: 3, Failures: 1"]);
		expect(await b.decide({ call: write, ledger: checked as never, outcomes: {} })).toEqual({ kind: "allow" });
	});

	it("the refusal names the acceptance command to run", async () => {
		const { before: b, after: a } = pair();
		const ledger = ledgerWith("in_progress");
		for (let i = 0; i < 35; i++) await a.decide(after(ledger));
		const denied = await b.decide({ call: write, ledger: ledger as never, outcomes: {} });
		expect(denied.kind === "deny" && denied.reason).toContain("`mvn test`");
	});
});

describe("continuous mode (scaffold: false)", () => {
	it("drops the weak-model-specific enforcement gates but keeps every advisory and safety rule", () => {
		const scaffolded = builtinRules({ writable: true, runId: "r1" }).map((r) => r.rule.id).sort();
		const continuous = builtinRules({ writable: true, runId: "r1", scaffold: false }).map((r) => r.rule.id).sort();
		const scaffoldOnly = ["implementation.verify-before-reconstruction", "implementation.verify-before-reconstruction.state", "implementation.verify-starvation", "implementation.verify-starvation.state", "board.divergence-cap"];
		for (const id of scaffoldOnly) {
			expect(scaffolded).toContain(id);
			expect(continuous).not.toContain(id);
		}
		// Everything else (advisory notes + universal correctness/safety rules) is unchanged.
		expect(continuous).toEqual(scaffolded.filter((id) => !scaffoldOnly.includes(id)));
	});

	it("defaults to the scaffolded rule set when scaffold is omitted", () => {
		const implicit = builtinRules({ writable: true, runId: "r1" }).map((r) => r.rule.id).sort();
		const explicit = builtinRules({ writable: true, runId: "r1", scaffold: true }).map((r) => r.rule.id).sort();
		expect(implicit).toEqual(explicit);
	});

	it("continuousSteeringPolicy.rules() matches builtinRules({ scaffold: false }) plus checkpoint recovery when supplied", async () => {
		const { continuousSteeringPolicy } = await import("../../src/harness/defaults/steering");
		const ids = continuousSteeringPolicy.rules({ writable: true, runId: "r1" }).map((r) => r.rule.id).sort();
		expect(ids).toEqual(builtinRules({ writable: true, runId: "r1", scaffold: false }).map((r) => r.rule.id).sort());
	});
});


describe("implementation.verify-starvation — genuine repairs judged by file state (observed)", () => {
	const h = (t: string) => createHash("sha1").update(t).digest("hex").slice(0, 16);
	const ledger = { order: [], tasks: {}, verified: [] } as never;
	it("refuses a return to a state that already failed with the same error, allows a new state, refuses a no-op", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "starve-"));
		const rules = builtinRules({ writable: true, workspaceRoot: dir });
		const b = rules.find((r) => r.rule.id === "implementation.verify-starvation")!.rule as HookRule<SteerContext["beforeTool"]>;
		const a = rules.find((r) => r.rule.id === "implementation.verify-starvation.state")!.rule as HookRule<SteerContext["afterTool"]>;
		const observe = (text: string) => (p: string) => (p === "A.java" ? h(text) : undefined);
		// A write produces x=1; the verification fails on it, so x=1 is a failed state.
		await a.decide({ call: { callId: "w", name: "write_file", input: { path: "A.java", content: "x=1" } }, ok: true, output: "", ledger, observedHash: observe("x=1") } as never);
		await a.decide({ call: { callId: "v", name: "run_command", input: { command: "mvn test" } }, ok: false, output: "[ERROR] A.java:[3] error: boom", ledger, observedHash: observe("x=1") } as never);
		// The file has since moved on to x=2.
		writeFileSync(path.join(dir, "A.java"), "x=2");
		const edit = (newText: string) => ({ call: { callId: "e", name: "edit_file", input: { path: "A.java", edits: [{ old_text: "x=2", new_text: newText }] } }, ledger, outcomes: {}, observedHash: observe("x=2") } as never);
		expect((await b.decide(edit("x=1"))).kind).toBe("deny");   // back to the failed state
		expect((await b.decide(edit("x=2"))).kind).toBe("deny");   // no change
		expect(await b.decide(edit("x=3"))).toEqual({ kind: "allow" }); // a genuinely new state
	});
});

describe("implementation.verify-starvation — what counts as a change (csv-solar v17 seq 502, 511)", () => {
	const starvingLedger = () => ({
		order: ["t1"],
		tasks: {
			t1: {
				id: "t1", title: "Implement streaming", acceptance: { kind: "command" as const, command: "mvn -q compile && mvn test" }, dependsOn: [], status: "in_progress" as const,
				steps: [{ id: "s1", text: "wire it", status: "pending" as const, callIds: [], signal: { tool: "edit_file", path: "src/A.java" } }],
				evidence: [],
			},
		},
		verified: [] as string[],
	});
	const pair = () => {
		const rules = builtinRules({ writable: true });
		return {
			before: rules.find((r) => r.rule.id === "implementation.verify-starvation")!.rule as HookRule<SteerContext["beforeTool"]>,
			after: rules.find((r) => r.rule.id === "implementation.verify-starvation.state")!.rule as HookRule<SteerContext["afterTool"]>,
		};
	};
	const write = { callId: "w", name: "write_file", input: { path: "src/A.java", content: "class A {}" } };

	it("a program run that writes no file is not a change and does not starve a write", async () => {
		const { before: b, after: a } = pair();
		const ledger = starvingLedger();
		const run = { callId: "j", name: "run_command", input: { command: "echo '=== repos ==='; java -cp target/classes com.threadestimator.ThreadEstimator repos.csv; echo EXIT=$?" } };
		for (let i = 0; i < 40; i++) await a.decide({ call: { ...run, callId: `j${i}` }, ok: true, output: "exit 0", ledger: ledger as never });
		expect(await b.decide({ call: write, ledger: ledger as never, outcomes: {} })).toEqual({ kind: "allow" });
	});

	it("a real shell write still counts as a change", async () => {
		const { before: b, after: a } = pair();
		const ledger = starvingLedger();
		const sed = { callId: "s", name: "run_command", input: { command: "sed -i 's/a/b/' src/A.java" } };
		for (let i = 0; i < 35; i++) await a.decide({ call: { ...sed, callId: `s${i}` }, ok: true, output: "", ledger: ledger as never });
		expect((await b.decide({ call: write, ledger: ledger as never, outcomes: {} })).kind).toBe("deny");
	});

	it("a masked verification is refused with the unpiped acceptance command, not the generic mutation refusal", async () => {
		const { before: b, after: a } = pair();
		const ledger = starvingLedger();
		for (let i = 0; i < 35; i++) await a.decide({ call: { ...write, callId: `w${i}` }, ok: true, output: "", ledger: ledger as never });
		const masked = { callId: "m", name: "run_command", input: { command: "mvn -q compile 2>&1 | tail -5; echo COMPILE_EXIT=$?" } };
		const verdict = await b.decide({ call: masked, ledger: ledger as never, outcomes: {} });
		expect(verdict.kind).toBe("deny");
		expect(verdict.kind === "deny" && verdict.reason).toContain("without a pipe");
		expect(verdict.kind === "deny" && verdict.reason).toContain("mvn -q compile && mvn test");
	});
});

describe("step.grounding — re-closing a done step (csv-nemotron v17 seq 320–324)", () => {
	const rules = builtinRules({ writable: true });
	const grounding = rules.find((r) => r.rule.id === "step.grounding")!.rule as HookRule<SteerContext["beforeTool"]>;
	const ledgerWith = (status: string) => ({
		order: ["t9"],
		tasks: {
			t9: {
				id: "t9", title: "Survey", acceptance: { kind: "none" as const }, dependsOn: [], status: "done" as const,
				steps: [{ id: "s1", text: "List source directories to see layout", status, callIds: [], signal: { tool: "list_files", path: "." } }],
				evidence: [],
			},
		},
		verified: [] as string[],
	});
	const close = { callId: "c", name: "task_step_update", input: { taskId: "t9", stepId: "s1", status: "done", callIds: [] } };

	it("a step that is already done is left to the ledger, not refused for lacking proof", async () => {
		expect(await grounding.decide({ call: close, ledger: ledgerWith("done") as never, outcomes: {} })).toEqual({ kind: "allow" });
	});

	it("a step still in progress with no proof is still refused", async () => {
		const verdict = await grounding.decide({ call: close, ledger: ledgerWith("in_progress") as never, outcomes: {} });
		expect(verdict.kind).toBe("deny");
	});
});

describe("implementation.verify-starvation — threshold and repair edges (csv-solar / excel-streaming r10 replay)", () => {
	const hash = (t: string) => createHash("sha1").update(t).digest("hex").slice(0, 16);
	const ledger = () => ({
		order: ["t1"],
		tasks: {
			t1: {
				id: "t1", title: "Implement", acceptance: { kind: "command" as const, command: "mvn test" }, dependsOn: [], status: "in_progress" as const,
				steps: [{ id: "s1", text: "wire it", status: "pending" as const, callIds: [], signal: { tool: "edit_file", path: "src/A.java" } }],
				evidence: [],
			},
		},
		verified: [] as string[],
	});
	const pair = () => {
		const rules = builtinRules({ writable: true });
		return {
			before: rules.find((r) => r.rule.id === "implementation.verify-starvation")!.rule as HookRule<SteerContext["beforeTool"]>,
			after: rules.find((r) => r.rule.id === "implementation.verify-starvation.state")!.rule as HookRule<SteerContext["afterTool"]>,
		};
	};
	const COMPILE = "[ERROR] /w/src/main/java/com/x/ThreadEstimator.java:[21,13] incompatible types: missing return value";
	const REPAIR_PATH = "src/main/java/com/x/ThreadEstimator.java";

	it("allows the 29th unverified change and refuses the 30th unrelated write (STARVE_AT = 30 exactly)", async () => {
		const { before: b, after: a } = pair();
		const l = ledger();
		const other = { callId: "o", name: "write_file", input: { path: "src/B.java", content: "y" } };
		for (let i = 0; i < 29; i++) await a.decide({ call: { callId: `w${i}`, name: "write_file", input: { path: "src/B.java", content: `x${i}` } }, ok: true, output: "", ledger: l as never });
		expect(await b.decide({ call: other, ledger: l as never, outcomes: {} } as never)).toEqual({ kind: "allow" });
		await a.decide({ call: { callId: "w29", name: "write_file", input: { path: "src/B.java", content: "x29" } }, ok: true, output: "", ledger: l as never });
		expect((await b.decide({ call: other, ledger: l as never, outcomes: {} } as never)).kind).toBe("deny");
	});

	it("refuses a repair of the named file that leaves it unchanged", async () => {
		const { before: b, after: a } = pair();
		const l = ledger();
		for (let i = 0; i < 40; i++) await a.decide({ call: { callId: `w${i}`, name: "write_file", input: { path: "src/B.java", content: "x" } }, ok: true, output: "", ledger: l as never });
		const current = "public class ThreadEstimator { int f() { return 1; } }";
		const observedHash = (p: string) => (p === REPAIR_PATH ? hash(current) : undefined);
		await a.decide({ call: { callId: "c", name: "run_command", input: { command: "mvn -q compile" } }, ok: false, output: COMPILE, ledger: l as never, observedHash } as never);
		const same = await b.decide({ call: { callId: "r", name: "write_file", input: { path: REPAIR_PATH, content: current } }, ledger: l as never, outcomes: {}, observedHash } as never);
		expect(same.kind).toBe("deny");
		expect(same.kind === "deny" && same.reason).toContain("unchanged");
	});

	it("refuses a repair that returns the named file to a state that already failed with the same error", async () => {
		const { before: b, after: a } = pair();
		const l = ledger();
		for (let i = 0; i < 40; i++) await a.decide({ call: { callId: `w${i}`, name: "write_file", input: { path: "src/B.java", content: "x" } }, ok: true, output: "", ledger: l as never });
		const bad = "class ThreadEstimator { int f() { } }";
		const now = "class ThreadEstimator { int f() { return 2; } }";
		const at = (text: string) => (p: string) => (p === REPAIR_PATH ? hash(text) : undefined);
		// The run must have written the file for its failing states to be recorded (only touched files are).
		await a.decide({ call: { callId: "touch", name: "write_file", input: { path: REPAIR_PATH, content: bad } }, ok: true, output: "", ledger: l as never, observedHash: at(bad) } as never);
		await a.decide({ call: { callId: "c", name: "run_command", input: { command: "mvn -q compile" } }, ok: false, output: COMPILE, ledger: l as never, observedHash: at(bad) } as never);
		// The file has since moved on to `now`; the edit returns it to `bad`, which already failed.
		const back = await b.decide({ call: { callId: "r", name: "write_file", input: { path: REPAIR_PATH, content: bad } }, ledger: l as never, outcomes: {}, observedHash: at(now) } as never);
		expect(back.kind).toBe("deny");
		expect(back.kind === "deny" && back.reason).toContain("already failed");
		// A genuinely new state is allowed.
		const fresh = await b.decide({ call: { callId: "r2", name: "write_file", input: { path: REPAIR_PATH, content: "class ThreadEstimator { int f() { return 3; } }" } }, ledger: l as never, outcomes: {}, observedHash: at(now) } as never);
		expect(fresh).toEqual({ kind: "allow" });
	});
});
