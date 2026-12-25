/** solar v21-r1 audit: the harness taught the model to fake edits, and four other false or missing facts.
 *  - Old write calls were replaced by "[earlier: edit_file X — 1 edit(s), ok]" inside the model's own reply; the
 *    model then wrote that line instead of calling edit_file (12 replies, one real edit between seq 240 and 404).
 *  - "Put ExcelReader back as it was" with the original nowhere in the request.
 *  - get_diagnostics "No diagnostics" right after the build failed on that file.
 *  - A first `sed -n` read blocked as "stuck" because `mvn compile` had failed before it. */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelResponse, SessionEvent, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { fabricatedCallLines, groupToolResults, stripFabricatedCallLines, failureSignature, type Message } from "../../src/harness/core/projections";
import { compactHistory } from "../../src/context/adapters/harnessProjection";
import { detect } from "../../src/harness/defaults/loopControl";
import { callFingerprint } from "../../src/harness/core/canonical";
import { DEFAULT_LOOP_DETECTOR } from "../../src/harness/core/contracts/ports";
import type { CallRecord } from "../../src/harness/core/policies/loopControl";

const FAKE = "Fixing that one line now.\n[earlier: edit_file src/main/java/x/CsvReader.java — 1 edit(s), ok]";

describe("old write calls stay real calls; the model's replies carry no harness text", () => {
	const big = "x".repeat(5000);
	const msgs: Message[] = [1, 2, 3, 4].flatMap((i) => [
		{ kind: "assistant", text: `turn ${i}`, seq: i * 2, toolCalls: [{ callId: `c${i}`, name: "write_file", input: { path: "a.java", content: big } }] } as Message,
		{ kind: "tool", callId: `c${i}`, name: "write_file", ok: true, output: "ok", seq: i * 2 + 1 } as Message,
	]);

	it("groupToolResults leaves every write call and its text as the model sent it", () => {
		const a = groupToolResults(msgs).filter((m) => m.kind === "assistant") as Extract<Message, { kind: "assistant" }>[];
		expect(a.map((m) => m.text)).toEqual(["turn 1", "turn 2", "turn 3", "turn 4"]);
		expect(a.every((m) => m.toolCalls.length === 1 && (m.toolCalls[0]!.input as { content: string }).content === big)).toBe(true);
		expect(JSON.stringify(groupToolResults(msgs))).not.toContain("[earlier:");
	});

	it("a fabricated call line is found, and stripped from replayed history", () => {
		expect(fabricatedCallLines(FAKE)).toEqual([{ line: "[earlier: edit_file src/main/java/x/CsvReader.java — 1 edit(s), ok]", tool: "edit_file", path: "src/main/java/x/CsvReader.java" }]);
		expect(stripFabricatedCallLines(FAKE)).toBe("Fixing that one line now.");
		const out = compactHistory([{ kind: "assistant", text: FAKE, seq: 1, toolCalls: [] } as Message]);
		expect((out[0] as { text: string }).text).toBe("Fixing that one line now.");
	});
});

const CSV = "src/main/java/x/CsvReader.java";
const EXCEL = "src/main/java/x/ExcelReader.java";
const TASK = `Add CSV input. Requirements:
1. .xlsx uses the existing ExcelReader unchanged.
2. mvn -q compile succeeds and mvn test passes.
Done means: the build is green.`;
const BUILD_FAIL = `exit 1\n[ERROR] COMPILATION ERROR :\n[ERROR] /ws/${CSV}:[51,26] incompatible types: possible lossy conversion from long to int\n[INFO] BUILD FAILURE`;

