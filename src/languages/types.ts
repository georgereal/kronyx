/**
 * What the harness asks a language (vscode-free). Shared code never names a language: it asks `languageOf` (index.ts)
 * and does without what the answer leaves out. Every capability is optional. A missing one means the harness stays
 * silent on that point; it never guesses.
 */
import type { Declares } from "./engine/doubles";
import type { Watched } from "./engine/watch";
import type { Packages } from "./engine/packages";
import type { FollowedCall } from "./engine/follow";
import type { Guide } from "./engine/guide";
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
	 *  a method its receiver does not have. result-unread: a list, map or array holds what a method of the project returns (`type`
	 *  is that method) and nothing reads it. assigned-unread: a variable is set and nothing reads it (`members`: the
	 *  setters of its name that nothing in the file calls). param-lost: a method (`type`) changes a number or text it was
	 *  given, and nothing in it reads the result: the caller's variable keeps its old value. one-match: a loop over
	 *  a whole text's matches whose pattern ends in `$`, so it runs once (`type`: the pattern as it must be compiled;
	 *  `lines`: the loop). no-else: an if / else-if chain compares one variable with the texts in `members` and has no last
	 *  `else` (`lines`: its first and last line). no-impl: a class, a constant of an enum or an anonymous body (`type`: class, constant or
	 *  body) that owes the methods in `members`. no-override: a method marked as overriding one, which nothing above its
	 *  class declares (`type`: the types above it, `members`: what they do declare). result-dropped: the calls of a method on
	 *  `lines` keep nothing of the list it makes, fills and returns (`type`: `rows:12` when that list, made on line 12, has the
	 *  name of a field, else empty). hides-field: a local variable on `line` has the name of a field of its class, and one of
	 *  the two is filled on `lines` while only the other is read (`type`: which one is filled, `field` or `local`, the field's
	 *  line, the local's method, and `apart` when that method cannot reach the field). */
	kind: "filled-unread" | "updated-unread" | "result-unread" | "assigned-unread" | "param-lost" | "one-match" | "no-else" | "no-method" | "no-impl" | "no-override" | "result-dropped" | "hides-field";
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

/** One edit of a fix: `was` on that line becomes `now`, or `now` goes above the line. */
export interface FixPart { path: string; line: number; was: string; now: string; before?: true }

/** What a run knows of its sources that the files no longer show. */
export interface SourcePast {
	/** Types an edit of the run took out, as they last stood. */
	types: ReadonlyArray<{ name: string; path: string; source: string; nested: boolean }>;
	/** Import lines that turned out to name another class than the code uses. */
	refused: readonly string[];
	/** A file as it was when the project last built (or before the run): what is not in it is new. */
	green?: (path: string) => string | undefined;
	/** A file as it was before the model's last edit of it. */
	before?: (path: string) => string | undefined;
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
	/** The edits of a fix that takes several, as they were compiled: one of them alone can compile and be wrong. */
	parts?: FixPart[];
	/** The erroring line as it is now, trimmed, so the fix can be made without reading the file. */
	source?: string;
	/** The fix only explains the compiler's message in general; anything read from this code replaces it. Not logged. */
	general?: true;
	/** What the fix rests on: compiled in a copy, or only read from the message and the code. */
	basis?: "compiled" | "read";
	/** The error shows up only once the others are mended. */
	behind?: true;
}

/** What a build's exact edits come to when they are made together in a copy (engine/settle.ts). */
export interface Together { builds: boolean; left?: Array<{ path: string; line: number; message: string }>; /** Errors of other files, there before and after. */ elsewhere?: number }

/** A compiler that is asked again and again about changed texts of a project; nothing is written. */
export interface CheckSession {
	files: readonly string[];
	/** The text with these imports and every line on its number. */
	withImports(text: string, imports: readonly string[]): string;
	/** The compiler's output for the project with these files changed; undefined when it can not say. */
	errors(changed: ReadonlyMap<string, string>): Promise<string | undefined>;
	/** What the language says of such an output, for the files as they are in the copy. */
	hints(output: string, read: ReadText): BuildHint[] | Promise<BuildHint[]>;
	close(): void;
}

/** A build error put right by the harness: the whole new text of one file, and what was done, in words. */
export interface FileRepair {
	path: string;
	text: string;
	said: string;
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

/** The method a plan's later tasks get their data from. */
export interface SharedMethod {
	/** As the plan wrote it. */
	text: string;
	returns: string;
	name: string;
}

/** What became of it: not written, out of the program's reach, written but not called by the program, or in use. */
export interface SharedState {
	status: "missing" | "private" | "unused" | "ok";
	/** The method found, which may go by another name. */
	name?: string;
	path?: string;
	line?: number;
}

/** One start of the program by a test: its arguments, the small files they name, and what it printed on each stream. */
export interface StartedProgram { args: string[]; files: Array<{ name: string; text: string }>; stdout: string; stderr: string }

/** The lines of the project's code a failing test reached, with their values, ready to show; and their numbers by file. `calls`: the whole record the
 *  text was chosen from. */
export interface Followed { text: string; lines: Record<string, number[]>; calls?: FollowedCall[] }
/** The command that runs the test again and records it; `read` gives what it wrote, once. `lost`, after `read`: there was no whole record,
 *  as on a busy machine, so another try with more time can still give one. */
export interface FollowPlan { command: string; read(): Followed | undefined; lost?(): boolean }

/** One frame of a process that does not end, the innermost first; or what it stays open for when no code runs. */
export interface StandFrame { path: string; line: number; name?: string }
export interface Standing { frames: StandFrame[]; waitsFor?: string }

/** The helper of a test file that writes a file a test hands the program: its lines, the call, and the values the call gives
 *  it when all of them are written out. */
export interface InputWriter { method: string; from: number; to: number; line: number; call: string; given?: string[] }

/** The test method around a failing line, the files its text names, and what the assertion there asks for: a text the output
 *  has to hold (`not`: must not), or a number of lines. `said`: the start of the assertion's own message. */
export interface TestAssertion {
	from: number;
	to: number;
	files: string[];
	said?: string;
	text?: string;
	not?: boolean;
	/** The message holds the very output the text was looked for in, not another stream. */
	shown?: boolean;
	count?: number;
}

/** `thrown`: the run ended with an exception nobody caught, and stops at the line its stack trace names. */
export interface StopPlan { command: string; thrown?: string }

/** What the program does with an option it is given: a branch that does nothing, a variable nothing reads afterwards, or one
 *  that is read on these lines. */
export interface OptionUse { kind: "empty" | "unused" | "used"; line: number; name?: string; uses?: number[] }

/** What a run should have printed and how it should have ended. */
export interface TraceWanted { lines: readonly string[]; exact?: boolean; /** Parts of lines that did print as they should. */ fine?: readonly string[]; exit?: "zero" | "nonzero"; exitCode?: number }

/** A run stopped where it gave up: the line, its method, and the variables in scope there. */
export interface StopValues { line: number; method: string; values: Array<{ name: string; value: string }> }

/** Why a run gave up holding nothing: the empty variable its last condition tests, and where that came from. */
export interface EmptyOrigin {
	/** As the condition names it (`result.rows`). */
	name: string;
	/** The line that gave it its value. */
	line: number;
	/** The project's method it came from, and where that is. */
	call?: string;
	path?: string;
	declared?: number;
	/** Else the lines meant to fill it. */
	fills?: number[];
}

/** A test that starts the program as a process. `args`: what the program gets, when all of it is written out. `nameless`:
 *  the command names no program; `line` holds the class path it has to follow, `add` is the text, `own` a line of its own.
 *  `wants`: the texts the test looks for in what is printed. */
export interface TestLaunch { test: string; args?: string[]; nameless?: { method: string; line: number; add: string; own: boolean };
	/** The command is the arguments alone, with nothing that runs the program in front: the first one is started itself. */
	noRuntime?: { method: string; line: number; first: string; add: string };
	wants: string[] }

/** A place on a value's way to the output that puts it in a type too small for it, and that line corrected. */
export interface NarrowPlace { path: string; line: number; text: string; fixed: string; why: string }

/** A method that answers `value` when it cannot read a text: the lines that do, and the program's tests for a bad value, which
 *  that number does not meet. */
export interface FallbackValue { path: string; method: string; value: number; lines: number[]; tests: { path: string; line: number; text: string }[] }

/** One call made twice on the same way through a method; what it calls prints, at `prints`. `texts`: how each is written, when
 *  they differ. */
export interface RepeatedCall { path: string; text: string; texts?: string[]; lines: number[]; method: string; prints: { path: string; line: number };
	/** The one to delete, where the text shows which, and why. */
	drop?: { line: number; why: string } }

export interface Language {
	id: string;
	/** As written in a message to the model. */
	name: string;
	/** Source file extensions, with the dot. */
	extensions: readonly string[];
	/** Variables that the project's own environment sets for every command, when it has one in its folder. */
	commandEnv?(root: string): Readonly<Record<string, string>> | undefined;
	/** The ids of its build tools and test runners (tools.ts). */
	tools?: readonly string[];
	/** What a command of this language's build tool or runtime printed, without the lines that say nothing about the
	 *  project: the tool's lines about itself, an error listed twice, library frames. Never a line a program printed.
	 *  `files`: the project's files as far as known. Another tool's command comes back as it is. */
	clean?(command: string, output: string, files: readonly string[]): string;
	/** For names in a plan that read like a library's and are in none: a sentence each, with what the library has instead.
	 *  Never for a name the project may be about to write itself. Undefined while the libraries are
	 *  still being read: ask again. */
	unknownNames?(root: string, text: string, sources: ReadonlyArray<{ path: string; text: string }>): Promise<string[] | undefined>;
	/** A library feature the text is about and the project does not use yet: what its parts need and an example, from the
	 *  installed version. `done`: names shown before. `beside`: when the text names nothing new, what the libraries in use
	 *  have that shares words with it and no source uses. Null when there is none; undefined while the libraries are still
	 *  being read. */
	guide?(root: string, text: string, sources: ReadonlyArray<{ path: string; text: string }>, done: ReadonlySet<string>, beside?: boolean): Promise<Guide | null | undefined>;
	/** Changes when the project's libraries do: what was looked up before may be out of date. */
	libraries?(root: string): string;
	/** Libraries the project does not have yet: what the registry says and how one is added. */
	packages?: Packages;
	/** What a failed command's message means and what mends it, read from the text alone. */
	/** `beside`: only what a tool says beside the failure. `context`: the output this message is from. */
	explain?(output: string, only?: "command" | "beside", context?: string): string | undefined;
	/** The lines that take the letters or digits of every alphabet, where the request may want a to z only. */
	alphabets?(text: string): { line: number; say: string }[];
	/** Where one of its processes stands, asked while it runs; undefined for a process that is not its own. It may end it. */
	standsAt?(pid: number, command: string, output: () => string): Promise<Standing | undefined>;
	/** Where a run failed in the project's own code: the frame of its trace. */
	errorPlace?(output: string): { path: string; line: number; name?: string } | undefined;
	/** The exact edit for a failed run, when its message and the line it names leave one way to write it. `read` finds a file
	 *  by its bare name; a file that may not be changed is not found. */
	mend?(output: string, read: (file: string) => { path: string; text: string } | undefined): string | undefined;
	/** Parses text. Without it an edit is written as sent. */
	syntax?: SyntaxCheck;
	/** A line the parser cannot read, corrected. `source` is the whole file. */
	fixLine?(line: string, source: string): LineFix | undefined;
	/** The text without its comments, string literals kept. */
	withoutComments?(source: string): string;
	/** The text with this import line among its imports; unchanged when it has it, or the name comes from elsewhere. */
	addImport?(text: string, statement: string): string;
	/** Reads the files with the language's own tools, after a build. Undefined when they are not there or did not finish. */
	inspect?(root: string, files: readonly string[]): Promise<CodeFinding[] | undefined>;
	/** What a failed build says, and what it means. */
	build?: {
		blocksSetup?(errorPath: string, build: string, check: string): boolean;
		errors(output: string): BuildError[];
		/** Read from the source alone, at most `max`. An error no rule explains is left out. */
		hints(output: string, readText: ReadText, max?: number): BuildHint[];
		/** The same, with the project's other sources and its libraries looked up. */
		hintsIn(root: string, output: string, readText: ReadText, max: number, sources: readonly string[], keep?: readonly string[], past?: SourcePast): Promise<BuildHint[]>;
		/** Whether a build is better for a change the harness made, which left the lines `at`. */
		better?(before: string, after: string, hint: { path: string; line: number; error: string }, at?: { path: string; from: number; to: number }): boolean;
		/** Whether the build shows that an import line names another class than the one the code uses. */
		foreignImport?(output: string, statement: string): boolean;
		/** The lines the errors touch, as the files are now, with `extra` lines by path. */
		/** Compiles the project with changed texts, for engine/settle.ts. */
		session?(root: string, sources: readonly string[], past?: SourcePast): Promise<CheckSession | undefined>;
		excerpts(output: string, readText: ReadText, extra?: Readonly<Record<string, readonly number[]>>): SourceExcerpt[];
		/** The edit for an error that leaves one way to fix it, in one of `files`; undefined when there is a choice. */
		repair?(hint: BuildHint, readText: ReadText, files: readonly string[]): FileRepair | undefined;
		/** Import lines for the standard classes the errors name. */
		missingImports(output: string): string[];
		/** Facts about the errors that need the workspace (what a called method declares it throws). */
		facts?(root: string, output: string): Promise<string[]>;
	};
	/** Where the value an expression prints goes through a type smaller than the data needs. */
	narrowings?(files: ReadonlyArray<{ path: string; text: string }>, at: { path: string; line: number; expr: string }, need: "long" | "double"): NarrowPlace[];
	/** Where a decimal number is turned into a whole type that stops at its largest value. */
	saturating?(files: ReadonlyArray<{ path: string; text: string }>): NarrowPlace[];
	/** Where a text that cannot be read is answered with an ordinary number. */
	fallbacks?(files: ReadonlyArray<{ path: string; text: string }>): FallbackValue[];
	/** Calls that print the same thing twice. `others`: files that are not looked at for such calls, only for what is called. */
	repeatedPrints?(files: ReadonlyArray<{ path: string; text: string }>, others?: ReadonlyArray<{ path: string; text: string }>): RepeatedCall[];
	/** A sentence for each collection the text fills and never reads. */
	unread?(path: string, text: string): string[];
	project?: {
		/** What the build file says, and the command that runs the tests. */
		facts(root: string): { text: string; command: string; dependencies?: string[] } | undefined;
		/** Whether the program, by its own file's text, runs until it is stopped. */
		serves?(source: string, dependencies: readonly string[]): boolean;
		/** Versions of its tools, and sentences about where its libraries come from. */
		environment?(root: string, dependencies: readonly string[]): { tools: string[]; lines: string[] };
		/** Runs the program with its dependencies; arguments go at the end. */
		runCommand(root: string, files: readonly string[]): string | undefined;
	};
	/** The declarations in a source, one line each. */
	outline?(lines: readonly string[]): string[];
	/** How it writes declarations, for finding one that stands in a file twice. */
	declares?: Declares;
	/** The types a source declares, each with its own text. */
	types?(text: string): Array<{ name: string; source: string; line: number; nested: boolean }>;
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
		blind?(source: string, failing?: string): string | undefined;
		/** A production entry point that cannot safely run inside the test runner. */
		isolation?(code: string): string | undefined;
		/** The tests that start the program as a process and assert its exact exit code. */
		exits?(source: string, program: string): { name: string; code: number; about: string }[];
		/** How each test runs the program: the statement that does, its line, and the options found in its text. */
		calls?(source: string, program: string): { name: string; line: number; call: string; options: string[] }[];
		/** How each test starts the program as a process of its own, as far as the text says it for certain. */
		launches?(source: string, program: string): TestLaunch[];
		/** The command that runs one failing test again and writes down what the program it starts was given and printed. */
		record?(command: string, program: string, test: { cls: string; name: string }): Promise<{ command: string; read(): StartedProgram[] } | undefined>;
		/** The line of the source that a line of a built test file comes from; undefined when it cannot be told. */
		written?(root: string, path: string, line: number): { path: string; line: number } | undefined;
		/** Runs a failing test again and follows it through the project's code. `command` is the one that was red. `patient`: with
		 *  far more time, after a try that was lost. */
		follow?(root: string, command: string, test: { path: string; name: string; line: number }, patient?: boolean): Promise<FollowPlan | undefined>;
		/** A test file that writes down, to `out`, what its variables get from calls. */
		watch?(source: string, path: string, out: string): Watched | undefined;
		/** The helper that writes this input file of a test. */
		writer?(source: string, test: string, file: string): InputWriter | undefined;
		/** What the assertion on this line of a test asks for. */
		assertion?(source: string, test: string, line: number): TestAssertion | undefined;
		/** Where the tests of a production file go. `tests` are the project's test files in this language: its own file for
		 *  this code, or its own layout, comes before the language's usual one. */
		fileFor(codePath: string, tests?: readonly string[]): string | undefined;
	};
	/** The method a plan shares between its tasks. */
	shared?: {
		/** Its signature in a sentence, when one is there. */
		signature(text: string): SharedMethod | undefined;
		state(files: ReadonlyArray<{ path: string; text: string }>, method: SharedMethod, program: string | undefined): SharedState;
	};
	program?: {
		ignoredArguments?(source: string): string | undefined;
		/** Runs a failing command again so that it stops where the program gave up. */
		stopPlan?(command: string, text: string, output: string): Promise<StopPlan | undefined>;
		/** Runs a command of the program again and records every line of the project's code that runs; `why` reads the record; `lost` and
		 *  `patient` as in `tests.follow`. */
		tracePlan?(command: string, patient?: boolean): Promise<{ command: string; lost?(): boolean; why(want: TraceWanted, files: ReadonlyArray<{ path: string; text: string }>): string | undefined } | undefined>;
		/** What the stopped run said its variables held. */
		readStop?(output: string): StopValues | undefined;
		/** Where the empty value the run gave up on came from, when that is what stopped it. */
		emptyOrigin?(files: ReadonlyArray<{ path: string; text: string }>, at: { path: string; line: number; values: StopValues["values"] }): EmptyOrigin | undefined;
		/** The loop that reads these options from the arguments, and the line that ends it at the first argument that is none. */
		/** What becomes of one option after the line that looks for it. Undefined when the text does not show it for certain. */
		optionUse?(source: string, option: string): OptionUse | undefined;
		/** The exit codes a source names; `open` when it also exits with a value the text does not show. */
		exitCodes?(source: string): { codes: number[]; open: boolean };
		optionLoop?(source: string, options: readonly string[]): { from: number; to: number; stop?: number } | undefined;
		/** The source runs other code and reads back what it prints. */
		capturesOutput?(source: string): boolean;
		/** The program a command starts, by the name its source file has (`java -cp x com.t.Main a.csv` is `Main`). */
		startedBy(command: string): string | undefined;
		/** The file that holds the project's program. */
		entryFile(root: string, files: readonly string[]): string | undefined;
	};
}
