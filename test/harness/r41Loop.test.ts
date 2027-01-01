/**
 * nemotron adv-pkg-r41 (2026-12-26): the run repeated the same reply for 15 turns and spent one reply on 126k characters.
 * Three loop rules: repeated replies (the words, not the exact text), oversized replies with no call, and the same build
 * error after failed builds with edits between (noted at 4, paused at 6).
 */
import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { bareArgsToolCall, HarnessLoop } from "../../src/harness/core/loop";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import type { ModelPort, ToolCall, ToolPort, ToolSpec } from "../../src/harness/core/contracts";

const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const tools: ToolPort = {
	specs: () => ["write_file", "read_file"].map((name) => ({ name, description: "", inputSchema: {} }) as ToolSpec),
	execute: async () => ({ ok: true, output: "ok" }),
};
const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0 };
const SAME = "The errors are clear: at lines 103, 106 and 107, the variables bytes and reponame are not in scope, because they are declared inside the loop body and the summary code reads them after it ends. The fix is to declare them before the loop.";

/** Replies in order; after the last one the model says it is done. */
function model(replies: Array<{ text: string; calls: ToolCall[] }>): ModelPort {
	let i = 0;
	return {
		async complete() {
			const r = i < replies.length ? replies[i]! : { text: "Done.", calls: [] as ToolCall[] };
			i++;
			return { text: r.text, toolCalls: r.calls, usage };
		},
	};
}

/** A workspace on disk: the write tool writes there, so the harness can read the file back and build it. */
function workspace(): string {
	const root = mkdtempSync(path.join(tmpdir(), "kronyx-r41-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	writeFileSync(path.join(root, "src/main/java/x/T.java"), "class T {}\n");
	return root;
}
const writeTools = (root: string): ToolPort => ({
	specs: () => ["write_file", "read_file"].map((name) => ({ name, description: "", inputSchema: {} }) as ToolSpec),
	execute: async (name: string, input: unknown) => {
		const i = input as { path?: string; content?: string };
		if (name === "write_file" && i.path && i.content !== undefined) writeFileSync(path.join(root, i.path), i.content);
		return { ok: true, output: "ok" };
	},
});

describe("r41: repeated replies", () => {
	it("notes the repeat, then pauses after the repeats continue", async () => {
		const log = new MemoryEventLog(() => 1);
		const replies = Array.from({ length: 10 }, (_, i) => ({ text: i % 2 ? SAME.replace("bytes", "bytes and") : SAME, calls: [call(`r${i}`, "read_file", { path: `f${i}.txt` })] }));
		const loop = new HarnessLoop({ runId: "r1", log, model: model(replies), tools, writable: true, workspaceRoot: "/ws", verifier: { check: async () => ({ ok: true, detail: "" }) } } as never);
		await loop.run("fix it").catch(() => undefined);
		const events = await log.read();
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "loop.repeated-reply")).toBe(true);
		const paused = events.find((e) => e.type === "run.status" && (e as { status?: string }).status === "paused") as { reason?: string } | undefined;
		expect(paused?.reason ?? "").toMatch(/repeated replies/);
	});
});

describe("r41: oversized replies", () => {
	it("notes a reply of more than 20k characters with no call", async () => {
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "r1", log, model: model([{ text: "x ".repeat(10_500), calls: [] }, { text: "Done.", calls: [] }]), tools, writable: true, workspaceRoot: "/ws", verifier: { check: async () => ({ ok: true, detail: "" }) } } as never);
		await loop.run("go").catch(() => undefined);
		const note = (await log.read()).find((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "provider.oversized-reply") as { text?: string } | undefined;
		expect(note?.text).toMatch(/Your last reply was 20,999 characters/);
	});
});

describe("r41: the same build error after failed builds with edits between", () => {
	it("notes it at 4, asks for the file another way three times, and pauses after that (solar excel-solar-r7)", async () => {
		const log = new MemoryEventLog(() => 1);
		const writes = Array.from({ length: 30 }, (_, i) => ({ text: "", calls: [call(`w${i}`, "write_file", { path: "src/main/java/x/T.java", content: `class T { int v${i}; }` })] }));
		const failing = "[ERROR] /ws/src/main/java/x/T.java:[10,5] cannot find symbol";
		const root = workspace();
		const loop = new HarnessLoop({
			runId: "r1",
			log,
			model: model(writes),
			tools: writeTools(root),
			workspaceRoot: root,
			verifier: { check: async () => ({ ok: true, detail: "" }) },
			postEditCheck: async () => ({ ok: false, output: failing }),
		});
		await loop.run("fix the build").catch(() => undefined);
		const events = await log.read();
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "implementation.stuck-error")).toBe(true);
		const paused = events.find((e) => e.type === "run.status" && (e as { status?: string }).status === "paused") as { reason?: string } | undefined;
		expect(paused?.reason ?? "").toMatch(/stuck: the same build error after \d+ builds/);
		expect(events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "task.approach")).toHaveLength(3);
	});
});

