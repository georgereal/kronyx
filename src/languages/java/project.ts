/** What a Java project's build file, tests and unchanged classes say (vscode-free). */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { javaDeclarations } from "../../context/ingest/signatureFacts";
import { methodsOf } from "./javaSource";
import { isServer, type RuleFile } from "../engine/files";
import { runnerOf, testCommand, type Tool } from "../engine/tools";
import { gradleFacts, gradleRun, isGradle } from "./gradle";
import { mainClass, read, stem } from "./program";
import { RULE_FILES } from "./rules";

const MAVEN = RULE_FILES.maven.tool as unknown as Tool;

const linesOf = (text: string): string[] => {
	const lines = text.split(/\r?\n/);
	if (lines.length > 1 && lines.at(-1) === "") lines.pop();
	return lines;
};

/** The Maven project's language level, dependencies with versions, test framework, plugins and main class. */
export function pomFacts(root: string): { text: string; command: string; dependencies: string[] } | undefined {
	const pom = read(root, "pom.xml");
	if (!pom) return undefined;
	const props = new Map<string, string>();
	const propsBlock = /<properties>([\s\S]*?)<\/properties>/.exec(pom)?.[1] ?? "";
	for (const m of propsBlock.matchAll(/<([\w.-]+)>([^<]*)<\/\1>/g)) props.set(m[1]!, m[2]!.trim());
	const resolve = (v: string): string => v.replace(/\$\{([^}]+)\}/g, (_, k: string) => props.get(k) ?? `\${${k}}`);
	const deps = [...pom.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)].map((m) => {
		const tag = (t: string) => new RegExp(`<${t}>([^<]*)</${t}>`).exec(m[1]!)?.[1]?.trim();
		const scope = tag("scope");
		return `${tag("groupId")}:${tag("artifactId")}:${resolve(tag("version") ?? "(managed)")}${scope ? ` (${scope})` : ""}`;
	});
	const plugins = [...pom.matchAll(/<plugin>[\s\S]*?<artifactId>([^<]+)<\/artifactId>/g)].map((m) => m[1]!);
	const level = props.get("maven.compiler.release") ?? props.get("maven.compiler.source") ?? props.get("java.version") ?? /<release>([^<]+)<\/release>/.exec(pom)?.[1];
	const junit = deps.find((d) => /junit-jupiter|spring-boot-starter-test/.test(d)) ? "JUnit 5 (org.junit.jupiter)" : deps.find((d) => /^junit:junit/.test(d)) ? "JUnit 4" : undefined;
	const main = props.get("exec.mainClass");
	const wrapper = runnerOf(MAVEN, root).startsWith("./");
	const parent = /<parent>([\s\S]*?)<\/parent>/.exec(pom)?.[1];
	const above = parent && ["groupId", "artifactId", "version"].map((t) => new RegExp(`<${t}>([^<]*)</${t}>`).exec(parent)?.[1]?.trim()).filter(Boolean).join(":");
	const lines = [
		`Maven project${wrapper ? " (./mvnw wrapper present)" : ""}.${level ? ` Java release ${level}.` : ""}`,
		...(above ? [`Parent: ${above} (it sets the versions marked managed)`] : []),
		...(deps.length ? [`Dependencies: ${deps.join(", ")}`] : []),
		...(junit ? [`Tests: ${junit}, run by \`mvn test\` (surefire).`] : []),
		`Plugins declared: ${plugins.length ? plugins.join(", ") : "none (Maven defaults only; exec:java is not configured as a plugin, though exec.mainClass may be set)"}.`,
		...(main ? [`exec.mainClass: ${main}`] : []),
	];
	return { text: lines.join("\n"), command: testCommand([MAVEN], root)!, dependencies: deps };
}

/** What either build file says. */
export const projectFacts = (root: string) => pomFacts(root) ?? gradleFacts(root);

export const serves = (source: string, dependencies: readonly string[]): boolean => isServer(Object.values(RULE_FILES) as unknown as RuleFile[], source, dependencies);

