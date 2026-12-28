/**
 * What the harness asks a language (vscode-free). Shared code never names a language: it asks `languageOf` (index.ts)
 * and does without what the answer leaves out. Every capability is optional. A missing one means the harness stays
 * silent on that point; it never guesses.
 */
import type { ToolCapability, ValidationScope } from "../harness/tools/capabilities";

export interface SyntaxResult {
	/** How many errors the parser reports. */
	count: number;
	/** The first one: its 1-based line and the parser's words. */
	line?: number;
	error?: string;
}
/** One result per text, in order; undefined when the parser is not installed. It reads text only and runs nothing of
 *  the project. */
export type SyntaxCheck = (texts: readonly string[]) => Promise<SyntaxResult[] | undefined>;

/** A fact about code that compiles, or nearly does, which the compiler's message leaves out. */
export interface CodeFinding {
	path: string;
	line: number;
	/** filled-unread: a collection only ever added to. updated-unread: a variable only ever changed. no-method: a call to
	 *  a method its receiver does not have. */
	kind: "filled-unread" | "updated-unread" | "no-method";
	name: string;
	type?: string;
	members?: string[];
	lines?: number[];
}

/** One error of a failed build. */
export interface BuildError {
	path: string;
	line: number;
	column: number;
	message: string;
	/** What the compiler prints under the error, by its label (javac: symbol, location, required, found, cause). */
	detail: Record<string, string>;
}

/** What a build error means, and the edit that fixes it. */
export interface BuildHint {
	/** Workspace-relative path the error names. */
	path: string;
	line: number;
	/** The compiler's own message, as reported. */
	error: string;
	/** What it means and what to change, one or two sentences. */
	fix: string;
	/** Other lines of the same file the same fix covers (one missing import, used on several lines). */
	also?: number[];
	/** The erroring line as it is now, trimmed, so the fix can be made without reading the file. */
	source?: string;
}

export interface SourceExcerpt {
	path: string;
	/** 1-based line of `lines[0]`. */
	from: number;
	lines: string[];
}

/** Reads a workspace file as it is now. */
export type ReadText = (path: string) => string | undefined;

/** What a command of a build tool does, and whether its exit code proves anything. */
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

/** A line with one certain correction. */
export interface LineFix {
	line: string;
	/** The words that were wrong. */
	bad: string[];
	/** Only one reading is possible, so the harness writes the corrected line itself. Else it is only shown. */
	certain: boolean;
}

export interface StopPlan { command: string }

/** A run stopped where it gave up: the line, its method, and the variables in scope there. */
export interface StopValues { line: number; method: string; values: Array<{ name: string; value: string }> }

export interface Language {
	id: string;
	/** As written in a message to the model. */
	name: string;
	/** Source file extensions, with the dot. */
	extensions: readonly string[];
	/** Parses text. Without it an edit is written as sent. */
	syntax?: SyntaxCheck;
	/** A line the parser cannot read, corrected. `source` is the whole file. */
	fixLine?(line: string, source: string): LineFix | undefined;
	/** The text with this import line among its imports; unchanged when it has it, or the name comes from elsewhere. */
	addImport?(text: string, statement: string): string;
	/** Reads the files with the language's own tools, after a build. Undefined when they are not there or did not finish. */
	inspect?(root: string, files: readonly string[]): Promise<CodeFinding[] | undefined>;
	/** What a failed build says, and what it means. */
	build?: {
		errors(output: string): BuildError[];
		/** Read from the source alone, at most `max`. An error no rule explains is left out. */
		hints(output: string, readText: ReadText, max?: number): BuildHint[];
		/** The same, with the project's other sources and its libraries looked up. */
		hintsIn(root: string, output: string, readText: ReadText, max: number, sources: readonly string[]): Promise<BuildHint[]>;
		/** The lines the errors touch, as the files are now, with `extra` lines by path. */
		excerpts(output: string, readText: ReadText, extra?: Readonly<Record<string, readonly number[]>>): SourceExcerpt[];
		/** Import lines for the standard classes the errors name. */
		missingImports(output: string): string[];
		/** Facts about the errors that need the workspace (what a called method declares it throws). */
		facts?(root: string, output: string): Promise<string[]>;
	};
	/** A sentence for each collection the text fills and never reads. */
	unread?(path: string, text: string): string[];
	project?: {
		/** What the build file says, and the command that runs the tests. */
		facts(root: string): { text: string; command: string } | undefined;
		/** Runs the program with its dependencies; arguments go at the end. */
		runCommand(root: string, files: readonly string[]): string | undefined;
	};
	/** The declarations in a source, one line each. */
	outline?(lines: readonly string[]): string[];
	/** What a test file holds: its tests and helpers, on one line. */
	testOutline?(text: string): string;
	/** What a class that must stay unchanged offers other code. */
	unchangedApi?(path: string, text: string): string | undefined;
	tests?: {
		/** The names of the tests in a source text. */
		names(source: string): string[];
		/** Why a test run ended without a result for every test, and what to change. */
		died?(output: string): string | undefined;
		/** Why a test file cannot see what the program prints, and what to change. */
		blind?(source: string): string | undefined;
		/** Where the tests of a production file go. */
		fileFor(codePath: string): string | undefined;
	};
	program?: {
		/** Runs a failing command again so that it stops where the program gave up. */
		stopPlan?(command: string, text: string, output: string): Promise<StopPlan | undefined>;
		/** What the stopped run said its variables held. */
		readStop?(output: string): StopValues | undefined;
		/** The source runs other code and reads back what it prints. */
		capturesOutput?(source: string): boolean;
		/** The program a command starts, by the name its source file has (`java -cp x com.t.Main a.csv` is `Main`). */
		startedBy(command: string): string | undefined;
		/** The file that holds the project's program. */
		entryFile(root: string, files: readonly string[]): string | undefined;
	};
}
