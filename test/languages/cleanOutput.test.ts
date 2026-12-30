/** What is unnecessary in a build tool's output: its lines about itself, an error it lists twice, library frames. */
import { describe, expect, it } from "vitest";
import { limitOutput } from "../../src/context/ingest/commandOutput";
import { cleanOutput } from "../../src/languages/java/cleanOutput";

const FILES = ["src/main/java/com/x/Parser.java", "src/test/java/com/x/ParserTest.java"];
const WS = "/private/var/folders/ab/T/ws-1";
const clean = (output: string, command = "mvn -q test", files = FILES) => cleanOutput(command, output, files);

describe("a stack trace", () => {
	const TRACE = `Exception in thread "main" java.lang.IllegalStateException: cannot read a.csv
on two lines
	at com.x.Parser.read(Parser.java:40)
	at java.base/java.util.ArrayList.forEach(ArrayList.java:1597)
	at java.base/java.util.stream.X.run(X.java:3)
	at com.x.Parser.main(Parser.java:12)
Caused by: java.lang.NumberFormatException: For input string: "512KB"
	at java.base/java.lang.NumberFormatException.forInputString(NumberFormatException.java:67)
	at java.base/java.lang.Long.parseLong(Long.java:709)
	at java.base/java.lang.Long.parseLong(Long.java:832)
	at com.x.Parser.size(Parser.java:55)
	... 3 more`;
	it("keeps the message, every cause, the project's frames and the library call the project made", () => {
		expect(clean(TRACE, "java -cp target/classes com.x.Parser a.csv")).toBe(`Exception in thread "main" java.lang.IllegalStateException: cannot read a.csv
on two lines
	at com.x.Parser.read(Parser.java:40)
	at java.base/java.util.stream.X.run(X.java:3)
	at com.x.Parser.main(Parser.java:12)
	… 1 library frame left out
Caused by: java.lang.NumberFormatException: For input string: "512KB"
	at java.base/java.lang.Long.parseLong(Long.java:832)
	at com.x.Parser.size(Parser.java:55)
	… 2 library frames left out`);
	});
	it("with nothing of the project in it, shows where it was thrown", () => {
		const out = clean(`java.io.IOException: gone\n${Array.from({ length: 9 }, (_, i) => `\tat org.apache.poi.A.m${i}(A.java:${i})`).join("\n")}`);
		expect(out.split("\n")).toHaveLength(5);
		expect(out).toContain("A.m0(");
		expect(out).toContain("6 library frames left out");
	});
	it("while the project's packages are not known, a frame that may be its own stays", () => {
		expect(clean("X\n\tat com.acme.Tool.run(Tool.java:3)\n\tat org.junit.A.b(A.java:1)", undefined, [])).toBe("X\n\tat com.acme.Tool.run(Tool.java:3)\n\t… 1 library frame left out");
	});
});

describe("Maven's output", () => {
	const err = (l: number, symbol: string, prefix = "") => [`[ERROR] ${WS}/src/main/java/com/x/Parser.java:[${l},9] cannot find symbol`, `${prefix}  symbol:   ${symbol}`];
	it("each error once, by its workspace path, without the tool's lines about itself", () => {
		const out = clean(["[INFO] Scanning for projects...", "[INFO] ", "[INFO] --- compiler:3.13.0:compile (default-compile) @ x ---", "[ERROR] COMPILATION ERROR : ", ...err(5, "variable a"), ...err(9, "variable b"), "[INFO] BUILD FAILURE", "[INFO] Total time:  0.6 s", "[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.13.0:compile (default-compile) on project x: Compilation failure: Compilation failure: ", ...err(5, "variable a", "[ERROR] "), ...err(9, "variable b", "[ERROR] "), "[ERROR] -> [Help 1]", "[ERROR] Re-run Maven using the -X switch to enable full debug logging.", "[ERROR] [Help 1] http://cwiki.apache.org/x"].join("\n"));
		expect(out.split("\n")).toEqual(["[ERROR] COMPILATION ERROR : ", "[ERROR] src/main/java/com/x/Parser.java:[5,9] cannot find symbol", "  symbol:   variable a", "[ERROR] src/main/java/com/x/Parser.java:[9,9] cannot find symbol", "  symbol:   variable b", "[INFO] BUILD FAILURE"]);
	});
	it("a second listing that says more stays", () => {
		const out = clean([...err(5, "variable a"), ...err(5, "method b()", "[ERROR] ")].join("\n"));
		expect(out).toContain("variable a");
		expect(out).toContain("method b()");
	});
	it("a failure that is not in the code is kept with its reason", () => {
		const line = "[ERROR] Failed to execute goal on project x: Could not resolve dependencies for project a:b:jar:1: gone";
		expect(clean(`${line} -> [Help 1]`)).toBe(line);
	});
	it("the summary names a failing test without repeating the rest of its message", () => {
		const message = "rows: stdout=a,1\nb,2\n ==> expected: <3> but was: <4>";
		const out = clean(`[ERROR] com.x.ParserTest.rows <<< FAILURE!\n${message}\n[ERROR] Failures: \n[ERROR]   ParserTest.rows:9 ${message}\n[ERROR]   ParserTest.other:12 not above\nbut here`);
		expect(out).toBe(`[ERROR] com.x.ParserTest.rows <<< FAILURE!\n${message}\n[ERROR] Failures: \n[ERROR]   ParserTest.rows:9 rows: stdout=a,1 … ==> expected: <3> but was: <4>\n[ERROR]   ParserTest.other:12 not above\nbut here`);
	});
	it("a path the program printed stays, also of a file the project has", () => {
		const said = `[ERROR] ${WS}/src/main/java/com/x/Parser.java:[5,9] bad\n/var/T/junit1/a.csv:3: bad size in ${WS}/a.csv`;
		expect(clean(said, undefined, [...FILES, "a.csv"])).toBe(`[ERROR] src/main/java/com/x/Parser.java:[5,9] bad\n/var/T/junit1/a.csv:3: bad size in ${WS}/a.csv`);
	});
	it("what a test or the program printed is never touched", () => {
		const said = "[ERROR] com.x.ParserTest.rows -- Time elapsed: 0.1 s <<< FAILURE!\norg.opentest4j.AssertionFailedError: rows: stdout=Building x 1\nTotal time: 3\n-----\n ==> expected: <3> but was: <4>";
		expect(clean(said)).toBe(said);
	});
});

describe("every other output", () => {
	it("another tool's command comes back as it is", () => {
		const text = "[INFO] Scanning for projects...\n\tat java.base/java.util.X.y(X.java:1)";
		for (const command of ["cat build.log", "npm test", "python3 run.py", "ls"]) expect(clean(text, command)).toBe(text);
	});
	it("only a runaway one is cut, and says so", () => {
		expect(limitOutput("a\n".repeat(20_000))).toBe("a\n".repeat(20_000));
		expect(limitOutput(`first\n${"x\n".repeat(50_000)}last`)).toMatch(/^first\n[\s\S]*characters left out here[\s\S]*\nlast$/);
	});
});
