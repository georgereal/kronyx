import { describe, expect, it } from "vitest";
import type { ModelPort, ModelRequest, ModelResponse, ToolCall, ToolPort, ToolResult, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { SteeringRegistry, builtinRules } from "../../src/harness/defaults/steering";
import { integrationFirstRules } from "../../src/harness/defaults/integrationFirst";
import { resolveBehaviorProfile } from "../../src/harness/behaviors";

function scriptedModel(script: Array<Partial<ModelResponse> & { calls?: ToolCall[] }>) {
	const requests: ModelRequest[] = [];
	const model: ModelPort = {
		async complete(request) {
			requests.push(request);
			const next = script.shift();
			if (!next) throw new Error("model called more times than scripted");
			return { text: next.text ?? "", toolCalls: next.calls ?? next.toolCalls ?? [], usage: next.usage ?? { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	return { model, requests };
}

const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const finish = (text = "done") => ({ text, calls: [] as ToolCall[] });
const acting = (...calls: ToolCall[]) => ({ text: "", calls });

const spec = (name: string): ToolSpec => ({ name, description: "", inputSchema: {} });
const tools = fakeTools();

function fakeTools(handler: (name: string, input: unknown) => ToolResult = () => ({ ok: true, output: "ok" })): ToolPort {
	return {
		specs: () => [spec("read_file"), spec("write_file"), spec("edit_file"), spec("run_command")],
		execute: async (name, input) => handler(name, input),
	};
}

const emptyLedger = { order: [], tasks: {}, verified: [] } as never;

function denyReadRegistry(): SteeringRegistry {
	const reg = new SteeringRegistry();
	reg.add("beforeTool", {
		id: "test.deny-read",
		point: "beforeTool",
		order: 1,
		decide: ({ call }: { call: ToolCall }) => (call.name === "read_file" ? { kind: "deny" as const, reason: "no reads right now" } : { kind: "allow" as const }),
	} as never);
	return reg;
}

const toolNames = (req: ModelRequest) => req.tools.map((t) => t.name);

describe("hideRefusedTools", () => {
	const refuseScript = [
		acting(call("r1", "read_file", { path: "a.ts" })),
		acting(call("r2", "read_file", { path: "b.ts" })),
		acting(call("r3", "read_file", { path: "c.ts" })), // already hidden — not offered
		acting(call("w1", "write_file", { path: "x.txt", content: "x" })),
		acting(call("r4", "read_file", { path: "d.ts" })),
		finish(),
	];

	it("hides a read tool after two refusals, announces once, and restores it after an escape call", async () => {
		const scripted = scriptedModel(refuseScript);
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r1",
			log,
			model: scripted.model,
			tools,
			steering: denyReadRegistry(),
			behavior: { ...defaultBehavior(), hideRefusedTools: true },
		});
		const outcome = await loop.run("inspect things");
		expect(outcome.status).toBe("completed");
		// Requests 3 and 4 (after two read refusals) omit read_file; write tools stay.
		expect(toolNames(scripted.requests[2]!)).not.toContain("read_file");
		expect(toolNames(scripted.requests[2]!)).toContain("write_file");
		expect(toolNames(scripted.requests[3]!)).not.toContain("read_file");
		// The successful write_file was an escape — read_file is offered again.
		expect(toolNames(scripted.requests[4]!)).toContain("read_file");
		const events = await log.read();
		expect(events.filter((e) => e.type === "steer.note" && e.rule === "tools.hidden-after-refusal").length).toBe(1);
		// The still-attempted hidden call is refused without executing.
		expect(events.some((e) => e.type === "tool.finished" && e.callId === "r3" && !e.ok && e.output.startsWith("Refused"))).toBe(true);
	});

	it("keeps refused read tools offered when the flag is off", async () => {
		const scripted = scriptedModel([acting(call("r1", "read_file", { path: "a.ts" })), acting(call("r2", "read_file", { path: "b.ts" })), acting(call("r3", "read_file", { path: "c.ts" })), finish()]);
		const loop = new HarnessLoop({ runId: "r1", log: new MemoryEventLog(() => 1), model: scripted.model, tools, steering: denyReadRegistry(), behavior: defaultBehavior() });
		await loop.run("inspect things");
		expect(toolNames(scripted.requests[2]!)).toContain("read_file");
	});
});

describe("integration.first", () => {
	const rules = () => {
		const rs = integrationFirstRules();
		return {
			after: rs.find((r) => r.rule.id === "integration.first.state")!.rule,
			before: rs.find((r) => r.rule.id === "integration.first")!.rule,
		};
	};
	const afterCall = (after: ReturnType<typeof rules>["after"], name: string, input: unknown, output = "ok") =>
		after.decide({ call: { callId: "x", name, input }, ok: true, output, ledger: emptyLedger, turn: 0 } as never);
	const beforeCall = (before: ReturnType<typeof rules>["before"], name: string, input: unknown) =>
		before.decide({ call: { callId: "x", name, input }, ledger: emptyLedger, outcomes: {} } as never);
	const createThree = async (after: ReturnType<typeof rules>["after"]) => {
		for (const p of ["src/a.java", "src/b.java", "src/c.java"]) await afterCall(after, "write_file", { path: p, content: "x" }, `Created ${p} (3 lines).`);
	};

	it("denies writes that deepen the orphan pile once 3 production files are created with no existing file modified", async () => {
		const { after, before } = rules();
		await createThree(after);
		expect(await beforeCall(before, "write_file", { path: "src/d.java", content: "x" })).toMatchObject({ kind: "deny" });
		expect(await beforeCall(before, "write_file", { path: "src/a.java", content: "x" })).toMatchObject({ kind: "deny" });
	});

	it("allows edit-style tools, seen paths, tests and build files", async () => {
		const { after, before } = rules();
		await afterCall(after, "read_file", { path: "src/Existing.java" }, "1| class Existing {}");
		await createThree(after);
		expect(await beforeCall(before, "edit_file", { path: "src/Other.java", edits: [] })).toMatchObject({ kind: "allow" });
		expect(await beforeCall(before, "write_file", { path: "src/Existing.java", content: "x" })).toMatchObject({ kind: "allow" });
		expect(await beforeCall(before, "write_file", { path: "src/test/java/p/T.java", content: "x" })).toMatchObject({ kind: "allow" });
		expect(await beforeCall(before, "write_file", { path: "pom.xml", content: "x" })).toMatchObject({ kind: "allow" });
	});

	it("disarms permanently after an existing production file is modified", async () => {
		const { after, before } = rules();
		await createThree(after);
		await afterCall(after, "edit_file", { path: "src/Existing.java", edits: [] }, "Applied 1 edit to src/Existing.java");
		expect(await beforeCall(before, "write_file", { path: "src/d.java", content: "x" })).toMatchObject({ kind: "allow" });
	});

	it("counts file_editor create as creation, and editing a created orphan is not integration (run 7a84ceaf)", async () => {
		const { after, before } = rules();
		await afterCall(after, "write_file", { path: "src/a.java", content: "x" }, "Created src/a.java (3 lines).");
		await afterCall(after, "write_file", { path: "src/b.java", content: "x" }, "Created src/b.java (3 lines).");
		// file_editor's create command reports the same "Created " prefix as write_file.
		await afterCall(after, "file_editor", { command: "create", path: "src/c.java" }, "Created src/c.java (10 lines).");
		// Editing the orphan must not count as modifying existing code: the file is
		// in `created`, so the str_replace neither disarms the gate nor helps escape it.
		await afterCall(after, "file_editor", { command: "str_replace", path: "src/c.java" }, "Edited src/c.java");
		expect(await beforeCall(before, "write_file", { path: "src/d.java", content: "x" })).toMatchObject({ kind: "deny" });
		expect(await beforeCall(before, "write_file", { path: "src/c.java", content: "x" })).toMatchObject({ kind: "deny" });
	});

	it("stays off below 3 created files", async () => {
		const { after, before } = rules();
		for (const p of ["src/a.java", "src/b.java"]) await afterCall(after, "write_file", { path: p, content: "x" }, `Created ${p} (3 lines).`);
		expect(await beforeCall(before, "write_file", { path: "src/c.java", content: "x" })).toMatchObject({ kind: "allow" });
	});
});

describe("write.binary-placeholder", () => {
	it("denies binary fixture paths and allows text formats", async () => {
		const reg = new SteeringRegistry();
		for (const r of builtinRules({ writable: true, runId: "r" })) reg.add(r.point, r.rule);
		const ctx = (name: string, path: string) => ({ call: { callId: "c", name, input: { path, content: "x" } }, ledger: emptyLedger, outcomes: {} }) as never;
		expect((await reg.run("beforeTool", ctx("write_file", "src/test/resources/pilot-small.xlsx"))).verdict).toMatchObject({ kind: "deny", rule: "write.binary-placeholder" });
		expect((await reg.run("beforeTool", ctx("append_file", "out/report.pdf"))).verdict).toMatchObject({ kind: "deny", rule: "write.binary-placeholder" });
		expect((await reg.run("beforeTool", ctx("write_file", "src/Main.java"))).verdict.kind).toBe("allow");
		expect((await reg.run("beforeTool", ctx("write_file", "data.csv"))).verdict.kind).toBe("allow");
	});
});

describe("tight-mode profiles", () => {
	it("nano and solar resolve with hideRefusedTools and integration.first; others stay default", () => {
		const nano = resolveBehaviorProfile({ providerId: "openai", modelId: "gpt-5-nano" });
		// hideRefusedTools is matrix-owned per tier: nano's measured marking is
		// l1-scaffolded, whose matrix row leaves refused tools visible (the l0 row
		// hides them — solar below). The profile's other tight traits survive.
		expect(nano.hideRefusedTools).toBe(false);
		// Steering enforcement levels AND the steering ruleset itself are
		// matrix-owned per tier (PLAN-025): nano's measured l1-scaffolded marking
		// resolves the DEFAULT steering policy — the tight ruleset (integration.first)
		// survives only at l0-supervised, the maximum-handholding tier. What the
		// profile still owns at any tier: the input-token ceiling.
		expect(nano.negativeEvidenceLevel).toBe("notes");
		expect(nano.steeringCircuitBreaker).toBe("notes");
		const nanoRules = nano.steering.rules({ writable: true, runId: "r" }).map((r) => r.rule.id);
		expect(nanoRules).not.toContain("integration.first");
		expect(nano.inputTokenCeiling).toBeGreaterThan(0);

		const solar = resolveBehaviorProfile({ providerId: "openrouter", modelId: "upstage/solar-mini-4-5" });
		expect(solar.hideRefusedTools).toBe(true);
		// The solar profile no longer carries the tight ruleset (rebuilt from nemotron-3.5 by decision).
		expect(solar.steering.rules({ writable: true, runId: "r" }).map((r) => r.rule.id)).not.toContain("integration.first");

		for (const modelId of ["claude-haiku-5.5", "gemini-3.5-flash-lite"]) {
			const other = resolveBehaviorProfile({ providerId: "openrouter", modelId });
			// Tool adaptation is matrix-owned: non-tight tiers resolve to false, never undefined.
			expect(other.hideRefusedTools).toBe(false);
			expect(other.steering.rules({ writable: true, runId: "r" }).map((r) => r.rule.id)).not.toContain("integration.first");
		}
	});
});
