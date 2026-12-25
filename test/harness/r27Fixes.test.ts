/** Fixes from the nemotron adv-v10-plan-r27 audit: a program that fails after a passing build is not a failed build,
 *  a no-op edit is answered with a build fix only while the build fails, and a number printed off by some count is
 *  named with the print call and the lines that set it. */
import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce } from "../../src/harness/core/projections";
import { noOpEditFix, numberCause, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { PROGRAM_FAILED_MARK, programFailedAfterBuild, verificationExitCanBeMasked, verificationOutcomeHidden } from "../../src/harness/tools/verification";
import { provesFail } from "../../src/harness/tools/requirements";

const RUN = 'mvn -q compile dependency:build-classpath -Dmdep.outputFile=target/cp.txt && java -cp "target/classes:$(cat target/cp.txt)" com.threadestimator.ThreadEstimator';

describe("a program that fails after a passing build", () => {
	it("is the program's failure when the build printed no failure (r27 T6)", () => {
		expect(programFailedAfterBuild(`${RUN} input.txt 2>&1; echo "EXIT CODE: $?"`, "Error: unsupported file extension: .txt\nEXIT CODE: 1")).toBe("java");
		expect(programFailedAfterBuild(`cd app && npm run build && node dist/cli.js x`, "Error: bad input")).toBe("node");
	});
	it("is the build's failure when the build tool printed one, or when the program did not need the build to pass", () => {
		expect(programFailedAfterBuild(`${RUN} input.txt`, "[ERROR] /w/T.java:[12,5] cannot find symbol")).toBeUndefined();
		expect(programFailedAfterBuild(`mvn -q compile; java -cp target/classes T x`, "Error: x")).toBeUndefined();
		expect(programFailedAfterBuild("mvn -q compile", "boom")).toBeUndefined();
		expect(programFailedAfterBuild(`mvn -q test && echo done`, "x")).toBeUndefined();
	});
	it("the marked result is neither a failed build nor a pass", () => {
		const out = `exit 1\nError: unsupported file extension: .txt\n(${PROGRAM_FAILED_MARK} (java, exit 1). …)`;
		expect(verificationOutcomeHidden(out)).toBe(true);
		expect(verificationExitCanBeMasked(`${RUN} input.txt`, out)).toBe(true);
		expect(provesFail({ seq: 1, ok: false, command: "mvn -q compile", output: out } as never)).toBe(false);
	});
});

let seq = 0;
const ev = (e: object): SessionEvent => ({ ...(e as object), seq: ++seq, at: seq, runId: "r" }) as SessionEvent;
const MAIN = "src/main/java/com/threadestimator/ThreadEstimator.java";

describe("a no-op edit gets a build fix only while the build fails (r27 T13)", () => {
	const base = () => {
		seq = 0;
		return [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "model.response", text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: MAIN, content: "x" } }] }),
			ev({ type: "tool.requested", callId: "w1", name: "write_file", input: { path: MAIN, content: "x" } }),
			ev({ type: "tool.finished", callId: "w1", name: "write_file", ok: true, output: `Wrote ${MAIN}` }),
			ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: false, output: `[ERROR] /w/${MAIN}:[195,9] cannot find symbol` }),
			ev({ type: "compile.hints", forSeq: 5, hints: [{ path: MAIN, line: 195, error: "cannot find symbol", fix: "Declare `x` first.", source: "x = 1;" }] }),
		];
	};
	it("while it fails: the fix", () => {
		const st = base().reduce(reduce, initialState());
		expect(noOpEditFix(st, toolInputsByCallId(st), MAIN, 195, 195)).toContain("Line 195 as it is fails the build");
	});
	it("after a passing build: nothing about that line", () => {
		const events = base();
		events.push(ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true, output: "" }));
		const st = events.reduce(reduce, initialState());
		expect(noOpEditFix(st, toolInputsByCallId(st), MAIN, 195, 195)).toBeUndefined();
	});
});

describe("a number printed off by some count (r27 T12-T14)", () => {
	const source = [
		"package com.threadestimator;",
		"class ThreadEstimator {",
		"    static void read() {",
		"        int lineNum = 2; // data starts after header",
		"        while (scanner.hasNextLine()) {",
		"            String line = scanner.nextLine();",
		"            lineNum++;",
		"            rows.add(new Row(line, lineNum));",
		"        }",
		"    }",
		"    static void report(Row row, String filePath) {",
		"        System.err.println(\"File \" + filePath + \", line \" + row.lineNumber + \": bad file size value: '\" + row.rawFilesize + \"'\");",
		"    }",
		"}",
	].join("\n");
	it("names the difference, the print call and the lines that set the counter", () => {
		seq = 0;
		const numbered = source.split("\n").map((l, i) => `${i + 1}| ${l}`).join("\n");
		const lines = source.split("\n").length;
		const st = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "model.response", text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: MAIN, content: source } }] }),
			ev({ type: "tool.requested", callId: "w1", name: "write_file", input: { path: MAIN, content: source } }),
			ev({ type: "tool.finished", callId: "w1", name: "write_file", ok: true, output: `Wrote ${MAIN}\n\nCurrent content of ${MAIN} (lines 1-${lines} of ${lines}):\n${numbered}` }),
		].reduce(reduce, initialState());
		const out = numberCause(st, { detail: 'output lacks "line 3"' }, ["File repos_dupes.csv, line 4: bad file size value: 'not-a-size'"], toolInputsByCallId(st));
		expect(out).toContain("It printed `line 4` where the check expects `line 3` (1 more): the number is off, the text around it is right.");
		expect(out).toContain("It is printed at ThreadEstimator.java line 12:");
		expect(out).toContain("`lineNumber` comes from these lines:\nThreadEstimator.java    4| int lineNum = 2; // data starts after header\nThreadEstimator.java    7| lineNum++;");
	});
	it("reads a message check's line number the same way (r31)", () => {
		seq = 0;
		const numbered = source.split("\n").map((l, i) => `${i + 1}| ${l}`).join("\n");
		const lines = source.split("\n").length;
		const st = [
			ev({ type: "user.input", text: "go" }),
			ev({ type: "model.response", text: "", toolCalls: [{ callId: "w1", name: "write_file", input: { path: MAIN, content: source } }] }),
			ev({ type: "tool.requested", callId: "w1", name: "write_file", input: { path: MAIN, content: source } }),
			ev({ type: "tool.finished", callId: "w1", name: "write_file", ok: true, output: `Wrote ${MAIN}\n\nCurrent content of ${MAIN} (lines 1-${lines} of ${lines}):\n${numbered}` }),
		].reduce(reduce, initialState());
		const detail = 'output lacks one line naming "not-a-size" and "repos_dupes.csv" and line number 3';
		const out = numberCause(st, { detail }, ["File repos_dupes.csv, line 4: bad file size value: 'not-a-size'"], toolInputsByCallId(st));
		expect(out).toContain("It printed `File repos_dupes.csv, line 4: bad file size value: 'not-a-size'` where the check expects `File repos_dupes.csv, line 3: bad file size value: 'not-a-size'`");
		expect(out).toContain("(1 more): the number is off");
		expect(numberCause(st, { detail }, ["repos_dupes.csv line 3: not-a-size"], toolInputsByCallId(st))).toBe("");
	});
	it("says nothing when the expected text is not a number off", () => {
		expect(numberCause(initialState(), { detail: 'output lacks "Gamma"' }, ["alpha"])).toBe("");
	});
});
