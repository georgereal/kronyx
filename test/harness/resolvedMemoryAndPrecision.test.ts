import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { HarnessState, Message } from "../../src/harness/core/projections";
import { initialState } from "../../src/harness/core/projections";
import { buildMemoryNote, currentStateNote, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import type { ModelPort, ModelResponse, SessionEvent, ToolCall, ToolPort } from "../../src/harness/core/contracts";

const ask = (callId: string, command: string, seq: number): Message =>
	({ kind: "assistant", text: "", toolCalls: [{ callId, name: "run_command", input: { command } }], seq }) as Message;
const result = (callId: string, output: string, seq: number, ok: boolean): Message =>
	({ kind: "tool", callId, name: "run_command", ok, output, seq }) as Message;
const stateWith = (messages: Message[]): HarnessState => ({ ...initialState(), messages });
const COMPILE_ERR = "[ERROR] src/main/java/T.java:[46,55] variable filePath might not have been initialized\nBUILD FAILURE";

describe("Build memory drops resolved failures", () => {
	it("a compile error fixed by a later passing compile is no longer 'do not repeat'", () => {
		const state = stateWith([
			ask("c1", "cd /ws && mvn -q compile", 1), result("c1", COMPILE_ERR, 2, false),
			ask("c2", "cd /ws && mvn -q compile", 3), result("c2", "exit 0", 4, true),
			ask("c3", "cd /ws && mvn -q test", 5), result("c3", "[ERROR] Tests run: 3, Failures: 1\n[ERROR]   R.testX:9 expected <1> but was <2>", 6, false),
		]);
		const memory = buildMemoryNote(state, toolInputsByCallId(state));
		expect(memory ?? "").not.toContain("filePath might not have been initialized");
	});

	it("a failure that was never fixed stays in Build memory", () => {
		const state = stateWith([
			ask("c1", "mvn -q compile", 1), result("c1", "[ERROR] src/main/java/R.java:[12,9] cannot find symbol", 2, false),
			ask("c2", "mvn -q compile", 3), result("c2", "[ERROR] src/main/java/R.java:[30,4] incompatible types: int cannot be converted to String", 4, false),
		]);
		const memory = buildMemoryNote(state, toolInputsByCallId(state)) ?? "";
		expect(memory).toContain("R.java:[12,9] cannot find symbol");
		expect(memory).toContain("do not repeat");
	});
});

describe("precision conflict note", () => {
	const root = (files: Record<string, string>): string => {
		const dir = mkdtempSync(path.join(tmpdir(), "prec-"));
		for (const [rel, text] of Object.entries(files)) {
			mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
			writeFileSync(path.join(dir, rel), text);
		}
		return dir;
	};

	it("names the precision the existing tests pin and says which new expectation to change; no pause-and-plan", async () => {
		const ws = root({
			"src/test/java/ExcelReaderTest.java": 'assertTrue(out.contains("1.00 KB"));\n',
			"src/test/java/CSVReaderTest.java": 'assertTrue(out.contains("500 KB"));\n',
		});
		const script: ToolCall[][] = [[{ callId: "w1", name: "write_file", input: { path: "src/test/java/CSVReaderTest.java", content: 'assertTrue(out.contains("500 KB"));\n' } }], []];
		const model: ModelPort = {
			async complete(): Promise<ModelResponse> {
				const calls = script.shift() ?? [];
				return { text: calls.length ? "" : "done", toolCalls: calls, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const tools: ToolPort = {
			specs: () => [{ name: "write_file", description: "", inputSchema: {} }],
			execute: async () => ({ ok: true, output: "Overwrote src/test/java/CSVReaderTest.java" }),
		};
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "run-1", log, model, tools, workspaceRoot: ws, writable: () => true }).run("csv");
		const notes = (await log.read()).filter((e): e is Extract<SessionEvent, { type: "steer.note" }> => e.type === "steer.note" && e.rule === "implementation.test-conflict");
		expect(notes).toHaveLength(1);
		const text = notes[0]!.text;
		expect(text).toContain("already pin 2 decimals");
		expect(text).toContain("ExcelReaderTest.java");
		expect(text).toContain("CSVReaderTest.java");
		expect(text).not.toContain("pause and plan");
		expect(text).not.toContain("Do not change the formatter");
	});
});

describe("Current state does not quote errors against a file rewritten since", () => {
	const write = (callId: string, p: string, seq: number): Message[] => [
		({ kind: "assistant", text: "", toolCalls: [{ callId, name: "write_file", input: { path: p, content: "class X {}" } }], seq }) as Message,
		({ kind: "tool", callId, name: "write_file", ok: true, output: `Overwrote ${p}`, seq: seq + 1 }) as Message,
	];
	it("collapses the changed file's error lines and keeps errors in unchanged files", () => {
		const out = "[ERROR] /ws/src/test/java/CSVReaderTest.java:[44,39] incompatible thrown types IOException in functional expression\n[ERROR] /ws/src/main/java/Other.java:[7,3] cannot find symbol\nBUILD FAILURE";
		const state = stateWith([
			ask("c1", "mvn -q test", 1), result("c1", out, 2, false),
			...write("w1", "src/test/java/CSVReaderTest.java", 3),
		]);
		const text = currentStateNote(state, toolInputsByCallId(state)) ?? "";
		expect(text).not.toContain("[44,39]");
		expect(text).toContain("reported against an earlier version");
		expect(text).toContain("Other.java:[7,3]");
	});
});
