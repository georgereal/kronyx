import { describe, expect, it } from "vitest";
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

