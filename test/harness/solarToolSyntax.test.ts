import { describe, expect, it } from "vitest";
import type { ModelPort, ToolSpec } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior, type HarnessBehavior } from "../../src/harness/core/behavior";
import { recoverSolarToolCalls } from "../../src/harness/behaviors/solarToolSyntax";
import { resolveBehaviorProfile } from "../../src/harness/behaviors";
import { createFileTools } from "../../src/tools/fileTools";
import { createHarnessToolPort } from "../../src/harness/tools/toolPort";
import { mkdtempSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Shaped exactly like solar's logged blocks (threadestimator runs, 2026-12-04).
const READ = `I'll read the config.
<|tool_call:start|>name="read_file"
<|tool_arg:start|>name="path" string="true"<|tool_arg:value|>src/main/java/com/threadestimator/Config.java<|tool_arg:end|>
<|tool_arg:start|>name="start_line" string="false"<|tool_arg:value|>1<|tool_arg:end|>
<|tool_call:end|>`;

const specs: ToolSpec[] = [
	{ name: "read_file", description: "", inputSchema: { type: "object", properties: { path: { type: "string" }, start_line: { type: "integer" }, end_line: { type: "integer" } }, required: ["path"] } },
	{ name: "run_command", description: "", inputSchema: { type: "object", properties: { command: { type: "string" }, timeout_seconds: { type: "integer" } }, required: ["command"] } },
];

describe("solar native tool-call syntax", () => {
	it("recovers a logged read_file block into a real call, with a typed integer argument", () => {
		const out = recoverSolarToolCalls(READ, specs);
		expect(out.calls).toEqual([{ name: "read_file", input: { path: "src/main/java/com/threadestimator/Config.java", start_line: 1 } }]);
		expect(out.text).toBe("I'll read the config.");
	});

	it("keeps multi-line string values intact", () => {
		const text = `<|tool_call:start|>name="run_command"\n<|tool_arg:start|>name="command" string="true"<|tool_arg:value|>cd x && mvn test\necho done<|tool_arg:end|>\n<|tool_call:end|>`;
		expect(recoverSolarToolCalls(text, specs).calls[0]!.input).toEqual({ command: "cd x && mvn test\necho done" });
	});

	it("does not recover a tool the run does not offer (solar's 'str_replace' is a command, not a tool)", () => {
		const text = `<|tool_call:start|>name="str_replace"\n<|tool_arg:start|>name="path" string="true"<|tool_arg:value|>a.java<|tool_arg:end|>\n<|tool_call:end|>`;
		const out = recoverSolarToolCalls(text, specs);
		expect(out.calls).toEqual([]);
		expect(out.text).toContain("str_replace");
	});

	it("refuses arguments that break the schema: missing required, unknown key, wrong type", () => {
		const missing = `<|tool_call:start|>name="read_file"\n<|tool_arg:start|>name="start_line" string="false"<|tool_arg:value|>1<|tool_arg:end|>\n<|tool_call:end|>`;
		const unknown = `<|tool_call:start|>name="read_file"\n<|tool_arg:start|>name="path" string="true"<|tool_arg:value|>a.java<|tool_arg:end|>\n<|tool_arg:start|>name="bogus" string="true"<|tool_arg:value|>x<|tool_arg:end|>\n<|tool_call:end|>`;
		const wrongType = `<|tool_call:start|>name="read_file"\n<|tool_arg:start|>name="path" string="true"<|tool_arg:value|>a.java<|tool_arg:end|>\n<|tool_arg:start|>name="start_line" string="true"<|tool_arg:value|>one<|tool_arg:end|>\n<|tool_call:end|>`;
		for (const t of [missing, unknown, wrongType]) expect(recoverSolarToolCalls(t, specs).calls).toEqual([]);
	});

	it("recovers the valid blocks in a mixed message and leaves the invalid one in the text", () => {
		const bad = `<|tool_call:start|>name="str_replace"\n<|tool_arg:start|>name="path" string="true"<|tool_arg:value|>a.java<|tool_arg:end|>\n<|tool_call:end|>`;
		const out = recoverSolarToolCalls(`${READ}\n${bad}`, specs);
		expect(out.calls.map((c) => c.name)).toEqual(["read_file"]);
		expect(out.text).toContain("str_replace");
	});

	it("is not on the solar profile (dropped by decision: solar profile = nemotron-3.5 + masked-exit fix)", () => {
		const solar = resolveBehaviorProfile({ providerId: "openrouter", modelId: "upstage/solar-mini-4-5" });
		const gpt = resolveBehaviorProfile({ providerId: "openrouter", modelId: "openai/gpt-5-nano" });
		expect(solar.textToolCalls).toBeUndefined();
		expect(gpt.textToolCalls).toBeUndefined();
	});

	it("the loop runs a recovered call: it is logged, paired, executed, and the run progresses", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "solar-syn-"));
		writeFileSync(path.join(root, "a.txt"), "hello\n");
		const tools = createFileTools({ root, onFileChanged: () => {} });
		const toolPort = createHarnessToolPort({ tools, hidden: new Set(), check: async () => "allow", confirm: async () => true });
		let turn = 0;
		const model: ModelPort = {
			complete: async () => {
				turn++;
				if (turn === 1) return { text: `<|tool_call:start|>name="read_file"\n<|tool_arg:start|>name="path" string="true"<|tool_arg:value|>a.txt<|tool_arg:end|>\n<|tool_call:end|>`, toolCalls: [] };
				return { text: "The file says hello.", toolCalls: [] };
			},
		};
		const behavior: HarnessBehavior = { ...defaultBehavior(), textToolCalls: { recover: recoverSolarToolCalls } };
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r", log, model, tools: toolPort, behavior });
		const outcome = await loop.run("read a.txt");
		const events = await log.read();
		const requested = events.filter((e) => e.type === "tool.requested");
		const finished = events.filter((e) => e.type === "tool.finished");
		expect(requested.map((e) => (e as { name: string }).name)).toEqual(["read_file"]);
		expect(finished).toHaveLength(1);
		expect((finished[0] as { ok: boolean }).ok).toBe(true);
		expect(outcome.status).toBe("completed");
	});
});

describe("solar output reserve", () => {
	it("solar carries no profile output reserve (dropped by decision); other models keep the default", async () => {
		const { profileOutputReserve } = await import("../../src/harness/behaviors");
		expect(profileOutputReserve({ providerId: "openrouter", modelId: "upstage/solar-mini-4-5" })).toBeUndefined();
		expect(profileOutputReserve({ providerId: "openrouter", modelId: "openai/gpt-5-nano" })).toBeUndefined();
	});
});