/** The build tool's version, and whether the libraries are on this machine. */
export function environment(root: string, dependencies: readonly string[]): { tools: string[]; lines: string[] } {
	const gradle = !existsSync(path.join(root, "pom.xml")) && isGradle(root);
	const version = gradle ? undefined : spawnSync("mvn", ["-v"], { cwd: root, timeout: 5000, encoding: "utf8" }).stdout?.split("\n")[0]?.replace(/\s*\(.*\)\s*$/, "").trim();
	const store = gradle ? path.join(homedir(), ".gradle", "caches", "modules-2", "files-2.1") : path.join(homedir(), ".m2", "repository");
	const known = dependencies.map((d) => d.replace(/\s\(.*$/, "").split(":")).filter(([g, a, v]) => g && a && v && !/^\$\{|^\(/.test(v));
	const here = known.filter(([g, a, v]) => existsSync(path.join(store, ...(gradle ? [g!] : g!.split(".")), a!, v!)));
	const where = gradle ? "Gradle's local store" : "the local ~/.m2";
	return {
		tools: version ? [version] : [],
		lines: known.length ? [here.length === known.length ? `Dependencies: all ${known.length} are in ${where}, so the build works offline.` : `Dependencies: ${here.length} of ${known.length} are in ${where}; the rest need a download.`] : [],
	};
}

/** How to run a Maven project's program with its dependencies on the classpath (exec:java is not declared in most
 *  poms, and `java -cp target/classes` alone misses the dependencies). Arguments go at the end. */
export function runProgramCommand(root: string, files: readonly string[]): string | undefined {
	const main = mainClass(root, files);
	if (!main) return undefined;
	if (!existsSync(path.join(root, "pom.xml"))) return gradleRun(root, main);
	const mvn = runnerOf(MAVEN, root);
	const sep = process.platform === "win32" ? ";" : ":";
	return `${mvn} -q compile dependency:build-classpath -Dmdep.outputFile=target/cp.txt && java -cp "target/classes${sep}$(cat target/cp.txt)" ${main}`;
}

/** A test file's package, @Test names and helper signatures, so test checks can name real tests. */
export function testOutline(text: string): string {
	const pkg = /^\s*package\s+([\w.]+)/m.exec(text)?.[1];
	const methods = methodsOf(text);
	const named = methods.filter((m) => m.test).map((m) => m.name);
	// Test-ness by the parsed method (an inline `@Test void a() {}` line would otherwise mark the next declaration).
	const helpers = javaDeclarations(linesOf(text)).filter((d) => !named.includes(d.name)).map((d) => `${d.text}${d.visibility === "private" ? " [private to this class]" : ""}`);
	return `${pkg ? ` (package ${pkg})` : ""}: tests ${named.length ? named.join(", ") : "(none)"}${helpers.length ? `; helpers: ${helpers.join("; ")}` : ""}`;
}

/** What a must-stay-unchanged Java class gives other classes: its public constructors and methods, and, when none
 *  of them returns anything while the class prints, where its output goes. Measured nemotron adv-v10-plan-r5: the
 *  model needed ExcelReader's rows, found only after writing that read() returns nothing, and left 38 lines of
 *  deliberation and a `return emptyList(); // placeholder` — the facts showed the file but never said this. */
export function unchangedApi(f: string, text: string): string | undefined {
	const lines = linesOf(text);
	const cls = stem(f);
	const pub = javaDeclarations(lines).filter((d) => d.visibility === "public");
	if (!pub.length) return undefined;
	const sig = (d: { text: string }) => d.text.replace(/^(?:(?:public|static|final|synchronized)\s+)+/, "");
	const isCtor = (d: { text: string; name: string }) => d.name === cls && !new RegExp(`\\S\\s+${cls}\\s*\\(`).test(sig(d));
	const methods = pub.filter((d) => !isCtor(d));
	const ctors = pub.filter(isCtor);
	const surface = [...ctors.map((d) => `new ${sig(d)}`), ...methods.map(sig)].join("; ");
	const returnsNothing = methods.length > 0 && methods.every((d) => /^void\s/.test(sig(d)) || d.name === "main");
	const prints = lines.map((l, i) => ({ l: l.trim(), n: i + 1 })).filter(({ l }) => /\bSystem\.(?:out|err)\.print(?:ln|f)?\s*\(/.test(l))
		.sort((a, b) => Number(/System\.err/.test(a.l)) - Number(/System\.err/.test(b.l)));
	let line = `${cls} (${f}, must stay unchanged) — what other classes can call: ${surface}.`;
	if (returnsNothing && prints.length) {
		line += ` None of these returns data: ${methods.filter((d) => d.name !== "main").map((d) => `${d.name}()`).join(", ")} print${methods.length === 1 ? "s" : ""} it, at ${prints.slice(0, 3).map(({ l, n }) => `line ${n}: \`${l.length > 120 ? `${l.slice(0, 117)}…` : l}\``).join("; ")}. Code that needs those values from ${cls} gets them from that output: capture System.out around the call and parse each printed line.${captureExample(cls, methods.find((d) => d.name !== "main"), ctors, sig, prints.find(({ l }) => /System\.out\.printf/.test(l))?.l)}`;
	}
	return line;
}

/** The lines that take a printed row apart again, made from the printf that prints it: `[%s](%s),%s,%s` with its four
 *  arguments. Written by hand from the printed text it was wrong in four runs of six (nemotron adv-focus-r3, r5, r7, r8:
 *  the name read as the size; r9: 40 lines of comments on how to do it). Undefined when a part has no name to give. */
export function rowReader(printed: string | undefined): string | undefined {
	const call = /printf\s*\(\s*"((?:[^"\\]|\\.)*)"\s*,\s*(.*)\)\s*;\s*$/.exec(printed ?? "");
	if (!call) return undefined;
	const names = call[2]!.split(",").map((a) => a.trim());
	const format = call[1]!.replace(/(?:\\r)?\\n$|%n$/, "");
	const parts = format.split(/%[-\d.]*[sdf]/);
	if (parts.length !== names.length + 1 || names.length < 2 || names.some((n) => !/^\w+$/.test(n)) || /[%\\]/.test(parts.join(""))) return undefined;
	const at = new Map<string, number>();
	let regex = "";
	names.forEach((n, i) => {
		regex += parts[i]!.replace(/[.*+?^${}()|[\]\\]/g, "\\\\$&");
		if (at.has(n)) regex += `\\\\${at.get(n)}`;
		else { at.set(n, at.size + 1); regex += i === names.length - 1 ? "(.*)" : "(.*?)"; }
	});
	regex += parts.at(-1)!.replace(/[.*+?^${}()|[\]\\]/g, "\\\\$&");
	return [
		`java.util.regex.Pattern printed = java.util.regex.Pattern.compile("${regex}");`,
		'for (String row : buf.toString().split("\\\\R")) {',
		"    java.util.regex.Matcher m = printed.matcher(row);",
		"    if (!m.matches()) continue;",
		...[...at].map(([n, g]) => `    String ${n} = m.group(${g});`),
		"    // use them here: these are the values of one row",
		"}",
	].join("\n");
}

/** A few lines that get a printing method's rows as strings (nemotron adv-v10-plan-r15: the fact said "the plan's step
 *  says how", no step did, and the model quoted that sentence three times while going round in circles). */
function captureExample(cls: string, method: { name: string; text: string } | undefined, ctors: ReadonlyArray<{ text: string }>, sig: (d: { text: string }) => string, printed?: string): string {
	if (!method) return "";
	const s = sig(method);
	const params = /\(([^)]*)\)/.exec(s)?.[1]?.split(",").map((p) => p.trim().split(/\s+/).pop()!).filter(Boolean) ?? [];
	const isStatic = /\bstatic\b/.test(method.text);
	const noArgCtor = !ctors.length || ctors.some((c) => /\(\s*\)/.test(sig(c)));
	const ctorArgs = /\(([^)]*)\)/.exec(sig(ctors[0] ?? { text: "()" }))?.[1]?.split(",").map((p) => p.trim().split(/\s+/).pop()!).filter(Boolean) ?? [];
	const target = isStatic ? cls : noArgCtor ? `new ${cls}()` : `new ${cls}(${ctorArgs.join(", ")})`;
	const throwsClause = /\bthrows\s+([\w., ]+)/.exec(s)?.[1]?.trim();
	const reader = rowReader(printed);
	return ` For example:
\`\`\`java
java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
java.io.PrintStream old = System.out;
System.setOut(new java.io.PrintStream(buf, true));
try {
    ${target}.${method.name}(${params.join(", ")});
} finally {
    System.setOut(old);
}
${reader ? `${reader}
` : `for (String row : buf.toString().split("\\\\R")) {
    if (row.isBlank()) continue;
    // one row, printed as shown in "How rows print today"
}
`}\`\`\`${throwsClause ? `\n${method.name} throws ${throwsClause}: declare it on the calling method or catch it there.` : ""}`;
}
