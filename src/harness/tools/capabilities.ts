/**
 * Capability table for build-tool invocations: what each goal can actually do.
 *
 * The verification ledger (verificationRules.ts) decides whether a shell call is a
 * build/test check. This table is the audit of that decision, one entry per goal, so
 * a goal word can never be classified by pattern alone (measured 2026-12-21:
 * `mvn dependency:build-classpath` matched the goal `build` and a classpath lookup was
 * recorded as a failed verification).
 *
 * `validates`: a pass proves something about the workspace's code (true) or nothing
 *   about behavior (false). The classifier must agree with this for every entry.
 * `scope`: what a passing run proves — `tests` (behavior), `test-compile` (test sources
 *   compile), `main-compile` (main sources compile), `style` (lint/format rules), or
 *   `none`.
 */

export type ToolCapability =
	| "test" // runs the test suite
	| "compile" // compiles sources (no tests)
	| "check" // runs verification rules (lint, static analysis) without tests
	| "package" // produces an artifact
	| "resolve" // resolves or prints dependencies; reads only
	| "read" // prints information; changes nothing
	| "search" // searches file contents or the tree; changes nothing
	| "run" // runs a program or script whose output is information
	| "mutate" // changes files, the local cache or a remote
	| "none"; // lifecycle phase or unknown purpose; not a verdict

export type ValidationScope = "tests" | "test-compile" | "main-compile" | "style" | "none";

export interface CapabilityEntry {
	/** Executable basename, e.g. `mvn`. */
	executable: string;
	/** The goal as it appears after the executable: a Maven goal/phase, a Gradle task, or the npm subcommand (`test`, `run build`). */
	goal: string;
	capability: ToolCapability;
	validates: boolean;
	scope: ValidationScope;
	/** Why this entry is classified this way — the reason to keep it when a future change is tempting. */
	note: string;
}

export const CAPABILITY_TABLE: readonly CapabilityEntry[] = [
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

	// ---- npm: scripts and subcommands ----
	{ executable: "npm", goal: "test", capability: "test", validates: true, scope: "tests", note: "Runs the package's test script." },
	{ executable: "npm", goal: "run test", capability: "test", validates: true, scope: "tests", note: "Runs the test script by name." },
	{ executable: "npm", goal: "run build", capability: "compile", validates: true, scope: "main-compile", note: "Runs the build script. Treated as validation like `compile`; a build script that only bundles proves compilation, not behavior." },
	{ executable: "npm", goal: "run lint", capability: "check", validates: true, scope: "style", note: "Runs the lint script." },
	{ executable: "npm", goal: "run typecheck", capability: "check", validates: true, scope: "main-compile", note: "Runs the typecheck script." },
	{ executable: "npm", goal: "run start", capability: "run", validates: false, scope: "none", note: "Starts the application." },
	{ executable: "npm", goal: "install", capability: "mutate", validates: false, scope: "none", note: "Changes node_modules." },
	{ executable: "npm", goal: "ci", capability: "mutate", validates: false, scope: "none", note: "Reinstalls node_modules from the lockfile." },
	{ executable: "npm", goal: "ls", capability: "resolve", validates: false, scope: "none", note: "Lists installed packages." },
	{ executable: "npm", goal: "outdated", capability: "resolve", validates: false, scope: "none", note: "Lists outdated packages." },
];

/** Entries for one executable. */
export function capabilityEntries(executable: string): readonly CapabilityEntry[] {
	return CAPABILITY_TABLE.filter((entry) => entry.executable === executable);
}

/**
 * Unix commands: none of them validates code, so none may open a verification. Their capability
 * decides what the shell tool reports and which steering they belong to (reads, searches, writes).
 * `writes`: the command can change files (the workspace observer still reports the actual change).
 */
export interface UnixCommandEntry {
	name: string;
	capability: ToolCapability;
	writes: boolean;
	note: string;
}

