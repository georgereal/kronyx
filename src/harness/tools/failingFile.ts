/**
 * The project file a failing run is about: the first `.java`/`.kt` name in its output that is not a JDK or library frame
 * (review of r39: the citation note named `ProcessImpl.java`, Java's own code, for the `exitValue()` failure).
 * vscode-free.
 */
const NOT_PROJECT = /(?:^|\s|\()(?:java|jdk|sun|javax|org\.junit|org\.opentest4j|org\.apache\.maven|org\.apache\.maven\.surefire)\.|java\.base\//;

export function failingProjectFile(output: string): string | undefined {
	for (const line of output.split("\n")) {
		if (NOT_PROJECT.test(line)) continue;
		const file = /([\w/.-]+\.(?:java|kt))\b/.exec(line)?.[1];
		if (file) return file;
	}
	return undefined;
}
