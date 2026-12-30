/**
 * The project file a failing run is about: the first source file in its output that is not in a frame of a library or the runtime
 * (review of r39: the citation note named `ProcessImpl.java`, Java's own code, for the `exitValue()` failure).
 * vscode-free.
 */
import { LANGUAGES } from "../../languages";
import { LIBRARY_PATH } from "../../languages/engine/results";

const SOURCE = () => new RegExp(`([\\w/.-]+(?:${[...LANGUAGES.flatMap((l) => l.extensions), ".kt"].map((e) => e.replace(".", "\\.")).join("|")}))\\b`);
const NOT_PROJECT = /(?:^|\s|\()(?:java|jdk|sun|javax|org\.junit|org\.opentest4j|org\.apache\.maven|org\.apache\.maven\.surefire)\.|java\.base\//;

export function failingProjectFile(output: string): string | undefined {
	const source = SOURCE();
	for (const line of output.split("\n")) {
		if (NOT_PROJECT.test(line)) continue;
		const file = source.exec(line)?.[1];
		if (file && !LIBRARY_PATH.test(file) && !/\bnode:/.test(line)) return file;
	}
	return undefined;
}
