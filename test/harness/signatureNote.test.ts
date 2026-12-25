/** Loop-level: a write that changes a method's shape while an existing test calls it with the old shape gets
 *  one decision note, before the model's next write. adv-solar-v4 T19 and T33. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelResponse, ToolCall, ToolPort, ToolResult, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";

const writeSpec: ToolSpec = { name: "write_file", description: "", inputSchema: {} };
const BEFORE = "package x;\npublic class Reader {\n    public String read() { return \"a\"; }\n}\n";
const AFTER = "package x;\nimport java.util.List;\npublic class Reader {\n    public List<String> read() { return null; }\n}\n";

function scripted(script: Array<{ text: string; calls: ToolCall[] }>, seen: string[] = []): ModelPort {
	return {
		async complete(request) {
			seen.push(JSON.stringify(request.messages));
			const next = script.shift();
			if (!next) throw new Error("model called more times than scripted");
			return { text: next.text, toolCalls: next.calls, usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } } as ModelResponse;
		},
	};
}

describe("signature-conflict note in the loop", () => {
	it("names each shape switch once: a repeated switch to a shape already named adds no note", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "sigloop-"));
		mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
		mkdirSync(path.join(root, "src/test/java/x"), { recursive: true });
		writeFileSync(path.join(root, "src/main/java/x/Reader.java"), BEFORE);
		writeFileSync(path.join(root, "src/test/java/x/ReaderTest.java"), "class ReaderTest {\n  void t() { String s = new Reader().read(); }\n}\n");
		const tools: ToolPort = {
			specs: () => [writeSpec],
			execute: async (_name, input): Promise<ToolResult> => {
				const { path: rel, content } = input as { path: string; content: string };
				writeFileSync(path.join(root, rel), content);
				return { ok: true, output: `Overwrote ${rel}` };
			},
		};
		const write = (content: string, id: string) => ({ text: "", calls: [{ callId: id, name: "write_file", input: { path: "src/main/java/x/Reader.java", content } }] });
		const seen: string[] = [];
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r", log, workspaceRoot: root, tools,
			model: scripted([write(BEFORE, "w0"), write(AFTER, "w1"), write(BEFORE, "w2"), write(AFTER, "w3"), { text: "done", calls: [] }], seen),
		});
		await loop.run("change the reader");
		const notes = (await log.read()).filter((e) => e.type === "steer.note" && e.rule === "implementation.signature-conflict") as Array<{ text: string }>;
		// String -> List (named), List -> String (named: a new decision), String -> List again (already named).
		expect(notes).toHaveLength(2);
		expect(notes[0]!.text).toContain("read changed from `public String read()` to `public List<String> read()`");
		expect(notes[0]!.text).toContain("src/test/java/x/ReaderTest.java:2");
		expect(notes[1]!.text).toContain("read changed from `public List<String> read()` to `public String read()`");
		// The Facts block holds the conflict only until the file is written again: the request after w2 carries the
		// w2 conflict, not the w1 one the rewrite answered (v17: one note stayed for 40 turns after its fix).
		const afterW1 = seen[2]!;
		const afterW2 = seen[3]!;
		expect(afterW1).toContain("from `public String read()` to `public List<String> read()`");
		expect(afterW2).toContain("from `public List<String> read()` to `public String read()`");
		expect(afterW2).not.toContain("from `public String read()` to `public List<String> read()`");
	});
});