function run(script: Array<{ text?: string; calls: ToolCall[] }>) {
	const root = mkdtempSync(path.join(tmpdir(), "fake-edit-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	writeFileSync(path.join(root, EXCEL), "class ExcelReader {\n  // original\n}\n");
	writeFileSync(path.join(root, CSV), "class CsvReader {}\n");
	const model: ModelPort = {
		async complete(): Promise<ModelResponse> {
			const next = script.shift();
			return { text: next ? next.text ?? "" : "done", toolCalls: next?.calls ?? [], usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	const tools: ToolPort = {
		specs: () => ["write_file", "run_command", "get_diagnostics"].map((name) => ({ name, description: "", inputSchema: {} })),
		execute: async (name, input): Promise<ToolResult> => {
			const i = input as { path?: string; content?: string; command?: string };
			if (name === "write_file") {
				writeFileSync(path.join(root, i.path!), i.content!);
				return { ok: true, output: `Wrote ${i.path}` };
			}
			if (name === "get_diagnostics") return { ok: true, output: "No diagnostics." };
			return { ok: false, output: BUILD_FAIL };
		},
	};
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({ runId: "r", log, model, tools, workspaceRoot: root, writable: true });
	return { loop, log, root };
}

const notes = (events: SessionEvent[], rule: string) => events.filter((e) => e.type === "steer.note" && e.rule === rule).map((e) => (e as { text: string }).text);
const output = (events: SessionEvent[], callId: string) => (events.find((e) => e.type === "tool.finished" && e.callId === callId) as { output: string } | undefined)?.output ?? "";

describe("the loop says plainly when a reply claimed a call it did not send", () => {
	it("a reply with the edit line but only a build call gets 'No edit was made'", async () => {
		const { loop, log } = run([{ text: FAKE, calls: [{ callId: "b1", name: "run_command", input: { command: "mvn -q compile" } }] }]);
		await loop.run("fix the build");
		const [note] = notes(await log.read(), "call.not-made");
		expect(note).toBe(`No edit was made. Your last reply contains the text "[earlier: edit_file ${CSV} — 1 edit(s), ok]", but no edit_file call was sent, so ${CSV} is unchanged. Writing that line does nothing. To change a file, call edit_file (or write_file).`);
	});

	it("a reply that really edits says nothing", async () => {
		const { loop, log } = run([{ text: "[earlier: write_file x]", calls: [{ callId: "w1", name: "write_file", input: { path: CSV, content: "class CsvReader { }\n" } }] }]);
		await loop.run("fix the build");
		expect(notes(await log.read(), "call.not-made")).toEqual([]);
	});
});

describe("a changed protected file is reported, with no restore command", () => {
	it("the requirement and the note say what changed, and nothing is saved or copied", async () => {
		const { loop, log, root } = run([{ calls: [{ callId: "w1", name: "write_file", input: { path: EXCEL, content: "class ExcelReader { int changed; }\n" } }] }]);
		await loop.run(TASK);
		const events = await log.read();
		expect(notes(events, "requirements.broken")[0]).not.toMatch(/cp |restore/i);
		const status = events.find((e) => e.type === "requirement.status" && e.id === "r1") as { reason: string } | undefined;
		expect(status?.reason).toBe(`${EXCEL} changed, and this requirement says it stays unchanged`);
		expect(existsSync(path.join(root, ".kronyx", "originals"))).toBe(false);
	});
});

describe("empty diagnostics do not override a failing build", () => {
	it("'No diagnostics' after a failed build with no edit since quotes the build's error", async () => {
		const { loop, log } = run([
			{ calls: [{ callId: "b1", name: "run_command", input: { command: "mvn -q compile" } }] },
			{ calls: [{ callId: "d1", name: "get_diagnostics", input: { path: CSV } }] },
		]);
		await loop.run("fix the build");
		const out = output(await log.read(), "d1");
		expect(out).toContain("No diagnostics.");
		expect(out).toContain("failed and no source file changed since, so that failure still stands:");
		expect(out).toContain(`${CSV}:[51,26] incompatible types: possible lossy conversion from long to int`);
	});

	it("after an edit, 'No diagnostics' stands as it is", async () => {
		const { loop, log } = run([
			{ calls: [{ callId: "b1", name: "run_command", input: { command: "mvn -q compile" } }] },
			{ calls: [{ callId: "w1", name: "write_file", input: { path: CSV, content: "class CsvReader { int i; }\n" } }] },
			{ calls: [{ callId: "d1", name: "get_diagnostics", input: { path: CSV } }] },
		]);
		await loop.run("fix the build");
		expect(output(await log.read(), "d1").trim()).toBe("No diagnostics.");
	});
});

describe("a read-only shell command is never part of a build-failure streak", () => {
	const err = "exit 1\n[ERROR] CsvReader.java:[51,26] incompatible types";
	const failed = (id: string, command: string): CallRecord => ({ callId: id, fingerprint: callFingerprint("run_command", { command }), resultHash: `h-${id}`, failSig: failureSignature(err) });
	const history = [failed("v1", "mvn -q compile 2>&1 | head -40"), failed("v2", "mvn -q compile")];

	it("the first `sed -n` read after two failed builds is not stuck", () => {
		expect(detect(history, callFingerprint("run_command", { command: "sed -n '45,52p' src/x/CsvReader.java; echo \"---\"; wc -l src/x/CsvReader.java" }), DEFAULT_LOOP_DETECTOR)).toBeUndefined();
	});

	it("a third identical failing build still is", () => {
		expect(detect(history, callFingerprint("run_command", { command: "mvn compile -q" }), DEFAULT_LOOP_DETECTOR)).toBe("stuck");
	});
});
