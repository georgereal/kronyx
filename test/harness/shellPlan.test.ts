import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeShell, configureShellPatterns, parseShellPatterns, reportedExit, splitShell } from "../../src/harness/tools/shellPlan";
import { createFileTools } from "../../src/tools/fileTools";

describe("shell analysis: operators and quotes", () => {
	it("splits at unquoted operators only", () => {
		const segs = splitShell(`mvn -q test > a.log 2>&1; echo "x; y" && ls | wc -l || true`).map((s) => s.text);
		expect(segs).toEqual(["mvn -q test > a.log 2>&1", `echo "x; y"`, "ls", "wc -l", "true"]);
	});

	it("keeps descriptor moves and &> redirections inside one segment", () => {
		expect(splitShell("make 2>&1 | tee build.log").length).toBe(2);
		expect(splitShell("make &> all.log").length).toBe(1);
	});

	it("keeps command substitution whole and flags it as unmodelled", () => {
		const plan = analyzeShell("echo $(date; uname); ls");
		expect(plan.segments.map((s) => s.text)).toEqual(["echo $(date; uname)", "ls"]);
		expect(plan.unmodelled).toBe(true);
	});
});

describe("shell analysis: redirections", () => {
	it("finds file targets for >, >>, 2>, &>, and tee, and ignores 2>&1", () => {
		const plan = analyzeShell("mvn -q test > /tmp/final.log 2>&1; cat x >> b.log; make 2> c.log; make &> d.log; make | tee -a e.log");
		expect(plan.redirects).toEqual([
			{ path: "/tmp/final.log", append: false },
			{ path: "b.log", append: true },
			{ path: "c.log", append: false },
			{ path: "d.log", append: false },
			{ path: "e.log", append: true },
		]);
	});

	it("a bare 2>&1 is not a file", () => {
		expect(analyzeShell("make 2>&1").redirects).toEqual([]);
	});
});

describe("shell analysis: the status a command reports", () => {
	it("reads the printed status line, not the shell exit", () => {
		const plan = analyzeShell(`mvn -q test > /tmp/x.log 2>&1; echo "TEST EXIT: $?"; ls /nope`);
		expect(plan.exitReports.map((r) => r.prefix)).toEqual(["TEST EXIT: "]);
		expect(reportedExit(plan, "TEST EXIT: 0\n")).toBe(0);
		expect(reportedExit(plan, "TEST EXIT: 1\n")).toBe(1);
	});

	it("is undefined when the command reports nothing", () => {
		const plan = analyzeShell("mvn -q test");
		expect(reportedExit(plan, "TEST EXIT: 0")).toBeUndefined();
	});
});

describe("run_command: verdict and output", () => {
	let root: string;
	let oldPath: string | undefined;
	beforeEach(() => {
		root = mkdtempSync(path.join(tmpdir(), "shellplan-"));
		const bin = path.join(root, "fakebin");
		mkdirSync(bin);
		oldPath = process.env.PATH;
		process.env.PATH = `${bin}:${oldPath}`;
		writeFileSync(path.join(bin, "mvn"), "#!/bin/sh\necho \"build output: $*\"\nexit ${MVN_EXIT:-0}\n");
		chmodSync(path.join(bin, "mvn"), 0o755);
	});
	afterEach(() => {
		process.env.PATH = oldPath;
		delete process.env.MVN_EXIT;
		rmSync(root, { recursive: true, force: true });
	});
	const run = (command: string) => createFileTools({ root }).find((t) => t.name === "run_command")!.execute({ command }, {} as never);

	it("a passing build followed by a failing trailing ls is a pass: the printed status decides", async () => {
		const out = String(await run(`mvn -q test > final.log 2>&1; echo "TEST EXIT: $?"; ls /nonexistent_shellplan_dir`));
		expect(out).toContain("TEST EXIT: 0");
	});

	it("a failing build is a failure even when a later echo succeeds", async () => {
		process.env.MVN_EXIT = "1";
		await expect(run(`mvn -q test > final.log 2>&1; echo "TEST EXIT: $?"`)).rejects.toThrow(/TEST EXIT: 1/);
	});

	it("the output file a command redirected to is read back, with its path", async () => {
		const out = String(await run("mvn -q test > /dev/null; echo built > build.txt; echo done"));
		expect(out).toContain("done");
		expect(out).toContain("[output file build.txt");
		expect(out).toContain("built");
	});

	it("a redirect to /tmp keeps the path and returns its content", async () => {
		const tmpLog = path.join(root, "shellplan-tmp.log");
		const out = String(await run(`echo "trace line" > ${tmpLog}; echo finished`));
		expect(out).toContain(`[output file ${tmpLog}`);
		expect(out).toContain("trace line");
	});
});

describe("shell patterns as data", () => {
	afterEach(() => configureShellPatterns(undefined));

	it("rejects an unknown kind and a pattern that does not compile", () => {
		expect(() => parseShellPatterns([{ id: "x", kind: "run-code", pattern: "a", reason: "r" }])).toThrow(/kind/);
		expect(() => parseShellPatterns([{ id: "x", kind: "tee-command", pattern: "([", reason: "r" }])).toThrow(/compile/);
		expect(() => parseShellPatterns([{ id: "x", kind: "tee-command", pattern: "^tee$" }])).toThrow(/reason/);
	});

	it("an empty table recognises no redirects, and the built-in table is restored by undefined", () => {
		configureShellPatterns([]);
		expect(analyzeShell("mvn test > out.log").redirects).toEqual([]);
		configureShellPatterns(undefined);
		expect(analyzeShell("mvn test > out.log").redirects).toEqual([{ path: "out.log", append: false }]);
	});
});

describe("verdict follows the verification echo (v9-r2)", () => {
	const isVerification = (s: string) => /\bmvn\b/.test(s);
	const cmd = 'cd /w && mvn -q clean test > /tmp/final.log 2>&1; echo "TEST_EXIT=$?"; grep -E "Tests run:" /tmp/final.log | tail -1; echo "=== repos.csv ==="; java -cp target/classes com.threadestimator.ThreadEstimator repos.csv; echo "EXIT=$?"';

	it("a passing test echo is not overridden by a later non-verification echo", () => {
		const plan = analyzeShell(cmd);
		const out = "TEST_EXIT=0\n=== repos.csv ===\nUnsupported file type\nEXIT=1";
		expect(reportedExit(plan, out, isVerification)).toBe(0);
	});

	it("without a verification echo, the last printed status still decides, as before", () => {
		const plan = analyzeShell('java -cp c Main x; echo "EXIT=$?"');
		expect(reportedExit(plan, "EXIT=1", isVerification)).toBe(1);
	});
});
