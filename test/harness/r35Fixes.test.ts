/** nemotron adv-focus-r35 (36 of 36): three messages still named the wrong thing. A test's arguments were read as none; a
 *  crash was put at the message printed before it; and the loop that reads `--format=csv`, which was right, was shown as
 *  what to correct, while nothing used the variable it sets. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { runtimeErrorHint } from "../../src/context/adapters/harnessProjection";
import { optionUse } from "../../src/languages/java/program";
import { crashAt, readStop, stopPlan } from "../../src/languages/java/stopValues";
import { testLaunches } from "../../src/languages/java/testLaunch";

const PROGRAM = "com.x.Main";

describe("the arguments a test hands to the program", () => {
	const helper = (fill: string) => `class MainTest {
  private static String run(String... args) throws Exception {
    ProcessBuilder pb = new ProcessBuilder("java", "-cp", "target/classes", "${PROGRAM}");
    ${fill}
    return new String(pb.start().getInputStream().readAllBytes());
  }
  @Test void top() throws Exception { assertTrue(run("--top=3", "a.csv").contains("x")); }
}`;
	const args = (fill: string) => testLaunches(helper(fill), PROGRAM)[0]?.args;
	it("the builder's own list, under another name too", () => {
		expect(args("java.util.List<String> cmd = pb.command(); cmd.addAll(java.util.List.of(args)); pb = new ProcessBuilder(cmd);")).toEqual(["--top=3", "a.csv"]);
		expect(args("List<String> cmd = pb.command(); for (String a : args) { cmd.add(a); }")).toEqual(["--top=3", "a.csv"]);
		expect(args("pb.command().addAll(Arrays.asList(args));")).toEqual(["--top=3", "a.csv"]);
	});
	it("claims none when they go in by a way it does not follow", () => {
		expect(args("fill(pb, args);")).toBeUndefined();
		expect(args("pb = new ProcessBuilder(join(pb.command(), args));")).toBeUndefined();
	});
});

describe("a run that ended with an exception nobody caught", () => {
	const SRC = `public class Main {
    public static void main(String[] args) {
        double size = 512;
        System.err.println("Dropped 1 duplicate");
        System.out.printf("%d%n", size);
    }
}
`;
	const OUT = `Dropped 1 duplicate
Exception in thread "main" java.util.IllegalFormatConversionException: d != java.lang.Double
	at java.base/java.util.Formatter$FormatSpecifier.failConversion(Formatter.java:4515)
	at java.base/java.io.PrintStream.printf(PrintStream.java:995)
	at Main.main(Main.java:5)`;
	it("ends at the project's own line in the stack trace, of the innermost cause", () => {
		expect(crashAt("Main.java", OUT)).toEqual({ line: 5, thrown: "java.util.IllegalFormatConversionException: d != java.lang.Double" });
		expect(crashAt("Main.java", 'Exception in thread "main" java.lang.RuntimeException: x\n\tat Main.main(Main.java:9)\nCaused by: java.io.IOException: gone\n\tat Main.read(Main.java:20)\n\t... 1 more')).toEqual({ line: 20, thrown: "java.io.IOException: gone" });
		expect(crashAt("Main.java", "Dropped 1 duplicate")).toBeUndefined();
	});
	it("is not looked for in another file, and never at the message before it", async () => {
		expect(crashAt("Main.java", OUT.replace("Main.main(Main.java:5)", "x.Reader.read(Reader.java:7)"))).not.toHaveProperty("line");
		expect(await stopPlan("java -cp target/classes Main a.csv", SRC, OUT.replace("Main.main(Main.java:5)", "x.Reader.read(Reader.java:7)"))).toBeUndefined();
	});
	const jdk = (() => { try { execFileSync("javac", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();
	it.skipIf(!jdk)("stops there, with the values", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "crash-"));
		mkdirSync(path.join(root, "target/classes"), { recursive: true });
		writeFileSync(path.join(root, "Main.java"), SRC);
		execFileSync("javac", ["-g", "-d", "target/classes", "Main.java"], { cwd: root, stdio: "ignore" });
		const plan = (await stopPlan("java -cp target/classes Main a.csv", SRC, OUT))!;
		expect(plan.thrown).toContain("d != java.lang.Double");
		const at = readStop(execFileSync("bash", ["-c", plan.command], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))!;
		expect(at.line).toBe(5);
		expect(at.values).toContainEqual({ name: "size", value: "512.0" });
	}, 60_000);
	it("says which conversion fits the value's type", () => {
		expect(runtimeErrorHint("java.util.IllegalFormatConversionException: d != java.lang.Double")).toMatch(/`%d` where the value is a `Double`.*`%\.0f`/);
		expect(runtimeErrorHint("java.util.IllegalFormatConversionException: f != java.lang.Long")).toMatch(/a `Long`.*`%d` prints it/);
		expect(runtimeErrorHint("java.util.IllegalFormatConversionException: d != java.lang.String")).toMatch(/`%s` prints it/);
	});
});

describe("what becomes of an option after it is read", () => {
	const main = (branch: string, rest = "", declared = "String format = null;") => `public class Main {
  public static void main(String[] args) {
    ${declared}
    for (String a : args) {
      if (a.equals("--sort=size")) {
        sort = "size";
      } else if (a.equals("--format=csv")) {
        ${branch}
      }
    }
    ${rest}
  }
}`;
	it("a variable nothing reads afterwards", () => {
		expect(optionUse(main('format = "csv";', 'System.out.println(String.format("%s", a)); // format'), "--format=csv")).toEqual({ kind: "unused", line: 8, name: "format" });
	});
	it("a branch that does nothing", () => {
		expect(optionUse(main("// handled later"), "--format=csv")).toEqual({ kind: "empty", line: 7 });
		expect(optionUse(main("continue;"), "--format=csv")).toEqual({ kind: "empty", line: 7 });
	});
	it("a variable that is read, with the lines", () => {
		expect(optionUse(main('format = "csv";', 'if ("csv".equals(format)) print();'), "--format=csv")).toEqual({ kind: "used", line: 8, name: "format", uses: [11] });
	});
	it("nothing is said when another file could read it, or the form is another one", () => {
		expect(optionUse(main('format = "csv";', "", ""), "--format=csv")).toBeUndefined();
		// Skipped here and read elsewhere; a test this input does not pass; a test turned round.
		expect(optionUse(main("// later", 'if (args[0].startsWith("--format=")) print();'), "--format=csv")).toBeUndefined();
		expect(optionUse(main("// later").replace("--format=csv", "--format=F"), "--format=csv")).toBeUndefined();
		expect(optionUse(main("// later").replace("a.equals(\"--format", "!a.equals(\"--format"), "--format=csv")).toBeUndefined();
		expect(optionUse(main("setFormat(a);"), "--format=csv")).toBeUndefined();
		expect(optionUse('class Main { void m(String a) { switch (a) { case "--format=csv": break; } } }', "--format=csv")).toBeUndefined();
	});
});
