/** tools/repeatLadder.ts and repeatedFailureMove: a failure that is back gets another approach (replay-score, 2026-12-26). */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { blockAround, fallbackLine, lineFor, roundsOf, rungFor, wordsOf } from "../../src/harness/tools/repeatLadder";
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

const run = (o: { rounds: number; refocusAt?: number; orderArgs?: string; second?: boolean; build?: boolean; source?: string; ownBuild?: boolean }) => {
	let seq = 0;
	let state = initialState();
	const ev = (e: object) => { state = reduce(state, { ...e, seq: ++seq, at: seq, runId: "r" } as SessionEvent); };
	const cmd = (args: string) => `java -cp "target/classes:$(cat target/cp.txt)" com.threadestimator.ThreadEstimator repos.csv ${args}`.trim();
	const checks = [{ kind: "run", command: cmd(o.orderArgs ?? "--format=csv"), expect: ["githuburl,reponame,filesize"] }, { kind: "run", command: cmd("--sort=name"), expect: ["alpha"] }];
	ev({ type: "user.input", text: "go" });
	ev({ type: "task.created", task: { id: "t1", title: "x", acceptance: { kind: "none" }, dependsOn: [], covers: ["r5"], checks, status: "pending", evidence: [], runId: "r", steps: [{ id: "s1", text: "Write ThreadEstimator.java", status: "pending", callIds: [], signal: { tool: "write_file", path: MAIN } }] } });
	ev({ type: "requirements.set", keyed: true, requirements: [{ id: "r5", text: o.orderArgs !== undefined ? "--sort=name orders by name. Default keeps input order." : "--format=csv prints a header line and plain-byte sizes", checks: [], protectedFiles: [] }] });
	if (o.refocusAt) ev({ type: "task.created", task: { id: "t2", title: "other", acceptance: { kind: "none" }, dependsOn: [], covers: ["r6"], status: "pending", evidence: [], runId: "r", steps: [] } });
	const said: string[] = [];
	for (let i = 0; i < o.rounds; i++) {
		if (i === o.refocusAt) {
			ev({ type: "task.updated", id: "t1", to: "in_progress" });
			ev({ type: "task.updated", id: "t1", to: "pending", reason: "set aside: another task" });
			ev({ type: "task.updated", id: "t2", to: "in_progress" });
			ev({ type: "task.updated", id: "t2", to: "done", reason: "proven: check passed" });
			state = JSON.parse(JSON.stringify(state));
		}
		ev({ type: "model.response", text: "", toolCalls: [{ callId: `w${i}`, name: "write_file", input: { path: MAIN, content: o.source ?? SRC } }] });
		ev({ type: "tool.requested", callId: `w${i}`, name: "write_file", input: { path: MAIN, content: o.source ?? SRC } });
		ev({ type: "tool.finished", callId: `w${i}`, name: "write_file", ok: true, output: `Overwrote ${MAIN} (${(o.source ?? SRC).split("\n").length} lines).` });
		if (o.build) {
			const at = lineOf("duplicateCount++");
			ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: false, output: `[ERROR] /w/${MAIN}:[${at},9] cannot find symbol\n  symbol:   variable seen\n  location: class com.threadestimator.ThreadEstimator\n[ERROR] /w/${MAIN}:[${at + 1},9] cannot find symbol\n  symbol:   variable other\n  location: class com.threadestimator.ThreadEstimator` });
		} else {
			ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true, output: "" });
			ev({ type: "check.result", taskId: "t1", check: 0, command: checks[0]!.command, ok: false, detail: o.orderArgs !== undefined ? "lines out of order: printed beta, alpha; expected alpha, beta\nbeta\nalpha" : 'printed a row it should not: "Processed 7 repos, total size 2.01 GB"\ngithuburl,reponame,filesize\nProcessed 7 repos, total size 2.01 GB' });
			ev({ type: "check.result", taskId: "t1", check: 1, command: checks[1]!.command, ok: !o.second, detail: o.second ? 'output lacks "alpha"\nGamma' : "" });
			ev({ type: "requirement.status", id: "r5", status: "unmet", reason: "printed a row it should not" });
		}
		said.push(nextMoveLine(state, toolInputsByCallId(state), "r")!);
		if (o.ownBuild) {
			ev({ type: "model.response", text: "", toolCalls: [{ callId: `b${i}`, name: "run_command", input: { command: "mvn -q compile" } }] });
			ev({ type: "tool.requested", callId: `b${i}`, name: "run_command", input: { command: "mvn -q compile" } });
			ev({ type: "tool.finished", callId: `b${i}`, name: "run_command", ok: false, output: `[ERROR] /w/${MAIN}:[${lineOf("duplicateCount++")},9] cannot find symbol\n  symbol:   variable seen\n  location: class com.threadestimator.ThreadEstimator` });
		}
	}
	return said;
};
const shape = (s: string) => s.replace(/\d+/g, "#");
const differs = (said: string[]) => said.slice(2).map((s, i) => shape(s) !== shape(said[i + 1]!));

