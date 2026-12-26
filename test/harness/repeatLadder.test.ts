/** tools/repeatLadder.ts and repeatedFailureMove: a failure that is back gets another approach (replay-score, 2026-12-26). */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { blockAround, lineFor, roundsOf, rungFor, wordsOf } from "../../src/harness/tools/repeatLadder";
import { nextMoveLine, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { splitOrders } from "../../src/context/ingest/oneVoice";
import { initialState, reduce } from "../../src/harness/core/projections";
import type { SessionEvent } from "../../src/harness/core/contracts";

const MAIN = "src/main/java/com/threadestimator/ThreadEstimator.java";
const SRC = readFileSync(path.join(__dirname, "fixtures/javaCheck/ThreadEstimator.java.txt"), "utf8");
const lineOf = (needle: string) => SRC.split("\n").findIndex((l) => l.includes(needle)) + 1;

describe("the approach per round", () => {
	it("neighbouring rounds differ from the third on, with or without another failing check", () => {
		expect([1, 2, 3, 4, 5, 6, 7].map((n) => rungFor(n, true))).toEqual(["core", "core", "block", "aside", "core", "block", "aside"]);
		expect([1, 2, 3, 4, 5, 6].map((n) => rungFor(n, false))).toEqual(["core", "core", "block", "core", "block", "core"]);
	});
	it("a round needs an edit: the same result twice without one is one round, and another failure starts again", () => {
		const f = (seq: number, failure: string | undefined) => ({ seq, failure });
		expect(roundsOf([f(1, "a"), f(3, "a"), f(5, "a")], [2, 4])).toBe(3);
		expect(roundsOf([f(1, "a"), f(3, "a"), f(5, "a")], [2])).toBe(2);
		expect(roundsOf([f(1, "a"), f(3, "b"), f(5, "a")], [2, 4])).toBe(1);
		expect(roundsOf([f(1, "a"), f(3, undefined)], [2])).toBe(0);
	});
});

describe("the block to replace", () => {
	const code = ["class A {", "  void run(int a) {", "    if (a > 1) {", "      one();", "    } else {", "      two();", "    }", "  }", "}"].join("\n");
	it("is the largest one that fits and closes only what it opens", () => {
		expect(blockAround(code, 6)).toEqual({ from: 1, to: 9 });
		expect(blockAround(code, 6, 8)).toEqual({ from: 2, to: 8 });
		// `} else {` is not replaced without its `if`.
		expect(blockAround(code, 6, 5)).toEqual({ from: 3, to: 7 });
		expect(blockAround(code, 6, 2)).toBeUndefined();
	});
	it("in a long main, whole statements around the line", () => {
		const long = ["void main() {", ...Array.from({ length: 80 }, (_, i) => `  a${i}();`), "", "  if (n > 0) {", "    print();", "  }", "  done();", "", "  z();", "}"].join("\n");
		const b = blockAround(long, 84)!;
		const block = long.split("\n").slice(b.from - 1, b.to);
		expect(block.join("\n")).toContain("  if (n > 0) {\n    print();\n  }");
		expect(block.length).toBeLessThanOrEqual(31);
		expect(block.join("").split("{").length).toBe(block.join("").split("}").length);
	});
	it("braces in strings and comments do not count", () => {
		expect(blockAround('void f() {\n  p("}");\n  // }\n  q();\n}', 4)).toEqual({ from: 1, to: 5 });
	});
	it("the line is where the option is handled or the text printed", () => {
		expect(wordsOf("java A a.csv --format=csv", 'printed a row it should not: "Processed 7 repos, total size 2.01 GB"')).toEqual(["processed", "repos", "total", "format", "csv"]);
		expect(SRC.split("\n")[lineFor(SRC, ["processed", "repos"])! - 1]).toContain('printf("Processed');
		// The option is used at line 4 and read at line 1.
		expect(lineFor('if (arg.contains("=size")) sort = "size";\ncase "sort":\nint n = 0;\nif ("size".equals(sort)) {', ["sort", "size"])).toBe(4);
		// An error message that happens to say "CSV" is not where csv is printed.
		expect(lineFor('System.err.println("Error reading CSV file");\nif ("csv".equals(f)) {', ["format", "csv"])).toBe(2);
		expect(lineFor(SRC, ["nothingofthekind"])).toBeUndefined();
	});
});

const run = (o: { rounds: number; second?: boolean; build?: boolean }) => {
	let seq = 0;
	let state = initialState();
	const ev = (e: object) => { state = reduce(state, { ...e, seq: ++seq, at: seq, runId: "r" } as SessionEvent); };
	const cmd = (args: string) => `java -cp "target/classes:$(cat target/cp.txt)" com.threadestimator.ThreadEstimator repos.csv ${args}`.trim();
	const checks = [{ kind: "run", command: cmd("--format=csv"), expect: ["githuburl,reponame,filesize"] }, { kind: "run", command: cmd("--sort=name"), expect: ["alpha"] }];
	ev({ type: "user.input", text: "go" });
	ev({ type: "task.created", task: { id: "t1", title: "x", acceptance: { kind: "none" }, dependsOn: [], covers: ["r5"], checks, status: "pending", evidence: [], runId: "r", steps: [{ id: "s1", text: "Write ThreadEstimator.java", status: "pending", callIds: [], signal: { tool: "write_file", path: MAIN } }] } });
	ev({ type: "requirements.set", keyed: true, requirements: [{ id: "r5", text: "--format=csv prints a header line and plain-byte sizes", checks: [], protectedFiles: [] }] });
	const said: string[] = [];
	for (let i = 0; i < o.rounds; i++) {
		ev({ type: "model.response", text: "", toolCalls: [{ callId: `w${i}`, name: "write_file", input: { path: MAIN, content: SRC } }] });
		ev({ type: "tool.requested", callId: `w${i}`, name: "write_file", input: { path: MAIN, content: SRC } });
		ev({ type: "tool.finished", callId: `w${i}`, name: "write_file", ok: true, output: `Overwrote ${MAIN} (${SRC.split("\n").length} lines).` });
		if (o.build) {
			const at = lineOf("duplicateCount++");
			ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: false, output: `[ERROR] /w/${MAIN}:[${at},9] cannot find symbol\n  symbol:   variable seen\n  location: class com.threadestimator.ThreadEstimator\n[ERROR] /w/${MAIN}:[${at + 1},9] cannot find symbol\n  symbol:   variable other\n  location: class com.threadestimator.ThreadEstimator` });
		} else {
			ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true, output: "" });
			ev({ type: "check.result", taskId: "t1", check: 0, command: checks[0]!.command, ok: false, detail: 'printed a row it should not: "Processed 7 repos, total size 2.01 GB"\ngithuburl,reponame,filesize\nProcessed 7 repos, total size 2.01 GB' });
			ev({ type: "check.result", taskId: "t1", check: 1, command: checks[1]!.command, ok: !o.second, detail: o.second ? 'output lacks "alpha"\nGamma' : "" });
			ev({ type: "requirement.status", id: "r5", status: "unmet", reason: "printed a row it should not" });
		}
		said.push(nextMoveLine(state, toolInputsByCallId(state), "r")!);
	}
	return said;
};
const shape = (s: string) => s.replace(/\d+/g, "#");
const differs = (said: string[]) => said.slice(2).map((s, i) => shape(s) !== shape(said[i + 1]!));

