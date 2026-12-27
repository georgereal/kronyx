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

import { LANGUAGE_COMMANDS } from "../../languages/commands";
import type { CapabilityEntry } from "../../languages/types";

export type { CapabilityEntry } from "../../languages/types";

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

export const CAPABILITY_TABLE: readonly CapabilityEntry[] = [
	// ---- each language's own build tools (src/languages) ----
	...LANGUAGE_COMMANDS,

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
