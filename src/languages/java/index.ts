/**
 * Java, with Maven or Gradle. Members are wrapped in functions on purpose: these files import shared helpers that import
 * the registry, so a direct reference could be read before its file has run.
 */
import type { Language } from "../types";
import { mavenTestFile } from "../layouts";
import { classpathIndex } from "./classpathFacts";
import { escapeFix } from "./compileHints";
import { runJavaCheck } from "./javaCheck";
import { stripComments, testMethods } from "./javaSource";
import { javaSyntax } from "./javaSyntax";
import { javaMainClass, mainClassFile } from "./program";

export const java: Language = {
	id: "java",
	name: "Java",
	extensions: [".java"],
	syntax: (texts) => javaSyntax(texts),
	// In a regex call doubling the backslash is the one reading. A text block's quotes are not followed, so beside one the
	// correction is only shown.
	fixLine: (line, source) => {
		const fix = escapeFix(line);
		return fix && { line: fix.line, bad: fix.bad, certain: fix.regex && !source.includes('"""') };
	},
	// A dependency classpath that is slow to resolve only means a library's own types stay unresolved this time.
	inspect: async (root, files) => {
		const index = await Promise.race([classpathIndex(root).catch(() => undefined), new Promise<undefined>((r) => setTimeout(() => r(undefined), 5000).unref?.())]);
		return runJavaCheck(root, files, index?.classpath);
	},
	tests: {
		names: (source) => testMethods(stripComments(source)).map((m) => m.name),
		fileFor: (codePath) => mavenTestFile(codePath),
	},
	program: {
		startedBy: (command) => javaMainClass(command),
		entryFile: (root, files) => mainClassFile(root, files),
	},
};
