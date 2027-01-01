/** The request's requirements as a locked list, and check steps judged from evidence (adv-solar-v18-r3):
 *  - the request said "xlsx uses the existing ExcelReader unchanged" and a plan step said "Refactor ExcelReader …";
 *  - "Run mvn -q compile and mvn test; ensure … unchanged" closed on a masked `mvn -q compile | tail; echo` before
 *    any code was written, and stayed done through every later edit and failing `mvn test`. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelResponse, SessionEvent, ToolCall, ToolPort, ToolResult } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { checksStatus, extractRequirements, namedChecks, protectedNames, provesPass, stepConflict } from "../../src/harness/tools/requirements";

const V18 = `Extend this Java project's ThreadEstimator into a small multi-file report tool. Requirements:
1. main accepts one or more input paths as CLI arguments, in order. Each path is chosen by extension: .csv uses a CSV reader, .xlsx uses the existing ExcelReader unchanged. With no arguments it uses Config.DEFAULT_INPUT as today.
2. Rows from all inputs are merged in argument order.
5. --format=csv prints a header line. The default format is unchanged.
7. mvn -q compile succeeds and mvn test passes. The xlsx path and its existing tests stay intact.
8. Add JUnit tests for dedupe, sorting, --top, and the malformed-row skip.
Done means: running the program on repos.csv prints the expected rows, and the build is green.`;

describe("extracting requirements", () => {
	it("reads the numbered items and the done clause, with the checks and protected names each states", () => {
		const reqs = extractRequirements(V18);
		expect(reqs.map((r) => r.id)).toEqual(["r1", "r2", "r3", "r4", "r5", "done"]);
		expect(reqs[0]!.protects).toEqual(["ExcelReader"]);
		expect(reqs[2]!.protects).toEqual([]);
		expect(reqs[3]!.checks).toEqual(["mvn -q compile", "mvn test"]);
		expect(reqs[3]!.protects).toEqual([]);
	});

	it("a request without a list has them too (proseRequest.test.ts)", () => {
		expect(extractRequirements("Fix the failing test in A.java").map((r) => r.text)).toEqual(["Fix the failing test in A.java"]);
	});

	it("names checks backticked or plain, and protected names only in keep-as-is clauses", () => {
		expect(namedChecks("Run `mvn clean test` until it passes, then npm run build")).toEqual(["mvn clean test", "npm run build"]);
		expect(protectedNames("Add a CsvReader; do not modify ExcelReader.java")).toEqual(["ExcelReader"]);
		expect(protectedNames("Refactor ExcelReader")).toEqual([]);
	});

	it("flags plan steps that would change a protected file, not ones that keep it", () => {
		const files = [{ name: "ExcelReader", path: "src/ExcelReader.java", hash: "h" }];
		expect(stepConflict("Refactor ExcelReader and CSVReader onto a shared readRows()", files)?.path).toBe("src/ExcelReader.java");
		expect(stepConflict("Add CSVReader next to ExcelReader without modifying ExcelReader", files)).toBeUndefined();
		expect(stepConflict("Keep ExcelReader unchanged; dispatch .xlsx to it", files)).toBeUndefined();
	});

	it("a masked check proves a pass only when its output shows one", () => {
		const masked = 'mvn -q compile 2>&1 | tail -30; echo "EXIT:$?"';
		expect(provesPass({ seq: 1, command: masked, ok: true, output: "EXIT:0" })).toBe(false);
		expect(provesPass({ seq: 1, command: "mvn -q compile", ok: true, output: "" })).toBe(true);
		expect(provesPass({ seq: 1, command: 'mvn test 2>&1 | tail; echo "EXIT:$?"', ok: true, output: "Tests run: 3, Failures: 0, Errors: 0\nBUILD SUCCESS" })).toBe(true);
	});

	it("named checks are met only by passes after the latest edit; a test run covers a named compile", () => {
		const pass = { seq: 10, command: "mvn test", ok: true, output: "Tests run: 3, Failures: 0, Errors: 0" };
		expect(checksStatus(["mvn -q compile", "mvn test"], [pass], 5).status).toBe("met");
		expect(checksStatus(["mvn -q compile", "mvn test"], [pass], 12)).toMatchObject({ status: "open", missing: ["mvn -q compile", "mvn test"] });
		const fail = { seq: 14, command: "mvn test", ok: false, output: "Tests run: 3, Failures: 1, Errors: 0\nBUILD FAILURE" };
		expect(checksStatus(["mvn test"], [pass, fail], 12)).toMatchObject({ status: "unmet", failing: ["mvn test"] });
	});
});

const MAIN = "src/main/java/x/Main.java";
const EXCEL = "src/main/java/x/ExcelReader.java";
const MASKED = 'mvn -q compile 2>&1 | tail -30; echo "EXIT:$?"';
const TASK = `Add CSV input. Requirements:
1. .xlsx uses the existing ExcelReader unchanged.
2. mvn -q compile succeeds and mvn test passes.
Done means: the build is green.`;

function run(script: ToolCall[][]) {
	const root = mkdtempSync(path.join(tmpdir(), "reqs-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	writeFileSync(path.join(root, EXCEL), "class ExcelReader {}\n");
	writeFileSync(path.join(root, MAIN), "class Main {}\n");
	const model: ModelPort = {
		async complete(): Promise<ModelResponse> {
			const calls = script.shift();
			return { text: calls ? "" : "done", toolCalls: calls ?? [], usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	const tools: ToolPort = {
		specs: () => ["write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })),
		execute: async (name, input): Promise<ToolResult> => {
			const i = input as { path?: string; content?: string; command?: string };
			if (name === "write_file") {
				writeFileSync(path.join(root, i.path!), i.content!);
				return { ok: true, output: `Wrote ${i.path}` };
			}
			if (i.command === MASKED) return { ok: true, output: "EXIT:0" };
			return { ok: true, output: "Tests run: 2, Failures: 0, Errors: 0\n[INFO] BUILD SUCCESS" };
		},
	};
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({ runId: "r", log, model, tools, workspaceRoot: root, writable: true });
	return { loop, log };
}

const board: ToolCall[] = [{
	callId: "plan",
	name: "task_replace",
	input: {
		tasks: [
			{ id: "t1", title: "Implement", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Refactor ExcelReader and CSVReader onto a shared readRows()", signal: { tool: "write_file", path: MAIN } }] },
			{ id: "m1", title: "Verify", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "Run mvn -q compile and mvn test; ensure the xlsx behavior is unchanged", signal: { tool: "run_command", path: "mvn" } }] },
		],
	},
}];
const write = (id: string, p: string, content: string): ToolCall[] => [{ callId: id, name: "write_file", input: { path: p, content } }];
const shell = (id: string, command: string): ToolCall[] => [{ callId: id, name: "run_command", input: { command } }];
const stepDone = (events: SessionEvent[], callId: string) => events.some((e) => e.type === "step.updated" && e.taskId === "m1" && e.to === "done" && e.callIds.includes(callId));

describe("requirements and evidence-based check steps in a run", () => {
	it("records the list, flags the conflicting step, and closes the check step only on passes after the code exists", async () => {
		const { loop, log } = run([
			board,
			shell("c0", MASKED),
			write("w1", MAIN, "class Main { int a; }\n"),
			shell("c1", "mvn test"),
			write("w2", MAIN, "class Main { int b; }\n"),
			shell("c2", "mvn test"),
		]);
		await loop.run(TASK);
		const events = await log.read();
		const set = events.find((e) => e.type === "requirements.set");
		expect(set?.type === "requirements.set" && set.requirements.map((r) => [r.id, r.checks, r.protects.map((f) => f.path)])).toEqual([
			["r1", [], [EXCEL]],
			["r2", ["mvn -q compile", "mvn test"], []],
			["done", [], []],
		]);
		const conflict = events.find((e) => e.type === "steer.note" && e.rule === "requirements.conflict");
		expect(conflict?.type === "steer.note" && conflict.text).toContain(`"Refactor ExcelReader and CSVReader onto a shared readRows()" changes ${EXCEL}`);
		// The masked compile before any code proves nothing.
		expect(stepDone(events, "c0")).toBe(false);
		expect(stepDone(events, "c1")).toBe(true);
		// The edit after the pass reopens the step, naming the edit; the next pass closes it again.
		const reopen = events.find((e) => e.type === "step.updated" && e.taskId === "m1" && e.reason?.startsWith("reopened:"));
		expect(reopen?.type === "step.updated" && reopen.reason).toBe("reopened: Main.java was edited after this check passed");
		expect(stepDone(events, "c2")).toBe(true);
		const r2 = events.filter((e) => e.type === "requirement.status" && e.id === "r2").map((e) => e.type === "requirement.status" && e.status);
		expect(r2).toEqual(["met", "open", "met"]);
	});

	it("a change to a protected file makes its requirement unmet, says so once, and restoring it meets it again", async () => {
		const { loop, log } = run([
			board,
			write("w1", EXCEL, "class ExcelReader { int changed; }\n"),
			write("w2", EXCEL, "class ExcelReader { int changed2; }\n"),
			write("w3", EXCEL, "class ExcelReader {}\n"),
		]);
		await loop.run(TASK);
		const events = await log.read();
		const r1 = events.filter((e) => e.type === "requirement.status" && e.id === "r1").map((e) => e.type === "requirement.status" && [e.status, e.reason]);
		expect(r1).toEqual([["unmet", `${EXCEL} changed, and this requirement says it stays unchanged`], ["open", "not machine-checkable"]]);
		expect(events.filter((e) => e.type === "steer.note" && e.rule === "requirements.broken")).toHaveLength(1);
		// While unmet, Current state names it in the request's own words.
		const requests = events.filter((e) => e.type === "model.request");
		const third = JSON.stringify(requests[2]);
		expect(third).toContain('Requirement not met: \\".xlsx uses the existing ExcelReader unchanged.\\"');
	});
});
