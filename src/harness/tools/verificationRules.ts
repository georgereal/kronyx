import { CAPABILITY_TABLE } from "./capabilities";
/**
 * Declarative verification-semantics ledger.
 *
 * This file is the maintenance surface for shell-verification knowledge learned
 * from evals: add a tool alias, validation goal, inherently validating tool, or
 * shell operator here rather than editing classifier logic. Every row should be
 * backed by a regression test that names the observed command shape.
 */

export interface InherentVerificationRule {
	/** Executable basename, without a leading `./`. */
	executable: string;
	/** First arguments that make the executable validating. Omit when any invocation validates. */
	firstArguments?: readonly string[];
	/** Why this invocation is verification even without an explicit test/build goal. */
	rationale: string;
}

export interface ShellOperatorRule {
	/** Shell token as it appears unquoted. Longer tokens are matched first. */
	token: ";" | "\n" | "||" | "&" | "&&" | "|";
	/** Whether this operator can hide the verification command's exit status. */
	masksExit: boolean;
	/** Operators such as `;` are harmless when they are only trailing syntax. */
	requiresFollowingCommand: boolean;
	/** Eval-derived reason this classification is correct for the harness runner. */
	rationale: string;
}

export interface VerificationRules {
	/** Executable basenames recognized as build/test/check entry points. `./mvnw` and `./gradlew` are handled as invocation syntax, not separate entries. */
	executables: readonly string[];
	/** Goal words that make an invocation of one of `executables` validation-oriented. */
	validatingGoals: readonly string[];
	/** Goals that validate only when run by the named executable. */
	executableGoals: Readonly<Record<string, readonly string[]>>;
	/** Tools that validate by their nature, or when their first argument is a validating subcommand. */
	inherentlyValidating: readonly InherentVerificationRule[];
	/** Shell-control semantics after the verification executable. */
	shellOperators: readonly ShellOperatorRule[];
	/** Source-file extensions whose successful writes create a compile/test obligation. Documentation and data writes do not. */
	implementationSourceExtensions: readonly string[];
	/** Build-tool goals whose run compiles test sources too. A pass from any of these proves the test tree compiles. */
	testCompilingGoals: readonly string[];
	/** Build-tool goals that compile main sources only. A pass from one says nothing about src/test. */
	mainOnlyGoals: readonly string[];
	/** Path shapes of test sources. A successful write to one is unchecked by a main-only pass. */
	testSourcePatterns: readonly RegExp[];
	/** Flags that exclude tests from a build invocation. An acceptance command carrying one proves compilation at most — never behavior. */
	testSkippingFlags: readonly string[];
}

/** Per-executable validating goals, read from the capability table (the single source for Maven, Gradle and npm). */
function validatingGoalsFromTable(executables: readonly string[]): Readonly<Record<string, readonly string[]>> {
	return Object.fromEntries(executables.map((exe) => [exe, CAPABILITY_TABLE.filter((e) => e.executable === exe && e.validates).map((e) => e.goal.split(" ").pop()!)]));
}

export const VERIFICATION_RULES: VerificationRules = {
	executables: [
		"mvn",
		"mvnw",
		"gradle",
		"gradlew",
		"npm",
		"pnpm",
		"yarn",
		"bun",
		"npx",
		"pytest",
		"go",
		"cargo",
		"ctest",
		"vitest",
		"jest",
		"tsc",
		"eslint",
		"make",
		"cmake",
		"javac",
		"dotnet",
		"composer",
		"bundle",
		"rake",
	],
	validatingGoals: ["test", "tests", "spec", "compile", "test-compile", "build", "verify", "check", "typecheck", "lint", "package", "surefire"],
	/** Goals that validate only for one executable. `npm install` is not validation; `mvn install` runs the test phase. */
	executableGoals: validatingGoalsFromTable(["mvn", "gradle", "npm"]),
	inherentlyValidating: [
		{ executable: "pytest", rationale: "pytest always executes tests" },
		{ executable: "ctest", rationale: "ctest always executes tests" },
		{ executable: "vitest", rationale: "vitest always executes tests" },
		{ executable: "jest", rationale: "jest always executes tests" },
		{ executable: "tsc", rationale: "tsc typechecks even without an explicit goal word" },
		{ executable: "eslint", rationale: "eslint validates lint correctness" },
		{ executable: "javac", rationale: "javac compiles sources" },
		{ executable: "go", firstArguments: ["test"], rationale: "go test is inherently validating" },
		{ executable: "cargo", firstArguments: ["test", "check"], rationale: "cargo test/check are inherently validating" },
	],
	shellOperators: [
		{ token: "&&", masksExit: false, requiresFollowingCommand: true, rationale: "failure-closed: the right side runs only after success" },
		{ token: "||", masksExit: true, requiresFollowingCommand: true, rationale: "a succeeding fallback can turn a failed verification into exit 0" },
		{ token: "|", masksExit: false, requiresFollowingCommand: true, rationale: "the harness runner enables pipefail, so pipelines preserve verification failure" },
		{ token: ";", masksExit: true, requiresFollowingCommand: true, rationale: "a sequence exits with the last command, hiding an earlier verification failure" },
		{ token: "\n", masksExit: true, requiresFollowingCommand: true, rationale: "a multi-line script exits with the last command, hiding an earlier verification failure" },
		{ token: "&", masksExit: true, requiresFollowingCommand: true, rationale: "backgrounding detaches verification failure from the shell result" },
	],
	implementationSourceExtensions: ["java", "js", "jsx", "ts", "tsx", "mts", "cts", "kt", "kts", "py", "go", "rs", "c", "cc", "cpp", "cxx", "h", "hpp", "cs", "rb", "php", "swift", "scala", "sql"],
	testCompilingGoals: ["test", "test-compile", "testCompile", "compileTestJava", "testClasses", "verify", "package", "install", "integration-test", "build", "check", "assemble"],
	// Maven `compile` and Gradle `compileJava` stop at src/main. Verified by eval r10 (csv-nemotron): a
	// test file was edited through 27 turns of green `mvn -q compile` runs while every test error stayed.
	mainOnlyGoals: ["compile", "compileJava"],
	testSourcePatterns: [/(^|\/)src\/test\//, /(^|\/)(tests?|__tests__)\//, /(Tests?|Spec)\.(java|kt|scala)$/, /\.(test|spec)\.[cm]?[jt]sx?$/],
	testSkippingFlags: ["-DskipTests", "-Dmaven.test.skip=true", "-Dskip.tests", "-x test", "--skipTests", "--tests=none"],
};
