/**
 * What the harness looks up by itself after a failed command (vscode-free): the `looks` part of the rule files. A rule says
 * which output it is for, which command answers it, which of its lines matter and how to say it.
 *
 * The commands only read. They are lists of words, started without a shell; every program and every argument has to be in
 * ALLOWED, and a word taken from the output holds only the letters of a name or path. Text from an error can therefore
 * never become a command, an option or a pattern.
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { everywhere, fill, pattern } from "./messages";

export interface Look {
	/** Fits the failed output. Named groups go into `run` and `say` as `{name}`. */
	when: string;
	/** The command, word by word. */
	run?: readonly string[];
	/** Instead of a command: a function of the language's module that reads the project's files. */
	use?: string;
	/** The lines of the command's output that matter. Left out: all. */
	keep?: string;
	/** Lines shown at most (10). */
	max?: number;
	/** What the lines are. They follow it. */
	say: string;
	example: string;
}
/** A function `use` may name. It gives the text itself; undefined when it found nothing certain. */
export type LookUp = (root: string, groups: Readonly<Record<string, string>>) => Promise<string | undefined>;
export interface Found { command: string; text: string }

const only = (...forms: RegExp[]) => (args: readonly string[]) => args.length > 0 && args.every((a) => forms.some((f) => f.test(a)));
/** A file's name: never an option. */
const NAME = "(?!-)[\\w.@+-]+";
/** Every program a rule may start, with the arguments it may get. Nothing here writes, installs, stops or downloads. */
const ALLOWED: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
	lsof: only(/^-nP$/, /^-iTCP:\d+$/, /^-sTCP:LISTEN$/),
	ls: (args) => args.length === 2 && args[0] === "-1" && /^[\w.@+/~-]+$/.test(args[1]!) && !args[1]!.startsWith("-") && !args[1]!.split("/").includes(".."),
	df: only(/^-h$/, /^\.$/),
	find: only(/^\.$/, /^-(?:maxdepth|type|name|not|path)$/, /^\d$/, /^f$/, new RegExp(`^${NAME}$`), /^\*\/[\w.]+\/\*$/),
	mvn: (args) => args[0] === "-o" && only(/^-[oB]$/, /^dependency:tree$/, /^-Dverbose$/)(args),
	"/usr/libexec/java_home": only(/^-V$/),
};
export const isAllowed = (run: readonly string[]): boolean => Object.hasOwn(ALLOWED, run[0] ?? "") && ALLOWED[run[0]!]!(run.slice(1));

const SAFE = /^(?![-~])[\w.@+/-]{1,200}$/;
const LOOK_MS = 20_000;
const LINE_CHARS = 300;

/** Runs one program without a shell. Its output, or undefined when it could not be started or did not end in time. */
export function readOnly(program: string, args: readonly string[], cwd: string, ms = LOOK_MS, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
	return new Promise((done) => {
		execFile(program, [...args], { cwd, ...(env ? { env } : {}), timeout: ms, killSignal: "SIGKILL", maxBuffer: 8_000_000, encoding: "utf8" }, (err, stdout, stderr) => {
			const e = err as (Error & { code?: unknown; killed?: boolean }) | null;
			done(e && (typeof e.code === "string" || e.killed) ? undefined : `${stdout}${stderr}`);
		}).stdin?.end();
	});
}

const words = (text: string, groups: Readonly<Record<string, string>>): string => text.replace(/\{(\w+)((?:\|\w+)*)\}/g, (_, k: string, pipes: string) => fill(`{1${pipes}}`, () => groups[k] ?? "", { slashes: (v) => v.replaceAll(".", "/"), code: (v) => `\`${v}\``, base: (v) => v.split("/").pop()! }));

/** The words of a rule's command for this output. Undefined when a value or the command is not one that may be used. */
export function commandOf(look: Look, groups: Readonly<Record<string, string>>): string[] | undefined {
	if (!Object.values(groups).every((v) => SAFE.test(v) && !v.split("/").includes(".."))) return undefined;
	const run = look.run?.map((w) => words(w, groups));
	return run && isAllowed(run) ? run.map((w) => w.replace(/^~(?=\/)/, homedir())) : undefined;
}

/** The rules this output is for, each with the first values that may be used. */
export function looksFor(looks: readonly Look[], output: string): Array<{ look: Look; groups: Record<string, string>; key: string }> {
	return looks.flatMap((look) => {
		const found: Array<{ look: Look; groups: Record<string, string>; key: string }> = [];
		for (const m of output.matchAll(everywhere(look.when))) {
			const groups = Object.fromEntries(Object.entries(m.groups ?? {}).filter((g): g is [string, string] => g[1] !== undefined));
			const run = commandOf(look, groups);
			if (look.use ? Object.values(groups).every((v) => v.length <= 300) : run) {
				const key = run?.join(" ") ?? `${look.use} ${Object.values(groups).join(" ")}`;
				if (!found.some((f) => f.key === key)) found.push({ look, groups, key });
				// Several names can be missing at once, and each belongs somewhere else. One command is enough.
				if (run || found.length >= 4) break;
			}
		}
		// The same name again, without its file: the runner's summary of what was found already.
		return found.filter((f) => !found.some((g) => g !== f && Object.keys(g.groups).length > Object.keys(f.groups).length && Object.entries(f.groups).every(([k, v]) => g.groups[k] === v)));
	});
}

export async function lookUp(root: string, { look, groups }: { look: Look; groups: Record<string, string> }, uses: Readonly<Record<string, LookUp>>, env?: NodeJS.ProcessEnv): Promise<Found | undefined> {
	if (look.use) {
		const text = await uses[look.use]!(root, groups);
		return text ? { command: "", text } : undefined;
	}
	const run = commandOf(look, groups);
	const out = run && (await readOnly(run[0]!, run.slice(1), root, undefined, env));
	if (!out) return undefined;
	const lines = [...new Set(out.split("\n").map((l) => l.trimEnd()).filter((l) => l && (!look.keep || pattern(look.keep).test(l))))];
	if (!lines.length) return undefined;
	const max = look.max ?? 10;
	const shown = lines.slice(0, max).map((l) => (l.length > LINE_CHARS ? `${l.slice(0, LINE_CHARS)}…` : l));
	return { command: run.join(" "), text: `${words(look.say, groups)}\n${shown.join("\n")}${lines.length > max ? `\n(${lines.length - max} more)` : ""}` };
}
