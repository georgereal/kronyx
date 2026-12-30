import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildHarnessContextProjection, nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import type { SessionEvent } from "../../src/harness/core/contracts/events";
import { initialState, reduce } from "../../src/harness/core/projections";
import { lackedIn, linesOutcome } from "../../src/harness/tools/completionChecks";
import { createFileTools } from "../../src/tools/fileTools";
import { lineRangeDamage, rangeFor } from "../../src/tools/matching";

// nemotron adv-focus-r31: 40 turns, 1.03M input tokens, 380k of them on one wrong method.
const MAIN = "src/main/java/x/T.java";
const TOTAL = "Processed 2 repos, total size";

function log() {
	let seq = 0;
	let state = initialState();
	const ev = (e: object) => { state = reduce(state, { ...e, seq: ++seq, at: seq, runId: "r" } as SessionEvent); };
	const call = (id: string, name: string, input: object, output: string, ok = true) => {
		ev({ type: "model.response", text: "", toolCalls: [{ callId: id, name, input }] });
		ev({ type: "tool.requested", callId: id, name, input });
		ev({ type: "tool.finished", callId: id, name, ok, output });
	};
	return { ev, call, get: () => state };
}

describe("nothing near the front of a request changes its words between turns", () => {
	it("edits after a write leave the start of the request as it was", () => {
		const l = log();
		const src = (n: number) => ["package x;", "class T {", ...Array.from({ length: 30 }, (_, i) => `  int a${i} = ${i === 0 ? n : i};`), "}"].join("\n");
		const numbered = (n: number) => `${MAIN} (lines 1-33 of 33):\n${src(n).split("\n").map((x, i) => `${i + 1}| ${x}`).join("\n")}`;
		l.ev({ type: "user.input", text: "go" });
		l.call("w", "write_file", { path: MAIN, content: src(0) }, `Created ${MAIN} (33 lines).`);
		const requests: string[][] = [];
		for (let n = 1; n <= 5; n++) {
			l.call(`e${n}`, "edit_file", { path: MAIN, edits: [{ old_text: `int a0 = ${n - 1};`, new_text: `int a0 = ${n};` }] }, `Edited ${MAIN}: applied 1 of 1 edits.\n\nCurrent content of ${numbered(n)}`);
			requests.push(buildHarnessContextProjection(l.get(), [], "sys", "r", undefined, { maxFiles: 3, maxChars: 40_000, maxFileChars: 25_000 }).messages.map((m) => JSON.stringify({ ...m, seq: 0 })));
		}
		for (let n = 1; n < requests.length; n++) {
			const same = requests[n]!.findIndex((m, i) => m !== requests[n - 1]![i]);
			// Only the last copy of the file, the result of the edit before, gives way to the new one.
			expect(same).toBeGreaterThanOrEqual(requests[n - 1]!.length - 3);
		}
	});
});