describe("Next for a failure that is back", () => {
	it("shows the input-order rule and a current sort site only on a default order failure", () => {
		const source = "class Main {\n  // other.sort();\n  void f() { rows.sort(byName); }\n}";
		const move = (orderArgs: string, text = source) => run({ rounds: 1, orderArgs, source: text })[0]!;
		expect(move("")).toContain("Default keeps input order. ThreadEstimator.java line 3:");
		expect(move("--sort=name")).not.toContain("Default keeps input order");
		expect(move("", source.replace("// other.sort();", "void g() { other.sort(); }"))).not.toContain("ThreadEstimator.java line 3:");
	});
	it("starts a new streak when a parked task returns, including across resume (r20 T44)", () => {
		const said = run({ rounds: 6, refocusAt: 3 });
		expect(said[3]).not.toContain("rounds of");
		expect(said[4]).not.toContain("rounds of");
		expect(said[5]).toContain("3 rounds of small edits");
	});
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
		expect(said.some((s) => /^Next: ThreadEstimator\.java line \d+ still fails the build after \d tries: cannot find symbol \(variable seen\)\..*(?:rewrite the whole block it is in|a simpler way)/.test(s))).toBe(true);
	});
});

it("the plan note keeps the way to get the rows, not the order to add a step", () => {
	const s = "r1 uses ExcelReader, which must stay unchanged and returns no data (it prints its rows): add a step that says how the code gets them: capture System.out around ExcelReader's call and parse each printed line (the project facts show the code).";
	expect(splitOrders(s).facts).toBe("r1 uses ExcelReader, which must stay unchanged and returns no data (it prints its rows). The code gets them this way: capture System.out around ExcelReader's call and parse each printed line (the project facts show the code).");
});

/** One failing check, back after every round. `script`: the change came from a script, so no edit is counted. */
const again = (o: { args: string; expect: string; detail: string; rounds: number; script?: boolean; source?: string }) => {
	let seq = 0;
	let state = initialState();
	const ev = (e: object) => { state = reduce(state, { ...e, seq: ++seq, at: seq, runId: "r" } as SessionEvent); };
	const command = `java -cp "target/classes:$(cat target/cp.txt)" com.threadestimator.ThreadEstimator ${o.args}`;
	const content = o.source ?? SRC;
	ev({ type: "user.input", text: "go" });
	ev({ type: "task.created", task: { id: "t1", title: "x", acceptance: { kind: "none" }, dependsOn: [], covers: ["r1"], checks: [{ kind: "run", command, expect: [o.expect] }], status: "pending", evidence: [], runId: "r", steps: [{ id: "s1", text: "Write ThreadEstimator.java", status: "pending", callIds: [], signal: { tool: "write_file", path: MAIN } }] } });
	ev({ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "main accepts one or more input paths", checks: [], protectedFiles: [] }] });
	const said: string[] = [];
	for (let i = 0; i < o.rounds; i++) {
		if (!i || !o.script) {
			ev({ type: "model.response", text: "", toolCalls: [{ callId: `w${i}`, name: "write_file", input: { path: MAIN, content } }] });
			ev({ type: "tool.requested", callId: `w${i}`, name: "write_file", input: { path: MAIN, content } });
			ev({ type: "tool.finished", callId: `w${i}`, name: "write_file", ok: true, output: `Overwrote ${MAIN} (${content.split("\n").length} lines).` });
		}
		ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true, output: "" });
		ev({ type: "check.result", taskId: "t1", check: 0, command, ok: false, detail: o.detail });
		ev({ type: "requirement.status", id: "r1", status: "unmet", reason: o.detail.split("\n")[0] });
		said.push(nextMoveLine(state, toolInputsByCallId(state), "r")!);
	}
	return said;
};

