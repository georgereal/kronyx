/**
 * The languages the harness has a module for. Adding one: a folder here with an index.ts that fills `Language`, one line
 * in `LANGUAGES`, and its samples in test/languages/contract.test.ts. Shared code imports this file and nothing below it.
 */
import { withDoubled } from "./engine/doubles";
import { settle, type Settled } from "./engine/settle";
import { java } from "./java";
import { node } from "./node";
import { python } from "./python";
import { SERVER_FACT } from "./engine/files";
import { readText } from "./engine/read";
import { TOOLS } from "./tools";
import type { BuildError, BuildHint, Language, ReadText, SourceExcerpt, SourcePast, SyntaxCheck } from "./types";

export type { BuildError, BuildHint, CodeFinding, EmptyOrigin, FixPart, Language, LineFix, SourceExcerpt, SourcePast, StartedProgram, SyntaxCheck, SyntaxResult, TestLaunch, Together } from "./types";
export { sayTogether, withBasis } from "./engine/settle";

export const LANGUAGES: readonly Language[] = [java, python, node];

/** The language of a source file, by its extension. */
export const languageOf = (path: string): Language | undefined => LANGUAGES.find((l) => l.extensions.some((e) => path.endsWith(e)));

/** What a command in this project runs with: the project's own environment is active, as it is in the user's terminal. */
export function commandEnv(root: string): NodeJS.ProcessEnv {
	return Object.assign({ ...process.env }, ...LANGUAGES.map((l) => l.commandEnv?.(root) ?? {}));
}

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

/** The program's full name as a command writes it (`com.x.Main`). */
export function programNameIn(command: string): string | undefined {
	const name = programStartedBy(command)?.name;
	return name && command.split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, "")).find((w) => w === name || w.endsWith(`.${name}`) || sourceName(w) === name);
}

/** The language whose build file the project has, with what that says. */
function projectOf(root: string) {
	for (const language of LANGUAGES) {
		const facts = language.project?.facts(root);
		if (facts) return { language, facts };
	}
	return undefined;
}

/** What the project's build file says, whether its program can be started in a check, and the command that runs its tests. */
export function projectFacts(root: string, files: readonly string[]): { text: string; command: string; dependencies: readonly string[]; environment?: { tools: string[]; lines: string[] } } | undefined {
	const p = projectOf(root);
	if (!p) return undefined;
	const { text, command, dependencies = [] } = p.facts;
	return { text: runs(p, root, files) ? text : `${text}\n${SERVER_FACT}`, command, dependencies, ...(p.language.project?.environment ? { environment: p.language.project.environment(root, dependencies) } : {}) };
}
const runs = (p: NonNullable<ReturnType<typeof projectOf>>, root: string, files: readonly string[]): boolean => {
	const file = p.language.program?.entryFile(root, files);
	return !file || !p.language.project?.serves?.(readText(root, file) ?? "", p.facts.dependencies ?? []);
};

/** The project's program file. */
export function entryFile(root: string, files: readonly string[]): string | undefined {
	for (const l of [projectOf(root)?.language ?? [], LANGUAGES].flat()) {
		const file = l.program?.entryFile(root, files);
		if (file) return file;
	}
	return undefined;
}

/** Runs the project's program, arguments at the end. None for a server, which would not end. */
export function runProgramCommand(root: string, files: readonly string[]): string | undefined {
	const p = projectOf(root);
	if (p) return runs(p, root, files) ? p.language.project!.runCommand(root, files) : undefined;
	for (const l of LANGUAGES) {
		const command = l.project?.runCommand(root, files);
		if (command) return command;
	}
	return undefined;
}

/** The program's name as the command that runs it writes it (`com.x.Main`, `app/cli.py`, `app.cli`). */
export const programName = (root: string, files: readonly string[]): string | undefined => runProgramCommand(root, files)?.split(/\s+/).at(-1);

/** The language a text is about, as one searches for it: by a source file, a build file or a build tool it names. */
export function languageNamedIn(text: string): string | undefined {
	const has = (word: string) => new RegExp(`(?<![\\w-])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(text);
	return LANGUAGES.find((l) => has(l.id) || l.extensions.some((e) => new RegExp(`\\w\\${e}\\b`).test(text)) || l.tools?.some((id) => TOOLS.some((t) => t.id === id && [t.name, ...t.programs, ...(t.files ?? []).filter((f) => !f.includes("*"))].some(has))))?.id;
}

const builds = () => LANGUAGES.flatMap((l) => l.build ?? []);

/** The errors a build's output holds, in whichever language they are. */
export const buildErrors = (output: string): BuildError[] => builds().flatMap((b) => b.errors(output));

/** What those errors mean, read from the sources alone. */
export const buildHints = (output: string, readText: ReadText, max?: number): BuildHint[] => builds().flatMap((b) => b.hints(output, readText, max));

/** The same, with the project's other sources and libraries looked up. */
export const buildHintsIn = async (root: string, output: string, readText: ReadText, max: number, sources: readonly string[], keep: readonly string[] = [], past?: SourcePast): Promise<BuildHint[]> =>
	withDoubled((await Promise.all(builds().map((b) => b.hintsIn(root, output, readText, max, sources, keep, past)))).flat(), buildErrors(output), (p) => languageOf(p)?.declares, readText, past, max);

/** The hints with their exact edits made together in a copy and followed to their end (engine/settle.ts). Whatever goes wrong,
 *  the hints stay as they were. */
export async function settledHints(root: string, output: string, hints: readonly BuildHint[], read: ReadText, sources: readonly string[], keep: readonly string[] = [], past?: SourcePast): Promise<Settled> {
	const as: Settled = { hints: [...hints] };
	for (const l of LANGUAGES) {
		const b = l.build;
		const errors = b?.session ? b.errors(output) : [];
		const mine = hints.filter((h) => languageOf(h.path) === l);
		if (!errors.length || !mine.length) continue;
		const session = await b!.session!(root, sources, past).catch(() => undefined);
		if (!session) return as;
		try {
			const made = await settle(mine, errors, read, session, (out) => b!.errors(out), keep);
			return { ...made, hints: [...hints.filter((h) => !mine.includes(h)), ...made.hints] };
		} catch { return as; } finally { session.close(); }
	}
	return as;
}

export const buildExcerpts = (output: string, readText: ReadText, extra?: Readonly<Record<string, readonly number[]>>): SourceExcerpt[] => LANGUAGES.flatMap((l) => l.build?.excerpts(output, readText, extra && Object.fromEntries(Object.entries(extra).filter(([p]) => languageOf(p) === l))) ?? []);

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

/** What a failed command's own message means and what mends it: an exception, a test library's complaint, a build tool's or
 *  the runtime's. Undefined for text no language knows. `"command"`: only when the command itself was wrong, so nothing was
 *  built or run. */
export function explainFailure(output: string, only?: "command" | "beside", context?: string): string | undefined {
	for (const l of LANGUAGES) {
		const said = l.explain?.(output, only, context);
		if (said) return said;
	}
	return undefined;
}

/** Where a run failed in the project's own code. */
export function errorPlace(output: string) {
	for (const l of LANGUAGES) {
		const at = l.errorPlace?.(output);
		if (at) return at;
	}
	return undefined;
}

/** The exact edit for a failed run, where only one is possible. */
export function mendFailure(output: string, read: (file: string) => { path: string; text: string } | undefined): string | undefined {
	for (const l of LANGUAGES) {
		const edit = l.mend?.(output, read);
		if (edit) return edit;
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
