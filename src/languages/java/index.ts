/**
 * Java, with Maven or Gradle. Members are wrapped in functions on purpose: these files import shared helpers that import
 * the registry, so a direct reference could be read before its file has run.
 */
import type { Language } from "../types";
import { errorPlace, type RuleFile } from "../engine/files";
import { RULE_FILES } from "./rules";
import { mavenTestFile } from "../layouts";
import type { ClasspathIndex } from "./classpathFacts";
import { classpathIndex } from "./classpathFacts";
import { compileErrors, compileExcerpts, compileFixHints, escapeFix } from "./compileHints";
import { javaDeclarations } from "../../context/ingest/signatureFacts";
import { runJavaCheck } from "./javaCheck";
import { mainIsolation, stripComments, testMethods } from "./javaSource";
import { javaSyntax } from "./javaSyntax";
import { addImport, missingJdkImports } from "./jdkImports";
import { neverThrownFacts } from "./neverThrown";
import { ignoredArguments, javaMainClass, mainClassFile, optionLoop, optionUse } from "./program";
import { fallbackValues, repeatedPrintCalls, saturatingInts } from "./lostValue";
import { narrowings } from "./numberType";
import { environment, projectFacts, runProgramCommand, serves, testOutline, unchangedApi } from "./project";
import { testProcessDied } from "./testDied";
import { exitCodesIn, exitTests, programCalls } from "./testExits";
import { testAssertion } from "./testAssertion";
import { testLaunches } from "./testLaunch";
import { cleanOutput } from "./cleanOutput";
import { repairOf } from "./repairs";
import { sharedState, signatureIn } from "./sharedMethod";
import { readTrace, tracePlan } from "./runTrace";
import { emptyOrigin, readStop, stopPlan } from "./stopValues";
import { unreadProcessOutput } from "./testOutput";
import { tryFixes, withTried } from "./tryFixes";
import { failureEdit, renderFailureEdit } from "./failureEdits";
import { failureHelp } from "./failureHelp";
import { betterBuild } from "./betterBuild";
import { foreignImport, typesIn } from "./ownTypes";
import { emptyCalls, renderUnread, unreadCollections } from "./unreadRows";
import { inputWriter } from "./testInput";
import { recordTest } from "./testRecord";
import { whyWrong } from "./whyLine";

/** The dependency jars' classes. It resolves the Maven classpath once per workspace, and nothing waits on it past a few
 *  seconds. */
const indexSoon = (root: string): Promise<ClasspathIndex | undefined> => Promise.race([classpathIndex(root).catch(() => undefined), new Promise<undefined>((r) => setTimeout(() => r(undefined), 5000).unref?.())]);

export const java: Language = {
	id: "java",
	name: "Java",
	extensions: [".java"],
	tools: ["maven", "gradle", "javac"],
	syntax: (texts) => javaSyntax(texts),
	// In a regex call doubling the backslash is the one reading. A text block's quotes are not followed, so beside one the
	// correction is only shown.
	withoutComments: stripComments,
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
		// Only the same default Maven project and production source set. A
		// test compilation failure does not prevent running the main program.
		blocksSetup: (file, build, check) => /(?:^|\/)src\/main\/java\//.test(file)
			&& /^mvn (?:-q )?(?:compile|test-compile)$/.test(build)
			&& /^mvn (?:-q )?compile(?: dependency:build-classpath -Dmdep\.outputFile=[\w./-]+)? && java /.test(check),
		errors: (output) => compileErrors(output),
		hints: (output, readText, max) => compileFixHints(output, readText, max),
		better: (before, after, hint, at) => betterBuild(compileErrors(before), compileErrors(after), hint, at),
		foreignImport: (output, statement) => foreignImport(compileErrors(output), statement),
		hintsIn: async (root, output, readText, max, sources, keep, past) => {
			// The index matters only for a class javac could not find (a wrong package, a library class never imported).
			const index = /symbol:\s+class\s|package [\w.]+ does not exist|cannot find symbol/.test(output) ? await indexSoon(root) : undefined;
			const hints = compileFixHints(output, readText, max, sources, index && { bySimple: index.bySimple, complete: index.complete === true }, past);
			// Every error has a corrected line already: nothing to try.
			const known = compileErrors(output).every((e) => hints.some((h) => h.path === e.path && (h.line === e.line || h.also?.includes(e.line)) && /becomes `/.test(h.fix)));
			if (known) return hints;
			const tried = await tryFixes(root, sources, (await indexSoon(root))?.classpath ?? "", keep);
			return withTried(hints, tried, max, (p, line) => readText(p)?.split(/\r?\n/)[line - 1]);
		},
		excerpts: (output, readText, extra) => compileExcerpts(output, readText, extra),
		repair: (hint, readText, files) => repairOf(hint, readText, files),
		missingImports: (output) => missingJdkImports(output),
		facts: (root, output) => neverThrownFacts(root, output),
	},
	clean: cleanOutput,
	explain: failureHelp,
	errorPlace: (output) => errorPlace([RULE_FILES.java] as unknown as RuleFile[], output),
	mend: (output, read) => { const e = failureEdit(output, read); return e && renderFailureEdit(e); },
	narrowings: (files, at, need) => narrowings(files, at, need),
	saturating: (files) => saturatingInts(files),
	fallbacks: (files) => fallbackValues(files),
	repeatedPrints: (files, others) => repeatedPrintCalls(files, others),
	unread: (path, text) => {
		const empty = emptyCalls(path, text);
		return empty.length ? empty : unreadCollections(text).map((u) => renderUnread(path, u));
	},
	project: {
		facts: (root) => projectFacts(root),
		serves: (source, dependencies) => serves(source, dependencies),
		environment: (root, dependencies) => environment(root, dependencies),
		runCommand: (root, files) => runProgramCommand(root, files),
	},
	types: (text) => typesIn(text),
	outline: (lines) => javaDeclarations(lines).map((d) => d.text),
	testOutline: (text) => testOutline(text),
	unchangedApi: (path, text) => unchangedApi(path, text),
	tests: {
		names: (source) => testMethods(stripComments(source)).map((m) => m.name),
		fileFor: (codePath) => mavenTestFile(codePath),
		died: (output) => testProcessDied(output),
		blind: (source, failing) => unreadProcessOutput(source, failing),
		isolation: mainIsolation,
		exits: exitTests,
		calls: programCalls,
		launches: testLaunches,
		assertion: testAssertion,
		record: recordTest,
		writer: inputWriter,
	},
	shared: { signature: signatureIn, state: sharedState },
	program: {
		ignoredArguments,
		stopPlan,
		tracePlan: async (command) => {
			const plan = await tracePlan(command);
			return plan && { command: plan.command, why: (want, files) => { const t = readTrace(plan.file); try { return t && whyWrong(t, want, files); } catch { return undefined; } } };
		},
		readStop,
		emptyOrigin,
		optionLoop,
		optionUse,
		exitCodes: exitCodesIn,
		capturesOutput: (source) => /\bSystem\.setOut\s*\(/.test(source) && /\bByteArrayOutputStream\b/.test(source),
		startedBy: (command) => javaMainClass(command),
		entryFile: (root, files) => mainClassFile(root, files),
	},
};
