/** A record lost to a busy machine is tried again with more time (the user, after excel-focus-r4: "there's always a retry"). */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { defaultBehavior } from "../../src/harness/core/behavior";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { initialState, reduce } from "../../src/harness/core/projections";
import { languageOf } from "../../src/languages";
import { helperClasses } from "../../src/languages/java/helperClasses";
import { readTrace, tracePlan } from "../../src/languages/java/runTrace";

const made: string[] = [];
const folder = (files: Record<string, string>) => { const d = mkdtempSync(path.join(tmpdir(), "lost-trace-")); made.push(d); for (const [f, t] of Object.entries(files)) { mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); writeFileSync(path.join(d, f), t); } return d; };
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const PY = { "a.py": "def f(n):\n    return n\n", "tests/__init__.py": "", "tests/test_a.py": "import unittest\nfrom a import f\n\n\nclass ATest(unittest.TestCase):\n    def test_f(self):\n        self.assertEqual(f(1), 2)\n" };
const JS = { "package.json": '{"name":"x","type":"module","scripts":{"test":"node --test"}}', "src/a.js": "export const f = (n) => {\n\treturn n;\n};\n", "test/a.test.js": 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { f } from "../src/a.js";\ntest("f", () => {\n\tassert.equal(f(1), 2);\n});\n' };

describe.each([["Python", PY, "tests/test_a.py", "test_f", 7, "python3 -m unittest discover -s tests -t ."], ["Node", JS, "test/a.test.js", "f", 5, "node --test"]] as const)("a lost record in %s", (_l, files, file, name, line, command) => {
	it("is said to be lost, and a whole one is not", async () => {
		const root = folder(files);
		const plan = (await languageOf(file)!.tests!.follow!(root, command, { path: file, name, line }))!;
		expect(plan.read()).toBeUndefined();
		expect(plan.lost!()).toBe(true);
		const env = { ...process.env } as NodeJS.ProcessEnv;
		delete env.NODE_TEST_CONTEXT;
		const again = (await languageOf(file)!.tests!.follow!(root, command, { path: file, name, line }, true))!;
		try { execFileSync("bash", ["-c", again.command], { cwd: root, env, stdio: "ignore" }); } catch { /* red, as it should be */ }
		expect(again.read()!.text).toContain("f(n = 1)");
		expect(again.lost!()).toBe(false);
	}, 60_000);
	it("is tried once more by the harness, with more time, and once only", async () => {
		for (const [losses, runs, kept] of [[1, 2, 1], [9, 2, 0]] as const) {
			const root = folder(files);
			const log = new MemoryEventLog(() => 0);
			const commands: string[] = [];
			const env = { ...process.env } as NodeJS.ProcessEnv;
			delete env.NODE_TEST_CONTEXT;
			const loop = new HarnessLoop({
				runId: "r", sessionId: "s", log, writable: true, workspaceRoot: root, model: {} as never, tools: { specs: () => [] } as never,
				behavior: { ...defaultBehavior(), control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l0-supervised", autonomySource: "run" }) },
				verifier: { check: async (t: { acceptance: { command: string } }) => {
					commands.push(t.acceptance.command);
					// The first tries leave no record.
					if (commands.length > losses) try { execFileSync("bash", ["-c", t.acceptance.command], { cwd: root, env, stdio: "ignore" }); } catch { /* red */ }
					return { ok: false, detail: "" };
				} },
			} as never);
			const inner = loop as never as { state: ReturnType<typeof initialState>; followTests(task: unknown, output: string, command: string): Promise<void> };
			inner.state = reduce(reduce(initialState(), { type: "model.response", turn: 1, text: "", toolCalls: [{ callId: "w", name: "write_file", input: { path: file, content: files[file as never] } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 }, runId: "r", seq: 1, at: 0 } as never), { type: "tool.finished", callId: "w", name: "write_file", ok: true, output: `Created ${file}`, runId: "r", seq: 2, at: 0 } as never);
			await inner.followTests({ id: "t1", acceptance: { kind: "none" } }, `Tests run: 1, Failures: 1, Errors: 0, Skipped: 0\n[ERROR]   ${path.basename(file).replace(/\.\w+$/, "")}.${name}:${line} expected: 2 but was: 1`, command);
			expect(commands).toHaveLength(runs);
			expect((await log.read()).filter((e) => e.type === "test.followed")).toHaveLength(kept);
		}
	}, 60_000);
});

describe("a lost record in Java", () => {
	it("leaves nothing to read until the second try, whose limits are six times as wide", async () => {
		// Twelve seconds of quiet work: more than the first try has.
		const root = folder({ "Main.java": 'public class Main {\n    public static void main(String[] a) throws Exception {\n        Thread.sleep(12_000);\n        System.out.println("done");\n    }\n}\n' });
		execFileSync("javac", ["-g", "-d", path.join(root, "out"), path.join(root, "Main.java")]);
		const [first, second] = await Promise.all([false, true].map(async (patient) => {
			const plan = (await tracePlan("java -cp out Main", patient))!;
			const { exec } = await import("node:child_process");
			await new Promise((r) => { exec(plan.command, { cwd: root }, r); });
			return readTrace(plan.file);
		}));
		expect(first).toBeUndefined();
		expect(second!.out).toContain("done");
	}, 90_000);
});

describe("the budget", () => {
	it("is not told to the model: it would hurry", () => {
		const events = [
			{ type: "budget.warning", kind: "input_tokens", used: 800, limit: 1000, runId: "r", seq: 1, at: 0 },
			{ type: "steer.note", rule: "budget.ceiling", text: "This run has used 1000k input tokens", runId: "r", seq: 2, at: 0 },
		] as never as SessionEvent[];
		expect(events.reduce(reduce, initialState()).messages).toEqual([]);
	});
});

describe("the harness's own Java programs", () => {
	it("are compiled again after a failed try, and found whole or not at all", async () => {
		const name = `t${process.pid}`;
		const good = { "A.java": "public class A { }\n" };
		const keep = process.env.PATH;
		const get = helperClasses(name, good, ["A.class"]);
		process.env.PATH = "/nonexistent";
		try { expect(await get()).toBeUndefined(); } finally { process.env.PATH = keep; }
		const dir = await get();
		made.push(dir!);
		expect(readdirSync(dir!)).toEqual(["A.class", "A.java"]);
		// Several at once end with the same whole folder and leave nothing beside it.
		rmSync(dir!, { recursive: true });
		expect(new Set(await Promise.all([1, 2, 3, 4].map(() => helperClasses(name, good, ["A.class"])())))).toEqual(new Set([dir]));
		expect(readdirSync(path.dirname(dir!)).filter((f) => f.startsWith(path.basename(dir!)))).toEqual([path.basename(dir!)]);
	}, 60_000);
});
