import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { FileEventLog } from "../../src/harness/core/eventLog";
import { runHarness } from "../../src/harness/core/runner";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { createHarnessToolPort } from "../../src/harness/tools/toolPort";
import { shellExec } from "../../src/harness/tools/exec";
import { createFileTools } from "../../src/tools/fileTools";
import { buildSystemPrompt } from "../../src/agent/systemPrompt";
import type { ModelPort } from "../../src/harness/core/contracts";

describe("eval wiring smoke (scripted model, no network)", () => {
	it("drives a full planner→work→verify run in a bare fixture workspace", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "kronyx-wire-"));
		writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "x", scripts: { test: "node --test" } }));
		writeFileSync(path.join(root, "calc.js"), "module.exports = { add: (a,b) => a+b };\n");
		mkdirSync(path.join(root, ".kronyx"), { recursive: true });
		const log = await FileEventLog.open(path.join(root, ".kronyx", "s.jsonl"));

		const planJson = JSON.stringify({
			tasks: [{
				id: "t1", title: "Add multiply", acceptance: { kind: "command", command: "node --test" },
				steps: [
					{ id: "s1", text: "Edit `calc.js` to add multiply", signal: { tool: "edit_file", path: "calc.js" } },
					{ id: "s2", text: "Run `node --test` to verify", signal: { tool: "run_command", path: "node --test" } },
				],
			}],
		});
		let call = 0;
		const model: ModelPort = {
			complete: async () => {
				call++;
				if (call === 1) return { text: planJson, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (call === 2) return { text: "", toolCalls: [{ callId: "w1", name: "edit_file", input: { path: "calc.js", edits: [{ old_text: "module.exports", new_text: "exports.mul=(a,b)=>a*b;\nmodule.exports" }] } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				if (call === 3) return { text: "", toolCalls: [{ callId: "r1", name: "run_command", input: { command: "node --test 2>&1 | true; echo pass" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
				return { text: "Done — added multiply and verified.", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const tools = createFileTools({ root, onFileChanged: () => {} });
		const toolPort = createHarnessToolPort({ tools, hidden: new Set(), check: async () => "allow", confirm: async () => true });
		const outcome = await runHarness(
			{
				runId: "wire", sessionId: "wire", log, model: model as never,
				tools: toolPort, verifier: new CommandVerifier(shellExec(root)),
				system: buildSystemPrompt(root, "code"),
				emit: () => {},
			},
			"add multiply", "add multiply", { plan: true },
		);
		expect(outcome.status).toBe("completed");
		expect(readFileSync(path.join(root, "calc.js"), "utf8")).toContain("mul");
		const events = await log.read();
		const tasks = events.filter((e) => e.type === "task.created");
		expect(tasks.length).toBeGreaterThan(0);
	}, 60_000);
});