describe("r41: stuck-error counts the same error, not the same message", () => {
	it("different missing symbols are not one stuck error", async () => {
		const log = new MemoryEventLog(() => 1);
		const root = workspace();
		const writes = Array.from({ length: 8 }, (_, i) => ({ text: "", calls: [call(`w${i}`, "write_file", { path: "src/main/java/x/T.java", content: `class T { int v${i}; }` })] }));
		const names = ["bytes", "size", "name", "count", "total", "reponame", "rows", "path"];
		let n = 0;
		const loop = new HarnessLoop({
			runId: "r1",
			log,
			model: model(writes),
			tools: writeTools(root),
			workspaceRoot: root,
			verifier: { check: async () => ({ ok: true, detail: "" }) },
			postEditCheck: async () => ({ ok: false, output: `[ERROR] /ws/src/main/java/x/T.java:[10,5] cannot find symbol\n  symbol:   variable ${names[n++ % names.length]}\n  location: class T` }),
		});
		await loop.run("fix the build").catch(() => undefined);
		const events = await log.read();
		expect(events.some((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "implementation.stuck-error")).toBe(false);
	});
});

it("stops r22's alternating paragraphs mid-stream without executing a partial reply", async () => {
	const log = new MemoryEventLog(() => 1);
	const text = ("I'll apply this edit now:" + "\n".repeat(10) + "Now I'll add `fileLineCount` after `dedupCount`:" + "\n".repeat(10)).repeat(1100);
	let sent = 0;
	let replies = 0;
	const port: ModelPort = { async complete(request) {
		replies++;
		for (sent = 0; sent < text.length; sent += 7) {
			request.onTextDelta?.(text.slice(sent, sent + 7));
			request.signal?.throwIfAborted();
		}
		return { text, toolCalls: [call("bad", "write_file", {})], usage };
	} };
	await new HarnessLoop({ runId: "r", log, model: port, tools, writable: true, workspaceRoot: "/ws" } as never).run("fix this");
	const events = await log.read();
	expect(sent).toBeLessThan(800);
	expect(replies).toBe(2);
	expect(events.some(e => e.type === "run.status" && e.status === "paused" && e.reason?.includes("repeated text"))).toBe(true);
	expect(events.some(e => e.type === "tool.requested")).toBe(false);
});

it("one reply that repeats itself costs a turn, not the run", async () => {
	const log = new MemoryEventLog(() => 1);
	let n = 0;
	const asked: unknown[] = [];
	const port: ModelPort = { async complete(request) {
		asked.push(request.toolChoice);
		if (n++ === 0) { for (;;) { request.onTextDelta?.(SAME); request.signal?.throwIfAborted(); } }
		return { text: "Nothing to change: the file is right.", toolCalls: [], usage };
	} };
	await new HarnessLoop({ runId: "r", log, model: port, tools, writable: true, workspaceRoot: "/ws" } as never).run("fix this");
	const events = await log.read();
	expect(n).toBeGreaterThan(1);
	// The next one has to be a call; after that the model is free again.
	expect(asked.slice(0, 2)).toEqual([undefined, "required"]);
	expect(events.filter(e => e.type === "steer.note" && e.rule === "provider.repeated-output")).toHaveLength(1);
	expect(events.some(e => e.type === "run.status" && e.reason?.includes("repeated text"))).toBe(false);
});

it("catches a few sentences repeated in any order, not code written out twice", async () => {
	const { repeatedOutput } = await import("../../src/harness/core/repeatedOutput");
	const few = ["I'll apply this edit now:", "I'll just change the method call argument:", "The compilation error is at line 42 of the file:", "I'll change `dropped[0]` to `dropped`:", "I'll fix the error by updating the call:", "I'll make this change now, at line 42:", "Let me write the corrected line out:"];
	const check = repeatedOutput();
	let sent = 0;
	for (let i = 0; i < 300 && !check(few[(i * i + 3 * (i % 5)) % 7] + "\n\n\n"); i++) sent = i;
	expect(sent).toBeLessThan(60);
	const code = Array.from({ length: 60 }, (_, i) => `    int value${i} = parse(row[${i}]);\n    }\n`).join("");
	const twice = repeatedOutput();
	for (let i = 0; i < code.length * 2; i += 40) expect(twice((code + code).slice(i, i + 40))).toBe(false);
});

it("allows similar paragraphs with changing facts and short repeated examples", async () => {
	const { repeatedOutput } = await import("../../src/harness/core/repeatedOutput");
	const check = repeatedOutput();
	expect(check(SAME.repeat(3))).toBe(false);
	for (let i = 0; i < 100; i++) expect(check("Line " + i + " " + SAME)).toBe(false);
});

it("catches reworded edit promises for the same symbol, preserving distinct edits", async () => {
	const { repeatedOutput } = await import("../../src/harness/core/repeatedOutput");
	const check = repeatedOutput();
	for (let i = 0; i < 12; i++) expect(check("I'll add newField" + i + " to the class.\n")).toBe(false);
	expect(check("Let me fix fileLineCount now.\n".repeat(10))).toBe(false);
	expect(check("Next step".padEnd(5500) + "\n")).toBe(false);
	for (let i = 0; i < 10; i++) expect(check("Let me fix fileLineCount now " + i + "\n")).toBe(i === 9);
});

describe("arguments written as text", () => {
	const specs = [{ name: "read_file", inputSchema: { properties: { path: {}, start_line: {}, text: {} }, required: ["path"] } }];
	it("are found, with braces and escaped quotes inside strings", () => {
		expect(bareArgsToolCall('I will read {"path":"a.ts","start_line":1} now', specs)).toBe("read_file");
		expect(bareArgsToolCall('{"path":"a.ts","text":"if (x) { say(\\"hi\\") }"}', specs)).toBe("read_file");
		expect(bareArgsToolCall('{"other":1}', specs)).toBeUndefined();
	});
	it("a long reply full of quoted code does not freeze the run (adv-focus-r26 T35)", () => {
		const reply = `void test() {\n${'assertTrue(lines[0].contains("gamma") || lines[0].contains("Gamma"), "first of top 2");\n'.repeat(200)}`;
		const start = Date.now();
		expect(bareArgsToolCall(reply.repeat(3), specs)).toBeUndefined();
		expect(Date.now() - start).toBeLessThan(1000);
	});
});
