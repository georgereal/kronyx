/**
 * The project's own test command, read from its build files (vscode-free). Used when a run wrote
 * code but its board carries no command acceptance: the harness, not the model, runs the tests
 * before the run may stop (csv-solar-v20: a completed run with no harness verdict at all).
 */
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";

/** The compile-only command for JVM projects: the cheap build check the harness runs after each Java edit. */
export function detectProjectCompileCommand(root: string): string | undefined {
	const has = (name: string) => existsSync(path.join(root, name));
	// test-compile also compiles the test sources: a broken test file is invisible to `compile` alone
	// (adv-nemotron-v3 T28–T34: the post-edit check passed on ExcelReaderTest, then mvn test failed on it).
	if (has("pom.xml")) return "mvn -q test-compile";
	if (has("build.gradle") || has("build.gradle.kts")) return has("gradlew") ? "./gradlew compileJava compileTestJava -q" : "gradle compileJava compileTestJava -q";
	return undefined;
}

/** The test command for the build tool whose file sits in `root`, or undefined when none is known. */
export function detectProjectTestCommand(root: string): string | undefined {
	const has = (name: string) => existsSync(path.join(root, name));
	if (has("pom.xml")) return "mvn -q test";
	if (has("build.gradle") || has("build.gradle.kts")) return has("gradlew") ? "./gradlew test" : "gradle test";
	if (has("Cargo.toml")) return "cargo test";
	if (has("go.mod")) return "go test ./...";
	if (has("package.json")) {
		try {
			const scripts = (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts ?? {};
			const test = scripts.test;
			// The npm default placeholder ("echo \"Error: no test specified\"") is not a test suite.
			if (test && !/no test specified/.test(test)) return "npm test";
		} catch {
			return undefined;
		}
	}
	return undefined;
}