export const UNIX_COMMANDS: readonly UnixCommandEntry[] = [
	{ name: "cat", capability: "read", writes: false, note: "Prints file contents." },
	{ name: "head", capability: "read", writes: false, note: "Prints the start of a file." },
	{ name: "tail", capability: "read", writes: false, note: "Prints the end of a file." },
	{ name: "less", capability: "read", writes: false, note: "Pages through a file." },
	{ name: "wc", capability: "read", writes: false, note: "Counts lines, words and bytes." },
	{ name: "ls", capability: "read", writes: false, note: "Lists directory contents." },
	{ name: "file", capability: "read", writes: false, note: "Identifies file types." },
	{ name: "stat", capability: "read", writes: false, note: "Shows file metadata." },
	{ name: "diff", capability: "read", writes: false, note: "Compares two files." },
	{ name: "du", capability: "read", writes: false, note: "Reports disk usage." },
	{ name: "pwd", capability: "read", writes: false, note: "Prints the working directory." },
	{ name: "which", capability: "read", writes: false, note: "Locates an executable." },
	{ name: "env", capability: "read", writes: false, note: "Prints the environment (may contain secrets; never echoed to the model)." },
	{ name: "date", capability: "read", writes: false, note: "Prints the time." },
	{ name: "grep", capability: "search", writes: false, note: "Searches file contents." },
	{ name: "rg", capability: "search", writes: false, note: "Searches file contents." },
	{ name: "ag", capability: "search", writes: false, note: "Searches file contents." },
	{ name: "find", capability: "search", writes: false, note: "Searches the tree; `-delete` and `-exec` can change files." },
	{ name: "sort", capability: "read", writes: false, note: "Sorts lines; `-o` writes a file." },
	{ name: "uniq", capability: "read", writes: false, note: "Filters repeated lines." },
	{ name: "awk", capability: "read", writes: false, note: "Processes text; `system()` can run anything." },
	{ name: "sed", capability: "read", writes: true, note: "Edits streams; `-i` rewrites files in place." },
	{ name: "cut", capability: "read", writes: false, note: "Extracts columns." },
	{ name: "tr", capability: "read", writes: false, note: "Translates characters." },
	{ name: "xargs", capability: "run", writes: true, note: "Runs its argument command for each input item." },
	{ name: "tee", capability: "mutate", writes: true, note: "Writes its input to files." },
	{ name: "echo", capability: "none", writes: false, note: "Prints text; an exit echo is read by reportedExit." },
	{ name: "printf", capability: "none", writes: false, note: "Prints text." },
	{ name: "true", capability: "none", writes: false, note: "Exits 0." },
	{ name: "false", capability: "none", writes: false, note: "Exits 1." },
	{ name: "sleep", capability: "none", writes: false, note: "Waits." },
	{ name: "cd", capability: "none", writes: false, note: "Changes directory for the rest of the command." },
	{ name: "export", capability: "none", writes: false, note: "Sets environment variables." },
	{ name: "timeout", capability: "run", writes: false, note: "Runs its argument command with a time limit; the wrapped command is classified separately." },
	{ name: "mkdir", capability: "mutate", writes: true, note: "Creates directories." },
	{ name: "touch", capability: "mutate", writes: true, note: "Creates or updates file timestamps." },
	{ name: "cp", capability: "mutate", writes: true, note: "Copies files; the destination is a write target." },
	{ name: "mv", capability: "mutate", writes: true, note: "Moves files; the destination is a write target." },
	{ name: "rm", capability: "mutate", writes: true, note: "Deletes files." },
	{ name: "chmod", capability: "mutate", writes: true, note: "Changes file modes." },
	{ name: "ln", capability: "mutate", writes: true, note: "Creates links." },
	{ name: "curl", capability: "run", writes: false, note: "Fetches a URL; network access goes through the network policy." },
	{ name: "wget", capability: "run", writes: true, note: "Downloads a URL to disk." },
	{ name: "git", capability: "read", writes: false, note: "Version-control subcommands vary; `status`, `diff`, `log` read, `checkout`, `reset`, `commit` mutate. Not a verification." },
];
