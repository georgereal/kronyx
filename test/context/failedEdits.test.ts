import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelResponse, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { resolveRunControl } from "../../src/harness/control/resolve";

import { compactHistory, dropFailedEdits, executionStateNote, wholeCallsOnly } from "../../src/context/adapters/harnessProjection";
import { project } from "../../src/harness/core/projections";
import type { SessionEvent } from "../../src/harness/core/contracts";
import type { Message } from "../../src/harness/core/projections";

const big = "x".repeat(5000);
function edit(n: number, ok: boolean, file = "src/A.java"): Message[] {
	return [
		{ kind: "assistant", text: "", toolCalls: [{ callId: `e${n}`, name: "edit_file", input: { path: file, edits: [{ old_text: big, new_text: big }] } }], seq: n * 10 } as Message,
		{ kind: "tool", callId: `e${n}`, name: "edit_file", ok, output: ok ? "Edited." : `tool error: Edit 1 NOT applied ${n}`, seq: n * 10 + 1 } as Message,
	];
}

describe("failed edits in the history", () => {
	const seen = (messages: Message[]) => wholeCallsOnly(dropFailedEdits(messages));
	const ids = (messages: Message[]) => messages.flatMap((m) => (m.kind === "assistant" ? m.toolCalls.map((c) => c.callId) : []));

	it("only the newest failed edit of a file stays, as it was sent; the others leave with their results", () => {
		const all = [...edit(1, false), ...edit(2, false), ...edit(3, false), ...edit(4, false, "src/B.java")];
		const out = seen(all);
		expect(out).toEqual(all.slice(4));
		expect(ids(out)).toEqual(["e3", "e4"]);
	});

	it("a failed edit leaves once a later turn changes that file, not when another file changes", () => {
		expect(ids(seen([...edit(1, false), ...edit(2, true)]))).toEqual(["e2"]);
		expect(ids(seen([...edit(1, false), ...edit(2, true, "src/B.java")]))).toEqual(["e1", "e2"]);
	});

	it("the latest turn is never touched, and other calls of a turn stay with its text", () => {
		const a: Message[] = [
			{ kind: "assistant", text: "Read, then edit.", seq: 1, toolCalls: [{ callId: "r", name: "read_file", input: { path: "src/A.java" } }, { callId: "f", name: "edit_file", input: { path: "src/A.java", edits: [] } }] } as Message,
			{ kind: "tool", callId: "r", name: "read_file", ok: true, output: "text", seq: 2 } as Message,
			{ kind: "tool", callId: "f", name: "edit_file", ok: false, output: "tool error: edits is missing.", seq: 3 } as Message,
		];
		expect(seen(a)).toEqual(a);
		const out = seen([...a, ...edit(2, true)]);
		expect(out[0]).toMatchObject({ text: "Read, then edit.", toolCalls: [{ callId: "r" }] });
		expect(out.filter((m) => m.kind === "tool").map((m) => m.kind === "tool" && m.callId)).toEqual(["r", "e2"]);
	});
});

