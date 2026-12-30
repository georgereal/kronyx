import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolContext } from "@cline/shared";
import { createFileTools } from "../../src/tools/fileTools";
import { resolveRangeRetry } from "../../src/harness/tools/retryRange";
import { rangeFor } from "../../src/tools/matching";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { parseSessionEvent, type ModelRequest } from "../../src/harness/core/contracts";

const path = "demo.ts";
const content = "function demo() {\n  first();\n  a();\n  b();\n  c();\n  d();\n  e();\n  last();\n}\n";
const new_text = "  first();\n  changed();\n  last();";
const retry = { path, start_line: 2, end_line: 8, reuse_call_id: "original" };

describe("range reuse", () => {
	it("rejects non-unique anchors", () => {
		expect(rangeFor(["first();", "last();", "first();", "last();"], new_text, 1, 4, true)).toBeUndefined();
	});
	it.each(["ok", "denied", "changed"])("resolves before normal execution, including %s", async mode => {
		const root = mkdtempSync(join(tmpdir(), "range-"));
		try {
			const file = join(root, path);
			writeFileSync(file, content);
			const tools = createFileTools({ root });
			const ctx = { agentId: "test", iteration: 1 } as AgentToolContext;
			const tool = (name: string) => tools.find(t => t.name === name)!;
			await tool("read_file").execute({ path }, ctx);
			const requests: ModelRequest[] = [];
			const log = new MemoryEventLog(() => 1);
			const calls = [
				{ name: "replace_lines", callId: "original", input: { path, start_line: 6, end_line: 9, new_text } },
				{ name: "replace_lines", callId: "retry", input: retry },
			];
			const loop = new HarnessLoop({ runId: "r", log, writable: true, workspaceRoot: root, limits: { maxTurns: 3 },
				model: { complete: async req => {
					requests.push(req);
					const call = calls.shift();
					return { text: call ? "" : "Done", toolCalls: call ? [call] : [] };
				} },
				tools: { specs: () => [{ name: "replace_lines", description: "", inputSchema: {} }],
					execute: async (name, input, id) => {
						if (id === "retry" && mode === "changed") writeFileSync(file, content + "// changed\n");
						if (id === "retry" && mode === "denied") return { ok: false, output: "Blocked: permission denied" };
						return { ok: true, output: String(await tool(name).execute(input as never, ctx)) };
					} },
			});
			await loop.run("Update demo.ts");
			const events = (await log.read()).map(e => parseSessionEvent(JSON.parse(JSON.stringify(e))));
			const first = events.find(e => e.type === "tool.finished");
			expect(first).toMatchObject({ ok: false, editBase: { retry: { start: 2, end: 8 } } });
			expect(JSON.stringify(requests[1]?.tools)).toContain("reuse_call_id");
			const before = events.slice(0, events.findIndex(e => e.type === "tool.requested" && e.callId === "retry"));
			expect(resolveRangeRetry(before, "r", retry)?.input.new_text).toBe(new_text);
			for (const bad of [{ path: "other.ts" }, { end_line: 9 }, { new_text }, { reuse_call_id: "other" }]) expect(resolveRangeRetry(before, "r", { ...retry, ...bad })).toBeUndefined();
			expect(resolveRangeRetry(before, "other", retry)).toBeUndefined();
			// A partial write to the target after the refusal invalidates even a known call ID.
			const afterPartial = [...before,
				parseSessionEvent({ type: "tool.requested", name: "edit_file", callId: "partial", runId: "r", seq: 900, at: 1, input: { path } }),
				parseSessionEvent({ type: "tool.finished", name: "edit_file", callId: "partial", runId: "r", seq: 901, at: 2, ok: true, output: "applied 1 of 2 edits" }),
			];
			expect(resolveRangeRetry(afterPartial, "r", retry)).toBeUndefined();
			expect(JSON.stringify(requests[2]?.tools ?? [])).not.toContain("reuse_call_id");
			expect(resolveRangeRetry(events, "r", retry)).toBeUndefined();
			expect(events.find(e => e.type === "tool.requested" && e.callId === "retry")).toMatchObject({ input: { new_text } });
			const actual = readFileSync(file, "utf8");
			expect(actual).toBe(mode === "ok" ? "function demo() {\n" + new_text + "\n}\n" : mode === "changed" ? content + "// changed\n" : content);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});
});