describe("the ladder has something new to say in the cases that went quiet", () => {
	const URLS = { args: "src/main/resources/tech_debt.xlsx", expect: "[alpha](https://github.com/acme/alpha),alpha,512.00 KB", detail: 'output lacks "[alpha](https://github.com/acme/alpha),alpha,512.00 KB"\n[alpha](https://github.com/acme/alpha)),alpha,512.00 KB' };
	const TXT = { args: "input.txt", expect: ".txt", detail: 'output lacks ".txt"\nUnsupported input' };
	const OPT = { args: "--badopt", expect: "Unknown option", detail: 'output lacks "Unknown option"\nUnknown extension or flag: --badopt' };
	it.each([["a URL", URLS], [".txt", TXT], ["an option taken for a file (adv-rules-full-r36-c)", OPT]])("%s", (_, c) => {
		const said = again({ ...c, rounds: 7 });
		expect(differs(said), said.map((s) => s.slice(0, 160)).join("\n")).toEqual([true, true, true, true, true]);
	});
	it("rounds whose change came from a script count too (adv-pkg-r39)", () => {
		expect(differs(again({ ...URLS, rounds: 7, script: true }))).toEqual([true, true, true, true, true]);
	});
	it("a program with no print and no argument loop: trace it, then what Next says anyway", () => {
		const said = again({ ...TXT, rounds: 5, source: "class ThreadEstimator {\n    int x;\n}\n" });
		expect(differs(said)).toEqual([true, true, true]);
		expect(said[2]).toContain("find where it is made before changing more");
	});
	it("the place to look: the argument loop for an option, else the print that made what was shown, else nowhere", () => {
		const src = 'class T {\n  void m(String[] args) {\n    for (String a : args) { }\n    System.out.printf("[%s](%s),%s%n", n, u, n);\n    System.err.println("Unsupported input: " + p);\n    // "Unsupported input"\n    System.out.println("Processed " + n);\n  }\n}';
		expect(fallbackLine(src, true, "")).toBe(3);
		expect(fallbackLine(src, false, "Unsupported input")).toBe(5);
		expect(fallbackLine(src, false, "[alpha](https://github.com/acme/alpha)),alpha,512.00 KB")).toBe(4);
		expect(fallbackLine(src, false, "Exception 42")).toBeUndefined();
	});
	it("never points at a print that has nothing to do with the failure", () => {
		const said = again({ ...TXT, detail: 'output lacks ".txt"\nzzz', rounds: 7 });
		expect(differs(said)).toEqual([true, true, true, true, true]);
		for (const s of said) expect(s).not.toContain("The likely place");
	});
	it("a build error in a file whose braces do not pair up names the one line (adv-pkg-r41)", () => {
		const said = run({ rounds: 6, build: true, source: `${SRC}\n}}}` });
		expect(differs(said)).toEqual([true, true, true, true]);
	});
});

