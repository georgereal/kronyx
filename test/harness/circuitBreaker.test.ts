import { describe, expect, it } from "vitest";
import type { HookRule } from "../../src/harness/core/contracts";
import { CircuitBreakerRegistry } from "../../src/harness/defaults/circuitBreaker";
import type { SteerContext } from "../../src/harness/defaults/steering";

const call = (name: string, input: unknown = {}) => ({ callId: "c", name, input }) as never;
const ctx = (c: unknown): SteerContext["beforeTool"] => ({ call: c }) as never;

const notingRule = (id: string): HookRule<SteerContext["beforeTool"]> => ({
	id,
	point: "beforeTool",
	order: 1,
	decide: () => ({ kind: "note", text: `${id} says change approach` }),
});

const registry = (mode: "off" | "notes" | "enforce", ruleId = "test.rule") => {
	const reg = new CircuitBreakerRegistry(mode);
	reg.add("beforeTool", notingRule(ruleId));
	return reg;
};

const notesOf = (r: { notes: Array<{ rule: string; text: string }> }) => r.notes.filter((n) => n.rule === "steering.circuit-breaker");

describe("CircuitBreakerRegistry", () => {
	it("off mode never escalates", async () => {
		const reg = registry("off");
		for (let i = 0; i < 5; i++) {
			const r = await reg.run("beforeTool", ctx(call("read_file", { path: "a.ts" })));
			expect(notesOf(r)).toHaveLength(0);
			expect(r.verdict.kind).toBe("allow");
		}
	});

	it("notes mode emits one escalation note at the ignore threshold", async () => {
		const reg = registry("notes");
		for (let i = 0; i < 2; i++) {
			const r = await reg.run("beforeTool", ctx(call("read_file", { path: "a.ts" })));
			expect(notesOf(r)).toHaveLength(0);
		}
		const third = await reg.run("beforeTool", ctx(call("read_file", { path: "a.ts" })));
		expect(notesOf(third)).toHaveLength(1);
		expect(notesOf(third)[0].text).toContain("test.rule");
		const fourth = await reg.run("beforeTool", ctx(call("read_file", { path: "a.ts" })));
		expect(notesOf(fourth)).toHaveLength(0); // once per streak
		expect(fourth.verdict.kind).toBe("allow"); // notes mode never denies
	});

	it("an escape-category call resets the streak", async () => {
		const reg = registry("notes");
		await reg.run("beforeTool", ctx(call("read_file", { path: "a.ts" })));
		await reg.run("beforeTool", ctx(call("read_file", { path: "a.ts" })));
		// write_file is an escape — counters clear. Its own rule note restarts the
		// streak at 1, so two more noted reads reach the threshold.
		await reg.run("beforeTool", ctx(call("write_file", { path: "a.ts", content: "x" })));
		const first = await reg.run("beforeTool", ctx(call("read_file", { path: "a.ts" })));
		expect(notesOf(first)).toHaveLength(0);
		const second = await reg.run("beforeTool", ctx(call("read_file", { path: "a.ts" })));
		expect(notesOf(second)).toHaveLength(1);
	});

	it("ask_user and task tools also escape", async () => {
		const reg = registry("enforce");
		for (let i = 0; i < 3; i++) await reg.run("beforeTool", ctx(call("read_file", { path: "a.ts" })));
		// Hot now — a non-escape read is refused in enforce mode.
		const denied = await reg.run("beforeTool", ctx(call("read_file", { path: "b.ts" })));
		expect(denied.verdict.kind).toBe("deny");
		// ask_user escapes and re-enables investigation.
		await reg.run("beforeTool", ctx(call("ask_user", { question: "which file?" })));
		const allowed = await reg.run("beforeTool", ctx(call("read_file", { path: "b.ts" })));
		expect(allowed.verdict.kind).toBe("allow");
	});

	it("verification commands escape; plain inspection commands do not", async () => {
		const reg = registry("enforce");
		for (let i = 0; i < 3; i++) await reg.run("beforeTool", ctx(call("read_file", { path: "a.ts" })));
		const ls = await reg.run("beforeTool", ctx(call("run_command", { command: "ls -la" })));
		expect(ls.verdict.kind).toBe("deny");
		const mvn = await reg.run("beforeTool", ctx(call("run_command", { command: "mvn test" })));
		expect(mvn.verdict.kind).toBe("allow");
	});

	it("enforce denies only at beforeTool; other points keep tracking", async () => {
		const reg = new CircuitBreakerRegistry("enforce");
		reg.add("afterTool", {
			id: "test.after",
			point: "afterTool",
			order: 1,
			decide: () => ({ kind: "note", text: "after note" }),
		});
		const afterCtx = { call: call("read_file", { path: "a.ts" }), ok: true } as never;
		let escalated = 0;
		for (let i = 0; i < 3; i++) {
			const r = await reg.run("afterTool", afterCtx);
			expect(r.verdict.kind).toBe("allow"); // no deny outside beforeTool
			escalated += notesOf(r).length;
		}
		expect(escalated).toBe(1); // fires once, on the threshold-crossing call
	});

	it("tracks rules independently", async () => {
		const reg = new CircuitBreakerRegistry("notes");
		reg.add("beforeTool", notingRule("rule.a"));
		reg.add("beforeTool", notingRule("rule.b"));
		for (let i = 0; i < 3; i++) await reg.run("beforeTool", ctx(call("read_file", { path: "a.ts" })));
		const r = await reg.run("beforeTool", ctx(call("write_file", { path: "a.ts", content: "x" })));
		// write escapes — but the notes from THIS call's inner rules still count post-reset.
		expect(r.verdict.kind).toBe("allow");
	});
});
