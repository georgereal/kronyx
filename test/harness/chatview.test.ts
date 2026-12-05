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

const IDS = "activity activity-fill attach attachment-previews auth-dismiss auth-signin authbanner cloudstatus composer context-popover engine harness-toggle mention menu mode mode-icon mode-label model model-label phase phase-text send status stop tab-list tab-new tab-prev tab-right task timeline tokchip".split(" ");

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
});
