/**
 * nemotron adv-pkg-r40 (2026-12-26), audit fixes:
 *  1. Build-failure moves name the edit call without naming one tool (edit_file or replace_lines both apply).
 *  2. A file that has failed 3 builds in a row asks for one whole-file write_file, not more range edits.
 */
import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce } from "../../src/harness/core/projections";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { compileFixHints } from "../../src/languages/java/compileHints";
import { unknownClassGaps } from "../../src/harness/planning/planChecks";

const MAIN = "src/main/java/com/threadestimator/ThreadEstimator.java";
const BROKEN = [
	"[ERROR] COMPILATION ERROR :",
	`[ERROR] /ws/${MAIN}:[95,15] variable allRows is already defined in method main(java.lang.String[])`,
	`[ERROR] /ws/${MAIN}:[96,13] variable duplicateCount is already defined in method main(java.lang.String[])`,
	"[ERROR] -> [Help 1]",
].join("\n");

describe("r40: a file that keeps failing the build is rebuilt whole", () => {
	const build = (failures: number) => {
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const task = { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], covers: ["r1"], checks: [], status: "pending", evidence: [], steps: [{ id: "s1", text: "Rewrite ThreadEstimator.java main", signal: { tool: "write_file", path: MAIN }, status: "pending", callIds: [] }], runId: "r" };
		const evs: SessionEvent[] = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "task.created", task }),
			ev({ type: "task.updated", id: "t1", to: "in_progress" }),
			ev({ type: "step.updated", taskId: "t1", stepId: "s1", to: "in_progress", callIds: [] }),
		];
		for (let i = 0; i < failures; i++) {
			const input = { path: MAIN, start_line: 90 + i, end_line: 95 + i, new_text: "x" };
			evs.push(ev({ type: "model.response", text: "", toolCalls: [{ callId: `e${i}`, name: "replace_lines", input }] }));
			evs.push(ev({ type: "tool.requested", callId: `e${i}`, name: "replace_lines", input }));
			evs.push(ev({ type: "tool.finished", callId: `e${i}`, name: "replace_lines", ok: true, output: `Replaced lines of ${MAIN}` }));
			evs.push(ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: false, output: BROKEN }));
		}
		const st = evs.reduce(reduce, initialState());
		return nextMoveLine(st, toolInputsByCallId(st), "r") ?? "";
	};

	it("after three failed builds in a row, Next asks for one whole-file write_file", () => {
		const next = build(3);
		expect(next).toMatch(/failed 3 builds in a row/);
		expect(next).toMatch(/write_file/);
	});

	it("after one failed build, Next still asks for an edit call, naming either tool", () => {
		const next = build(1);
		expect(next).not.toMatch(/in a row/);
		expect(next).toMatch(/edit call/);
		expect(next).toMatch(/replace_lines takes a line range/);
		expect(next).not.toMatch(/in one edit_file call/);
	});

	it("a range refused for brackets is quoted as the call to make, while nothing has changed", () => {
		let seq = 0;
		const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
		const input = { path: MAIN, start_line: 93, end_line: 98, new_text: "for (RowData row : rows) {" };
		const refusal = "tool error: Lines 93-98 leave 2 `{` open; your new_text would leave 1 `{` open, so 1 `{` would be extra. The file would no longer balance (it was balanced before), so nothing was written. Send the same new_text with start_line 93 and end_line 97 instead: that keeps line 98.";
		const projectRefusal = (output: string) => [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "model.response", text: "", toolCalls: [{ callId: "r1", name: "replace_lines", input }] }),
			ev({ type: "tool.requested", callId: "r1", name: "replace_lines", input }),
			ev({ type: "tool.finished", callId: "r1", name: "replace_lines", ok: false, output }),
		].reduce(reduce, initialState());
		const noRange = projectRefusal("nothing was written. No range of the file fits this new_text with every block kept whole");
		expect(nextMoveLine(noRange, toolInputsByCallId(noRange), "r")).toContain("Use edit_file");
		seq = 0;
		const st = projectRefusal(refusal);
		const move = nextMoveLine(st, toolInputsByCallId(st), "r") ?? "";
		expect(move).toMatch(/start_line 93 and end_line 97/);
		expect(move).toMatch(/refused for unbalanced brackets/);
	});
});

describe("r40: an uninitialized local is fixed on its declaration line", () => {
	const SRC = [
		"public class T {",
		"  static List<RowData> build(List<String> files) {",
		"    List<RowData> rows;",
		"    for (String f : files) {",
		"      rows = read(f);",
		"    }",
		"    return rows;",
		"  }",
		"}",
	].join("\n");
	it("names the declaration line and its corrected line", () => {
		const out = `[ERROR] /ws/T.java:[7,12] variable rows might not have been initialized`;
		const hint = compileFixHints(out, (p) => (p.endsWith("T.java") ? SRC : undefined), 6);
		expect(hint.map((h) => h.fix).join(" ")).toMatch(/Line 3 declares it\. It gets its value on line 5, .*Only if `null` is the right one there, change line 3 to `List<RowData> rows = null;`/);
	});
	it("uses 0 for a primitive", () => {
		const src = "class T {\n  int f() {\n    int n;\n    if (x()) n = 1;\n    return n;\n  }\n}";
		const out = `[ERROR] /ws/T.java:[5,12] variable n might not have been initialized`;
		const hint = compileFixHints(out, (p) => (p.endsWith("T.java") ? src : undefined), 6);
		expect(hint.map((h) => h.fix).join(" ")).toMatch(/`int n = 0;`/);
	});
});

describe("r40: a run check naming a class no file declares is a plan gap", () => {
	const check = (command: string) => ({ kind: "run" as const, command, expect: [] as string[] });
	const task = (id: string, checks: object[]) => ({ id, checks, covers: [], steps: [], dependsOn: [] }) as never;
	it("names the typo and the class the workspace declares", () => {
		const gaps = unknownClassGaps([task("t1", [check("mvn -q compile && java -cp target/classes com.threadestimator.ThreadEstimater repos.csv")])], new Set(["ThreadEstimator", "ThreadEstimatorTest"]));
		expect(gaps).toHaveLength(1);
		expect(gaps[0]).toMatch(/t1 runs `ThreadEstimater`, which no source file declares: the class is `ThreadEstimator`/);
	});
	it("passes a check on a declared class, and says nothing when no class list is known", () => {
		expect(unknownClassGaps([task("t1", [check("java -cp target/classes com.threadestimator.ThreadEstimator x")])], new Set(["ThreadEstimator"]))).toEqual([]);
		expect(unknownClassGaps([task("t1", [check("java ThreadEstimater")])], new Set())).toEqual([]);
	});
});
