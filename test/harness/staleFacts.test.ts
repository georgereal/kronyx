/** adv-solar-v18 audit: facts the request stated that were no longer true. A pointer said a changed copy was
 *  "current… below" (the block sat at the start), a contract fact kept `ExcelReader.java:137` after the call moved
 *  to 153, and compile errors stayed listed after a later `mvn test` had compiled and run the tests. */
import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce } from "../../src/harness/core/projections";
import { buildHarnessContextProjection, buildMemoryNote, currentStateNote, factsNote, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";

let seq = 0;
const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
const call = (callId: string, name: string, input: unknown, output: string, ok = true): SessionEvent[] => [
	ev({ type: "model.response", text: "", toolCalls: [{ callId, name, input }] }),
	ev({ type: "tool.requested", callId, name, input }),
	ev({ type: "tool.finished", callId, name, ok, output }),
];
const stateOf = (events: SessionEvent[]) => events.reduce(reduce, initialState());
const REL = "src/main/java/x/ExcelReader.java";
const COMPILE_ERR = `exit 1\n[ERROR] /ws/${REL}:[139,43] incompatible types: Collection cannot be converted to List\n[INFO] BUILD FAILURE`;
const TEST_FAIL = "exit 1\n[ERROR] Tests run: 12, Failures: 1, Errors: 0, Skipped: 0\n[ERROR] Failures:\n[ERROR]   ExcelReaderTest.testX:185 expected: <true> but was: <false>";

describe("facts that were true once", () => {
	it("a later test run that ran the tests proves the compile: its errors leave Build memory and Current state", () => {
		seq = 0;
		const st = stateOf([
			ev({ type: "user.input", text: "go" }),
			...call("b1", "run_command", { command: "mvn -q compile" }, COMPILE_ERR, false),
			...call("w1", "write_file", { path: REL, content: "class ExcelReader {}" }, `Wrote ${REL}`),
			...call("b2", "run_command", { command: "mvn test" }, TEST_FAIL, false),
		]);
		const inputs = toolInputsByCallId(st);
		expect(buildMemoryNote(st, inputs) ?? "").not.toContain("incompatible types");
		const current = currentStateNote(st, inputs) ?? "";
		expect(current).not.toContain("incompatible types");
		expect(current).not.toContain("reported against an earlier version");
		expect(current).toContain("ExcelReaderTest.testX:185");
	});

	it("a fact's line number for a file changed since is dropped; the fact stays", () => {
		seq = 0;
		const st = stateOf([
			ev({ type: "user.input", text: "go" }),
			ev({ type: "steer.note", rule: "behavior.contracts", text: "Contracts:\n- ExcelReader.java:137 XSSFWorkbook.getSheetAt(int index) — Get the sheet at the given index." }),
			...call("w1", "edit_file", { path: REL, edits: [] }, `Edited ${REL}`),
		]);
		const facts = factsNote(st) ?? "";
		expect(facts).toContain("XSSFWorkbook.getSheetAt(int index)");
		expect(facts).not.toContain("ExcelReader.java:137");
		expect(facts).toContain("ExcelReader.java (line changed since)");
	});

	it("before any change the line number stays", () => {
		seq = 0;
		const st = stateOf([
			ev({ type: "user.input", text: "go" }),
			ev({ type: "steer.note", rule: "behavior.contracts", text: "Contracts:\n- ExcelReader.java:137 XSSFWorkbook.getSheetAt(int index) — Get the sheet." }),
		]);
		expect(factsNote(st) ?? "").toContain("ExcelReader.java:137");
	});

	it("a pinned read of a file that changed since says so, and says where the current copy is", () => {
		seq = 0;
		const st = stateOf([
			ev({ type: "user.input", text: "go" }),
			...call("r1", "read_file", { path: REL }, `${REL} (lines 1-1 of 1).\n1| class ExcelReader { int a; }`),
			...call("w1", "write_file", { path: REL, content: "class ExcelReader { int b; }\n" }, `Wrote ${REL}`),
			...call("r2", "read_file", { path: "other.txt" }, "other.txt (lines 1-1 of 1).\n1| x"),
		]);
		const ctx = buildHarnessContextProjection(st, [], "", "r", undefined, { maxFiles: 3, maxChars: 40_000, maxFileChars: 25_000 });
		const r1 = ctx.messages.find((m) => m.kind === "tool" && m.callId === "r1");
		const out = r1?.kind === "tool" ? r1.output : "";
		expect(out).toContain("the file changed after this");
		// The write_file call shows the file whole, so Working files leaves it out and the pointer names that call.
		expect(out).toContain("in your write_file call for it");
		expect(ctx.messages.some((m) => m.kind === "system" && m.text.startsWith("Working files") && m.text.includes(REL))).toBe(false);
		expect(out).not.toContain("below");
	});

	it("the pointer names Working files when the block holds the file", () => {
		seq = 0;
		const st = stateOf([
			ev({ type: "user.input", text: "go" }),
			...call("r1", "read_file", { path: REL }, `${REL} (lines 1-1 of 1).\n1| class ExcelReader { int a; }`),
			...call("e1", "edit_file", { path: REL, edits: [{ old_text: "int a", new_text: "int b" }] }, `Edited ${REL}`),
			...call("r2", "read_file", { path: "other.txt" }, "other.txt (lines 1-1 of 1).\n1| x"),
		]);
		const ctx = buildHarnessContextProjection(st, [], "", "r", undefined, { maxFiles: 3, maxChars: 40_000, maxFileChars: 25_000 });
		const r1 = ctx.messages.find((m) => m.kind === "tool" && m.callId === "r1");
		const out = r1?.kind === "tool" ? r1.output : "";
		const working = ctx.messages.some((m) => m.kind === "system" && m.text.startsWith("Working files") && m.text.includes(REL));
		expect(out.includes("Working files at the start of this conversation")).toBe(working);
	});
});
