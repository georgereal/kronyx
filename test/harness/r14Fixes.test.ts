import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createFileTools } from "../../src/tools/fileTools";
import { compileErrors, compileFixHints, parenFix } from "../../src/languages/java/compileHints";
import { prescriptionFor } from "../../src/harness/defaults/loopControl";
import { project } from "../../src/harness/core/projections";

// nemotron adv-v10-plan-r14: what the request missed at T2-T15.
const P = "/private/var/folders/x/T/ws/src/main/java/com/threadestimator/ThreadEstimator.java";
const T2_OUTPUT = [
	"[ERROR] COMPILATION ERROR : ",
	`[ERROR] ${P}:[3,67] incompatible types: bad return type in lambda expression`,
	"    possible lossy conversion from double to long",
	`[ERROR] ${P}:[4,67] incompatible types: bad return type in lambda expression`,
	"    possible lossy conversion from double to long",
	"[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.13.0:compile (default-compile) on project ThreadEstimator: Compilation failure: Compilation failure: ",
	`[ERROR] ${P}:[3,67] incompatible types: bad return type in lambda expression`,
	"[ERROR]     possible lossy conversion from double to long",
].join("\n");
const SRC = [
	"class ThreadEstimator {",
	"    void run(java.util.List<RowData> allRows, java.util.List<RowData> printedRows) {",
	"            allRows.sort(Comparator.comparingLong((RowData r) -> r.filesizeBytes).reversed());",
	"            long totalSize = printedRows.stream().mapToLong(r -> r.filesizeBytes).sum();",
	"    }",
	"}",
].join("\n");

describe("r14: compile errors the request did not explain", () => {
	it("keeps javac's second message line and turns a double lambda into the corrected line", () => {
		const errors = compileErrors(T2_OUTPUT);
		expect(errors).toHaveLength(2);
		expect(errors[0]!.detail.cause).toBe("possible lossy conversion from double to long");
		const hints = compileFixHints(T2_OUTPUT, () => SRC);
		expect(hints[0]!.fix).toContain("Use `comparingDouble`");
		expect(hints[0]!.fix).toContain("allRows.sort(Comparator.comparingDouble((RowData r) -> r.filesizeBytes).reversed());");
		expect(hints[1]!.fix).toContain("mapToLong(r -> (long) r.filesizeBytes)");
	});

	it("gives the corrected line for one `)` too many (T13-T15) and for one too few", () => {
		const line = "            allRows.sort(Comparator.comparing((RowData r) -> r.filesizeBytes).reversed()));";
		expect(parenFix(line)).toMatchObject({ extra: true, fixed: "allRows.sort(Comparator.comparing((RowData r) -> r.filesizeBytes).reversed());" });
		expect(parenFix("foo(bar(1);")).toMatchObject({ extra: false, fixed: "foo(bar(1));" });
		expect(parenFix("foo(bar(1));")).toBeUndefined();
		expect(parenFix("foo(bar(1),")).toBeUndefined();
		const out = `[ERROR] ${P}:[1,90] ';' expected`;
		const [hint] = compileFixHints(out, () => line);
		expect(hint!.fix).toContain("line 1 has one `)` too many (column 90). Replace the line with:");
		expect(hint!.fix).toContain("reversed());`");
	});

	it("a failed edit that shows the file's most similar text breaks the failure streak (no false 'stuck')", () => {
		const mk = (seq: number, callId: string, oldText: string) => [
			{ type: "tool.requested", seq, callId, name: "edit_file", input: { path: "A.java", edits: [{ old_text: oldText, new_text: "x" }] } },
			{ type: "tool.finished", seq: seq + 1, callId, name: "edit_file", ok: false, output: "tool error: Edit 1 NOT applied: Edit 1: old_text was not found in A.java. The most similar text (82% similar) is lines 13-20 of the current file:\n<<<\nimport a;\n>>>" },
		];
		const state = project([...mk(1, "c1", "one"), ...mk(3, "c2", "two")] as never[]);
		expect(state.history).toHaveLength(2);
		expect(state.history.every((r) => r.refreshed)).toBe(true);
		expect(prescriptionFor("stuck", "edit_file")).toContain("Same call");
	});
});

describe("r14: edit_file failures say what is wrong", () => {
	const IMPORTS = ["import java.io.BufferedReader;", "import java.io.FileReader;", "import java.io.File;", "import java.io.IOException;", "import java.io.BufferedReader;", "import java.util.List;"];
	const big = [...IMPORTS, ...Array.from({ length: 420 }, (_, i) => `    // line ${i}`)].join("\n") + "\n";
	const attempt = async (edits: unknown[]): Promise<string> => {
		const root = mkdtempSync(path.join(tmpdir(), "r14-edit-"));
		try {
			writeFileSync(path.join(root, "A.java"), big);
			const tool = createFileTools({ root }).find((t) => t.name === "edit_file")!;
			try {
				return String(await tool.execute({ path: "A.java", edits } as never, { agentId: "t", iteration: 1 } as never));
			} catch (err) {
				return (err as Error).message;
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	};

	it("names the line old_text left out, in a file too large to show whole (T5)", async () => {
		const out = await attempt([{ old_text: "import java.io.BufferedReader;\nimport java.io.File;\nimport java.io.IOException;", new_text: "x" }]);
		expect(out).toContain('old_text leaves out line 2 of the file, "import java.io.FileReader;"');
	});

	it("says an edit with identical old_text and new_text changes nothing (T6)", async () => {
		const out = await attempt([{ old_text: "import a;", new_text: "import a;" }]);
		expect(out).toContain("old_text and new_text are identical");
	});

	it("says a change already made is already made (T9)", async () => {
		const out = await attempt([{ old_text: "import java.io.Gone;\nimport java.io.File;", new_text: "import java.io.File;\nimport java.io.IOException;" }]);
		expect(out).toContain("its new_text already is (lines 3-4): this change was already made");
	});
});
