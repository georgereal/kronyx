/** Which requirements have a check of their own must not depend on how the model wrote its plan (nemotron adv-pkg-r42:
 *  one task claimed r1–r7 with three checks). Runs the real loop on a small project with the eval's input rows. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CompletionCheck, ModelPort, ModelResponse, ToolCall, ToolPort } from "../../src/harness/core/contracts";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { repairClassNames } from "../../src/harness/planning/planChecks";
import { requestProse, skipsBlankRows, unprintedExpects } from "../../src/harness/tools/expectedOutput";
import { asksForTests } from "../../src/harness/tools/requirementCheck";
import { judgeRequirement, runCheckOutcome } from "../../src/harness/tools/completionChecks";
import { resolveRunControl } from "../../src/harness/control/resolve";

const MAIN = "src/main/java/x/Estimator.java";
const READER = `package x;
public class Reader {
    private String formatFilesize(double bytes) {
        if (bytes <= 0) return "0 B";
        final String[] units = {"B", "KB", "MB", "GB", "TB"};
        int unitIndex = 0;
        double size = bytes;
        while (size >= 1024 && unitIndex < units.length - 1) {
            size /= 1024;
            unitIndex++;
        }
        if (unitIndex == 0) {
            return String.format("%.0f %s", size, units[unitIndex]);
        }
        return String.format("%.2f %s", size, units[unitIndex]);
    }
    public void read() {
        String githuburl = "u";
        String reponame = "n";
        double filesize = 1;
        String formattedSize = formatFilesize(filesize);
        System.out.printf("[%s](%s),%s,%s\\n", reponame, githuburl, reponame, formattedSize);
    }
}
`;
const TASK = `Extend Estimator into a report tool. Reader.java stays unchanged. Requirements:
1. main accepts one or more .csv paths, in order. Any other extension is a clear error with non-zero exit.
2. Rows from all inputs are merged in argument order. A githuburl that appears again is dropped (keep the first occurrence) and the number of dropped duplicates is reported on stderr.
3. A row whose filesize cannot be parsed is skipped, and a message naming the file, the line number and the bad value goes to stderr.
4. --sort=size sorts by byte size descending, --sort=name sorts by reponame case-insensitively. --top=N keeps only the first N rows after sorting.
5. --format=csv prints a header line githuburl,reponame,filesize and plain-byte sizes instead of the default human-readable rows.
6. A trailing summary line "Processed <N> repos, total size <human-readable>" counts only the printed rows (default format only).
7. mvn -q compile succeeds and mvn test passes.
Done means: running the program on repos.csv and repos_dupes.csv together with --sort=size --top=3 prints the expected rows and the bad row is reported.`;
const JAVA = "mvn -q compile && java -cp target/classes";
const STEP = { id: "s1", text: "Rewrite the program", signal: { tool: "write_file", path: MAIN } };
type Run = Extract<CompletionCheck, { kind: "run" }>;

let root: string;
beforeEach(() => {
	root = mkdtempSync(path.join(tmpdir(), "own-checks-"));
	mkdirSync(path.join(root, "src/main/java/x"), { recursive: true });
	writeFileSync(path.join(root, "pom.xml"), "<project><build></build></project>");
	writeFileSync(path.join(root, MAIN), "package x;\npublic class Estimator {\n  public static void main(String[] args) { new Reader().read(); }\n}\n");
	writeFileSync(path.join(root, "src/main/java/x/Reader.java"), READER);
	writeFileSync(path.join(root, "repos.csv"), "githuburl,reponame,filesize\nhttps://g/alpha,alpha,512KB\nhttps://g/beta,beta,1.5 MB\n");
	writeFileSync(path.join(root, "repos_dupes.csv"), "githuburl,reponame,filesize\nhttps://g/alpha,alpha,512KB\nhttps://g/eta,eta,not-a-size\nhttps://g/theta,theta,700 KB\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function board(tasks: unknown[], task = TASK) {
	const script: ToolCall[][] = [[{ callId: "plan", name: "task_replace", input: { tasks } }]];
	const model: ModelPort = { async complete(): Promise<ModelResponse> { const calls = script.shift(); return { text: calls ? "" : "Done.", toolCalls: calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
	const tools: ToolPort = { specs: () => ["write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async () => ({ ok: true, output: "" }) };
	const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" });
	const log = new MemoryEventLog(() => 1);
	await new HarnessLoop({ runId: "r", log, model, tools, workspaceRoot: root, writable: true, behavior: { ...defaultBehavior(), control } }).run(task);
	return Object.values(project(await log.read()).ledger.tasks);
}
const runsFor = (tasks: Awaited<ReturnType<typeof board>>, id: string) => tasks.flatMap((t) => (t.checks ?? []).filter((c): c is Run => c.kind === "run" && (c.for === id || (!c.for && (t.covers ?? []).join() === id))));

const ONE_TASK = [{ id: "t1", title: "Everything", acceptance: { kind: "none" }, covers: ["r1", "r2", "r3", "r4", "r5", "r6", "r7"], steps: [STEP], checks: [
	{ kind: "run", command: `${JAVA} x.Estimator repos.csv repos_dupes.csv --sort=size --top=3`, expect: ["beta"] },
	{ kind: "run", command: `${JAVA} x.Estimator repos.csv repos_dupes.csv`, expect: ["Processed", "not-a-size"] },
	{ kind: "run", command: `${JAVA} x.Estimator repos.csv --format=csv`, expect: ["githuburl"] },
] }];
const NO_CHECKS = [{ id: "t1", title: "Everything", acceptance: { kind: "none" }, covers: ["r1", "r2", "r3", "r4", "r5", "r6", "r7"], steps: [STEP] }];

describe("every behavior requirement gets its own check", () => {
	for (const [name, plan] of [["one task with three checks", ONE_TASK], ["one task with no check", NO_CHECKS]] as const) {
		it(name, async () => {
			const tasks = await board(plan as unknown[]);
			for (const id of ["r1", "r2", "r3", "r4", "r5", "r6"]) expect(runsFor(tasks, id).length, `${id} of ${name}`).toBeGreaterThan(0);
			const count = runsFor(tasks, "r2").find((c) => c.message?.count)!;
			expect(count.sources).toEqual(["derived"]);
			expect(runCheckOutcome(count, true, "Dropped 1 duplicate").ok).toBe(true);
			expect(runCheckOutcome(count, true, "Duplicates dropped: 1").ok).toBe(true);
			expect(runCheckOutcome(count, true, "0 duplicates out of 1").ok).toBe(false);
			expect(runCheckOutcome(count, true, "11 duplicates dropped").ok).toBe(false);
			expect(runCheckOutcome(count, true, "Duplicates dropped: 2\n1 row").ok).toBe(false);
		});
	}

	it("the summary line is on its own requirement's check, not on the sort's", async () => {
		const tasks = await board(ONE_TASK);
		expect(runsFor(tasks, "r4").flatMap((c) => c.expect).filter((e) => e.startsWith("Processed"))).toEqual([]);
		expect(runsFor(tasks, "r6").flatMap((c) => c.expect).some((e) => /^Processed \d/.test(e))).toBe(true);
		const limited = runsFor(tasks, "r6").find((c) => c.command.includes("--top=1"))!;
		expect(limited.expect).toEqual([expect.stringMatching(/^Processed 1 /)]);
		expect(runsFor(tasks, "r6").some((c) => !c.command.includes("--top="))).toBe(true);
		// The request's own example still expects the whole output.
		expect(tasks.find((t) => t.id.startsWith("example"))!.checks!.flatMap((c) => (c as Run).expect).some((e) => /^Processed \d/.test(e))).toBe(true);
	});

	// nemotron adv-focus-r40: --top without --sort printed the largest rows, and every check with --top also sorted.
	it("--top is also checked without a sort, where the first rows differ from the sorted ones", async () => {
		const own = runsFor(await board(NO_CHECKS), "r4").filter((c) => /--top=/.test(c.command) && !/--sort=/.test(c.command));
		expect(own).toHaveLength(1);
		expect(own[0]!.expect.length).toBeGreaterThan(0);
	});

	it("a misspelt class is corrected on the board", async () => {
		const plan = JSON.parse(JSON.stringify(ONE_TASK).replaceAll("x.Estimator", "x.Estimater"));
		const commands = (await board(plan)).flatMap((t) => (t.checks ?? []).flatMap((c) => (c.kind === "run" ? [c.command] : [])));
		expect(commands.length).toBeGreaterThan(3);
		expect(commands.filter((c) => c.includes("Estimater"))).toEqual([]);
	});
});

describe("the tests a request asks for get a check", () => {
	const WITH_TESTS = TASK.replace("\nDone means", "\n8. Add JUnit tests for dedupe, sorting, --top, and the malformed-row skip.\nDone means");
	const TEST = "src/test/java/x/EstimatorTest.java";
	const code = { ...ONE_TASK[0]!, id: "t1" };
	const tests = (step: object) => ({ id: "t2", title: "Tests", acceptance: { kind: "command", command: "mvn test" }, covers: ["r8"], steps: [{ id: "s1", ...step }] });
	it.each([
		["the step signals the file", { text: "Write the tests", signal: { tool: "write_file", path: TEST } }],
		["the step names the file", { text: `Add JUnit tests in ${TEST}` }],
		["the step names no file", { text: "Add JUnit tests for dedupe and sorting" }],
	])("%s", async (_, step) => {
		const t = (await board([code, tests(step)], WITH_TESTS)).filter((x) => x.covers?.includes("r8"));
		expect(t.flatMap((x) => x.checks ?? []).filter((c) => c.kind === "test")).toEqual([{ kind: "test", file: TEST, name: "*" }]);
	});
	it("a framework's name does not hide the word tests", () => {
		for (const s of ["Add JUnit tests for dedupe", "Write JUnit 5 tests", "add pytest tests", "Add unit tests"]) expect(asksForTests(s), s).toBe(true);
		for (const s of ["mvn test passes", "Do not add JUnit tests", "Add the JUnit dependency"]) expect(asksForTests(s), s).toBe(false);
	});
});

describe("one requirement without a check does not untag the others", () => {
	it("options covered again by a second task keep their own checks", async () => {
		const [t1] = ONE_TASK;
		const plan = [{ ...t1, covers: ["r1", "r2", "r3"], checks: [t1!.checks[1]] }, { ...t1, id: "t2", title: "Options" }];
		const tasks = await board(plan);
		for (const id of ["r4", "r5", "r6"]) expect(tasks.flatMap((t) => t.checks ?? []).some((c) => c.kind === "run" && c.for === id), id).toBe(true);
	});
});

describe("found by replaying the recorded plans", () => {
	it("a sort check that expects the whole output does not stand in for the summary (adv-rules-minimal-r36-a)", async () => {
		const plan = [{ ...ONE_TASK[0]!, checks: [ONE_TASK[0]!.checks[0], { ...ONE_TASK[0]!.checks[1], expect: ["not-a-size"] }] }];
		const own = runsFor(await board(plan), "r6");
		expect(own.flatMap((c) => c.expect).some((e) => /^Processed \d/.test(e))).toBe(true);
	});
	it("a check that cannot fail is removed, and its class name does not matter (adv-nemotron-v10-plan-r23)", async () => {
		const plan = [{ ...ONE_TASK[0]!, checks: [...ONE_TASK[0]!.checks, { kind: "run", command: `${JAVA} x.Estimerr repos.csv 2>&1 | grep -i error || true`, expect: [] }] }];
		const all = (await board(plan)).flatMap((t) => t.checks ?? []);
		expect(JSON.stringify(all)).not.toContain("|| true");
	});
	const CSV_TASK = `Add CSV input. Reader.java stays unchanged. Requirements:
1. Estimator.main reads the path it is given.
2. .csv uses a new reader; any other extension prints a clear error message and exits non-zero.
3. Rows with missing required values are skipped, matching the Excel path's blank handling.
Done means: running the program on repos.csv prints the expected rows.`;
	const csvPlan = (checks: unknown[]) => [{ id: "t1", title: "CSV", acceptance: { kind: "none" }, covers: ["r1", "r2", "r3"], steps: [STEP], checks }];
	it("blank rows get an input of their own, and only the good row may print (60 recorded runs had no check)", async () => {
		const [check] = runsFor(await board(csvPlan([{ kind: "run", command: `${JAVA} x.Estimator repos.csv`, expect: ["alpha"] }]), CSV_TASK), "r3");
		expect(check!.command).toMatch(/^mvn .* && printf '%s\\n' .* > target\/rows-with-blanks\.csv && java .* x\.Estimator target\/rows-with-blanks\.csv$/);
		// The file it writes, by running that step.
		mkdirSync(path.join(root, "target"));
		execFileSync("sh", ["-c", check!.command.split(" && ").find((x) => x.startsWith("printf"))!], { cwd: root });
		expect(readFileSync(path.join(root, "target/rows-with-blanks.csv"), "utf8")).toBe("githuburl,reponame,filesize\nhttps://g/alpha,alpha,512KB\nhttps://g/alpha,,512KB\n,alpha,512KB\n");
		const good = "[alpha](https://g/alpha),alpha,512.00 KB";
		expect(runCheckOutcome(check!, true, good).ok).toBe(true);
		expect(runCheckOutcome(check!, true, `${good}\n[](https://g/alpha),,512.00 KB`).ok).toBe(false);
		expect(runCheckOutcome(check!, true, `${good}\n[alpha](),alpha,512.00 KB`).ok).toBe(false);
	});
	it("a refused file must fail, in the program's own words; an input nobody makes is not run (ab2-minimal-r2)", async () => {
		const tasks = await board(csvPlan([
			{ kind: "run", command: `${JAVA} x.Estimator bad.xyz`, expect: [".xyz is not supported. Please use .csv or .xlsx."] },
			{ kind: "run", command: `${JAVA} x.Estimator nowhere.csv`, expect: ["eta"] },
		]), CSV_TASK);
		const all = tasks.flatMap((t) => (t.checks ?? []).filter((c): c is Run => c.kind === "run"));
		expect(all.find((c) => c.command.includes("bad.xyz"))).toMatchObject({ any: true, expect: expect.arrayContaining(["xyz", ".csv", "supported"]), exit: "nonzero" });
		expect(all.some((c) => c.command.includes("nowhere.csv"))).toBe(false);
	});
	it("a clear error passes in any wording; a silent or unrelated failure does not (csv-input run, 2026-12-27)", async () => {
		const task = `Add CSV input. Requirements:
1. Input format is chosen by file extension: .csv uses a new CSV reading path; .xlsx keeps the existing path; any other extension prints a clear error message and exits non-zero.
Done means: running the program on repos.csv prints the expected rows.`;
		const plan = (check: object) => [{ id: "t1", title: "CSV", acceptance: { kind: "none" }, covers: ["r1"], steps: [STEP], checks: [{ kind: "run", command: `${JAVA} x.Estimator repos.csv`, expect: ["alpha"] }, check] }];
		// The plan sent it as a run check, as a build check behind a grep, or not at all.
		for (const check of [
			{ kind: "run", command: `${JAVA} x.Estimator input.txt`, expect: ["error"] },
			{ kind: "build", command: `${JAVA} x.Estimator repos.xyz 2>&1 | grep -i "unsupported"` },
			{ kind: "build", command: "mvn -q compile" },
		]) {
			const c = (await board(plan(check), task)).flatMap((t) => t.checks ?? []).find((x): x is Run => x.kind === "run" && x.exit === "nonzero")!;
			expect(c, check.command).toMatchObject({ any: true });
			expect(c.command).not.toContain("grep");
			for (const said of ["Error: Unsupported file format. Only .csv and .xlsx are supported.", "Unknown file extension: .txt .xyz", "cannot read input.txt repos.xyz"]) expect(runCheckOutcome(c, false, said, 1).ok, said).toBe(true);
			expect(runCheckOutcome(c, false, "").ok).toBe(false);
			expect(runCheckOutcome(c, true, "Unsupported file extension").ok).toBe(false);
			expect(runCheckOutcome(c, false, 'Exception in thread "main" java.lang.NullPointerException').reason).toContain("any wording");
		}
	});
	it("a requirement about bad values is not one about blank cells", () => {
		expect(skipsBlankRows("Rows with missing required values are skipped")).toBe(true);
		expect(skipsBlankRows("Skip rows whose name is blank")).toBe(true);
		expect(skipsBlankRows("A row whose filesize cannot be parsed is skipped")).toBe(false);
	});
	it("a word that only says how is not expected output", () => {
		const request = "--sort=name sorts by reponame case-insensitively. A bad row is reported on stderr as malformed. The header is `githuburl`.";
		expect(unprintedExpects(["case-insensitive", "malformed", "githuburl"], "alpha\nbeta", request, "java x.E a.csv --sort=name", () => false)).toEqual(["case-insensitive"]);
	});
	it("the older CSV request: no argument, and CSV by header, each have their own check (ab2-full-r1)", async () => {
		mkdirSync(path.join(root, "data"));
		writeFileSync(path.join(root, "data/in.csv"), "githuburl,reponame,filesize\nhttps://g/zed,zed,1 KB\n");
		writeFileSync(path.join(root, "src/main/java/x/Config.java"), 'package x;\npublic class Config { public static final String DEFAULT_INPUT = "data/in.csv"; }\n');
		writeFileSync(path.join(root, MAIN), "package x;\npublic class Estimator {\n  public static void main(String[] args) { new Reader().read(Config.DEFAULT_INPUT); }\n}\n");
		const task = `Add CSV input. Reader.java stays unchanged. Requirements:
1. Estimator.main accepts an optional input path as its first CLI argument; with no argument it uses Config.DEFAULT_INPUT exactly as today.
2. CSV files have a header row with the columns githuburl, reponame, filesize, matched by header name case-insensitively.
3. Any other extension prints a clear error message and exits non-zero.
Done means: running the program on repos.csv prints the expected rows.`;
		const plan = [{ id: "t1", title: "CSV", acceptance: { kind: "none" }, covers: ["r1", "r2", "r3"], steps: [STEP], checks: [{ kind: "run", command: `${JAVA} x.Estimator`, expect: ["Hello World!"] }] }];
		const tasks = await board(plan, task);
		expect(JSON.stringify(tasks)).not.toContain("Hello World!");
		expect(runsFor(tasks, "r1").flatMap((c) => c.expect).join()).toContain("zed");
		expect(runsFor(tasks, "r2").map((c) => c.command).join()).toContain("repos.csv");
		expect(runsFor(tasks, "r3").map((c) => [c.command.split(" ").pop(), c.exit])).toContainEqual(["input.txt", "nonzero"]);
	});
});

describe("a requirement with its own check is judged by it", () => {
	const shared: CompletionCheck = { kind: "run", command: "java x.E a.csv", expect: ["a"] };
	const own: CompletionCheck = { kind: "run", command: "java x.E b.csv", expect: ["1 duplicate"], for: "r2" };
	const ctx = { runs: [], lastEditSeq: 1, readFile: () => undefined, runResult: (_: string, i: number) => ({ seq: 5, ok: i === 1, detail: "wrong order" }) };
	const tasks = (checks: CompletionCheck[]) => [{ id: "t1", covers: ["r1", "r2"], checks, status: "in_progress", origin: "plan" }] as never;
	it("a failing shared check no longer fails it, and still fails the others", () => {
		expect(judgeRequirement({ id: "r2", checks: [], text: "Duplicates are dropped" }, tasks([shared, own]), ctx).status).toBe("met");
		expect(judgeRequirement({ id: "r1", checks: [], text: "Reads files" }, tasks([shared, own]), ctx).status).toBe("unmet");
	});
	it("without one the shared check judges it", () => {
		expect(judgeRequirement({ id: "r2", checks: [], text: "Duplicates are dropped" }, tasks([shared]), ctx).status).toBe("unmet");
	});
});

describe("repairClassNames", () => {
	const task = (command: string, step = "Rewrite") => [{ id: "t1", title: "t", dependsOn: [], steps: [{ text: step }], checks: [{ kind: "run" as const, command, expect: ["a"] }] }];
	const cmd = (r: ReturnType<typeof repairClassNames>) => (r.tasks[0]!.checks![0] as Run).command;
	it("takes the one close class", () => {
		const r = repairClassNames(task("java -cp target/classes com.t.ThreadEstimater a.csv"), new Set(["ThreadEstimator", "Config"]));
		expect(cmd(r)).toBe("java -cp target/classes com.t.ThreadEstimator a.csv");
		expect(r.repairs).toHaveLength(1);
		// The classpath the eval's plans use: a quoted argument with a space in it hid the class name (adv-pkg-r40).
		const quoted = 'java -cp "target/classes:$(cat target/cp.txt)" com.t.';
		expect(cmd(repairClassNames(task(`${quoted}ThreadEstimater a.csv`), new Set(["ThreadEstimator"])))).toBe(`${quoted}ThreadEstimator a.csv`);
		expect(cmd(repairClassNames(task(`${quoted}ThreadEstimerr`), new Set(["ThreadEstimator"])))).toBe(`${quoted}ThreadEstimator`);
		expect(repairClassNames(task("java com.t.ThreadEstimatorTest"), new Set(["ThreadEstimator"])).repairs).toEqual([]);
	});
	it("leaves a class the plan writes, a tie, and a name that is close to nothing", () => {
		expect(repairClassNames(task("java x.CsvReader a", "Write CsvReader.java"), new Set(["TsvReader"])).repairs).toEqual([]);
		expect(repairClassNames(task("java x.Ab a"), new Set(["Aa", "Ac"])).repairs).toEqual([]);
		expect(repairClassNames(task("java x.Report a"), new Set(["Estimator"])).repairs).toEqual([]);
	});
});

it("only runs the program on inputs the project has: an exit rule no input reaches gets no made-up file", async () => {
	const both = TASK.replace("goes to stderr.", "goes to stderr. Exit 0 if at least one row printed, 2 if none did.");
	const checks = runsFor(await board(NO_CHECKS, both), "r3");
	expect(checks.length).toBeGreaterThan(0);
	// The files the harness writes hold bad values in the project's own rows; none is made for "no row printed".
	expect(checks.every((c) => c.command.includes("repos_dupes.csv") || (/target\/unreadable-\d\.csv$/.test(c.command) && c.exit === "zero"))).toBe(true);
});

describe("bad values the project's files do not hold (nemotron adv-focus-r44)", () => {
	const made = async (task = TASK) => runsFor(await board(NO_CHECKS, task), "r3").filter((c) => c.command.includes("target/unreadable-"));
	it("each gets a run of its own: the good row prints, the bad one is named", async () => {
		const checks = await made();
		expect(checks.map((c) => c.message?.has[0])).toEqual(["x512KB", "1.2.3KB", "12/3"]);
		const c = checks[2]!;
		mkdirSync(path.join(root, "target"), { recursive: true });
		execFileSync("sh", ["-c", c.command.split(" && ").find((x) => x.startsWith("printf"))!], { cwd: root });
		expect(readFileSync(path.join(root, "target/unreadable-3.csv"), "utf8")).toBe("githuburl,reponame,filesize\nhttps://g/alpha,alpha,512KB\nhttps://g/beta,beta,12/3\n");
		const good = "[alpha](https://g/alpha),alpha,512.00 KB";
		const said = "unreadable-3.csv:3: bad size '12/3'";
		const judge = (out: string, err: string) => runCheckOutcome(c, true, `${out}\n${err}`, 0, err).ok;
		expect(judge(good, said)).toBe(true);
		expect(judge(good, "")).toBe(false);
		expect(judge(`${good}\n[beta](https://g/beta),beta,12 B`, said)).toBe(false);
		expect(judge(`${good}\n${said}`, "")).toBe(false);
	});
	it("a requirement asking for tests of the skipping gets none", async () => {
		const task = TASK.replace(/^7\. .*$/m, "7. Add JUnit tests covering dedupe, sorting and the malformed-row skip.");
		expect(runsFor(await board(NO_CHECKS, task), "r7").filter((c) => c.command.includes("unreadable"))).toEqual([]);
	});
	it("none when the request does not skip such rows", async () => {
		expect(await made(TASK.replace(/^3\..*$/m, "3. Rows keep the order of the input."))).toEqual([]);
	});
});

describe("a sentence of the request is not output (nemotron adv-focus-r25)", () => {
	const r5 = "prints a header line githuburl,reponame,filesize and plain-byte sizes instead of the default human-readable rows";
	it("copied prose is; quoted output, a header and short words are not", () => {
		expect(requestProse(r5, TASK)).toBe(true);
		expect(requestProse("Processed <N> repos, total size", TASK)).toBe(false);
		expect(requestProse("githuburl,reponame,filesize", TASK)).toBe(false);
		expect(requestProse("Reports the header and all rows", TASK)).toBe(false);
	});
	it("the plan's check loses it, and the requirement keeps a check that can pass", async () => {
		const b = await board([{ id: "t1", title: "Write the program", covers: ["r1", "r2", "r3", "r4", "r5", "r6"], dependsOn: [], acceptance: { kind: "none" }, steps: [STEP], checks: [{ kind: "run", command: `${JAVA} x.Estimator repos.csv --format=csv`, expect: [r5] }] }]);
		const checks = b.flatMap((t) => t.checks ?? []).filter((c): c is Run => c.kind === "run");
		expect(checks.some((c) => c.expect.includes(r5))).toBe(false);
		expect(checks.some((c) => c.for === "r5" && c.command.includes("--format=csv") && c.expect.length > 0)).toBe(true);
	});
});