describe("messages that sent the model the wrong way", () => {
	const lines = ["class T {", "  void f() {", "    for (;;) {", "      if (a) {", "        continue;", "      }", "", "      rows.add(new Row(url, name, size, 0));", "    }", "    done();", "  }", "}"];
	const sent = "rows.add(new Row(url, name, size, 0));";
	it("a range is not suggested that replace_lines would refuse, and text the file has is called that", async () => {
		expect(rangeFor(lines, sent, 7, 9)).toBeUndefined();
		const before = lines.join("\n");
		const after = [...lines.slice(0, 6), sent, ...lines.slice(9)].join("\n");
		const said = lineRangeDamage("T.java", before, after, lines.slice(6, 9).join("\n"), sent, 7, 9)!;
		expect(said).toBe("Nothing was written: line 8 of T.java already reads exactly like your new_text, so there is nothing to change there.");
		// Another text for that line is still told which range is meant.
		expect(lineRangeDamage("T.java", before, after.replace("size, 0", "size, 1"), lines.slice(6, 9).join("\n"), sent.replace("0", "1"), 7, 9)).toContain("would be missing");
	});
	it("the same from the tool, for the blank line above it", async () => {
		const root = mkdtempSync(join(tmpdir(), "r31-"));
		writeFileSync(join(root, "T.java"), lines.join("\n"));
		const tools = createFileTools({ root }) as unknown as Array<{ name: string; execute: (i: object) => Promise<string> }>;
		const run = (name: string, input: object) => tools.find((t) => t.name === name)!.execute(input);
		await run("read_file", { path: "T.java" });
		await expect(run("replace_lines", { path: "T.java", start_line: 7, end_line: 7, new_text: sent })).rejects.toThrow("line 8 of T.java already reads exactly like your new_text");
	});

	it("rows in the wrong order are named beside a wrong size", () => {
		const want = ["[a](u),a,512.00 KB", "[b](u),b,1.50 MB", "[c](u),c,1.00 KB"];
		const rows = ["[a](u),a,", "[b](u),b,", "[c](u),c,"];
		const said = linesOutcome(want, rows, ["[c](u),c,1.00 KB", "[a](u),a,512.00 KB", "[b](u),b,1.00 MB"].join("\n")).join("; ");
		expect(said).toContain("printed a line it should not");
		expect(said).toContain('lines out of order: printed "[c](u),c,", "[a](u),a,", "[b](u),b,"; expected "[a](u),a,", "[b](u),b,", "[c](u),c,"');
		expect(linesOutcome(want, rows, ["[a](u),a,512.00 KB", "[b](u),b,1.00 MB", "[c](u),c,1.00 KB"].join("\n")).join("; ")).not.toContain("out of order");
		// What was printed instead is not something the output lacks.
		expect(lackedIn(`output lacks "x,1.50 MB", "y"; ${said}`)).toBe('"x,1.50 MB", "y"');
		expect(lackedIn('it failed (non-zero exit); output lacks "x"')).toBe('"x"');
	});

	const next = (printed: string, probe?: boolean) => {
		const l = log();
		const cmd = "java -cp target/classes x.T repos.csv";
		const src = ["package x;", "class T {", "  static String formatSize(long bytes) {", "    long size = bytes;", "    size /= 1024;", '    return size + " MB";', "  }", "}"].join("\n");
		l.ev({ type: "user.input", text: "go" });
		const task = (id: string, r: string, text: string, status = "pending") => ({ id, title: text, acceptance: { kind: "none" }, dependsOn: [], covers: [r], checks: [{ kind: "run", command: cmd, expect: [`${TOTAL} 1.50 MB`] }], status, evidence: [], runId: "r", steps: [{ id: `${id}s`, text, status: "pending", callIds: [] }] });
		l.ev({ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "Print the rows", checks: [], protectedFiles: [] }, { id: "r2", text: "A trailing summary line", checks: [], protectedFiles: [] }] });
		l.ev({ type: "task.created", task: task("t2", "r2", "Print a trailing summary line") });
		l.ev({ type: "task.created", task: task("t3", "r1", "Print the rows") });
		l.call("w", "write_file", { path: MAIN, content: src }, `Created ${MAIN} (8 lines).`);
		l.ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true, output: "" });
		l.ev({ type: "task.updated", id: "t2", to: "in_progress" });
		l.ev({ type: "check.result", taskId: "t2", check: 0, command: cmd, ok: false, detail: `output lacks "${TOTAL} 1.50 MB"\n${printed}` });
		if (probe) l.ev({ type: "value.probe", command: cmd, path: MAIN, method: "formatSize", input: "1572864L", returned: "1 MB", expected: "1.50 MB", right: false, why: "Line 5 `size /= 1024;` divides a whole number (`size` is a `long`), which cuts off the decimals: make `size` a `double` for the division." });
		for (const id of ["r1", "r2"]) l.ev({ type: "requirement.status", id, status: "unmet", reason: "not shown" });
		return nextMoveLine(l.get(), toolInputsByCallId(l.get()), "r")!;
	};
	it("a line that is printed with a wrong value is corrected, not added", () => {
		const said = next(`${TOTAL} 1.00 MB`);
		expect(said).toContain("The code already prints it, but not right");
		expect(said).toContain(`It prints \`${TOTAL} 1.00 MB\` where \`${TOTAL} 1.50 MB\` belongs`);
		expect(said).not.toContain("Add it to the code");
		expect(next("something else")).toContain("Add it to the code that is there");
	});
	it("a method measured wrong is the cause, with the reason and its lines", () => {
		const said = next(`${TOTAL} 1 MB`, true);
		expect(said).toContain("The cause: The harness called `formatSize(1572864L)` and it returned `1 MB` where `1.50 MB` belongs");
		expect(said).toContain("divides a whole number");
		expect(said).toContain("5|     size /= 1024;");
	});
});
