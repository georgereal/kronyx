/** What a Gradle project's build file says, how its program is started, and the class path it builds with (vscode-free). Only
 *  what the text states plainly: a build file is a program, and a part it works out is left out. */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { readText as read } from "../engine/read";
import { runnerOf, testCommand, usedIn, type Tool } from "../engine/tools";
import gradle from "./rules/gradle.json";

const TOOL = gradle.tool as unknown as Tool;
export const isGradle = (root: string): boolean => usedIn(TOOL, root);

const buildFile = (root: string): string | undefined => {
	const text = (TOOL.files ?? []).map((f) => read(root, f)).find((t) => t !== undefined);
	return text?.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
};
const one = (re: RegExp, text: string) => re.exec(text)?.[1];

export interface GradleBuild { level?: string; deps: Array<{ name: string; scope: string }>; plugins: string[]; main?: string; name: string }
export function gradleBuild(root: string): GradleBuild | undefined {
	const text = buildFile(root);
	if (text === undefined) return undefined;
	const deps = [...text.matchAll(/^\s*(implementation|api|compileOnly|runtimeOnly|annotationProcessor|test\w+)[\s(]+(?:platform\()?["']([\w.-]+:[\w.-]+(?::[^"']+)?)["']/gm)].map((m) => ({ name: m[2]!, scope: m[1]! }));
	const plugins = [...text.matchAll(/^\s*id[\s(]+["']([\w.-]+)["']\)?(?:\s+version\s+["']([^"']+)["'])?|^\s*apply\s+plugin:\s*["']([\w.-]+)["']/gm)].map((m) => (m[2] ? `${m[1]} ${m[2]}` : (m[1] ?? m[3])!));
	const bare = /^\s*(java|application|`java-library`)\s*$/gm;
	const level = one(/JavaLanguageVersion\.of\(\s*(\d+)/, text) ?? one(/\brelease\s*(?:=|\.set\()\s*(\d+)/, text) ?? one(/sourceCompatibility\s*=?\s*(?:JavaVersion\.VERSION_)?["']?(\d+(?:[._]\d+)?)/, text)?.replace("_", ".");
	const main = one(/\bmainClass(?:Name)?\s*(?:=|\.set\()\s*["']([\w.$]+)["']/, text);
	return {
		deps, plugins: [...plugins, ...[...text.matchAll(bare)].map((m) => m[1]!.replace(/`/g, ""))], ...(level ? { level } : {}), ...(main ? { main } : {}),
		name: one(/rootProject\.name\s*=\s*["']([^"']+)["']/, `${read(root, "settings.gradle") ?? ""}\n${read(root, "settings.gradle.kts") ?? ""}`) ?? path.basename(root),
	};
}

export function gradleFacts(root: string): { text: string; command: string; dependencies: string[] } | undefined {
	const b = gradleBuild(root);
	if (!b) return undefined;
	const names = b.deps.map((d) => `${d.name}${/:.*:/.test(d.name) ? "" : ":(managed)"} (${d.scope})`);
	const junit = names.some((d) => /junit-jupiter|spring-boot-starter-test/.test(d)) ? "JUnit 5 (org.junit.jupiter)" : names.some((d) => /^junit:junit/.test(d)) ? "JUnit 4" : undefined;
	const command = testCommand([TOOL], root)!;
	return {
		text: [
			`Gradle project${runnerOf(TOOL, root).startsWith("./") ? " (./gradlew wrapper present)" : ""}.${b.level ? ` Java ${b.level}.` : ""}`,
			...(names.length ? [`Dependencies: ${names.join(", ")}`] : []),
			...(junit ? [`Tests: ${junit}, run by \`${command}\`.`] : []),
			...(b.plugins.length ? [`Plugins declared: ${b.plugins.join(", ")}.`] : []),
			...(b.main ? [`Main class: ${b.main}`] : []),
		].join("\n"),
		command,
		dependencies: b.deps.map((d) => d.name),
	};
}

/** Builds and starts the program as a plain `java` call, so its output holds nothing of Gradle's. With the application plugin
 *  Gradle lays out the class path itself; without it only a program with no libraries can be started from its classes. */
export function gradleRun(root: string, main: string): string | undefined {
	const b = gradleBuild(root);
	if (!b) return undefined;
	const run = runnerOf(TOOL, root);
	if (b.plugins.includes("application")) return `${run} -q installDist && java -cp "build/install/${b.name}/lib/*" ${main}`;
	return b.deps.some((d) => /^(?:implementation|api|runtimeOnly)$/.test(d.scope)) ? undefined : `${run} -q classes && java -cp "build/classes/java/main${path.delimiter}build/resources/main" ${main}`;
}

const PRINT = `allprojects { afterEvaluate { p -> if (p.plugins.hasPlugin('java')) p.tasks.register('kronyxClassPath') {
  doLast { println 'KRONYX_CP=' + p.sourceSets.test.compileClasspath.plus(p.sourceSets.test.runtimeClasspath).files.findAll { it.name.endsWith('.jar') }.join(File.pathSeparator) } } } }
`;
/** The jars the code and its tests are built and run with, asked of Gradle through a script outside the project. */
export async function gradleClasspath(root: string, timeout: number): Promise<string | undefined> {
	const dir = mkdtempSync(path.join(tmpdir(), "kronyx-gradle-"));
	try {
		const script = path.join(dir, "print.gradle");
		writeFileSync(script, PRINT);
		const { stdout } = await promisify(execFile)(runnerOf(TOOL, root), ["-q", "--offline", "-I", script, "kronyxClassPath"], { cwd: root, timeout, encoding: "utf8", maxBuffer: 16 << 20 });
		return [...stdout.matchAll(/^KRONYX_CP=(.+)$/gm)].map((m) => m[1]!.trim()).join(path.delimiter) || undefined;
	} catch {
		return undefined;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
