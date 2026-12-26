/**
 * The package line of a Java file is a project fact, not the model's choice. A whole-file write can drop it (nemotron
 * adv-tdd-r37: the file's `package com.threadestimator;` after its license comment went missing, and javac then
 * reported the project's own classes as missing). The harness restores it on the write: the file's own package before
 * the run, else the package the path implies (`src/main/java/com/x/Y.java` is `com.x`). vscode-free.
 */

const PACKAGE_LINE = /^\s*package\s+([\w.]+)\s*;/m;
/** Leading comment block and blank lines, so the package line lands after a license header. */
const LEADING = /^(?:\s*(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*))*\s*/;

export function packageOf(text: string): string | undefined {
	return PACKAGE_LINE.exec(text)?.[1];
}

/** `src/main/java/com/x/Y.java` → `com.x`; undefined for a path with no `java/` source root. */
export function packageFromPath(rel: string): string | undefined {
	const m = /(?:^|\/)java\/((?:[\w$]+\/)*)[\w$]+\.java$/.exec(rel.replace(/\\/g, "/"));
	if (!m) return undefined;
	const dirs = m[1]!.replace(/\/$/, "");
	return dirs ? dirs.replace(/\//g, ".") : undefined;
}

/** The write's text with its package line restored when it has none. `original` is the file's text before the run. */
export function restorePackageLine(content: string, rel: string, original: string | undefined): { content: string; restored?: string } {
	if (!/\.java$/i.test(rel) || PACKAGE_LINE.test(content)) return { content };
	// A file the run knows had no package line keeps none: the path only names the package of a file with no known original.
	const pkg = original !== undefined ? packageOf(original) : packageFromPath(rel);
	if (!pkg) return { content };
	const lead = LEADING.exec(content)?.[0] ?? "";
	return { content: `${lead}package ${pkg};\n\n${content.slice(lead.length)}`, restored: pkg };
}
