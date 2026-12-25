import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelResponse, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { resolveRunControl } from "../../src/harness/control/resolve";

import { collapseRepeatedFailedEdits, executionStateNote } from "../../src/context/adapters/harnessProjection";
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

describe("repeated failed edits", () => {
	it("keeps only the newest failed edit of a file whole and points at replace_lines", () => {
		const out = collapseRepeatedFailedEdits([...edit(1, false), ...edit(2, false), ...edit(3, false), ...edit(4, false, "src/B.java")], ["replace_lines", "edit_file"]);
		const json = JSON.stringify(out);
		expect(json.split(big).length - 1).toBe(4); // e3's old+new text, and e4's (one failure of B.java stays whole)
		expect(json).toContain("[failed edit of src/A.java; the latest failure is below.]");
		const last = out.find((m) => m.kind === "tool" && m.callId === "e3");
		expect(last?.kind === "tool" && last.output).toContain("This is failed edit 3 of src/A.java");
		expect(last?.kind === "tool" && last.output).toContain("replace_lines");
		const b = out.find((m) => m.kind === "tool" && m.callId === "e4");
		expect(b?.kind === "tool" && b.output).toBe("tool error: Edit 1 NOT applied 4");
	});

	it("a single failure, or failures that ended in success elsewhere, change nothing", () => {
		const msgs = [...edit(1, false), ...edit(2, true)];
		expect(collapseRepeatedFailedEdits(msgs, ["replace_lines"])).toEqual(msgs);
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
	it("lists only the newest failure per target, and a later write of the file answers failed edits of it", () => {
		let seq = 0;
		const call = (id: string, name: string, input: unknown, ok: boolean): SessionEvent[] => [
			{ type: "model.response", turn: seq, text: "", toolCalls: [{ callId: id, name, input }], seq: ++seq, at: 0, runId: "r" } as SessionEvent,
			{ type: "tool.requested", callId: id, name, input, seq: ++seq, at: 0, runId: "r" } as SessionEvent,
			{ type: "tool.finished", callId: id, name, ok, output: ok ? "ok" : "failed", seq: ++seq, at: 0, runId: "r" } as SessionEvent,
		];
		const base = [...call("a", "edit_file", { path: "A.java", edits: [] }, false), ...call("b", "edit_file", { path: "A.java", edits: [] }, false), ...call("p1", "task_replace", { tasks: [] }, false), ...call("p2", "task_replace", { tasks: [] }, false)];
		const before = executionStateNote(project(base))!;
		expect(before).toContain(`edit_file at seq 6`);
		expect(before).not.toContain(`edit_file at seq 3 `);
		expect(before).toContain(`task_replace at seq 12`);
		expect(before).not.toContain(`task_replace at seq 9 `);
		const after = executionStateNote(project([...base, ...call("w", "write_file", { path: "A.java", content: "x" }, true)]))!;
		expect(after).not.toContain("edit_file at seq");
	});
});

import { compactHistory, pinnedRefusedPlan } from "../../src/context/adapters/harnessProjection";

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