it.each([MAIN, "src/test/java/x/MainTest.java"])("a broken build in %s outranks a plan still owed", (file) => {
	let seq = 0;
	let state = initialState();
	const ev = (e: object) => { state = reduce(state, { ...e, seq: ++seq, at: seq, runId: "r" } as SessionEvent); };
	const next = () => nextMoveLine(state, toolInputsByCallId(state), "r")!;
	ev({ type: "user.input", text: "go" });
	ev({ type: "steer.note", rule: "plan.first", text: "Send your plan." });
	expect(next()).toMatch(/^Next: send your plan/);
	const said: string[] = [];
	for (let i = 0; i < 5; i++) {
		ev({ type: "model.response", text: "", toolCalls: [{ callId: `w${i}`, name: "write_file", input: { path: file, content: SRC } }] });
		ev({ type: "tool.requested", callId: `w${i}`, name: "write_file", input: { path: file, content: SRC } });
		ev({ type: "tool.finished", callId: `w${i}`, name: "write_file", ok: true, output: `Overwrote ${file} (9 lines).` });
		ev({ type: "harness.check", check: "build", files: [file], command: "mvn -q test-compile", ok: false, output: `[ERROR] /w/${file}:[${lineOf("duplicateCount++")},9] cannot find symbol\n  symbol:   variable seen\n  location: class com.threadestimator.ThreadEstimator` });
		said.push(next());
	}
	for (const s of said) expect(s).not.toContain("send your plan");
	if (file !== MAIN) expect(said[0]).toContain("test compilation");
	expect(differs(said)).toEqual([true, true, true]);
	ev({ type: "harness.check", check: "build", files: [file], command: "mvn -q test-compile", ok: true, output: "" });
	expect(next()).toMatch(/^Next: send your plan/);
});

describe("the round count holds over a long run", () => {
	it("many checks per build do not cap it (adv-pkg-r39: eight checks, stuck at 7 rounds)", () => {
		let seq = 0;
		let state = initialState();
		const ev = (e: object) => { state = reduce(state, { ...e, seq: ++seq, at: seq, runId: "r" } as SessionEvent); };
		const cmd = (n: number) => `java -cp target/classes com.threadestimator.ThreadEstimator repos.csv --top=${n}`;
		const checks = [...Array(12)].map((_, n) => ({ kind: "run", command: cmd(n), expect: ["Processed"] }));
		ev({ type: "user.input", text: "go" });
		ev({ type: "task.created", task: { id: "t1", title: "x", acceptance: { kind: "none" }, dependsOn: [], covers: ["r1"], checks, status: "pending", evidence: [], runId: "r", steps: [{ id: "s1", text: "Write ThreadEstimator.java", status: "pending", callIds: [], signal: { tool: "write_file", path: MAIN } }] } });
		ev({ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "--top=N keeps only the first N rows", checks: [], protectedFiles: [] }] });
		const said: string[] = [];
		for (let i = 0; i < 15; i++) {
			ev({ type: "model.response", text: "", toolCalls: [{ callId: `w${i}`, name: "write_file", input: { path: MAIN, content: SRC } }] });
			ev({ type: "tool.requested", callId: `w${i}`, name: "write_file", input: { path: MAIN, content: SRC } });
			ev({ type: "tool.finished", callId: `w${i}`, name: "write_file", ok: true, output: `Overwrote ${MAIN} (${SRC.split("\n").length} lines).` });
			ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true, output: "" });
			checks.forEach((c, n) => ev({ type: "check.result", taskId: "t1", check: n, command: c.command, ok: n > 1, detail: n > 1 ? "" : 'output lacks "Processed"\nnothing' }));
			ev({ type: "requirement.status", id: "r1", status: "unmet", reason: 'output lacks "Processed"' });
			said.push(nextMoveLine(state, toolInputsByCallId(state), "r")!);
		}
		expect(differs(said), said.map((x) => x.slice(0, 110)).join("\n")).not.toContain(false);
	});
	it("the model's own build in between does not start it again (adv-pkg-r41, adv-solar-v18-r3)", () => {
		const said = run({ rounds: 8, build: true, ownBuild: true });
		expect(differs(said), said.map((x) => x.slice(0, 130)).join("\n")).not.toContain(false);
	});
});

