/**
 * A surefire run whose JVM ended before the tests reported (vscode-free). Maven says "The forked VM terminated without
 * properly saying goodbye", which nothing else in the output explains: a test called code that calls `System.exit`,
 * and that ends the test JVM too. In the csv-input run of 2026-12-27 the first "error" quoted was a Log4j banner and the
 * web research a Spring Boot bug; the model needed 9,000 characters of reasoning to see it.
 */
export function testProcessDied(output: string): string | undefined {
	if (!/forked VM terminated without (?:properly )?saying (?:properly )?goodbye|The forked VM terminated|SurefireBooterForkException/i.test(output)) return undefined;
	const crashed = [...new Set([...output.matchAll(/^\[ERROR\]\s+((?:[a-z_]\w*\.)+[A-Z]\w*)\s*$/gm)].map((m) => m[1]!.split(".").pop()!))];
	return `The test process ended before ${crashed.length ? crashed.join(", ") : "the tests"} could report: a test most likely calls code that calls System.exit, which ends the test JVM as well. Do not call that code inside a test. Test the class that does the work directly, and test the exit code by starting the program as its own process (ProcessBuilder) and reading exitValue() after waitFor().`;
}
