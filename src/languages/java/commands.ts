/** What Java's build commands prove (vscode-free). */
import type { CapabilityEntry } from "../types";

export const JAVA_COMMANDS: readonly CapabilityEntry[] = [
	// ---- javac: compiles the sources it is given (no goal word; the table key is `compile`) ----
	{ executable: "javac", goal: "compile", capability: "compile", validates: true, scope: "main-compile", note: "Compiles the sources named on the line. Proves they compile, not that behavior is right; a test source named in the line also compiles, otherwise tests are unchecked." },

	// ---- Maven: lifecycle phases and plugin goals ----
	{ executable: "mvn", goal: "test", capability: "test", validates: true, scope: "tests", note: "Runs the test phase (main and test compile first)." },
	{ executable: "mvn", goal: "verify", capability: "test", validates: true, scope: "tests", note: "Runs the verify phase, which includes tests and integration checks." },
	{ executable: "mvn", goal: "integration-test", capability: "test", validates: true, scope: "tests", note: "Runs integration tests." },
	{ executable: "mvn", goal: "install", capability: "test", validates: true, scope: "tests", note: "Runs the full lifecycle including tests, then writes to the local repository." },
	{ executable: "mvn", goal: "package", capability: "package", validates: true, scope: "tests", note: "Runs tests as part of packaging unless they are skipped." },
	{ executable: "mvn", goal: "compile", capability: "compile", validates: true, scope: "main-compile", note: "Compiles main sources only. A pass says nothing about src/test." },
	{ executable: "mvn", goal: "test-compile", capability: "compile", validates: true, scope: "test-compile", note: "Compiles test sources, so it proves the test tree builds." },
	{ executable: "mvn", goal: "validate", capability: "none", validates: false, scope: "none", note: "Validate phase checks the POM only; no code is compiled." },
	{ executable: "mvn", goal: "clean", capability: "mutate", validates: false, scope: "none", note: "Deletes the target directory." },
	{ executable: "mvn", goal: "surefire:test", capability: "test", validates: true, scope: "tests", note: "Runs surefire directly, without a lifecycle phase." },
	{ executable: "mvn", goal: "checkstyle:check", capability: "check", validates: true, scope: "style", note: "Fails on style violations." },
	{ executable: "mvn", goal: "dependency:build-classpath", capability: "resolve", validates: false, scope: "none", note: "Writes the classpath to a file. Its exit code says nothing about the code." },
	{ executable: "mvn", goal: "dependency:tree", capability: "resolve", validates: false, scope: "none", note: "Prints the dependency tree." },
	{ executable: "mvn", goal: "help:evaluate", capability: "read", validates: false, scope: "none", note: "Evaluates a POM expression." },
	{ executable: "mvn", goal: "exec:java", capability: "run", validates: false, scope: "none", note: "Runs a program; its output is information." },

	// ---- Gradle: tasks ----
	{ executable: "gradle", goal: "test", capability: "test", validates: true, scope: "tests", note: "Runs the test task." },
	{ executable: "gradle", goal: "check", capability: "check", validates: true, scope: "tests", note: "Runs all verification tasks, including tests." },
	{ executable: "gradle", goal: "build", capability: "package", validates: true, scope: "tests", note: "Assembles and checks, including tests." },
	{ executable: "gradle", goal: "compileJava", capability: "compile", validates: true, scope: "main-compile", note: "Compiles main sources only." },
	{ executable: "gradle", goal: "compileTestJava", capability: "compile", validates: true, scope: "test-compile", note: "Compiles test sources." },
	{ executable: "gradle", goal: "assemble", capability: "package", validates: false, scope: "none", note: "Produces artifacts without running tests." },
	{ executable: "gradle", goal: "clean", capability: "mutate", validates: false, scope: "none", note: "Deletes build outputs." },
	{ executable: "gradle", goal: "dependencies", capability: "resolve", validates: false, scope: "none", note: "Prints the dependency graph." },
	{ executable: "gradle", goal: "tasks", capability: "read", validates: false, scope: "none", note: "Lists tasks." },
	{ executable: "gradle", goal: "run", capability: "run", validates: false, scope: "none", note: "Runs the application." },
];
