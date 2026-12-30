/**
 * What a command printed, as the model gets it (vscode-free). One rule for every command, whoever ran it: the whole
 * output. A build tool a language module knows loses the lines that say nothing about the project (`Language.clean`);
 * every other command is left as it is. The log keeps the raw text, so log_slice shows what was left out.
 */
import { LANGUAGES } from "../../languages";

/** The only size limit: a runaway output. */
export const OUTPUT_LIMIT = 60_000;
/** For output that is sent again on every turn (Current state, Next). */
export const RESENT_LIMIT = 12_000;

/** Start and end, at whole lines, with what is missing said: a build's verdict is at the end. */
export function limitOutput(text: string, max = OUTPUT_LIMIT): string {
	if (text.length <= max) return text;
	const start = text.slice(0, Math.floor(max / 3));
	const end = text.slice(-Math.floor((max * 2) / 3));
	const head = start.slice(0, Math.max(start.lastIndexOf("\n"), 0) || start.length);
	const tail = end.slice(end.indexOf("\n") + 1);
	return `${head}\n… [${text.length - head.length - tail.length} characters left out here] …\n${tail}`;
}

const cache = new Map<string, string>();

export function cleanCommandOutput(command: string, output: string, files: readonly string[]): string {
	if (output.length < 80) return output;
	const key = `${files.length}|${command}|${output}`;
	const held = cache.get(key);
	if (held !== undefined) return held;
	const text = LANGUAGES.reduce((t, l) => l.clean?.(command, t, files) ?? t, output);
	if (cache.size >= 400) cache.delete(cache.keys().next().value!);
	cache.set(key, text);
	return text;
}