describe("a past call is whole or gone", () => {
	const HARNESS_KEYS = /elided|\\"changed\\"|attempted|\\u0000/;
	it("an old edit becomes one line of the harness, with what it changed; no call is left shortened", () => {
		const turns = Array.from({ length: 21 }, (_, i): Message[] => [
			{ kind: "assistant", seq: i * 2 + 1, text: "The type is wrong. More.", toolCalls: [{ callId: `c${i}`, name: "edit_file", input: { path: "src/A.java", edits: [{ old_text: `int a; // ${big}`, new_text: `long a; // ${big}` }] } }] } as Message,
			{ kind: "tool", callId: `c${i}`, name: "edit_file", ok: true, output: "Edited.", seq: i * 2 + 2 } as Message,
		]).flat();
		const out = wholeCallsOnly(compactHistory(turns));
		expect(out[0]).toEqual({ kind: "system", seq: 1, text: "[earlier reply, seq 1: The type is wrong.]" });
		expect(out[1]).toMatchObject({ kind: "system", text: expect.stringMatching(/^\[earlier call, seq 1: edit_file src\/A\.java — `int a; \/\/ x+…` → `long a; \/\/ x+…`\. Applied\.\]$/) });
		for (const m of out) if (m.kind === "assistant") for (const c of m.toolCalls) expect((c.input as { edits?: unknown }).edits).toBeInstanceOf(Array);
		expect(JSON.stringify(out)).not.toMatch(HARNESS_KEYS);
		// Every result still answers a call that is there.
		const calls = new Set(out.flatMap((m) => (m.kind === "assistant" ? m.toolCalls.map((c) => c.callId) : [])));
		expect(out.every((m) => m.kind !== "tool" || calls.has(m.callId))).toBe(true);
	});

	it("a call whose result is the file as it is now stays, as it was sent", () => {
		const turns = [...edit(1, true), ...Array.from({ length: 20 }, (_, i) => ({ kind: "assistant", text: `turn ${i}`, toolCalls: [], seq: 20 + i }) as Message)];
		const sent = (turns[0] as Extract<Message, { kind: "assistant" }>).toolCalls[0]!.input;
		expect(wholeCallsOnly(compactHistory(turns), () => sent, () => true)[0]).toMatchObject({ toolCalls: [{ input: sent }] });
	});

	it("a long command keeps its first line and its result", () => {
		const turns = [{ kind: "assistant", seq: 1, text: "", toolCalls: [{ callId: "h", name: "run_command", input: { command: `cat > A.java <<'E'\n${big}\nE` } }] } as Message, { kind: "tool", callId: "h", name: "run_command", ok: true, output: "exit 0", seq: 2 } as Message, ...Array.from({ length: 20 }, (_, i) => ({ kind: "assistant", text: `turn ${i}`, toolCalls: [], seq: 20 + i }) as Message)];
		expect(wholeCallsOnly(compactHistory(turns))[0]).toEqual({ kind: "system", seq: 1 + 1, text: "[earlier call, seq 1: run_command — `cat > A.java <<'E'`\nexit 0]" });
	});
});

