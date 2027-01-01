/** The rule files of a language put together, in the order given: the first rule that fits counts (vscode-free). */
import { everywhere, pattern, type MessageRule } from "./messages";
import type { Look } from "./looks";
import { LIBRARY_PATH } from "./results";

/** One JSON file: a tool or library, and what its messages mean. */
export interface RuleFile {
	/** src/languages/rules.schema.json, for editors. */
	$schema?: string;
	about: string;
	/** Said about the whole command: read before anything else, which only repeats it. */
	command?: readonly MessageRule[];
	/** What tells that the program is a server: it runs until it is stopped, so no check may start it. `starts` is looked for
	 *  in the program's own file, `library` among the project's dependencies. */
	server?: ReadonlyArray<{ starts: string; library?: string }>;
	/** A library's methods that are called by their name alone, and the import each needs. `uses` is looked for in the file. */
	imports?: ReadonlyArray<{ names: string; uses: string; import: string; example: string }>;
	/** Methods of the language's own types that change the object they are called on. */
	changesInPlace?: readonly string[];
	/** Method names the language's own types have. */
	commonMethods?: readonly string[];
	/** Calls that take the letters or digits of every alphabet. */
	alphabets?: ReadonlyArray<{ when: string; unless?: string; say: string; example: string }>;
	/** Said by a build about the code or the tests. */
	build?: readonly MessageRule[];
	/** A compiler's own messages. */
	compile?: readonly MessageRule[];
	/** A line of a stack trace. Groups: path, line, name. `skip`: names that are a library's; `last`: the place of the error
	 *  comes last. */
	frame?: { at: string; skip?: string; last?: boolean };
	/** Both of these: a missing library is met by the compiler's reader and by the build's. */
	compileAndBuild?: readonly MessageRule[];
	/** What the harness looks up by itself after a failed command. */
	looks?: readonly Look[];
	/** Exceptions and failed assertions. */
	failure?: readonly MessageRule[];
}
export type RuleKind = "command" | "build" | "compile" | "failure";
export type Rules = Readonly<Record<RuleKind, readonly MessageRule[]>>;

export const join = (files: readonly RuleFile[]): Rules => {
	const of = (kind: RuleKind) => files.flatMap((f) => [...(kind === "compile" || kind === "build" ? f.compileAndBuild ?? [] : []), ...(f[kind] ?? [])]);
	return { command: of("command"), build: of("build"), compile: of("compile"), failure: of("failure") };
};

/** Where a run failed in the project's own code, by the trace it printed. */
export function errorPlace(files: readonly RuleFile[], output: string): { path: string; line: number; name?: string } | undefined {
	for (const { frame } of files) {
		if (!frame) continue;
		const own = [...output.matchAll(everywhere(frame.at))].map((m) => m.groups!).filter((g) => !LIBRARY_PATH.test(g.path!) && !(frame.skip && g.name && pattern(frame.skip).test(g.name)));
		const g = frame.last ? own.at(-1) : own[0];
		if (g) return { path: g.path!, line: Number(g.line), ...(g.name ? { name: g.name } : {}) };
	}
	return undefined;
}

/** The import a bare method name needs in this file; `false` when a library the file does not show has such a method. */
export function libraryImport(files: readonly RuleFile[], name: string, source: string): string | false | undefined {
	const named = files.flatMap((f) => f.imports ?? []).filter((i) => pattern(`^(?:${i.names})$`).test(name));
	const used = named.find((i) => pattern(i.uses).test(source));
	return used ? used.import.replace("{name}", name) : named.length ? false : undefined;
}

/** The lines of a source that take the letters or digits of every alphabet. */
export const everyAlphabet = (files: readonly RuleFile[], source: string): { line: number; say: string }[] =>
	source.split("\n").flatMap((text, i) => {
		for (const a of files.flatMap((f) => f.alphabets ?? [])) {
			const m = pattern(a.when).exec(text);
			if (m && !(a.unless && pattern(a.unless).test(text))) return [{ line: i + 1, say: a.say.replace("{1}", m[1] ?? "") }];
		}
		return [];
	});

/** Whether this program runs until it is stopped. */
export const isServer = (files: readonly RuleFile[], source: string, dependencies: readonly string[]): boolean =>
	files.some((f) => f.server?.some((s) => pattern(s.starts).test(source) && (!s.library || dependencies.some((d) => pattern(s.library!).test(d)))));
export const SERVER_FACT = "The program is a server: started, it runs until it is stopped, so no check starts it. Its tests show what it does.";
