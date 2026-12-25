import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelResponse, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { CommandVerifier } from "../../src/harness/defaults/verifier";
import { inputsOf, mismatchCause, renderMismatch, valueDiffs } from "../../src/harness/tools/valueMismatch";

// adv-solar-v10-plan-r1: 15 checks of 9 tasks after every build (393s over 15 turns), each rebuilding because one
// check had no shared setup, and a next move that never said where a wrong value came from.
const SETUP = "mvn -q compile dependency:build-classpath -Dmdep.outputFile=target/cp.txt";

async function runWith(t1Passes: boolean) {
	const root = mkdtempSync(path.join(tmpdir(), "solar-checks-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	const MAIN = "src/main/java/x/Main.java";
	writeFileSync(path.join(root, MAIN), "class Main {}\n");
	const tasks = [
		{ id: "t1", title: "Skip bad rows", acceptance: { kind: "none" }, covers: ["r1"], steps: [{ id: "s1", text: "Skip bad rows in `Main.java`", signal: { tool: "write_file", path: MAIN } }], checks: [{ kind: "run", command: `${SETUP} && java x.Main a.csv`, expect: ["not-a-size"] }] },
		{ id: "t2", title: "Sort", acceptance: { kind: "none" }, covers: ["r2"], dependsOn: ["t1"], steps: [{ id: "s1", text: "Sort rows in `Main.java`" }], checks: [{ kind: "run", command: `${SETUP} && java x.Main b.csv --sort=size`, expect: ["sorted"] }, { kind: "run", command: "mvn -q test", expect: ["ok"] }] },
	];
	const script: ToolCall[][] = [[{ callId: "plan", name: "task_replace", input: { tasks } }], [{ callId: "w1", name: "write_file", input: { path: MAIN, content: "class Main { int a; }\n" } }]];
	const model: ModelPort = { async complete(): Promise<ModelResponse> { const calls = script.shift(); return { text: calls ? "" : "Done.", toolCalls: calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
	const tools: ToolPort = { specs: () => ["write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async (_n, input): Promise<ToolResult> => { const i = input as { path: string; content: string }; writeFileSync(path.join(root, i.path), i.content); return { ok: true, output: `Wrote ${i.path}` }; } };
	const ran: string[] = [];
	const verifier = new CommandVerifier(async (command) => {
		ran.push(command);
		if (command === SETUP) return { ok: true, output: "" };
		if (command.includes("a.csv")) return { ok: true, output: t1Passes ? "Skipping a.csv line 3: not-a-size" : "nothing" };
		return { ok: true, output: "sorted ok" };
	});
	const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" });
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({ runId: "r", log, model, tools, verifier, workspaceRoot: root, writable: true, postEditCheck: async () => ({ ok: true, command: "mvn -q test-compile", output: "" }), behavior: { ...defaultBehavior(), control } });
	await loop.run("Add CSV input. Requirements:\n1. A row whose size cannot be parsed is skipped, and a message naming the bad value goes to stderr.\n2. --sort=size sorts by size.");
	return ran;
}

describe("after a build, the active task's checks run first", () => {
	it("a failing active task's checks do not run the other tasks' checks after the build", async () => {
		const ran = await runWith(false);
		const afterWrite = ran.slice(0, ran.findIndex((c) => c.includes("a.csv")) + 1);
		expect(afterWrite.some((c) => c.includes("b.csv") || c === "mvn -q test")).toBe(false);
	});

	it("once they pass, the rest run, and a shared setup runs once even beside a check without it", async () => {
		const ran = await runWith(true);
		const firstRound = ran.slice(0, ran.findIndex((c) => c === "mvn -q test") + 1);
		expect(firstRound.some((c) => c.includes("b.csv"))).toBe(true);
		// t1's round and the rest's round: one Maven setup build each, never one per check (the rest's round has two
		// checks with the setup and `mvn -q test` without it).
		expect(firstRound.filter((c) => c.startsWith(SETUP)).length).toBe(2);
	});
});

describe("a wrong value is traced to where it is made", () => {
	const want = "[alpha](https://github.com/acme/alpha),alpha,512.00 KB";
	const got = "[alpha]](https://github.com/acme/alpha),alpha],512.00 KB";

	it("names the values that differ", () => {
		expect(valueDiffs(want, got)).toEqual([{ got: "alpha]]", want: "alpha]" }, { got: "alpha]", want: "alpha" }]);
	});

	it("reads a command's inputs, and the default input when it passes none", () => {
		expect(inputsOf(`${SETUP} && java -cp "target/classes:$(cat target/cp.txt)" com.x.Main repos.csv --top=3`)).toEqual(["repos.csv"]);
		expect(inputsOf(`${SETUP} && java -cp "target/classes" com.x.Main`, "src/main/resources/tech_debt.xlsx")).toEqual(["src/main/resources/tech_debt.xlsx"]);
	});

	it("when another input type prints the row right, the reader of this type is the place to fix", () => {
		const cause = mismatchCause(
			{ command: `${SETUP} && java -cp x com.x.Main`, missing: [want], printed: [got] },
			[{ command: `${SETUP} && java -cp x com.x.Main repos.csv`, output: `${want}\nProcessed 1 repos` }],
			"src/main/resources/tech_debt.xlsx",
		)!;
		expect(cause.wrongExt).toBe("xlsx");
		const text = renderMismatch(cause, ["src/main/java/x/ExcelRows.java"], [{ file: "src/main/java/x/T.java", line: 9, text: 'System.out.printf("[%s](%s),%s,%s%n", n, u, n, s);', own: true }]);
		expect(text).toContain("`alpha]` where `alpha` belongs");
		expect(text).toContain("The same row prints right from .csv input through the same code, so the print code is right; the difference comes from how .xlsx rows are read (ExcelRows.java)");
	});

	it("an unrelated output gives no cause", () => {
		expect(mismatchCause({ command: "java com.x.Main", missing: [want], printed: ["Processed 0 repos"] }, [])).toBeUndefined();
	});
});