it("the whole file is asked for every third failed build, not every time (adv-pkg-r41: ten requests in a row)", () => {
	const whole = run({ rounds: 9, build: true }).map((s) => /Send the whole file once/.test(s));
	expect(whole).toEqual([false, false, true, false, false, true, false, false, true]);
});

describe("the block shown is where the value goes wrong, not the line that prints it (nemotron adv-focus-r27 T35)", () => {
	const code = (parse: string) => ["package x;", "class T {",
		"  static void show(List<Row> rows) {", "    for (Row row : rows) {", '      System.out.printf("[%s](%s),%s,%s\\n", row.name, row.url, row.name, row.size);', "    }", "  }",
		...Array.from({ length: 50 }, (_, i) => `  static int pad${i}() { return ${i}; }`),
		"  static void parseCSV(String line, List<Row> rows) {", '    String[] parts = line.split(",");', `    rows.add(new Row(parts[1], parts[0], ${parse}));`, "  }",
		...Array.from({ length: 50 }, (_, i) => `  static int gap${i}() { return ${i}; }`),
		"  static String toSize(String raw) {", '    return "0 B";', "  }",
		"  record Row(String name, String url, String size) { }", "}"].join("\n");
	const file = "src/main/java/x/T.java";
	const cmd = "java -cp target/classes x.T repos.csv";
	const other = "java -cp target/classes x.T book.xlsx";
	const row = (size: string) => `[delta](https://x/delta),delta,${size}`;
	const at = (source: string, o: { probe?: boolean; otherRight?: boolean } = {}) => {
		let seq = 0;
		let state = initialState();
		const ev = (e: object) => { state = reduce(state, { ...e, seq: ++seq, at: seq, runId: "r" } as SessionEvent); };
		ev({ type: "user.input", text: "go" });
		ev({ type: "task.created", task: { id: "t1", title: "x", acceptance: { kind: "none" }, dependsOn: [], covers: ["r1"], checks: [cmd, other].map((command) => ({ kind: "run", command, expect: [row("1.00 KB")] })), status: "pending", evidence: [], runId: "r", steps: [{ id: "s1", text: "Write T.java", status: "pending", callIds: [], signal: { tool: "write_file", path: file } }] } });
		ev({ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "Accept input paths and print the rows", checks: [], protectedFiles: [] }] });
		for (let i = 0; i < 3; i++) {
			ev({ type: "model.response", text: "", toolCalls: [{ callId: `w${i}`, name: "write_file", input: { path: file, content: source } }] });
			ev({ type: "tool.requested", callId: `w${i}`, name: "write_file", input: { path: file, content: source } });
			ev({ type: "tool.finished", callId: `w${i}`, name: "write_file", ok: true, output: `Overwrote ${file} (${source.split("\n").length} lines).` });
			ev({ type: "harness.check", check: "build", files: [file], command: "mvn -q test-compile", ok: true, output: "" });
			if (o.otherRight) ev({ type: "check.result", taskId: "t1", check: 1, command: other, ok: true, detail: row("1.00 KB") });
			ev({ type: "check.result", taskId: "t1", check: 0, command: cmd, ok: false, detail: `output lacks "${row("1.00 KB")}"\n${row("0 B")}` });
			if (o.probe !== undefined) ev({ type: "value.probe", command: cmd, path: file, method: "toSize", input: '"1024"', returned: o.probe ? "1.00 KB" : "0 B", expected: "1.00 KB", right: o.probe });
			ev({ type: "requirement.status", id: "r1", status: "unmet", reason: "output lacks a row" });
		}
		return nextMoveLine(state, toolInputsByCallId(state), "r")!;
	};
	const src = code("toSize(parts[2])");
	const line = (needle: string, s = src) => s.split("\n").findIndex((l) => l.includes(needle)) + 1;
	it("the method the harness showed to be wrong; the line that feeds it when the method is right", () => {
		expect(at(src)).toContain(`The likely place is T.java line ${line("String toSize(")}`);
		// Measured wrong: that is the cause, with its lines, and no place is guessed.
		const cause = at(src, { probe: false });
		expect(cause).toContain(`\`toSize\` (T.java line ${line("String toSize(")}) gives the wrong value. Fix that method.`);
		expect(cause).toContain(`${line("String toSize(")}|   static String toSize(String raw) {`);
		expect(cause).not.toContain("The likely place is");
		expect(at(src, { probe: true })).toContain(`The likely place is T.java line ${line("new Row(")}`);
	});
	it("no line both inputs share when the trace stopped and the other input prints the row right", () => {
		const stuck = code("toSize(parts[2])").replace("static void parseCSV", "static void readA").replace("  static int gap0", "  static void readB(String s, List<Row> rows) {\n    rows.add(new Row(s, s, s));\n  }\n  static int gap0");
		const said = at(stuck, { otherRight: true });
		expect(said).not.toContain("The likely place is");
		expect(said).toContain("are right for another input, so leave them as they are");
	});
});

