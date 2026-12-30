import { describe, expect, it } from "vitest";
import type { SessionEvent, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { buildContext, SYSTEM_INSTRUCTIONS } from "../../src/harness/defaults/context";
import { buildHarnessContextProjection } from "../../src/context/adapters/harnessProjection";
import { initialState, reduce, type HarnessState } from "../../src/harness/core/projections";

const tools: ToolSpec[] = [{ name: "read_file", description: "read", inputSchema: { type: "object" } }];
const stateFrom = (events: SessionEvent[]): HarnessState => events.reduce(reduce, initialState());

/** A long run of distinct reads, then a recovery result. Solar's run replayed ~30k chars of these by turn 18. */
const longRun = async (reads: number, readChars: number) => {
	const log = new MemoryEventLog(() => 1);
	await log.append({ type: "user.input", text: "implement the change", runId: "r" } as never);
	for (let i = 0; i < reads; i++) {
		const callId = `read${i}`;
		await log.append({ type: "model.response", text: "", toolCalls: [{ callId, name: "read_file", input: { path: `src/File${i}.java` } }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
		await log.append({ type: "tool.requested", callId, name: "read_file", input: { path: `src/File${i}.java` }, runId: "r" } as never);
		await log.append({ type: "tool.finished", callId, name: "read_file", ok: true, output: `File${i}.java\n${"x".repeat(readChars)}`, envelope: { schemaVersion: 1, toolExecutionId: callId, toolName: "read_file", status: "completed", summary: "read", evidenceRef: `execution://tool/${callId}/full-output`, truncated: false, rawChars: readChars, rawSha256: "x", retentionClass: "active", provenance: { source: "tool_execution", verification: "observed" } }, runId: "r" } as never);
	}
	return log;
};

/** The form history takes before a finished task, and everywhere once the request is nearly full. */
const shortForm = (state: HarnessState) => buildHarnessContextProjection(state, tools, SYSTEM_INSTRUCTIONS, undefined, undefined, undefined, undefined, "recent");

describe("output bloat: older results do not accumulate in later requests", () => {
	it("25 large reads of unchanged files stay whole while the context has room", async () => {
		const log = await longRun(25, 5000);
		const ctx = buildContext(stateFrom(await log.read()), tools, undefined, undefined, { inputTokens: 400_000, outputReserveTokens: 8_000 });
		const toolMsgs = ctx.messages.filter((m) => m.kind === "tool");
		// A read is the text the model edits from: no file changed, so every read is still the file's content.
		for (const m of toolMsgs) expect(m.kind === "tool" && m.output.length).toBeGreaterThan(5000);
	});

	it("when context is tight, older reads collapse to one-line pointers and the request stays bounded", async () => {
		const log = await longRun(25, 5000);
		const ctx = buildContext(stateFrom(await log.read()), tools, undefined, undefined, { inputTokens: 12_000, outputReserveTokens: 2_000 });
		const toolMsgs = ctx.messages.filter((m) => m.kind === "tool");
		const total = toolMsgs.reduce((n, m) => n + (m.kind === "tool" ? m.output.length : 0), 0);
		// Raw output is 25 x 5000 = 125k chars. Under pressure the recent window keeps its output; the rest are pointers.
		expect(total).toBeLessThan(20_000);
		const pointers = toolMsgs.filter((m) => m.kind === "tool" && /^\[tool result (compressed|elided)/.test(m.output));
		expect(pointers.length).toBeGreaterThan(10);
		for (const p of pointers) expect(p.kind === "tool" && p.output.length).toBeLessThan(200);
	});

	it("small reads stay whole and append-only: a later request repeats every earlier message byte-for-byte", async () => {
		const small = await longRun(12, 1500);
		const before = buildContext(stateFrom(await small.read()), tools).messages.filter((m) => m.kind === "tool").map((m) => (m.kind === "tool" ? m.output : ""));
		expect(before.every((o) => o.length > 1500)).toBe(true);
		const more = await longRun(13, 1500);
		const after = buildContext(stateFrom(await more.read()), tools).messages.filter((m) => m.kind === "tool").map((m) => (m.kind === "tool" ? m.output : ""));
		// The cached prefix: everything the earlier request held is unchanged in the later one.
		expect(after.slice(0, before.length)).toEqual(before);
	});

	it("a recovery result is shown in full in its own turn, then takes its replay form once", async () => {
		const log = new MemoryEventLog(() => 1);
		const turn = async (callId: string, name: string, input: Record<string, unknown>, output: string) => {
			await log.append({ type: "model.response", text: "", toolCalls: [{ callId, name, input }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
			await log.append({ type: "tool.requested", callId, name, input, runId: "r" } as never);
			await log.append({ type: "tool.finished", callId, name, ok: true, output, runId: "r" } as never);
		};
		const recovered = `ExcelReader.java (lines 1-80 of 80).\n${"y".repeat(4000)}`;
		await log.append({ type: "user.input", text: "implement the change", runId: "r" } as never);
		await turn("slice", "log_slice", { from: 10, to: 10 }, recovered);
		let ctx = shortForm(stateFrom(await log.read()));
		let slice = ctx.messages.find((m) => m.kind === "tool" && m.callId === "slice");
		expect(slice?.kind === "tool" && slice.output).toContain("yyyy");
		await turn("p0", "read_file", { path: "other0" }, "ok");
		ctx = shortForm(stateFrom(await log.read()));
		slice = ctx.messages.find((m) => m.kind === "tool" && m.callId === "slice");
		expect(slice?.kind === "tool" && slice.output).toMatch(/^\[tool result (compressed|elided)/);
		// and it stays that way: a later turn does not change its form again
		await turn("p1", "read_file", { path: "other1" }, "ok");
		ctx = shortForm(stateFrom(await log.read()));
		const again = ctx.messages.find((m) => m.kind === "tool" && m.callId === "slice");
		expect(again?.kind === "tool" && again.output).toMatch(/^\[tool result (compressed|elided)/);
	});

	it("an old recovery result (log_slice of raw events) collapses instead of being replayed", async () => {
		const log = new MemoryEventLog(() => 1);
		await log.append({ type: "user.input", text: "go", runId: "r" } as never);
		await log.append({ type: "model.response", text: "", toolCalls: [{ callId: "slice", name: "log_slice", input: { from: 1, to: 40 } }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
		await log.append({ type: "tool.requested", callId: "slice", name: "log_slice", input: { from: 1, to: 40 }, runId: "r" } as never);
		await log.append({ type: "tool.finished", callId: "slice", name: "log_slice", ok: true, output: '{"type":"tool.finished","output":"'.concat("y".repeat(4000)), envelope: { schemaVersion: 1, toolExecutionId: "slice", toolName: "log_slice", status: "completed", summary: "events", evidenceRef: "execution://tool/slice/full-output", truncated: false, rawChars: 4000, rawSha256: "x", retentionClass: "critical", provenance: { source: "tool_execution", verification: "observed" } }, runId: "r" } as never);
		for (let i = 0; i < 8; i++) {
			await log.append({ type: "model.response", text: "", toolCalls: [{ callId: `p${i}`, name: "read_file", input: { path: `p${i}` } }], usage: { inputTokens: 1, outputTokens: 1 }, runId: "r" } as never);
			await log.append({ type: "tool.requested", callId: `p${i}`, name: "read_file", input: { path: `p${i}` }, runId: "r" } as never);
			await log.append({ type: "tool.finished", callId: `p${i}`, name: "read_file", ok: true, output: "ok", runId: "r" } as never);
		}
		const ctx = shortForm(stateFrom(await log.read()));
		const slice = ctx.messages.find((m) => m.kind === "tool" && m.callId === "slice");
		expect(slice?.kind === "tool" && slice.output.length).toBeLessThan(400);
		expect(slice?.kind === "tool" && slice.output).toMatch(/^\[tool result (compressed|elided)/);
		expect(slice?.kind === "tool" && slice.output).toMatch(/log_slice from \d+ to \d+/);
	});
});