describe("a symbol declared only in a failed edit", () => {
	it("is named as the run's own unapplied code, not looked up on the classpath", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "unapplied-"));
		mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
		writeFileSync(path.join(root, "src/main/java/x/Reader.java"), "package x;\npublic class Reader {}\n");
		writeFileSync(path.join(root, "src/main/java/x/Main.java"), "package x;\npublic class Main {}\n");
		const script: ToolCall[][] = [
			[{ callId: "e1", name: "edit_file", input: { path: "src/main/java/x/Reader.java", edits: [{ old_text: "public class Reader {}", new_text: "public class Reader {\n  public record Row(String a) {}\n  public java.util.List<Row> readRows() { return null; }\n}" }] } }],
			[{ callId: "c1", name: "run_command", input: { command: "mvn -q compile" } }],
		];
		const model: ModelPort = { async complete(): Promise<ModelResponse> { const calls = script.shift(); return { text: calls ? "" : "Done.", toolCalls: calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const probed: string[] = [];
		const tools: ToolPort = {
			specs: () => ["edit_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })),
			execute: async (name): Promise<ToolResult> =>
				name === "edit_file"
					? { ok: false, output: "tool error: Edit 1 NOT applied" }
					: { ok: false, output: `[ERROR] ${root}/src/main/java/x/Main.java:[5,9] cannot find symbol\n[ERROR]   symbol:   class Row\n[ERROR]   location: class x.Main\n[INFO] BUILD FAILURE` },
		};
		const log = new MemoryEventLog(() => 1);
		const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l3-autonomous", autonomySource: "run" });
		const planner = { plan: async () => ({ tasks: [], continueIds: [] }) };
		const symbolProbe = { resolve: async (q: { symbol?: string }) => (probed.push(q.symbol ?? "?"), { matches: [{ name: "Row", container: "org.apache.poi.ss.usermodel" }] }) };
		await new HarnessLoop({ runId: "r", log, model, tools, workspaceRoot: root, writable: true, symbolProbe, behavior: { ...defaultBehavior(), control, planner } } as never).run("Make Main read rows.");
		const events = await log.read();
		const note = events.find((e) => e.type === "steer.note" && e.rule === "implementation.unapplied-declaration");
		expect(note?.type === "steer.note" && note.text).toContain("`Row` is declared only in your edit of src/main/java/x/Reader.java");
		expect(probed).toEqual([]);
	});
});

describe("execution state", () => {
	it("says how many edits of a file failed and why, until one goes in; other failures by their newest", () => {
		let seq = 0;
		const call = (id: string, name: string, input: unknown, ok: boolean): SessionEvent[] => [
			{ type: "model.response", turn: seq, text: "", toolCalls: [{ callId: id, name, input }], seq: ++seq, at: 0, runId: "r" } as SessionEvent,
			{ type: "tool.requested", callId: id, name, input, seq: ++seq, at: 0, runId: "r" } as SessionEvent,
			{ type: "tool.finished", callId: id, name, ok, output: ok ? "ok" : name === "edit_file" ? (id === "a" ? "tool error: edits looks like JSON but cannot be parsed; check quotes" : "tool error: Edit 1 NOT applied: Edit 1: old_text was not found in A.java.") : "failed", seq: ++seq, at: 0, runId: "r" } as SessionEvent,
		];
		const base = [...call("a", "edit_file", { path: "A.java", edits: [] }, false), ...call("b", "edit_file", { path: "A.java", edits: [] }, false), ...call("p1", "task_replace", { tasks: [] }, false), ...call("p2", "task_replace", { tasks: [] }, false)];
		const before = executionStateNote(project(base))!;
		expect(before).toContain("Your last 2 edits of A.java failed and changed nothing: 1× `edits` could not be read; 1× old_text is not the file's text");
		expect(before).not.toContain("edit_file at seq");
		expect(before).toContain(`task_replace at seq 12`);
		expect(before).not.toContain(`task_replace at seq 9 `);
		const after = executionStateNote(project([...base, ...call("w", "write_file", { path: "A.java", content: "x" }, true)]))!;
		expect(after).not.toContain("edits of A.java failed");
	});
});

import { pinnedRefusedPlan } from "../../src/context/adapters/harnessProjection";

describe("a refused plan is pinned until a plan lands", () => {
	const plan = (id: string, ok: boolean, seq: number, size = 3000): Message[] => [
		{ kind: "assistant", text: "", toolCalls: [{ callId: id, name: "task_replace", input: { tasks: [{ id: "t1", note: "x".repeat(size) }] } }], seq } as Message,
		{ kind: "tool", callId: id, name: "task_replace", ok, output: ok ? "Plan replaces" : "Refused by plan.checks:\n- r8 has no task", seq: seq + 1 } as Message,
	];
	const filler = (n: number, from: number): Message[] => Array.from({ length: n }, (_, i) => ({ kind: "assistant", text: `turn ${i}`, toolCalls: [], seq: from + i }) as Message);
	const inputsOf = (msgs: Message[]) => {
		const m = new Map<string, unknown>();
		for (const x of msgs) if (x.kind === "assistant") for (const c of x.toolCalls) m.set(c.callId, c.input);
		return m;
	};

	it("the newest unresolved refusal is pinned in full, with its refusal", () => {
		const msgs = [...plan("p1", false, 1), ...filler(3, 10)];
		const pin = pinnedRefusedPlan(msgs, inputsOf(msgs))!;
		expect(pin).toContain("pinned until a plan lands");
		expect(pin).toContain("Refused by plan.checks");
		expect(pin).toContain("x".repeat(3000));
	});

	it("a later accepted plan releases the pin", () => {
		const msgs = [...plan("p1", false, 1), ...plan("p2", true, 30), ...filler(3, 60)];
		expect(pinnedRefusedPlan(msgs, inputsOf(msgs))).toBeUndefined();
	});

	it("the refused call's arguments leave history once they are older than the full window", () => {
		const msgs = [...plan("p1", false, 1, 9000), ...filler(24, 10)];
		const out = compactHistory(msgs);
		expect(JSON.stringify(out)).not.toContain("x".repeat(9000));
	});
});
