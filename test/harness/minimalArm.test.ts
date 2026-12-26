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
	it("does not roll back after two failing builds (rollback is off, nemotron r34)", async () => {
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
		const last = "public class T {\n  static int f() { return 1 }\n}\n";
		const script = [
			{ text: "", calls: [write("w1", good)] },
			{ text: "", calls: [write("w2", "public class T {\n  static int f() { return ; }\n}\n")] },
			{ text: "", calls: [write("w3", last)] },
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
		// The failing text stays in the file; the harness does not restore the last passing build.
		expect(readFileSync(path.join(root, "src/T.java"), "utf8")).toBe(last);
		expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain("back to the text they had when the build last passed");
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