describe("Next for a failure that is back", () => {
	it("a program check: from the third round Next never repeats itself", () => {
		for (const second of [false, true]) expect(differs(run({ rounds: 7, second })), `second ${second}`).toEqual([true, true, true, true, true]);
	});
	it("the third round shows the code behind the result, with its lines", () => {
		const third = run({ rounds: 3 })[2]!;
		const at = lineOf('printf("Processed');
		expect(third).toMatch(/^Next: 3 rounds of small edits have not changed this result, so replace the code behind it as one block\./);
		expect(third).toContain(`The likely place is ThreadEstimator.java line ${at};`);
		expect(third).toContain(`${at}| ${SRC.split("\n")[at - 1]}`);
	});
	it("with another check failing too, the fourth round works on that one", () => {
		expect(run({ rounds: 4, second: true })[3]).toMatch(/^Next: leave `.*--sort=name` for now; 4 rounds.*Work on `.*--format=csv` instead: printed a row it should not/);
	});
	it("a build error: whole file, then the block, in turn", () => {
		const said = run({ rounds: 6, build: true });
		expect(differs(said)).toEqual([true, true, true, true]);
		expect(said.some((s) => /^Next: the same build error is back after \d rounds of edits: ThreadEstimator\.java line \d+, cannot find symbol \(variable seen\)\./.test(s))).toBe(true);
	});
});

it("the plan note keeps the way to get the rows, not the order to add a step", () => {
	const s = "r1 uses ExcelReader, which must stay unchanged and returns no data (it prints its rows): add a step that says how the code gets them: capture System.out around ExcelReader's call and parse each printed line (the project facts show the code).";
	expect(splitOrders(s).facts).toBe("r1 uses ExcelReader, which must stay unchanged and returns no data (it prints its rows). The code gets them this way: capture System.out around ExcelReader's call and parse each printed line (the project facts show the code).");
});
