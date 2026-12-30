/**
 * Whether the options of a program run reach it, and whether that depends on where they stand (vscode-free, pure).
 *
 * nemotron adv-focus-r30 T25-T46: `break` ended the option loop at the first file name, so `repos.csv --sort=size` printed
 * what `repos.csv` does. Three tasks failed for that one line, one after the other, for about 530,000 tokens. The harness finds it by
 * running the program: with its options, without them, and with them in front.
 */
import { programStartedBy } from "../../languages";

export interface OptionVariants { options: string[]; without: string; /** Undefined when the options stand in front already. */ first?: string }

interface Parts { head: string; args: string[]; tail: string }

/** A command that starts the program once, cut into what starts it, its arguments and a trailing `2>&1`. */
function partsOf(command: string): Parts | undefined {
	const program = programStartedBy(command)?.name;
	if (!program) return undefined;
	const tail = /\s+2>&1\s*$/.exec(command)?.[0] ?? "";
	const words = [...command.slice(0, command.length - tail.length).matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g)];
	const at = words.findIndex((w) => w[0].split(".").pop() === program);
	if (at < 0) return undefined;
	const args = words.slice(at + 1).map((w) => w[0]);
	// A pipe, a redirect or a second command after it: what is printed is no longer the program's alone.
	if (args.some((a) => !/^["']/.test(a) && /[|;&<>`]|\$\(/.test(a))) return undefined;
	return { head: command.slice(0, words[at]!.index! + words[at]![0].length), args, tail };
}

/** The options of an argument list (a `--top 3` keeps its value beside it) and the other arguments, each in order. */
function sortArgs(args: readonly string[]): { options: string[][]; rest: string[]; trailing: boolean } {
	const options: string[][] = [];
	const rest: string[] = [];
	let trailing = false;
	for (let i = 0; i < args.length; i++) {
		if (!/^--?[A-Za-z]/.test(args[i]!)) { rest.push(args[i]!); continue; }
		if (rest.length) trailing = true;
		const value = !args[i]!.includes("=") && args[i + 1] !== undefined && /^\w+$/.test(args[i + 1]!);
		options.push(value ? [args[i]!, args[++i]!] : [args[i]!]);
	}
	return { options, rest, trailing };
}

export function optionVariants(command: string): OptionVariants | undefined {
	const p = partsOf(command);
	if (!p) return undefined;
	const { options, rest, trailing } = sortArgs(p.args);
	if (!options.length || !rest.length) return undefined;
	const join = (args: readonly string[]) => [p.head, ...args].join(" ") + p.tail;
	return { options: options.map((o) => o[0]!), without: join(rest), ...(trailing ? { first: join([...options.flat(), ...rest]) } : {}) };
}

/** An option stands after another argument in this run. */
export const optionsAfterInputs = (command: string): boolean => optionVariants(command.split(/\s+&&\s+/).at(-1)!)?.first !== undefined;

/** Two runs with the same arguments in another order. */
export function reordered(a: string, b: string): boolean {
	const [x, y] = [a, b].map((c) => partsOf(c.split(/\s+&&\s+/).at(-1)!.trim())?.args);
	return !!x && !!y && x.length > 1 && x.join("\n") !== y.join("\n") && [...x].sort().join("\n") === [...y].sort().join("\n");
}

/** What a run printed, for comparing two of them: standard output and errors come in either order. */
export const printedText = (output: string): string => output.split("\n").map((l) => l.trim()).filter((l) => l && !/^(?:exit \d+|EXIT\w*=\d+)$/i.test(l) && !/: No such file or directory$/.test(l)).sort().join("\n");
