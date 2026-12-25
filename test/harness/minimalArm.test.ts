import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { MINIMAL_OFF_RULES, ruleOffInArm } from "../../src/harness/core/arms";
import { HarnessLoop } from "../../src/harness/core/loop";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { ModelPort, ModelRequest, ModelResponse, ToolCall, ToolPort, ToolResult, ToolSpec } from "../../src/harness/core/contracts";

// A/B arm "minimal" (eval): the rules in arms.ts are off; build errors, the example and the rollback stay.
describe("arm membership", () => {
	it("is off only for the minimal arm and only for the listed rules", () => {
		expect(ruleOffInArm("minimal", "force.edit-only")).toBe(true);
		expect(ruleOffInArm(undefined, "force.edit-only")).toBe(false);
		expect(ruleOffInArm("minimal", "implementation.build")).toBe(false);
		expect(ruleOffInArm("minimal", "implementation.verify-failure-repair")).toBe(false);
		expect(MINIMAL_OFF_RULES.has("implementation.leftovers")).toBe(true);
	});
});

describe("arm minimal: rollback after two failing builds", () => {
	it("restores the text the last passing build saw, and says so", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "arm-rollback-"));
		mkdirSync(path.join(root, "src"), { recursive: true });
		const good = "public class T {\n  static int f() { return 1; }\n}\n";
		const writeSpec: ToolSpec = { name: "write_file", description: "", inputSchema: {} };
		const tools: ToolPort = {
			specs: () => [writeSpec],
			execute: async (_name, input): Promise<ToolResult> => {
				const { path: rel, content } = input as { path: string; content: string };
				writeFileSync(path.join(root, rel), content);
				return { ok: true, output: `wrote ${rel}` };
			},
		};
		const write = (id: string, content: string): ToolCall => ({ callId: id, name: "write_file", input: { path: "src/T.java", content } });
		const script = [
			{ text: "", calls: [write("w1", good)] },
			{ text: "", calls: [write("w2", "public class T {\n  static int f() { return ; }\n}\n")] },
			{ text: "", calls: [write("w3", "public class T {\n  static int f() { return 1 }\n}\n")] },
			{ text: "done", calls: [] },
		];
		const requests: ModelRequest[] = [];
		const model: ModelPort = {
			async complete(request) {
				requests.push(request);
				const next = script.shift();
				if (!next) throw new Error("model called more times than scripted");
				return { text: next.text, toolCalls: next.calls, usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } } as ModelResponse;
			},
		};
		// Builds: the good text passes; both later texts fail.
		const verdicts = [true, false, false];
		const behavior = { ...defaultBehavior(), experimentArm: "minimal" as const };
		const loop = new HarnessLoop({
			runId: "arm-rollback",
			log: new MemoryEventLog(() => 1),
			model,
			tools,
			workspaceRoot: root,
			behavior,
			postEditCheck: async () => {
				const ok = verdicts.shift() ?? true;
				return { ok, output: ok ? "" : "[ERROR] /w/src/T.java:[2,35] illegal start of expression" };
			},
		});
		await loop.run("make T return one");
		expect(readFileSync(path.join(root, "src/T.java"), "utf8")).toBe(good);
		expect(JSON.stringify(requests.at(-1)!.messages)).toContain("back to the text they had when the build last passed");
		// The failing edits' error without the workspace path or a line number of text that is gone (r28).
		const sent = JSON.stringify(requests.at(-1)!.messages);
		expect(sent).toMatch(/Make the next change against that text, as a smaller step\. (?:What failed in those edits|Their first error: illegal start of expression in T\.java)/);
		expect(sent).not.toContain("/w/src/T.java:[2,35]");
		// The restore is logged as the harness's own change and the build runs again on the restored text.
		expect(JSON.stringify(requests.at(-1)!.messages)).toContain("The build was run again on it and passes.");
	});

	it("does not roll back in the default arm", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "arm-default-"));
		const bad = "public class T {\n  static int f() { return ; }\n}\n";
		const writeSpec: ToolSpec = { name: "write_file", description: "", inputSchema: {} };
		const tools: ToolPort = {
			specs: () => [writeSpec],
			execute: async (_name, input): Promise<ToolResult> => {
				const { path: rel, content } = input as { path: string; content: string };
				mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
				writeFileSync(path.join(root, rel), content);
				return { ok: true, output: `wrote ${rel}` };
			},
		};
		const script = [
			{ text: "", calls: [{ callId: "a", name: "write_file", input: { path: "src/T.java", content: "public class T {}\n" } }] as ToolCall[] },
			{ text: "", calls: [{ callId: "b", name: "write_file", input: { path: "src/T.java", content: bad } }] as ToolCall[] },
			{ text: "", calls: [{ callId: "c", name: "write_file", input: { path: "src/T.java", content: bad + "\n" } }] as ToolCall[] },
			{ text: "done", calls: [] },
		];
		const model: ModelPort = {
			async complete() {
				const next = script.shift();
				if (!next) throw new Error("model called more times than scripted");
				return { text: next.text, toolCalls: next.calls, usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } } as ModelResponse;
			},
		};
		const verdicts = [true, false, false];
		const loop = new HarnessLoop({
			runId: "arm-default",
			log: new MemoryEventLog(() => 1),
			model,
			tools,
			workspaceRoot: root,
			postEditCheck: async () => {
				const ok = verdicts.shift() ?? true;
				return { ok, output: ok ? "" : "[ERROR] /w/src/T.java:[2,35] illegal start of expression" };
			},
		});
		await loop.run("make T return one");
		expect(readFileSync(path.join(root, "src/T.java"), "utf8")).toBe(bad + "\n");
	});
});
