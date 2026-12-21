/** Measured 2026-12-16 (qwen l1 r4): refused compiles built a "stuck" failure streak that blocked the
 *  real compile after an edit, while verify-before-reconstruction refused every read — a deadlock.
 *  Refusals never form a streak, and a successful write resets it for commands. */
import { describe, expect, it } from "vitest";
import { detect } from "../../src/harness/defaults/loopControl";
import { callFingerprint } from "../../src/harness/core/canonical";
import { DEFAULT_LOOP_DETECTOR } from "../../src/harness/core/contracts/ports";
import { failureSignature } from "../../src/harness/core/projections";
import type { CallRecord } from "../../src/harness/core/policies/loopControl";

const cfg = DEFAULT_LOOP_DETECTOR;
const mvn = (i: number) => callFingerprint("run_command", { command: i % 2 ? "mvn compile 2>&1" : "mvn clean compile 2>&1 | tail -20" });
const failed = (id: string, fp: string, out: string, refused = false): CallRecord => ({ callId: id, fingerprint: fp, resultHash: `h-${out}`, failSig: failureSignature(out), ...(refused ? { refused: true } : {}) });
const edit = (id: string): CallRecord => ({ callId: id, fingerprint: callFingerprint("edit_file", { path: "src/R.java", edits: [{ old_text: id, new_text: "x" }] }), resultHash: `ok-${id}` });

describe("loop control never deadlocks against the repair gates", () => {
	const refusal = "Refused by implementation.verify-before-reconstruction: This verification already failed and no successful edit has landed since.";
	it("harness refusals never build a failure streak", () => {
		const history = [1, 2, 3, 4].map((i) => failed(`r${i}`, mvn(i), refusal, true));
		expect(detect(history, callFingerprint("run_command", { command: "mvn compile -q" }), cfg)).toBeUndefined();
	});
	it("a successful write resets the failure streak for commands", () => {
		const err = "exit 1\n[ERROR] R.java:[12,3] cannot find symbol";
		const history = [failed("v1", mvn(1), err), failed("v2", mvn(2), err), edit("e1")];
		expect(detect(history, callFingerprint("run_command", { command: "mvn compile -q" }), cfg)).toBeUndefined();
		// Without the write, the same error three times is still a genuine stuck streak.
		expect(detect([failed("v1", mvn(1), err), failed("v2", mvn(2), err)], callFingerprint("run_command", { command: "mvn compile -q" }), cfg)).toBe("stuck");
	});
	it("failure signatures ignore harness banners and exit-code lines", () => {
		const a = failureSignature("exit 1\n[harness: removed 3 IDE-compiled class file(s)]\n[ERROR] R.java:[12,3] cannot find symbol");
		const b = failureSignature("exit 1\n[ERROR] R.java:[12,3] cannot find symbol");
		expect(a).toBe(b);
	});
});

