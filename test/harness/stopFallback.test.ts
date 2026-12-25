import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { HarnessLoop } from "../../src/harness/core/loop";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { detectProjectTestCommand } from "../../src/harness/tools/projectTest";
import type { ModelPort, ToolCall, ToolPort, ToolSpec } from "../../src/harness/core/contracts";

const dir = (files: Record<string, string>) => {
	const root = mkdtempSync(path.join(tmpdir(), "kronyx-fallback-"));
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		writeFileSync(path.join(root, name), text);
	}
	return root;
};

describe("detectProjectTestCommand", () => {
	it("maps each build file to its test command", () => {
		expect(detectProjectTestCommand(dir({ "pom.xml": "<project/>" }))).toBe("mvn -q test");
		expect(detectProjectTestCommand(dir({ "build.gradle": "" }))).toBe("gradle test");
		expect(detectProjectTestCommand(dir({ "build.gradle": "", gradlew: "" }))).toBe("./gradlew test");
		expect(detectProjectTestCommand(dir({ "Cargo.toml": "" }))).toBe("cargo test");
		expect(detectProjectTestCommand(dir({ "go.mod": "" }))).toBe("go test ./...");
	});
	it("uses npm test only when the package declares a real test script", () => {
		expect(detectProjectTestCommand(dir({ "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) }))).toBe("npm test");
		expect(detectProjectTestCommand(dir({ "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) }))).toBeUndefined();
	});
	it("returns undefined for an empty workspace", () => {
		expect(detectProjectTestCommand(dir({ "README.md": "x" }))).toBeUndefined();
	});
});

const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const turn = (...calls: ToolCall[]) => ({ text: "", calls });
const done = () => ({ text: "Done.", calls: [] as ToolCall[] });

function scripted(script: Array<{ text: string; calls: ToolCall[] }>): ModelPort {
	return {
		async complete() {
			const next = script.shift() ?? done();
			return { text: next.text, toolCalls: next.calls, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } };
		},
	};
}

const tools: ToolPort = {
	specs: () => ["write_file"].map((name) => ({ name, description: "", inputSchema: {} }) as ToolSpec),
	execute: async () => ({ ok: true, output: "written" }),
};

describe("stop-time project tests (no command acceptance on the board)", () => {
	const runWith = async (verdicts: Array<{ ok: boolean; detail: string }>) => {
		const log = new MemoryEventLog(() => 1);
		const checks: string[] = [];
		const verifier = { check: async (task: { acceptance: { command: string } }) => { checks.push(task.acceptance.command); return verdicts.shift() ?? { ok: true, detail: "passed" }; } };
		const loop = new HarnessLoop({
			runId: "r1",
			log,
			model: scripted([turn(call("w", "write_file", { path: "src/A.java", content: "class A {}" })), done(), done()]),
			tools,
			writable: true,
			workspaceRoot: "/ws",
			verifier,
			projectTestCommand: () => "mvn -q test",
		} as never);
		await loop.run("add a class").catch(() => undefined);
		return { events: await log.read(), checks };
	};

	it("refuses the stop when the project tests fail, and completes once they pass", async () => {
		const { events, checks } = await runWith([{ ok: false, detail: "[ERROR] Tests run: 3, Failures: 1, Errors: 0" }, { ok: true, detail: "passed" }]);
		expect(checks).toEqual(["mvn -q test", "mvn -q test"]);
		const notes = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "acceptance.harness-final");
		expect(notes.length).toBe(2);
		expect(String((notes[0] as { text?: string }).text)).toContain("FAILED");
		expect(events.some((e) => e.type === "stop.refused")).toBe(true);
		expect(events.some((e) => e.type === "run.status" && (e as { status?: string }).status === "completed")).toBe(true);
	});

	it("lets a passing project test run stop the run without a refusal", async () => {
		const { events, checks } = await runWith([{ ok: true, detail: "passed" }]);
		expect(checks).toEqual(["mvn -q test"]);
		expect(events.some((e) => e.type === "stop.refused")).toBe(false);
		expect(events.some((e) => e.type === "run.status" && (e as { status?: string }).status === "completed")).toBe(true);
	});
});
