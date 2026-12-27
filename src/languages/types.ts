/**
 * What the harness asks a language (vscode-free). Shared code never names a language: it asks `languageOf` (index.ts)
 * and does without what the answer leaves out. Every capability is optional. A missing one means the harness stays
 * silent on that point; it never guesses.
 */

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

/** A line with one certain correction. */
export interface LineFix {
	line: string;
	/** The words that were wrong. */
	bad: string[];
	/** Only one reading is possible, so the harness writes the corrected line itself. Else it is only shown. */
	certain: boolean;
}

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
	/** Reads the files with the language's own tools, after a build. Undefined when they are not there or did not finish. */
	inspect?(root: string, files: readonly string[]): Promise<CodeFinding[] | undefined>;
	tests?: {
		/** The names of the tests in a source text. */
		names(source: string): string[];
		/** Where the tests of a production file go. */
		fileFor(codePath: string): string | undefined;
	};
	program?: {
		/** The program a command starts, by the name its source file has (`java -cp x com.t.Main a.csv` is `Main`). */
		startedBy(command: string): string | undefined;
		/** The file that holds the project's program. */
		entryFile(root: string, files: readonly string[]): string | undefined;
	};
}
