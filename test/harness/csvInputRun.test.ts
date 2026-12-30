/** The csv-input run of 2026-12-27 (nemotron): the program was right by the second build, and the run then spent its turns
 *  on the harness's own contradictions. One test for each. */
import { describe, expect, it } from "vitest";
import { nextMoveLine, executionStateNote, toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { failureDigest } from "../../src/context/ingest/failureDigest";
import type { SessionEvent } from "../../src/harness/core/contracts";
import { initialState, reduce } from "../../src/harness/core/projections";
import { webResearchUseless } from "../../src/harness/core/loop";
import { fixtureMapping } from "../../src/harness/defaults/fixtureMapping";
import { changesRun, checksStatus } from "../../src/harness/tools/requirements";

const MAIN = "src/main/java/x/Main.java";
const RED = [
	"[ERROR] Tests run: 4, Failures: 0, Errors: 2, Skipped: 0, Time elapsed: 0.592 s <<< FAILURE! -- in x.MainTest",
	"[ERROR] x.MainTest.multiRowInput -- Time elapsed: 0.01 s <<< ERROR!",
	"[ERROR] x.MainTest.caseInsensitiveHeadersCSV -- Time elapsed: 0.01 s <<< ERROR!",
	"[ERROR] Errors: ",
	"[ERROR]   MainTest.caseInsensitiveHeadersCSV:64->runProgram:29 » FileNotFound src/test/resources/repos_weird.csv (No such file or directory)",
	"[ERROR]   MainTest.multiRowInput:51->runProgram:29 » FileNotFound src/test/resources/repos.csv (No such file or directory)",
	"[ERROR] Tests run: 4, Failures: 0, Errors: 2, Skipped: 0",
].join("\n");
const DIED = [
	"ERROR StatusLogger Log4j2 could not find a logging implementation. Please add log4j-core to the classpath. Using SimpleLogger to log to the console...",
	"[ERROR] Failed to execute goal org.apache.maven.plugins:maven-surefire-plugin:3.2.5:test (default-test) on project X: ",
	"[ERROR] The forked VM terminated without properly saying goodbye. VM crash or System.exit called?",
	"[ERROR] Crashed tests:",
	"[ERROR] x.MainTest",
	"[ERROR] org.apache.maven.surefire.booter.SurefireBooterForkException: The forked VM terminated without properly saying goodbye.",
].join("\n");

function state(after: Array<{ path: string }>) {
	let seq = 0;
	const evs: SessionEvent[] = [];
	const ev = (e: object) => evs.push({ ...e, seq: ++seq, at: seq, runId: "r" } as SessionEvent);
	const call = (id: string, name: string, input: object, ok: boolean, output: string) => {
		ev({ type: "model.response", text: "", toolCalls: [{ callId: id, name, input }] });
		ev({ type: "tool.requested", callId: id, name, input });
		ev({ type: "tool.finished", callId: id, name, ok, output });
	};
	ev({ type: "user.input", text: "go" });
	ev({ type: "task.created", task: { id: "t1", title: "t1", acceptance: { kind: "none" }, dependsOn: [], covers: ["r1"], checks: [], status: "pending", evidence: [], runId: "r", steps: [{ id: "s1", text: "Write Main", status: "pending", callIds: [] }] } });
	ev({ type: "task.updated", id: "t1", to: "in_progress" });
	call("w", "write_file", { path: MAIN, content: "class Main {}" }, true, "Wrote");
	call("m", "run_command", { command: "mvn -q test 2>&1" }, false, `tool error: exit 1\n${RED}`);
	after.forEach((a, i) => call(`f${i}`, "write_file", { path: a.path, content: "a,b" }, true, "Created"));
	const st = evs.reduce(reduce, initialState());
	return { st, next: nextMoveLine(st, toolInputsByCallId(st), "r")! };
}

describe("one answer to 'has anything changed since that failure'", () => {
	it("a fixture, a resource and a build file count; notes and build output do not", () => {
		for (const p of ["src/test/resources/repos.csv", "src/test/resources/in.txt", "repos.csv", "pom.xml", "config.json", MAIN]) expect(changesRun(p), p).toBe(true);
		for (const p of ["README.md", "notes.txt", "target/cp.txt", "target/rows.csv", ".kronyx/x.json"]) expect(changesRun(p), p).toBe(false);
	});
	it("after the missing files are written, Next is to run the tests, not to fix the old failure", () => {
		expect(state([]).next).toMatch(/^Next: the test run .* is red: 2 tests fail\./);
		const next = state([{ path: "src/test/resources/repos.csv" }, { path: "src/test/resources/repos_weird.csv" }]).next;
		expect(next).toMatch(/^Next: run `mvn -q test/);
		expect(next).toContain("repos_weird.csv");
		expect(state([{ path: "README.md" }]).next).toContain("is red");
	});
});

it("tests that ran prove the compile passed", () => {
	const runs = [{ seq: 5, command: "mvn -q test 2>&1", ok: false, output: RED }];
	expect(checksStatus(["mvn -q compile"], runs, 1).status).toBe("met");
	expect(checksStatus(["mvn test"], runs, 1).status).toBe("unmet");
	expect(checksStatus(["mvn -q compile"], [{ ...runs[0]!, output: "[ERROR] COMPILATION ERROR : \n[ERROR] /w/src/main/java/x/Main.java:[3,5] cannot find symbol" }], 1).status).toBe("unmet");
});

it("a test JVM ended by System.exit is explained, and not researched", () => {
	const { lines } = failureDigest(DIED);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("before MainTest could report");
	expect(lines[0]).toContain("System.exit");
	expect(webResearchUseless(DIED)).toBe(true);
	expect(failureDigest(RED).lines.join()).not.toContain("System.exit");
});

it("expected output in an assertion is not a fixture", () => {
	const asserts = `@Test void multi() throws Exception { String output = run("a.csv");\n assertTrue(output.contains("[a](u),a,1 KB"), "first; row");\n assertTrue(output.contains("[b](v),b,2 KB"), "second row"); }`;
	expect(fixtureMapping(asserts, "multi")).toBeUndefined();
	// The helper writes the header: what the test passes are rows (adv-focus-r26).
	const helper = `@Test void top() { csv("u,alpha,512KB"); csv("v,beta,1.5 MB"); }\n static File csv(String... rows) { w.write("url,name,size\\n"); for (String r : rows) { w.write(r + "\\n"); } }`;
	expect(fixtureMapping(helper, "top")).toBeUndefined();
	expect(fixtureMapping(helper.replace("url,name,size", "x"), "top")).toContain("Fixture check for top");
	expect(fixtureMapping(`@Test void multi() { write("NAME,Size,Url", "https://x,zeta,15");\n assertEquals("a,b,c", run()); }`, "multi")).toContain("NAME=`https://x`");
});

it("the state line takes the newest result of a check", () => {
	const { st } = state([]);
	st.verdicts = [{ seq: 2, command: "mvn -q test", ok: true } as (typeof st.verdicts)[number]];
	expect(executionStateNote(st)).toContain("FAILED — `mvn -q test`");
});
