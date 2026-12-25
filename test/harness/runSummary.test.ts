/**
 * The run's result card says what the run accomplished: the net change per file since the run started (not
 * the last edit's diff), every requirement with its verdict, and the plan's tasks. Measured in a
 * screenshot of the adv-nemotron r26 run: the card read "1 file changed, +1 −1" after a 300-line write
 * followed by a one-line fix, and said nothing about which requirements were met.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { lineStats, netFileChanges } from "../../src/diff/hunks";
import { pausedText, runOutcome } from "../../src/harness/core/runner";
import { initialState, reduce } from "../../src/harness/core/projections";
import type { ModelPort, ModelResponse, SessionEvent, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { createFsWorkspaceObserver } from "../../src/harness/tools/workspaceObserver";
import { toViewEvents } from "../../src/harness/core/runner";

describe("net file changes", () => {
	it("counts the change from the run's start, not the last edit", () => {
		const before = "a\nb\nc\n";
		const after = "a\nB\nc\nd\ne\n";
		expect(lineStats(before, after)).toEqual({ added: 3, removed: 1 });
		const baseline = new Map<string, string | null>([["/w/A.java", before], ["/w/New.java", null], ["/w/Same.java", "x\n"]]);
		const now: Record<string, string> = { "/w/A.java": after, "/w/New.java": "1\n2\n3\n", "/w/Same.java": "x\n" };
		expect(netFileChanges(baseline, (p) => now[p] ?? null)).toEqual([
			{ path: "/w/A.java", kind: "modified", added: 3, removed: 1 },
			{ path: "/w/New.java", kind: "created", added: 3, removed: 0 },
			// Back to its original text: listed as unchanged, so the card does not fall back to summing its edits.
			{ path: "/w/Same.java", kind: "modified", added: 0, removed: 0 },
		]);
	});
});

describe("run outcome", () => {
	const events: SessionEvent[] = [
		{ type: "requirements.set", seq: 1, at: 0, runId: "r", requirements: [
			{ id: "r1", text: "Read every CSV path given", checks: [], protects: [] },
			{ id: "r2", text: "--sort=size orders by size", checks: [], protects: [] },
			{ id: "r3", text: "Tests cover dedupe", checks: [], protects: [] },
		] },
		{ type: "task.created", seq: 2, at: 0, runId: "r", task: { id: "t1", title: "Read the inputs", status: "pending", steps: [], dependsOn: [], acceptance: { kind: "none" }, runId: "r" } },
		{ type: "task.created", seq: 3, at: 0, runId: "r", task: { id: "reqr3", title: "Write the tests", status: "pending", steps: [], dependsOn: [], acceptance: { kind: "none" }, runId: "r" } },
		{ type: "task.created", seq: 4, at: 0, runId: "r", task: { id: "x1", title: "off plan", status: "pending", steps: [], dependsOn: [], acceptance: { kind: "none" }, origin: "divergence", runId: "r" } },
		{ type: "task.updated", seq: 5, at: 0, runId: "r", id: "t1", from: "pending", to: "in_progress" },
		{ type: "task.updated", seq: 6, at: 0, runId: "r", id: "t1", from: "in_progress", to: "done" },
		{ type: "requirement.status", seq: 7, at: 0, runId: "r", id: "r1", status: "met", reason: "the example passed" },
		{ type: "requirement.status", seq: 8, at: 0, runId: "r", id: "r2", status: "unmet", reason: "the --sort=size check printed rows out of order" },
	] as never;
	const state = events.reduce((s, e) => reduce(s, e), initialState());

	it("lists every requirement with its verdict and the plan's tasks, not off-plan episodes", () => {
		const out = runOutcome(state)!;
		expect(out.requirements).toEqual([
			{ id: "r1", text: "Read every CSV path given", status: "met", reason: "the example passed" },
			{ id: "r2", text: "--sort=size orders by size", status: "unmet", reason: "the --sort=size check printed rows out of order" },
			{ id: "r3", text: "Tests cover dedupe", status: "open" },
		]);
		expect(out.tasks).toEqual([
			{ id: "t1", title: "Read the inputs", status: "done", by: "plan" },
			{ id: "reqr3", title: "Write the tests", status: "pending", by: "harness" },
		]);
	});

	it("a turn-limit pause says so in words", () => {
		expect(pausedText("max_turns", 15)).toBe("Stopped at the turn limit after 15 turns. Send a message to continue.");
	});

	it("the chat card shows the outcome and the host's net counts", async () => {
		const ids = "activity activity-fill attach attachment-previews auth-dismiss auth-signin authbanner cloudstatus composer context-popover engine harness-toggle mention menu mode mode-icon mode-label model model-label phase phase-text send status stop tab-list tab-new tab-prev tab-right task timeline tokchip".split(" ");
		const buttons = new Set(["send", "stop", "attach", "mention", "mode", "model", "engine", "harness-toggle", "tab-new", "tab-prev", "tab-right", "auth-signin", "auth-dismiss", "activity"]);
		const body = ids.map((id) => (id === "task" ? `<textarea id="task"></textarea>` : buttons.has(id) ? `<button id="${id}"></button>` : `<div id="${id}"></div>`)).join("");
		const dom = new JSDOM(`<!DOCTYPE html><html><body>${body}</body></html>`, { url: "https://localhost/", runScripts: "outside-only", pretendToBeVisual: true });
		const win = dom.window as never as { eval: (s: string) => void; dispatchEvent: (e: unknown) => boolean; MessageEvent: new (t: string, i: { data: unknown }) => Event; document: Document } & Record<string, unknown>;
		win.acquireVsCodeApi = () => ({ postMessage: () => undefined, getState: () => undefined, setState: () => undefined });
		win.eval(readFileSync("media/eventQueue.js", "utf8"));
		win.eval(readFileSync("media/webview.js", "utf8"));
		const post = (data: unknown) => win.dispatchEvent(new win.MessageEvent("message", { data }));
		post({ type: "run-started" });
		post({ type: "usage", inputTokens: 1, outputTokens: 1, iteration: 4 });
		post({ type: "file-changed", path: "src/T.java", kind: "created", added: 300, removed: 0 });
		post({ type: "usage", inputTokens: 2, outputTokens: 2, iteration: 5 });
		post({ type: "file-changed", path: "src/T.java", kind: "modified", added: 1, removed: 1 });
		post({ type: "file-changed", path: "src/S.java", kind: "created", added: 12, removed: 0, by: "shell" });
		post({ type: "usage", inputTokens: 3, outputTokens: 3, iteration: 6 });
		post({ type: "file-changed", path: "src/S.java", kind: "modified", added: 2, removed: 1, by: "shell" });
		post({ type: "run-finished", status: "paused", text: pausedText("max_turns", 15), iterations: 15, outcome: runOutcome(state), files: [{ path: "src/T.java", kind: "created", added: 300, removed: 0 }] });
		await new Promise((r) => setTimeout(r, 60));
		const card = win.document.querySelector(".result-card")!;
		const text = card.textContent ?? "";
		expect(text).toContain("Requirements — 1 of 3 met");
		expect(text).toContain("the --sort=size check printed rows out of order");
		expect(text).toContain("Plan — 1 of 2 tasks done");
		// Net per file: T.java from the host (+300), S.java only shell-written, so its turns summed (+14 −1).
		const stats = card.querySelector(".result-stats")!.textContent ?? "";
		expect(stats).toContain("2Files changed");
		expect(stats).toContain("+314");
		expect(stats).toContain("−1");
		const turns = card.querySelector(".result-turns")!;
		expect(turns.querySelector("summary")!.textContent).toBe("Changes by turn — 4 changes over 3 turns");
		const rows = [...turns.querySelectorAll("li")].map((li) => li.textContent);
		expect(rows).toEqual(["T1✚ src/T.java+300", "T2✎ src/T.java+1−1", "T2✚ src/S.java+12shell", "T3✎ src/S.java+2−1shell"]);
		expect(text).toContain("Stopped at the turn limit after 15 turns.");
		expect(card.querySelector(".result-heading")?.textContent).toBe("Paused");
	});
});

describe("shell writes are counted per turn", () => {
	const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
	async function run(files: Record<string, string>, script: Array<{ calls?: ToolCall[]; text?: string }>, shell: (root: string, command: string) => void) {
		const root = mkdtempSync(path.join(tmpdir(), "kronyx-summary-"));
		for (const [p, t] of Object.entries(files)) writeFileSync(path.join(root, p), t);
		const model: ModelPort = {
			async complete(): Promise<ModelResponse> {
				const next = script.shift()!;
				return { text: next.text ?? "", toolCalls: next.calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
			},
		};
		const tools: ToolPort = {
			specs: () => ["read_file", "append_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })),
			execute: async (name, input): Promise<ToolResult> => {
				const o = input as { path?: string; content?: string; command?: string };
				if (name === "read_file") return { ok: true, output: `${o.path} (lines 1-1 of 1).\n1| x` };
				if (name === "append_file") {
					writeFileSync(path.join(root, o.path!), `${files[o.path!] ?? ""}${o.content}`);
					return { ok: true, output: `Appended to ${o.path}` };
				}
				shell(root, o.command ?? "");
				return { ok: true, output: "exit 0" };
			},
		};
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "r", log, model, tools, workspaceRoot: root, workspaceObserver: createFsWorkspaceObserver(root) }).run("go");
		return (await log.read()).filter((e): e is Extract<SessionEvent, { type: "workspace.changed" }> => e.type === "workspace.changed");
	}

	it("a shell rewrite and a shell-created file carry their line counts; a file tool's own change is marked", async () => {
		const seen = await run({ "a.ts": "old();\ntail;\n", "c.ts": "x;\n" }, [
			{ calls: [call("r1", "read_file", { path: "a.ts" }), call("r2", "read_file", { path: "c.ts" })] },
			{ calls: [call("c1", "run_command", { command: "python3 fix.py" })] },
			{ calls: [call("c2", "run_command", { command: "cat > b.ts <<'EOF'\none\ntwo\nEOF" })] },
			{ calls: [call("w1", "append_file", { path: "c.ts", content: "y;\n" })] },
			{ text: "done" },
		], (root, cmd) => {
			if (cmd.startsWith("python3")) writeFileSync(path.join(root, "a.ts"), "new();\ntail;\nmore;\n");
			else writeFileSync(path.join(root, "b.ts"), "one\ntwo\n");
		});
		expect(seen.map((e) => e.changes[0])).toMatchObject([
			{ path: "a.ts", kind: "modified", added: 2, removed: 1 },
			{ path: "b.ts", kind: "created", added: 2, removed: 0 },
			{ path: "c.ts", kind: "modified", added: 1, removed: 0, ownTool: true },
		]);
		expect(seen[0]!.changes[0]!.ownTool).toBeUndefined();
	});

	it("the chat gets a file-changed for a shell or harness change, none for a file tool's own, a step for an outside one", () => {
		const st = { turn: 0, runStart: 0, lastText: "", starts: new Map(), usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, taskTitles: new Map(), taskSteps: new Map(), blocked: [] } as never;
		const ev = (body: object) => toViewEvents({ seq: 1, at: 0, runId: "r", type: "workspace.changed", ...body } as never, st, 50);
		expect(ev({ callId: "c1", changes: [{ path: "a.ts", kind: "modified", added: 2, removed: 1 }, { path: "c.ts", kind: "modified", added: 1, removed: 0, ownTool: true }] })).toEqual([
			{ type: "file-changed", path: "a.ts", kind: "modified", added: 2, removed: 1, by: "shell" },
		]);
		expect(ev({ by: "harness", changes: [{ path: "a.ts", kind: "modified", added: 0, removed: 2 }] })).toEqual([{ type: "file-changed", path: "a.ts", kind: "modified", added: 0, removed: 2, by: "harness" }]);
		expect(ev({ changes: [{ path: "a.ts", kind: "modified" }] })).toMatchObject([{ type: "harness-step", title: "Changed outside the run: a.ts" }]);
	});
});