describe("research ignores refused verifications", () => {
	it("one real failure plus refused unchanged re-runs never triggers research", async () => {
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const { MemoryEventLog } = await import("../../src/harness/core/eventLog");
		const { resolveBehaviorProfile } = await import("../../src/harness/behaviors");
		const variants = ["mvn compile", "mvn compile -q", "mvn -e compile", "mvn compile 2>&1", "mvn -q compile -e"];
		const script = variants.map((command, i) => [{ callId: `v${i}`, name: "run_command", input: { command } }]);
		const model = { async complete() { const c = script.shift(); return { text: c ? "" : "done", toolCalls: c ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools = { specs: () => ["run_command", "edit_file", "read_file"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async () => ({ ok: false, output: "exit 1\n[ERROR] R.java:[12,3] cannot find symbol" }) };
		let researched = 0;
		const loop = new HarnessLoop({ runId: "r", log: new MemoryEventLog(() => 1), model: model as never, tools: tools as never, behavior: resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l1-scaffolded", autonomySource: "run" }), writable: true, research: { research: async () => (researched++, undefined) } });
		await loop.run("Fix the build.");
		expect(researched).toBe(0);
	});
});

describe("research queries the model's own wrong idea", () => {
	it("the revert-guard research leads with the class the model tried, plus the task's verb", async () => {
		const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const path = await import("node:path");
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const { MemoryEventLog } = await import("../../src/harness/core/eventLog");
		const { resolveBehaviorProfile } = await import("../../src/harness/behaviors");
		const root = mkdtempSync(path.join(tmpdir(), "attempt-"));
		mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
		writeFileSync(path.join(root, "src/main/java/x/Reader.java"), "class Reader { XSSFReader r; }");
		const revert = (id: string) => [{ callId: id, name: "edit_file", input: { path: "src/main/java/x/Reader.java", edits: [{ old_text: `a${id}`, new_text: `Workbook w = new XSSFWorkbook(fis); // ${id}` }] } }];
		const script = [[{ callId: "v1", name: "run_command", input: { command: "mvn compile" } }], revert("w1"), revert("w2")];
		const model = { async complete() { const c = script.shift(); return { text: c ? "" : "done", toolCalls: c ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools = { specs: () => ["run_command", "edit_file", "read_file"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async (name: string) => (name === "run_command" ? { ok: false, output: "exit 1\n[ERROR] /ws/src/main/java/x/Reader.java:[77,30] cannot find symbol\n  symbol:   class SXSSFWorkbook\n  location: class x.Reader" } : { ok: true, output: "ok" }) };
		const queries: (readonly string[] | undefined)[] = [];
		const task = "Rework the reader so rows are streamed. Use Apache POI streaming/XSSF event reader APIs. Done means the read path no longer constructs a full XSSFWorkbook.";
		const loop = new HarnessLoop({ runId: "r", log: new MemoryEventLog(() => 1), model: model as never, tools: tools as never, behavior: resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l1-scaffolded", autonomySource: "run" }), workspaceRoot: root, writable: true, research: { research: async (q: { searchTerms?: readonly string[] }) => (queries.push(q.searchTerms), undefined) } as never });
		await loop.run(task);
		expect(queries[0]?.[0]).toBe("SXSSF reading");
	});
});

describe("research on a requirement left unmet by green builds", () => {
	it("the second 'build green, requirement still unmet' note triggers concept research, once", async () => {
		const { HarnessLoop } = await import("../../src/harness/core/loop");
		const { MemoryEventLog } = await import("../../src/harness/core/eventLog");
		const { resolveBehaviorProfile } = await import("../../src/harness/behaviors");
		const script = [1, 2, 3].map((i) => [{ callId: `v${i}`, name: "run_command", input: { command: "mvn compile" } }, { callId: `e${i}`, name: "edit_file", input: { path: "src/main/java/x/R.java", edits: [{ old_text: `a${i}`, new_text: `b${i}` }] } }]);
		const model = { async complete() { const c = script.shift(); return { text: c ? "" : "done", toolCalls: c ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools = { specs: () => ["run_command", "edit_file"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async (name: string) => ({ ok: true, output: name === "run_command" ? "exit 0\nBUILD SUCCESS" : "Edited" }) };
		const subjects: string[] = [];
		const loop = new HarnessLoop({
			runId: "r",
			log: new MemoryEventLog(() => 1),
			model: model as never,
			tools: tools as never,
			behavior: resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l1-scaffolded", autonomySource: "run" }),
			writable: true,
			referenceProbe: { referencedBy: async () => ["src/main/java/x/R.java"] },
			research: { research: async (q: { subject: string }) => (subjects.push(q.subject), undefined) } as never,
		});
		await loop.run("Rework the reader. Use Apache POI streaming/XSSF event reader APIs. Done means the read path no longer constructs a full XSSFWorkbook.");
		expect(subjects).toHaveLength(1);
		expect(subjects[0]).toMatch(/Apache POI/);
	});
});
