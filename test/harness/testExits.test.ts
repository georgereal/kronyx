import { describe, expect, it } from "vitest";
import { exitTests, programCalls } from "../../src/languages/java/testExits";
import { aboutRequirement } from "../../src/harness/planning/planChecks";
import { judgeRequirement, type CheckContext } from "../../src/harness/tools/completionChecks";

const RUN = `  record Out(int exitCode, String text) { }
  static Out launch(String... a) throws Exception {
    Process p = new ProcessBuilder("java", "-cp", "target/classes", "x.Main", a[0]).start();
    String text = new String(p.getInputStream().readAllBytes());
    int code = p.waitFor();
    return new Out(code, text);
  }
`;
const file = (body: string, helper = RUN) => `package x;\nclass MainTest {\n${body}\n${helper}}\n`;
const codes = (body: string, helper?: string) => exitTests(file(body, helper), "Main").map((t) => t.code);

describe("tests that show an exit code", () => {
	it.each([
		['@Test void a() throws Exception { Out o = launch("e.csv"); assertEquals(2, o.exitCode()); }'],
		['@Test void a() throws Exception { assertTrue(launch("e.csv").text().isEmpty()); Out o = launch("e.csv"); assertTrue(o.exitCode() == 2, "none"); }'],
		['@Test void a() throws Exception { Process p = new ProcessBuilder("java", "x.Main").start(); assertEquals(2, p.waitFor()); }'],
		['@Test void a() throws Exception { Process p = new ProcessBuilder("java", "x.Main").start(); int n = p.waitFor(); assertThat(n).isEqualTo(2); }'],
	])("%s", (body) => expect(codes(body)).toEqual([2]));
	it.each([
		["a row count", '@Test void a() throws Exception { Out o = launch("e.csv"); assertEquals(2, o.text().split(",").length); }'],
		["any failure", '@Test void a() throws Exception { Out o = launch("e.csv"); assertTrue(o.exitCode() != 0); }'],
		["switched off", '@Test @Disabled void a() throws Exception { Out o = launch("e.csv"); assertEquals(2, o.exitCode()); }'],
		["its own number", '@Test void a() throws Exception { launch("e.csv"); int exit = 2; assertEquals(2, exit); }'],
		["a method call, no process", '@Test void a() { int exit = Main.run("e.csv"); assertEquals(2, exit); }'],
		["commented out", '@Test void a() throws Exception { Out o = launch("e.csv"); /* assertEquals(2, o.exitCode()); */ }'],
		["1, which java itself gives when the class is missing", '@Test void a() throws Exception { Out o = launch("e.csv"); assertEquals(1, o.exitCode()); }'],
	])("not %s", (_, body) => expect(codes(body)).toEqual([]));
	it("not another program", () => expect(codes('@Test void a() throws Exception { Out o = launch("e.csv"); assertEquals(2, o.exitCode()); }', RUN.replace("x.Main", "x.Other"))).toEqual([]));
	it("a test about another requirement does not count for this one", () => {
		const r3 = "A row whose filesize cannot be parsed is skipped. Exit 0 if at least one row printed, 2 if none did.";
		const r1 = "Any other extension is a clear error with non-zero exit.";
		expect(aboutRequirement("unsupported Extension Fails With Exit Code", r3, [r1])).toBe(false);
		expect(aboutRequirement("no Rows Exits Two no row printed", r3, [r1])).toBe(true);
	});
});

describe("an exit code judged by a run-written test", () => {
	const SRC = file('@Test void none() throws Exception { Out o = launch("e.csv"); assertEquals(2, o.exitCode()); }');
	const judge = (run?: { seq?: number; ok?: boolean; command?: string; output?: string }) => judgeRequirement({ id: "r3", text: "Exit 0 if at least one row printed, 2 if none did.", checks: [] },
		[{ id: "t3", covers: ["r3"], status: "in_progress", checks: [{ kind: "run", command: "java Main rows.csv", expect: [], exitCode: 0 }] }],
		{ lastEditSeq: 5, runs: run ? [{ seq: 9, command: "mvn test", ok: true, output: "BUILD SUCCESS", masked: false, ...run }] : [], readFile: () => SRC, runResult: () => ({ seq: 6, ok: true, detail: "", exitCode: 0 }), exitTests: () => [{ file: "src/test/java/x/MainTest.java", name: "none", code: 2 }] } as CheckContext);
	it("met once it passed on the current code, saying who wrote it", () => expect(judge({})).toMatchObject({ status: "met", reason: expect.stringContaining("a test written in this run") }));
	it("open when it has not run, ran before the edit, failed, or another test of the file ran", () => {
		for (const v of [judge(), judge({ seq: 3 }), judge({ ok: false, output: "[ERROR] MainTest.none:4 expected: <2> but was: <0>" }), judge({ command: "mvn test -Dtest=MainTest#sorts" })]) expect(v.status).toBe("open");
	});
});

it("gives the call each test runs the program with, and its options (nemotron adv-focus-r26)", () => {
	const source = `class MainTest {
	/** Starts it. */
	static Result run(String... args) { List<String> cmd = new ArrayList<>(); cmd.addAll(Arrays.asList(args)); new ProcessBuilder(cmd).start(); }
	static Result both(String f) { return run(f, "--format=csv"); }
	// a comment
	@Test
	void top() { File f = csv("a;b");
		var r = run(f.getPath(),
			"--top=2"); // no sort
		assertEquals(1, r.rows); }
	@Test
	void viaHelper() { both("x.csv"); }
	@Test
	void direct() { Main.main(new String[] { "--sort=size" }); }
	@Test
	void none() { assertEquals(1, Other.parse("--top=1")); }
}`;
	expect(programCalls(source, "Main")).toEqual([
		{ name: "top", line: 8, call: 'var r = run(f.getPath(), "--top=2");', options: ["--top"] },
		{ name: "viaHelper", line: 12, call: 'both("x.csv");', options: ["--format"] },
		{ name: "direct", line: 14, call: 'Main.main(new String[] { "--sort=size" });', options: ["--sort"] },
	]);
});
