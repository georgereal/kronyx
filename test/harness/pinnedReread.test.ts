/** Rereading a file that has not changed (adv-solar-v17: 23 reads of RepoProcessor.java; v18: 96 range reads of
 *  ExcelReader.java). Every read returns the text; the third read of the same version is answered once with that
 *  fact and the current error with the lines around it. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelResponse, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";

const REL = "src/main/java/x/A.java";
const FILE = ["package x;", "class A {", "  int x = \"one\";", "}"];
const readOut = `${REL} (lines 1-4 of 4).\n${FILE.map((l, i) => `${i + 1}| ${l}`).join("\n")}`;
const BUILD_ERR = `exit 1\n[ERROR] /tmp/ws/${REL}:[3,11] incompatible types: String cannot be converted to int\n[INFO] BUILD FAILURE`;

function run(script: ToolCall[][], workingFiles = true) {
	const root = mkdtempSync(path.join(tmpdir(), "reread-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	writeFileSync(path.join(root, REL), `${FILE.join("\n")}\n`);
	const model: ModelPort = {
		async complete(): Promise<ModelResponse> {
			const calls = script.shift();
			return { text: calls ? "" : "done", toolCalls: calls ?? [], usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	let executed = 0;
	const tools: ToolPort = {
		specs: () => [{ name: "read_file", description: "", inputSchema: {} }, { name: "run_command", description: "", inputSchema: {} }],
		execute: async (name): Promise<ToolResult> => {
			if (name === "run_command") return { ok: false, output: BUILD_ERR };
			executed++;
			return { ok: true, output: readOut };
		},
	};
	const log = new MemoryEventLog(() => 1);
	const behavior = { ...defaultBehavior(), ...(workingFiles ? { workingFiles: { maxFiles: 3, maxChars: 40_000, maxFileChars: 25_000 } } : {}) };
	const loop = new HarnessLoop({ runId: "r", log, model, tools, workspaceRoot: root, behavior });
	return { loop, log, executed: () => executed };
}

const read = (id: string, extra: Record<string, unknown> = {}): ToolCall[] => [{ callId: id, name: "read_file", input: { path: REL, ...extra } }];
const build: ToolCall[] = [{ callId: "b1", name: "run_command", input: { command: "mvn -q compile" } }];
const outputs = async (log: MemoryEventLog) =>
	(await log.read()).filter((e) => e.type === "tool.finished" && (e as { callId: string }).callId.startsWith("r")).map((e) => (e as { output: string }).output);

describe("rereading a file that has not changed", () => {
	it("returns the text twice, then once says so with the current error and the lines around it", async () => {
		const { loop, log } = run([build, read("r1"), read("r2"), read("r3"), read("r4")]);
		await loop.run("fix A.java");
		const out = await outputs(log);
		expect(out[0]).toContain('3|   int x = "one";');
		expect(out[1]).toContain('3|   int x = "one";');
		expect(out[2]).toContain(`You have read ${REL} 3 times and it has not changed since`);
		expect(out[2]).toContain("incompatible types: String cannot be converted to int");
		expect(out[2]).toContain(`${REL} lines 1-4 (the error line is marked >):`);
		expect(out[2]).toContain('>3|   int x = "one";');
		// Said once per version of the file: the next read gets the text again.
		expect(out[3]).toContain('3|   int x = "one";');
		expect(out[3]).not.toContain("You have read");
	});

	it("range reads count too, and the rule holds without a Working-files pin", async () => {
		const { loop, log, executed } = run([build, read("r1", { start_line: 1, end_line: 2 }), read("r2", { start_line: 2, end_line: 4 }), read("r3", { start_line: 3, end_line: 3 })], false);
		await loop.run("fix A.java");
		const out = await outputs(log);
		expect(executed()).toBe(2);
		expect(out[2]).toContain("You have read");
		expect(out[2]).toContain('>3|   int x = "one";');
	});

	it("with no failing check it says so instead of quoting an error", async () => {
		const { loop, log } = run([read("r1"), read("r2"), read("r3")]);
		await loop.run("look at A.java");
		const out = await outputs(log);
		expect(out[2]).toContain("You have read");
		expect(out[2]).toContain("No build or test has run yet");
	});
});
