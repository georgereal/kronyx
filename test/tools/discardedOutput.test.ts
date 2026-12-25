import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@cline/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withStderrRestored } from "../../src/tools/discardedOutput";
import { createFileTools } from "../../src/tools/fileTools";

const ctx = { agentId: "t", iteration: 1 } as AgentToolContext;
let root: string;
let run: AgentTool<any, string>;
beforeEach(() => {
	root = mkdtempSync(path.join(tmpdir(), "kronyx-discard-"));
	run = createFileTools({ root }).find((t) => t.name === "run_command")!;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("withStderrRestored", () => {
	it("removes a stderr discard, and only that", () => {
		expect(withStderrRestored("java -cp x App 2>/dev/null")).toBe("java -cp x App");
		expect(withStderrRestored("java -cp x App 2> /dev/null | tee a")).toBe("java -cp x App | tee a");
	});
	it("leaves alone commands with no stderr discard or with a stdout discard", () => {
		expect(withStderrRestored("java App")).toBeUndefined();
		expect(withStderrRestored("java App >/dev/null 2>/dev/null")).toBeUndefined();
		expect(withStderrRestored("java App >/dev/null")).toBeUndefined();
	});
});

describe("run_command with a discarded stderr", () => {
	it("re-runs once without the discard and returns the error it hid", async () => {
		const err = await Promise.resolve(run.execute({ command: "ls /definitely/missing_zz 2>/dev/null" }, ctx)).then(() => "", (e: Error) => e.message);
		expect(err).toMatch(/\[harness: the same command re-run without its 2>\/dev\/null/);
		expect(err).toMatch(/No such file or directory/);
	});

	it("does not re-run a command that discards stdout too", async () => {
		const err = await Promise.resolve(run.execute({ command: "ls /definitely/missing_zz 2>/dev/null >/dev/null" }, ctx)).then(() => "", (e: Error) => e.message);
		expect(err).not.toMatch(/re-run/);
		expect(err).toMatch(/stderr to \/dev\/null/);
	});

	it("a command with no discard keeps the plain silent-failure hint", async () => {
		const err = await Promise.resolve(run.execute({ command: "sh -c 'exit 3'" }, ctx)).then(() => "", (e: Error) => e.message);
		expect(err).toMatch(/failed silently/);
		expect(err).not.toMatch(/re-run/);
	});
});
