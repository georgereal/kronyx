/**
 * The languages the harness has a module for. Adding one: a folder here with an index.ts that fills `Language`, one line
 * in `LANGUAGES`, and its samples in test/languages/contract.test.ts. Shared code imports this file and nothing below it.
 */
import { java } from "./java";
import type { BuildError, BuildHint, Language, ReadText, SourceExcerpt, SyntaxCheck } from "./types";

export type { BuildError, BuildHint, CodeFinding, Language, LineFix, SourceExcerpt, SyntaxCheck, SyntaxResult } from "./types";

export const LANGUAGES: readonly Language[] = [java];

/** The language of a source file, by its extension. */
export const languageOf = (path: string): Language | undefined => LANGUAGES.find((l) => l.extensions.some((e) => path.endsWith(e)));

/** The name a source file's program goes by: its base name without the extension. */
export function sourceName(path: string): string | undefined {
	const ext = languageOf(path)?.extensions.find((e) => path.endsWith(e));
	return ext && path.replace(/\\/g, "/").split("/").pop()!.slice(0, -ext.length);
}

/** The program a command starts, in whichever language it is. */
export function programStartedBy(command: string): { name: string; language: Language } | undefined {
	for (const language of LANGUAGES) {
		const name = language.program?.startedBy(command);
		if (name) return { name, language };
	}
	return undefined;
}

/** The project's program file. */
export function entryFile(root: string, files: readonly string[]): string | undefined {
	for (const l of LANGUAGES) {
		const file = l.program?.entryFile(root, files);
		if (file) return file;
	}
	return undefined;
}

/** Runs the project's program, arguments at the end. */
export function runProgramCommand(root: string, files: readonly string[]): string | undefined {
	for (const l of LANGUAGES) {
		const command = l.project?.runCommand(root, files);
		if (command) return command;
	}
	return undefined;
}

const builds = () => LANGUAGES.flatMap((l) => l.build ?? []);

/** The errors a build's output holds, in whichever language they are. */
export const buildErrors = (output: string): BuildError[] => builds().flatMap((b) => b.errors(output));

/** What those errors mean, read from the sources alone. */
export const buildHints = (output: string, readText: ReadText, max?: number): BuildHint[] => builds().flatMap((b) => b.hints(output, readText, max));

/** The same, with the project's other sources and libraries looked up. */
export const buildHintsIn = async (root: string, output: string, readText: ReadText, max: number, sources: readonly string[]): Promise<BuildHint[]> =>
	(await Promise.all(builds().map((b) => b.hintsIn(root, output, readText, max, sources)))).flat().slice(0, max);

export const buildExcerpts = (output: string, readText: ReadText, extra?: Readonly<Record<string, readonly number[]>>): SourceExcerpt[] => builds().flatMap((b) => b.excerpts(output, readText, extra));

export const missingImports = (output: string): string[] => builds().flatMap((b) => b.missingImports(output));

/** Facts about a failed build that need the workspace. */
export const buildFacts = async (root: string, output: string): Promise<string[]> => (await Promise.all(builds().map((b) => b.facts?.(root, output) ?? []))).flat();

/** Why a test run ended before its tests reported (the code under test ended the process). */
export function testRunDied(output: string): string | undefined {
	for (const l of LANGUAGES) {
		const why = l.tests?.died?.(output);
		if (why) return why;
	}
	return undefined;
}

/** The parser of each language, for a host that settles edits before writing them. */
export const parserOf = (l: Language): SyntaxCheck | undefined => l.syntax;

/** The findings of every language whose files are among these. Undefined when no language could read them. */
export async function inspectSources(root: string, files: readonly string[]) {
	const found = await Promise.all(LANGUAGES.filter((l) => l.inspect).map((l) => {
		const mine = files.filter((f) => languageOf(f) === l);
		return mine.length ? l.inspect!(root, mine) : undefined;
	}));
	const done = found.filter((f) => f !== undefined);
	return done.length ? done.flat() : undefined;
}
