/** Which requirements have a check of their own must not depend on how the model wrote its plan (nemotron adv-pkg-r42:
 *  one task claimed r1–r7 with three checks). Runs the real loop on a small project with the eval's input rows. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CompletionCheck, ModelPort, ModelResponse, ToolCall, ToolPort } from "../../src/harness/core/contracts";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { repairClassNames } from "../../src/harness/planning/planChecks";
import { judgeRequirement } from "../../src/harness/tools/completionChecks";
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

async function board(tasks: unknown[]) {
	const script: ToolCall[][] = [[{ callId: "plan", name: "task_replace", input: { tasks } }]];
	const model: ModelPort = { async complete(): Promise<ModelResponse> { const calls = script.shift(); return { text: calls ? "" : "Done.", toolCalls: calls ?? [], usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 } }; } };
	const tools: ToolPort = { specs: () => ["write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async () => ({ ok: true, output: "" }) };
	const control = resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" });
	const log = new MemoryEventLog(() => 1);
	await new HarnessLoop({ runId: "r", log, model, tools, workspaceRoot: root, writable: true, behavior: { ...defaultBehavior(), control } }).run(TASK);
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
			expect(runsFor(tasks, "r2").flatMap((c) => c.expect)).toContain("1 duplicate");
		});
	}

	it("the summary line is on its own requirement's check, not on the sort's", async () => {
		const tasks = await board(ONE_TASK);
		expect(runsFor(tasks, "r4").flatMap((c) => c.expect).filter((e) => e.startsWith("Processed"))).toEqual([]);
		expect(runsFor(tasks, "r6").flatMap((c) => c.expect).some((e) => /^Processed \d/.test(e))).toBe(true);
		// The request's own example still expects the whole output.
		expect(tasks.find((t) => t.id.startsWith("example"))!.checks!.flatMap((c) => (c as Run).expect).some((e) => /^Processed \d/.test(e))).toBe(true);
	});

	it("a misspelt class is corrected on the board", async () => {
		const plan = JSON.parse(JSON.stringify(ONE_TASK).replaceAll("x.Estimator", "x.Estimater"));
		const commands = (await board(plan)).flatMap((t) => (t.checks ?? []).flatMap((c) => (c.kind === "run" ? [c.command] : [])));
		expect(commands.length).toBeGreaterThan(3);
		expect(commands.filter((c) => c.includes("Estimater"))).toEqual([]);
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
	});
	it("leaves a class the plan writes, a tie, and a name that is close to nothing", () => {
		expect(repairClassNames(task("java x.CsvReader a", "Write CsvReader.java"), new Set(["TsvReader"])).repairs).toEqual([]);
		expect(repairClassNames(task("java x.Ab a"), new Set(["Aa", "Ac"])).repairs).toEqual([]);
		expect(repairClassNames(task("java x.Report a"), new Set(["Estimator"])).repairs).toEqual([]);
	});
});