it("a loop that keeps only the last match is named when rows are missing or doubled, not for one missing word (nemotron adv-focus-r27 T37)", () => {
	const cmd = "java -cp target/classes com.threadestimator.ThreadEstimator book.xlsx";
	const finding = { path: MAIN, kind: "one-match", name: "printed", line: 3, type: 'Pattern.compile("^(.*)$", Pattern.MULTILINE)', lines: [5] };
	const next = (detail: string) => {
		let seq = 0;
		let state = initialState();
		const ev = (e: object) => { state = reduce(state, { ...e, seq: ++seq, at: seq, runId: "r" } as SessionEvent); };
		ev({ type: "user.input", text: "go" });
		ev({ type: "task.created", task: { id: "t1", title: "x", acceptance: { kind: "none" }, dependsOn: [], covers: ["r1"], checks: [{ kind: "run", command: cmd, expect: ["a", "b"] }], status: "pending", evidence: [], runId: "r", steps: [{ id: "s1", text: "Write it", status: "pending", callIds: [], signal: { tool: "write_file", path: MAIN } }] } });
		ev({ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "Accept input paths and print the rows", checks: [], protectedFiles: [] }] });
		ev({ type: "model.response", text: "", toolCalls: [{ callId: "w", name: "write_file", input: { path: MAIN, content: SRC } }] });
		ev({ type: "tool.requested", callId: "w", name: "write_file", input: { path: MAIN, content: SRC } });
		ev({ type: "tool.finished", callId: "w", name: "write_file", ok: true, output: `Overwrote ${MAIN}` });
		ev({ type: "harness.check", check: "build", files: [MAIN], command: "mvn -q test-compile", ok: true, output: "" });
		ev({ type: "java.findings", files: [MAIN], findings: [finding] });
		ev({ type: "check.result", taskId: "t1", check: 0, command: cmd, ok: false, detail });
		ev({ type: "requirement.status", id: "r1", status: "unmet", reason: "x" });
		return nextMoveLine(state, toolInputsByCallId(state), "r")!;
	};
	expect(next('output lacks "a,1", "b,2"\nc,3')).toContain("the loop finds the last line at most");
	expect(next('"c,3" printed 2 times, expected once\nc,3\nc,3')).toContain("Pattern.MULTILINE");
	expect(next('output lacks "1 duplicate"\nc,3')).not.toContain("the last line at most");
});

describe("no two rounds in the same words", () => {
	it("the second round says the edit did not change the result, and names the file", () => {
		const said = run({ rounds: 2 });
		expect(said[0]).not.toContain("did not change this result");
		expect(said[1]).toContain("Your last edit (ThreadEstimator.java) left this output exactly as it was");
		expect(shape(said[1]!)).not.toBe(shape(said[0]!));
	});
	it("a task that comes back is not answered in the last round's words (solar adv-focus-r14, r15)", () => {
		const said = run({ rounds: 6, refocusAt: 3 });
		expect(said[3]).toContain("The last edit before this result left it exactly as it was");
		expect(said.slice(4).every((s, i) => shape(s) !== shape(said[i + 3]!)), said.map((s) => s.slice(-160)).join("\n")).toBe(true);
	});
});
