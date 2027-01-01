/**
 * Build tools and test runners as data (vscode-free): how a project that uses one is known, the commands that compile and
 * test it, what each goal proves, and how its output is read. The descriptions are the `tool` part of the rule files.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { ToolCapability, ValidationScope } from "../../harness/tools/capabilities";
import type { CapabilityEntry } from "../types";
import type { Fetch } from "./fetch";
import { pattern } from "./messages";
import type { Report } from "./report";

export interface Tool {
	id: string;
	name: string;
	/** Any of these at the project's top means the project uses it. */
	files?: readonly string[];
	/** What stands for `{run}`: the first whose file is there, else the one without a file. */
	runners?: ReadonlyArray<{ file?: string; run: string }>;
	/** The programs a command calls it by, the main one first. */
	programs: readonly string[];
	/** Compiles everything, tests included, and runs nothing. */
	compile?: string;
	/** The files that command reads, by their endings. */
	compiles?: readonly string[];
	/** The compiler is only there with this file: nothing is downloaded for a check. */
	compileNeeds?: string;
	test?: string;
	/** The project has tests to run with it only when one of these files holds this pattern. */
	testNeeds?: { file: string | readonly string[]; has: string };
	/** Runs one test: `{class}`, `{test}`, `{file}`. */
	testOne?: string;
	/** How a call says which tests to run; group 1 is what it names. */
	filter?: string;
	/** What a goal does and proves. Without `executable` it holds for every one of `programs`. */
	commands?: ReadonlyArray<Omit<CapabilityEntry, "executable" | "capability" | "scope"> & { executable?: string; capability: string; scope: string }>;
	/** Only the goals in `commands` make a call of it a check (`python3 build.py` is none). */
	ownGoals?: boolean;
	/** Calls that check something whatever the goal, or with one of these first words. */
	always?: ReadonlyArray<{ program?: string; first?: readonly string[]; why: string }>;
	compilesTests?: readonly string[];
	mainOnly?: readonly string[];
	skipsTests?: readonly string[];
	/** The folder a build writes to, and in it compiled classes and the tool's own state. */
	output?: string;
	classes?: readonly string[];
	state?: readonly string[];
	/** Its output, or a command of it, is known by this; then `{#file}` and the like in a rule stand for its `words`. */
	mark?: string;
	words?: Readonly<Record<string, string>>;
	/** Lines it writes about itself. */
	noise?: readonly string[];
	/** A run of a trace's frames that are not the project's. */
	frames?: string;
	/** What it looks like when it cannot download something, or is still at it. */
	fetch?: Fetch;
	/** How its output is read, by patterns with named groups. */
	reads?: Reads;
}

/** How one runner prints its failing tests. All patterns are read over the whole text (`(?m)` for line by line). */
export interface TestReader {
	/** The output is this runner's. */
	seen: string;
	/** Where each failing test begins. Groups: name, and cls, path, line, message. */
	start: string;
	/** Where its part ends, if before the next one begins. */
	stop?: string;
	/** Several tests with one error are named one below the other, and the error once. */
	grouped?: boolean;
	/** A part with this in it is no test of its own (a group whose tests failed). */
	skip?: string;
	/** The file the tests stand in, named once above them. Group: path. */
	file?: string;
	/** The places a part names. Groups: path, line. The first in the test's own file counts, else the first in the project. Of several
	 *  patterns the first one that finds a place counts. */
	place?: string | string[];
	/** The lines an exception went through: `at` with the groups path and line; `last` when the runner prints the innermost last. */
	raised?: { at: string; last?: boolean };
	/** What went wrong. Group: message, or said; `lines`: one line of it each time. */
	message?: string;
	lines?: string;
	/** The kind of error, printed apart from the message. Group: kind. */
	kind?: string;
	/** Two short values that were compared. Groups: expected, was. */
	values?: string;
	/** Lines below the message that say more than it: where a value came from, what differs. Group: message. */
	also?: string;
	/** Numbers of the whole run, each with one group. */
	counts: { ran?: string; passed?: string; failed?: string; errors?: string; skipped?: string };
	/** The runner's report files (JUnit's XML form), for one whose output leaves the messages out. */
	reports?: string;
	/** How it is asked for a report beside what it prints (engine/report.ts). */
	report?: Report;
}

export interface Reads {
	/** Groups: path, line, column, message, code. */
	error?: readonly string[];
	/** What an uncaught error looks like. Groups: name, message. */
	failure?: readonly string[];
	tests?: TestReader;
}

/** Whether a file is there; `*.py` and `tests/*.py` stand for any such file; a `*` for the folder, one in any folder of the project. */
const matching = (root: string, file: string): string[] => {
	if (!file.includes("*")) return existsSync(path.join(root, file)) ? [file] : [];
	const [dir, name] = [path.posix.dirname(file), path.posix.basename(file)];
	if (dir === "*") {
		try { return readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !/^(?:\..*|node_modules|venv|env|build|dist|target|out)$/.test(d.name)).flatMap((d) => matching(root, path.posix.join(d.name, name))).slice(0, 50); } catch { return []; }
	}
	const like = new RegExp(`^${name.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
	try { return readdirSync(path.join(root, dir)).filter((f) => like.test(f)).slice(0, 50).map((f) => path.posix.join(dir, f)); } catch { return []; }
};
const has = (root: string, file: string) => matching(root, file).length > 0;
const text = (root: string, file: string) => { try { return readFileSync(path.join(root, file), "utf8"); } catch { return ""; } };

export const usedIn = (tool: Tool, root: string): boolean => (tool.files ?? []).some((f) => has(root, f));
export const runnerOf = (tool: Tool, root: string): string => tool.runners?.find((r) => !r.file || has(root, r.file))?.run ?? tool.programs[0]!;
const command = (tool: Tool, root: string, what: string | undefined) => what?.replaceAll("{run}", runnerOf(tool, root));

const compiler = (tools: readonly Tool[], root: string) => tools.find((t) => t.compile && usedIn(t, root) && (!t.compileNeeds || has(root, t.compileNeeds)));
/** Whether the project's compile command reads this file; undefined when it has none. */
export const compilesFile = (tools: readonly Tool[], root: string, file: string): boolean | undefined => { const tool = compiler(tools, root); return tool && !!tool.compiles?.some((e) => file.endsWith(e)); };
export const compileCommand = (tools: readonly Tool[], root: string): string | undefined => {
	const tool = compiler(tools, root);
	return tool && command(tool, root, tool.compile);
};
export const testCommand = (tools: readonly Tool[], root: string): string | undefined => {
	const tool = tools.find((t) => t.test && usedIn(t, root) && (!t.testNeeds || [t.testNeeds.file].flat().flatMap((f) => matching(root, f)).some((f) => pattern(t.testNeeds!.has).test(text(root, f)))));
	return tool && command(tool, root, tool.test);
};

/** A folder for the harness's own inputs: in the build's output where there is one. */
export const scratchFolder = (tools: readonly Tool[], root: string): string => tools.find((t) => t.output && usedIn(t, root))?.output ?? ".kronyx/inputs";

export const entriesOf = (tool: Tool): CapabilityEntry[] =>
	(tool.commands ?? []).flatMap(({ executable, capability, scope, ...c }) => (executable ? [executable] : tool.ownGoals ? tool.programs : tool.programs.slice(0, 1)).map((e) => ({ ...c, executable: e, capability: capability as ToolCapability, scope: scope as ValidationScope })));
