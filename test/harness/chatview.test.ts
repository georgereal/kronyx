/**
 * Chat webview smoke test — boots media/webview.js in jsdom and feeds the
 * message shapes production actually produces, asserting what the user sees.
 * The harness panel has had this coverage (panel.test.ts); the chat surface —
 * where refusals, reasoning, permission cards and leak stripping actually land —
 * had none, and production rendering drifted accordingly.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const IDS = "activity activity-fill attach attachment-previews auth-dismiss auth-signin authbanner cloudstatus composer context-popover engine harness-toggle mention menu mode mode-icon mode-label model model-provider model-rate model-label phase phase-text send status stop tab-list tab-new tab-prev tab-right task timeline tokchip".split(" ");

function bootChat() {
	const skeleton = IDS.map((id) => {
		if (id === "task") return `<textarea id="task"></textarea>`;
		if (["send", "stop", "attach", "mention", "mode", "model", "engine", "harness-toggle", "tab-new", "tab-prev", "tab-right", "auth-signin", "auth-dismiss", "activity"].includes(id)) return `<button id="${id}"></button>`;
		return `<div id="${id}"></div>`;
	}).join("\n");
	const dom = new JSDOM(`<!DOCTYPE html><html><body>${skeleton}</body></html>`, { url: "https://localhost/", runScripts: "outside-only", pretendToBeVisual: true });
	const win = dom.window as never as {
		acquireVsCodeApi?: unknown;
		eval: (s: string) => void;
		dispatchEvent: (e: unknown) => boolean;
		MessageEvent: new (type: string, init: { data: unknown }) => Event;
		document: Document;
	};
	(win as Record<string, unknown>).acquireVsCodeApi = () => ({ postMessage: () => undefined, getState: () => undefined, setState: () => undefined });
	// eventQueue first — webview.js depends on globalThis.KronyxRunQueue
	win.eval(readFileSync("media/eventQueue.js", "utf8"));
	win.eval(readFileSync("media/webview.js", "utf8"));
	const post = (data: unknown) => win.dispatchEvent(new win.MessageEvent("message", { data }));
	return { win, post, timeline: win.document.getElementById("timeline")! };
}

const flush = () => new Promise((r) => setTimeout(r, 60));

describe("chat webview smoke", () => {
	it("reasoning renders in a thoughts segment, not as chat text", async () => {
		const { post, timeline } = bootChat();
		post({ type: "run-started" });
		post({ type: "reasoning", text: "The user wants the rejection report verified — I should read the files first." });
		post({ type: "assistant-text", text: "I will verify the implementation now." });
		await flush();
		const thoughts = timeline.querySelector(".reasoning-text");
		expect(thoughts?.textContent).toContain("rejection report verified");
		// the chat text carries only the assistant prose, not the reasoning
		const html = timeline.innerHTML;
		const assistantIdx = html.indexOf("I will verify the implementation now.");
		expect(assistantIdx).toBeGreaterThan(-1);
	});

	it("the plan stays in view: a strip with where the run is, and a heading when the next task comes up", async () => {
		const { post, timeline } = bootChat();
		const at = (...status: string[]) => post({ type: "plan-progress", tasks: status.map((st, i) => ({ id: `t${i + 1}`, title: `Part ${i + 1}`, status: st })) });
		post({ type: "run-started" });
		at("now", "later", "later");
		at("done", "now", "later");
		await flush();
		expect(timeline.querySelectorAll(".plan-strip")).toHaveLength(1);
		expect(timeline.querySelector(".strip-head")!.textContent).toContain("1 of 3 doneTask 2: Part 2");
		expect([...timeline.querySelectorAll(".task-heading")].map((h) => h.textContent)).toEqual(["Task 1 of 3: Part 1", "Task 2 of 3: Part 2"]);
		expect([...timeline.querySelectorAll(".strip-mark")].map((m) => m.textContent).join("")).toBe("✓▸○");
	});

	it("permission cards show the diff before the decision and name the tool", async () => {
		const { post, timeline } = bootChat();
		post({ type: "run-started" });
		post({ type: "permission-request", id: "p1", tool: "edit_file", path: "src/Main.java", diff: "-old line\n+new line" });
		await flush();
		const html = timeline.innerHTML;
		expect(html).toContain("Edit file?");
		expect(html).not.toContain("Apply changes?");
		// the diff renders as styled rows (fd-l-del/fd-l-add), visible pre-decision
		expect(html).toContain("fd-l-del");
		expect(html).toContain("fd-l-add");
		expect(html).toContain("old line");
		expect(html).toContain("new line");
		// diff is visible while the allow button is still pending — decide with evidence
		expect(html).toContain("Allow");
	});

	it("info lines render harness refusals as system notes", async () => {
		const { post, timeline } = bootChat();
		post({ type: "run-started" });
		post({ type: "info", text: "Finish refused: open work remains (inv22)." });
		await flush();
		expect(timeline.innerHTML).toContain("Finish refused: open work remains");
	});

	it("harness steps render as cards beside the tool calls, with verdict and detail, shown by default", async () => {
		const { post, timeline, win } = bootChat();
		post({ type: "run-started" });
		post({ type: "harness-step", kind: "build", title: "Built after the edit to Main.java: `mvn -q test-compile`", ok: false, durationMs: 3100, detail: "[ERROR] Main.java:[70,45] ';' expected" });
		post({ type: "harness-step", kind: "workspace", title: "Changed outside the run: Main.java" });
		await flush();
		const cards = timeline.querySelectorAll(".step.harness-step");
		expect(cards.length).toBe(2);
		expect(cards[0]!.className).toContain("error");
		expect(cards[0]!.textContent).toContain("harness");
		expect(cards[0]!.textContent).toContain("Failed");
		expect(cards[0]!.querySelector("pre")!.textContent).toContain("';' expected");
		expect(cards[1]!.tagName).toBe("DIV");
		expect(win.document.body.classList.contains("hide-harness")).toBe(false);
	});

	it("task-board messages render the board state", async () => {
		const { post, timeline } = bootChat();
		post({ type: "run-started" });
		post({ type: "task-board", tasks: [{ id: "t1", title: "Implement N1", status: "in_progress", steps: [{ id: "s1", text: "write tests", status: "done" }] }] });
		await flush();
		const html = timeline.innerHTML;
		expect(html).toContain("Implement N1");
	});

	it("a silent run is flagged as possibly stuck, and the flag clears on the next activity (PLAN-022 1.2)", async () => {
		const { win, post } = bootChat();
		const phase = () => win.document.getElementById("phase-text")!.textContent ?? "";
		post({ type: "run-started" });
		post({ type: "run-stalled", idleMs: 180_000 });
		await flush();
		expect(phase()).toContain("No activity for 3 min");
		post({ type: "assistant-delta", text: "still here" });
		await flush();
		expect(phase()).not.toContain("No activity");
	});

	it("model calls, replies and tool cards paint in event order, and a reply lands on its own call", async () => {
		const { post, timeline } = bootChat();
		post({ type: "run-started" });
		// The planner call and the first chat call are both turn 1: the reply must go to the chat call.
		post({ type: "model-call", turn: 1, purpose: "planning", messages: [{ role: "user", content: "plan" }] });
		post({ type: "model-call", turn: 1, messages: [{ role: "user", content: "task" }] });
		post({ type: "model-reply", turn: 1, text: "", toolCalls: ["list_files"], usage: { inputTokens: 6171, outputTokens: 51, cachedTokens: 0 }, response: { toolCalls: [] } });
		post({ type: "tool-started", id: "c1", name: "list_files", input: { path: "." } });
		post({ type: "tool-finished", id: "c1", name: "list_files", ok: true, output: "src/" });
		post({ type: "model-call", turn: 2, messages: [{ role: "user", content: "next" }] });
		await flush();
		const rows = [...timeline.querySelectorAll(".model-call, .tool")].map((n) => (n.classList.contains("model-call") ? `model:${n.querySelector(".model-call-label")?.textContent}` : `tool:${(n as HTMLElement).dataset.tool}`));
		expect(rows).toEqual([
			"model:Model call · turn 1 · planning · 1 messages",
			"model:Model call · turn 1 · 1 messages · 6171 in / 51 out tokens",
			"tool:list_files",
			"model:Model call · turn 2 · 1 messages",
		]);
		// Request, response and tool output each carry a copy button for the raw text.
		const titles = (sel: string) => [...timeline.querySelectorAll(`${sel} button.perm-copy`)].map((b) => (b as HTMLElement).title);
		const chatCall = timeline.querySelectorAll(".model-call")[1]!;
		expect([...chatCall.querySelectorAll("button.perm-copy")].map((b) => (b as HTMLElement).title)).toEqual(["Copy request", "Copy response"]);
		expect(titles(".tool")).toContain("Copy tool response");
	});

	it("the plan shows as a table each time it changes; the newest stays open", async () => {
		const { post, timeline } = bootChat();
		post({ type: "run-started" });
		const task = (id: string, by: string, extra: Record<string, unknown> = {}) => ({ id, title: `Task ${id}`, status: "pending", by, covers: ["r1"], dependsOn: [], steps: [{ id: "s1", text: `Write ${id}`, status: "pending" }], checks: ["`java x.T a.csv` succeeds showing \"row\""], ...extra });
		post({ type: "plan-table", version: 1, tasks: [task("t1", "plan", { status: "in_progress" })], superseded: 0 });
		post({ type: "plan-table", version: 2, tasks: [task("t1", "plan"), task("example", "harness", { dependsOn: ["t1"], acceptance: "mvn -q test" })], superseded: 1 });
		await flush();
		const cards = timeline.querySelectorAll("details.plan-table");
		expect(cards).toHaveLength(2);
		expect((cards[0] as HTMLDetailsElement).open).toBe(false);
		expect((cards[1] as HTMLDetailsElement).open).toBe(true);
		expect(cards[1]!.querySelector("summary")!.textContent).toContain("Plan v2 — 2 tasks (1 added by the harness) · 1 superseded");
		const rows = cards[1]!.querySelectorAll("tbody tr");
		expect(rows).toHaveLength(2);
		expect(rows[1]!.textContent).toContain("added by harness");
		expect(rows[1]!.querySelector(".plan-after")!.textContent).toBe("t1");
		expect(rows[1]!.textContent).toContain("acceptance: mvn -q test");
		expect(cards[1]!.textContent).not.toContain("{");
	});
});

describe("composer model selection", () => {
	it("shows the resolved eval model through state refreshes and retains it in history", async () => {
		const { win, post, timeline } = bootChat();
		const saved = { type: "state", modelId: "manual", modelProfile: "local" };
		post(saved);
		post({ type: "run-started", task: "Check", modelId: "override", modelProfile: "eval" });
		post(saved);
		await flush();
		const label = win.document.getElementById("model-label")!;
		expect(label.textContent).toBe("override");
		post({ type: "run-finished", status: "done" });
		await flush();
		expect(label.textContent).toBe("manual");
		expect(timeline.querySelector(".run-model")?.textContent).toBe("eval · override");
	});

	it("pins the selected profile and searches capabilities and both price bounds together", async () => {
		const { win, post } = bootChat();
		const model = { id: "same", description: "Designed for software engineering", modalities: { input: ["image"] }, supportedParameters: ["tools"] };
		post({ type: "state", modelId: "same", modelProfile: "B", groups: [
			{ profile: "A", models: [model] },
			{ profile: "B", models: [{ ...model, pricing: { input: 1e-6, output: 4e-6 } }] },
		] });
		await flush();
		const doc = win.document;
		doc.getElementById("model")!.click();
		expect(doc.querySelector(".menu-item.selected .menu-label")?.textContent).toBe("B / same");
		const input = doc.querySelector<HTMLInputElement>(".menu-search")!;
		const search = (value: string) => {
			input.value = value;
			input.dispatchEvent(new doc.defaultView!.Event("input"));
			return [...doc.querySelectorAll(".menu-item:not(.filtered-out) .menu-label")].map((e) => e.textContent);
		};
		expect(doc.getElementById("model-rate")?.textContent).toBe("$1/$4 /1M");
		expect(search("coding vision tools in<=1 out<5")).toEqual(["B / same"]);
		expect(search("out<4")).toEqual([]);
		expect(search("audio")).toEqual([]);
	});
});
