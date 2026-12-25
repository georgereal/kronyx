import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelRequest, ModelResponse, SessionEvent, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { collectWorkingFiles, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { contentHash, createFsWorkspaceObserver, parsePorcelainZ, withEditorSignals } from "../../src/harness/tools/workspaceObserver";

const BUDGET = { maxFiles: 3, maxChars: 40_000, maxFileChars: 25_000 };
const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });

function workspace(files: Record<string, string>): string {
	const root = mkdtempSync(path.join(tmpdir(), "kronyx-observe-"));
	for (const [p, text] of Object.entries(files)) writeFileSync(path.join(root, p), text);
	return root;
}

const readOut = (root: string, p: string) => {
	const lines = readFileSync(path.join(root, p), "utf8").replace(/\n$/, "").split("\n");
	return `${p} (lines 1-${lines.length} of ${lines.length}).\n${lines.map((l, i) => `${i + 1}| ${l}`).join("\n")}`;
};

/** Script entries may carry `before`: a side effect run when that request arrives (an outside edit). */
type Step = { calls?: ToolCall[]; text?: string; before?: () => void };

function run(root: string, script: Step[], shell: (command: string) => void = () => {}, writeAs: (content: string) => string = (c) => c) {
	const requests: ModelRequest[] = [];
	const model: ModelPort = {
		async complete(request): Promise<ModelResponse> {
			requests.push(request);
			const next = script.shift();
			if (!next) throw new Error("model called more times than scripted");
			next.before?.();
			return { text: next.text ?? "", toolCalls: next.calls ?? [], usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	const tools: ToolPort = {
		specs: () => ["read_file", "write_file", "append_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })),
		execute: async (name, input): Promise<ToolResult> => {
			const o = input as { path?: string; content?: string; command?: string };
			if (name === "read_file") return { ok: true, output: readOut(root, o.path!) };
			if (name === "write_file") {
				writeFileSync(path.join(root, o.path!), writeAs(o.content!));
				return { ok: true, output: `Wrote ${o.path}` };
			}
			if (name === "append_file") {
				writeFileSync(path.join(root, o.path!), readFileSync(path.join(root, o.path!), "utf8") + o.content!);
				return { ok: true, output: `Appended to ${o.path}` };
			}
			shell(o.command ?? "");
			return { ok: true, output: "exit 0\nok" };
		},
	};
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({ runId: "run-1", log, model, tools, workspaceRoot: root, workspaceObserver: createFsWorkspaceObserver(root) });
	return { loop, log, requests };
}

const changes = (events: SessionEvent[]) => events.filter((e): e is Extract<SessionEvent, { type: "workspace.changed" }> => e.type === "workspace.changed");

// r27 T29: a python script rewrote a file through a variable path. No command parser can name that
// target; the observation must.
const PY = `python3 - <<'EOF'\np='a.ts'\ns=open(p).read()\nopen(p,'w').write(s.replace('old','new'))\nEOF`;

describe("workspace observer in the loop", () => {
	it("a scripted write through a variable path is observed, attributed, and re-pinned with the new text", async () => {
		const root = workspace({ "a.ts": "old();\ntail;\n" });
		const { loop, log } = run(
			root,
			[{ calls: [call("r1", "read_file", { path: "a.ts" })] }, { calls: [call("c1", "run_command", { command: PY })] }, { text: "done" }],
			() => writeFileSync(path.join(root, "a.ts"), "new();\ntail;\n"),
		);
		await loop.run("fix a.ts");
		const seen = changes(await log.read());
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({ callId: "c1", changes: [{ path: "a.ts", kind: "modified", content: "new();\ntail;\n" }] });
		const pinned = collectWorkingFiles(loop.projection, toolInputsByCallId(loop.projection), BUDGET);
		expect(pinned.find((f) => f.path === "a.ts")?.lines).toEqual(["new();", "tail;"]);
	});

	it("a formatter that names no file is observed too", async () => {
		const root = workspace({ "a.ts": "const  x=1\n" });
		const { loop, log } = run(
			root,
			[{ calls: [call("r1", "read_file", { path: "a.ts" })] }, { calls: [call("c1", "run_command", { command: "npx prettier --write ." })] }, { text: "done" }],
			() => writeFileSync(path.join(root, "a.ts"), "const x = 1;\n"),
		);
		await loop.run("format");
		expect(changes(await log.read())[0]).toMatchObject({ callId: "c1", changes: [{ path: "a.ts", kind: "modified" }] });
	});

	it("an edit made outside the run between turns is logged with no call and told to the model", async () => {
		const root = workspace({ "a.ts": "one;\n", "b.ts": "two;\n" });
		const { loop, log, requests } = run(root, [
			{ calls: [call("r1", "read_file", { path: "a.ts" })] },
			// The user edits a.ts in the editor while the model is thinking about turn 2.
			{ calls: [call("r2", "read_file", { path: "b.ts" })], before: () => writeFileSync(path.join(root, "a.ts"), "one changed;\n") },
			{ text: "done" },
		]);
		await loop.run("look");
		const seen = changes(await log.read());
		expect(seen).toHaveLength(1);
		expect(seen[0]!.callId).toBeUndefined();
		expect(seen[0]!.changes[0]).toMatchObject({ path: "a.ts", kind: "modified" });
		const last = JSON.stringify(requests.at(-1)!.messages);
		expect(last).toContain("Changed on disk by something other than your calls");
		expect(last).toContain("a.ts (modified)");
	});

	it("a file tool's own write is the new baseline, not a logged change", async () => {
		const root = workspace({ "a.ts": "x;\n" });
		const { loop, log } = run(root, [
			{ calls: [call("r1", "read_file", { path: "a.ts" })] },
			{ calls: [call("w1", "write_file", { path: "a.ts", content: "y;\n" })] },
			{ calls: [call("r2", "read_file", { path: "a.ts" })] },
			{ text: "done" },
		]);
		await loop.run("edit");
		expect(changes(await log.read())).toHaveLength(0);
	});

	it("a write that landed differently from its call is read back and logged, so the pin is the disk's text", async () => {
		// nemotron adv-v10-plan-r16 seq 52: working-out comments were left out of a 311-line write (296 on disk), and
		// the model's own call stood in as the file's copy.
		const root = workspace({ "a.ts": "x;\n" });
		const { loop, log } = run(root, [
			{ calls: [call("r1", "read_file", { path: "a.ts" })] },
			{ calls: [call("w1", "write_file", { path: "a.ts", content: "a;\n// Actually, hmm\nb;\n" })] },
			{ text: "done" },
		], () => {}, (c) => c.replace("// Actually, hmm\n", ""));
		await loop.run("edit");
		expect(changes(await log.read())).toMatchObject([{ callId: "w1", changes: [{ path: "a.ts", kind: "modified", content: "a;\nb;\n" }] }]);
		const pinned = collectWorkingFiles(loop.projection, toolInputsByCallId(loop.projection), BUDGET);
		expect(pinned.find((f) => f.path === "a.ts")?.lines).toEqual(["a;", "b;"]);
	});

	it("a file tool whose result has no whole copy logs the new text, so the pin refreshes instead of dropping", async () => {
		const root = workspace({ "a.ts": "x;\n" });
		const { loop, log } = run(root, [
			{ calls: [call("r1", "read_file", { path: "a.ts" })] },
			{ calls: [call("w1", "append_file", { path: "a.ts", content: "y;\n" })] },
			{ text: "done" },
		]);
		await loop.run("append");
		expect(changes(await log.read())).toMatchObject([{ callId: "w1", changes: [{ path: "a.ts", kind: "modified", content: "x;\ny;\n" }] }]);
		const pinned = collectWorkingFiles(loop.projection, toolInputsByCallId(loop.projection), BUDGET);
		expect(pinned.find((f) => f.path === "a.ts")?.lines).toEqual(["x;", "y;"]);
	});

	it("a shell command that creates a named file logs it as created", async () => {
		const root = workspace({ "a.ts": "x;\n" });
		const { loop, log } = run(
			root,
			[{ calls: [call("c1", "run_command", { command: "cat > b.ts <<'EOF'\nnew file\nEOF" })] }, { text: "done" }],
			() => writeFileSync(path.join(root, "b.ts"), "new file\n"),
		);
		await loop.run("create");
		expect(changes(await log.read())[0]).toMatchObject({ callId: "c1", changes: [{ path: "b.ts", kind: "created", content: "new file\n" }] });
	});

	it("no observer, no events: hosts that cannot observe keep command-text inference", async () => {
		const root = workspace({ "a.ts": "old;\n" });
		const requests: ModelRequest[] = [];
		const script: Step[] = [{ calls: [call("c1", "run_command", { command: PY })] }, { text: "done" }];
		const model: ModelPort = { async complete(r) { requests.push(r); const n = script.shift()!; return { text: n.text ?? "", toolCalls: n.calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
		const tools: ToolPort = { specs: () => [{ name: "run_command", description: "", inputSchema: {} }], execute: async () => ({ ok: true, output: "exit 0" }) };
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "run-1", log, model, tools, workspaceRoot: root }).run("x");
		expect(changes(await log.read())).toHaveLength(0);
	});
});

describe("workspace observer implementations", () => {
	it("reports missing and outside-root paths as absent without throwing", async () => {
		const root = workspace({ "a.ts": "x\n" });
		const obs = await createFsWorkspaceObserver(root).observe(["a.ts", "missing.ts", "../escape.ts"], 100);
		expect(obs.map((o) => o.exists)).toEqual([true, false, false]);
		expect(obs[0]!.content).toBe("x\n");
	});

	it("omits content above the cap but still hashes", async () => {
		const root = workspace({ "a.ts": "x".repeat(500) });
		const [o] = await createFsWorkspaceObserver(root).observe(["a.ts"], 100);
		expect(o!.hash).toBeTruthy();
		expect(o!.content).toBeUndefined();
	});

	it("parses porcelain -z output including renames", () => {
		expect(parsePorcelainZ(" M src/a.ts\0?? new.ts\0R  b.ts\0old-b.ts\0")).toEqual(["src/a.ts", "new.ts", "b.ts"]);
	});
});


describe("editor signals over the disk observer", () => {
	it("an unsaved buffer is the file's current text, marked unsaved; disk paths pass through", async () => {
		const root = workspace({ "a.ts": "disk a\n", "b.ts": "disk b\n" });
		const obs = await withEditorSignals(createFsWorkspaceObserver(root), { unsavedText: (p) => (p === "a.ts" ? "typed a\n" : undefined) }).observe(["a.ts", "b.ts"], 1000);
		expect(obs[0]).toMatchObject({ path: "a.ts", exists: true, unsaved: true, content: "typed a\n", hash: contentHash("typed a\n") });
		expect(obs[1]).toMatchObject({ path: "b.ts", content: "disk b\n" });
		expect(obs[1]!.unsaved).toBeUndefined();
	});

	it("saving a buffer unchanged hashes the same as the buffer did: no second change", async () => {
		const root = workspace({ "a.ts": "typed a\n" });
		const [disk] = await createFsWorkspaceObserver(root).observe(["a.ts"], 1000);
		expect(disk!.hash).toBe(contentHash("typed a\n"));
	});

	it("watcher-reported paths join discovery and are drained once", async () => {
		const root = workspace({});
		const pending = ["gen/Out.java"];
		const observer = withEditorSignals(createFsWorkspaceObserver(root), { unsavedText: () => undefined, drainChanged: () => pending.splice(0) });
		expect(await observer.dirty!()).toEqual(["gen/Out.java"]);
		expect(await observer.dirty!()).toEqual([]);
	});
});

describe("unsaved editor changes in the loop", () => {
	it("a buffer typed into between turns is told to the model as unsaved; saving it later reports nothing new", async () => {
		const root = workspace({ "a.ts": "one;\n", "b.ts": "two;\n" });
		let buffer: string | undefined;
		const requests: ModelRequest[] = [];
		const script: Step[] = [
			{ calls: [call("r1", "read_file", { path: "a.ts" })] },
			{ calls: [call("r2", "read_file", { path: "b.ts" })], before: () => { buffer = "one typed;\n"; } },
			// The user saves the buffer as it was: disk now matches what was already reported.
			{ calls: [call("r3", "read_file", { path: "b.ts" })], before: () => { writeFileSync(path.join(root, "a.ts"), buffer!); buffer = undefined; } },
			{ text: "done" },
		];
		const model: ModelPort = {
			async complete(r) {
				requests.push(r);
				const n = script.shift()!;
				n.before?.();
				return { text: n.text ?? "", toolCalls: n.calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const tools: ToolPort = { specs: () => [{ name: "read_file", description: "", inputSchema: {} }], execute: async (_n, input) => ({ ok: true, output: readOut(root, (input as { path: string }).path) }) };
		const log = new MemoryEventLog(() => 1);
		const observer = withEditorSignals(createFsWorkspaceObserver(root), { unsavedText: (p) => (p === "a.ts" ? buffer : undefined) });
		await new HarnessLoop({ runId: "run-1", log, model, tools, workspaceRoot: root, workspaceObserver: observer }).run("look");
		const seen = changes(await log.read());
		expect(seen).toHaveLength(1);
		expect(seen[0]!.changes[0]).toMatchObject({ path: "a.ts", kind: "modified", unsaved: true, content: "one typed;\n" });
		expect(JSON.stringify(requests[2]!.messages)).toContain("a.ts (modified, unsaved in the editor)");
	});
});

describe("observed writes are step evidence", () => {
	const board = (callId: string) =>
		call(callId, "task_create", { id: "t1", title: "CLI", acceptance: { kind: "none" }, dependsOn: [], steps: [{ id: "s1", text: "Edit `a.ts` to read the CLI argument" }] });
	const HEREDOC = "cat > a.ts << 'EOF'\nnew();\nEOF";

	async function closeOnShellWrite(observe: boolean) {
		const root = workspace({ "a.ts": "old();\n" });
		const script: Step[] = [{ calls: [board("b1")] }, { calls: [call("r1", "read_file", { path: "a.ts" })] }, { calls: [call("c1", "run_command", { command: HEREDOC })] }, { text: "done" }];
		const model: ModelPort = {
			async complete() {
				const n = script.shift()!;
				return { text: n.text ?? "", toolCalls: n.calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const tools: ToolPort = {
			specs: () => ["read_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })),
			execute: async (name, input) => {
				if (name === "read_file") return { ok: true, output: readOut(root, (input as { path: string }).path) };
				writeFileSync(path.join(root, "a.ts"), "new();\n");
				return { ok: true, output: "exit 0" };
			},
		};
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({ runId: "run-1", log, model, tools, workspaceRoot: root, writable: () => true, ...(observe ? { workspaceObserver: createFsWorkspaceObserver(root) } : {}) });
		await loop.run("add the CLI argument");
		return loop.projection.ledger.tasks["t1"]!.steps[0]!;
	}

	it("a shell rewrite of the step's file closes a write-signaled step, citing that call", async () => {
		const step = await closeOnShellWrite(true);
		expect(step.signal?.tool).toMatch(/write_file|edit_file/);
		expect(step.status).toBe("done");
		expect(step.callIds).toContain("c1");
	});

	it("without an observer the same shell write proves nothing (the r28 behaviour)", async () => {
		const step = await closeOnShellWrite(false);
		expect(step.status).not.toBe("done");
	});
});
