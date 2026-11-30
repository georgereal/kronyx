import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "../src/agent/systemPrompt";

describe("buildSystemPrompt host awareness", () => {
	it("cites only the tools the run exposes", () => {
		const prompt = buildSystemPrompt("/ws", "code", "", "the user's VS Code workspace", "", new Set(["read_file", "fetch_url", "browser_open", "browser_snapshot"]));
		expect(prompt).toContain("Deferred tools (fetch_url) are reached through the use_tool dispatcher");
		expect(prompt).not.toContain("browser_use");
		expect(prompt).not.toContain("start_process");
		expect(prompt).not.toContain("memory_write");
		expect(prompt).toContain("open it with browser_open");
		expect(prompt).toContain("start the app with run_command in the background");
	});

	it("names the full toolset when no availability set is given", () => {
		const prompt = buildSystemPrompt("/ws");
		expect(prompt).toContain("start_process");
		expect(prompt).toContain("memory_write");
		expect(prompt).toContain("Deferred tools (fetch_url, browser_use, switch_environment)");
	});

	it("drops memory_write and the browser rule when the run has neither", () => {
		const prompt = buildSystemPrompt("/ws", "ask", "", "x", "", new Set(["read_file"]));
		expect(prompt).not.toContain("memory_write");
		expect(prompt).toContain("verify it with curl or the test suite instead");
	});

	it("carries the answer-discipline rules — the board-leak and permission-question bans", () => {
		// regression: these rules lived only in the harness fallback instructions,
		// which production hosts never send — session-21 leaked the board into chat
		const prompt = buildSystemPrompt("/ws", "plan");
		expect(prompt).toContain("Answer discipline");
		expect(prompt).toContain("no task or step ids");
		expect(prompt).toContain("Never ask permission for the routine deliverable");
		expect(prompt).toContain("```suggestions");
	});
});
