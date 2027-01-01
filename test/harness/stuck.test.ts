import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { project } from "../../src/harness/core/projections";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { shellExec } from "../../src/harness/tools/exec";
import { processTree, STUCK_LOOKS } from "../../src/harness/tools/stuck";
import { STUCK_MARK } from "../../src/harness/tools/stuckMark";

const was = { ...STUCK_LOOKS };
let root = "";
beforeAll(() => {
	root = mkdtempSync(path.join(tmpdir(), "stuck-"));
	Object.assign(STUCK_LOOKS, { everyMs: 200, silentMs: 1_200, workingMs: 700, sampleMs: 500 });
	const put = (f: string, t: string) => writeFileSync(path.join(root, f), t);
	put("feed.py", "import threading\n\n\ndef read():\n    got = threading.Event()\n    got.wait()\n\n\nread()\n");
	put("loop.js", "function next(n) {\n\twhile (n > 0) {\n\t\tn += 1;\n\t}\n}\nnext(1);\n");
	put("serve.js", 'require("http").createServer(() => {}).listen(0);\n');
	put("Wait.java", "public class Wait {\n    static void hold() throws Exception {\n        new java.util.concurrent.CountDownLatch(1).await();\n    }\n    public static void main(String[] a) throws Exception {\n        hold();\n    }\n}\n");
});
afterAll(() => { Object.assign(STUCK_LOOKS, was); rmSync(root, { recursive: true, force: true }); });

describe("a command that does not end", () => {
	it("Python: names the line that waits, before the limit", async () => {
		const at = Date.now();
		const r = await shellExec(root, 60_000)("python3 feed.py");
		expect(Date.now() - at).toBeLessThan(12_000);
		expect(r).toMatchObject({ ok: false, exitCode: undefined });
		expect(r.output).toContain("feed.py line 6 in read: `got.wait()`");
		expect(r.output).toContain("called from feed.py line 9");
	}, 20_000);
	it("Node: names a loop that does not end, and a server left open", async () => {
		expect((await shellExec(root, 1_500)("node loop.js")).output).toMatch(/in a loop that does not end\. It stood at:\n {2}loop\.js line [23] in next/);
		expect((await shellExec(root, 60_000)("node serve.js")).output).toContain("The process that ran serve.js had finished its code and stayed open for a server that is still listening");
	}, 30_000);
	it("Java: names the project's line, not the library's", async () => {
		expect((await shellExec(root, 60_000)("javac Wait.java && java -cp . Wait")).output).toContain("Wait.java line 3 in hold:");
	}, 40_000);
	it("ends what the shell started, and does not wait for it", async () => {
		const at = Date.now();
		const r = await shellExec(root, 1_000)("echo hi; sleep 31.7");
		expect(Date.now() - at).toBeLessThan(6_000);
		expect(r.output).toMatch(/^command timed out after \d+s[^]*\nhi$/);
		await new Promise((x) => setTimeout(x, 300));
		expect((await processTree(process.pid)).some((p) => /sleep 31\.7/.test(p.command))).toBe(false);
	}, 15_000);
	it("one that is still printing gets more time", async () => {
		const r = await shellExec(root, 1_000)("for i in 1 2 3 4 5 6; do echo $i; sleep 0.25; done");
		expect(r).toMatchObject({ ok: true });
	}, 10_000);
	it("Next leads with where it stood, until the code changes", () => {
		const e = (seq: number, x: object) => ({ seq, at: seq, runId: "r", ...x }) as unknown as SessionEvent;
		const output = `exit 124\ncommand timed out after 72s — killed.\n${STUCK_MARK}. It was waiting for something that does not come. It stood at:\n  feed.py line 6 in read: \`got.wait()\`]\nstarted`;
		const state = project([
			e(1, { type: "model.response", turn: 1, text: "", toolCalls: [{ callId: "a", name: "run_command", input: { command: "python3 -m unittest" } }], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }),
			e(2, { type: "tool.finished", callId: "a", name: "run_command", ok: false, output, durationMs: 1 }),
		]);
		const next = nextMoveLine(state, toolInputsByCallId(state), "r");
		expect(next).toContain("`python3 -m unittest` did not end by itself and was stopped after 72s");
		expect(next).toContain("feed.py line 6 in read: `got.wait()`\nA longer limit does not help.");
	});
});
