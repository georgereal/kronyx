/**
 * Java, with Maven or Gradle. Members are wrapped in functions on purpose: these files import shared helpers that import
 * the registry, so a direct reference could be read before its file has run.
 */
import type { Language } from "../types";
import { mavenTestFile } from "../layouts";
import type { ClasspathIndex } from "./classpathFacts";
import { classpathIndex } from "./classpathFacts";
import { compileErrors, compileExcerpts, compileFixHints, escapeFix } from "./compileHints";
import { javaDeclarations } from "../../context/ingest/signatureFacts";
import { runJavaCheck } from "./javaCheck";
import { stripComments, testMethods } from "./javaSource";
import { javaSyntax } from "./javaSyntax";
import { addImport, missingJdkImports } from "./jdkImports";
import { neverThrownFacts } from "./neverThrown";
import { javaMainClass, mainClassFile } from "./program";
import { pomFacts, runProgramCommand, testOutline, unchangedApi } from "./project";
import { testProcessDied } from "./testDied";
import { readStop, stopPlan } from "./stopValues";
import { unreadProcessOutput } from "./testOutput";
import { renderUnread, unreadCollections } from "./unreadRows";

/** The dependency jars' classes. It resolves the Maven classpath once per workspace, and nothing waits on it past a few
 *  seconds. */
const indexSoon = (root: string): Promise<ClasspathIndex | undefined> => Promise.race([classpathIndex(root).catch(() => undefined), new Promise<undefined>((r) => setTimeout(() => r(undefined), 5000).unref?.())]);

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
	addImport: (text, statement) => addImport(text, statement),
	// A dependency classpath that is slow to resolve only means a library's own types stay unresolved this time.
	inspect: async (root, files) => {
		const index = await indexSoon(root);
		return runJavaCheck(root, files, index?.classpath);
	},
	build: {
		errors: (output) => compileErrors(output),
		hints: (output, readText, max) => compileFixHints(output, readText, max),
		hintsIn: async (root, output, readText, max, sources) => {
			// The index matters only for a class javac could not find (a wrong package, a library class never imported).
			const index = /symbol:\s+class\s|package [\w.]+ does not exist|cannot find symbol/.test(output) ? await indexSoon(root) : undefined;
			return compileFixHints(output, readText, max, sources, index && { bySimple: index.bySimple, complete: index.complete === true });
		},
		excerpts: (output, readText, extra) => compileExcerpts(output, readText, extra),
		missingImports: (output) => missingJdkImports(output),
		facts: (root, output) => neverThrownFacts(root, output),
	},
	unread: (path, text) => unreadCollections(text).map((u) => renderUnread(path, u)),
	project: {
		facts: (root) => pomFacts(root),
		runCommand: (root, files) => runProgramCommand(root, files),
	},
	outline: (lines) => javaDeclarations(lines).map((d) => d.text),
	testOutline: (text) => testOutline(text),
	unchangedApi: (path, text) => unchangedApi(path, text),
	tests: {
		names: (source) => testMethods(stripComments(source)).map((m) => m.name),
		fileFor: (codePath) => mavenTestFile(codePath),
		died: (output) => testProcessDied(output),
		blind: (source) => unreadProcessOutput(source),
	},
	program: {
		stopPlan,
		readStop,
		capturesOutput: (source) => /\bSystem\.setOut\s*\(/.test(source) && /\bByteArrayOutputStream\b/.test(source),
		startedBy: (command) => javaMainClass(command),
		entryFile: (root, files) => mainClassFile(root, files),
	},
};
