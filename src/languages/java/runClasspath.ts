/**
 * Run-classpath facts (vscode-free). A Maven project's dependencies live in the local repository, not in
 * target/classes, so `java -cp target/classes Main` cannot load a class from a dependency jar and dies with
 * NoClassDefFoundError / ClassNotFoundException. The harness knows the resolved classpath (classpathFacts),
 * so it states which jar holds the missing class and gives the model's own command back with that classpath
 * added — everything else in the command stays as the model wrote it.
 *
 * adv-nemotron-v2 (2026-12-21): seven identical `java -cp target/classes …` runs after a green board, each
 * failing on org/apache/poi/ss/usermodel/Workbook, until loop control stopped the run.
 */

/** The class a JVM start-up failure names, dotted (`org.apache.poi.ss.usermodel.Workbook`), or undefined. */
export function missingClassOf(output: string): string | undefined {
	const m = /(?:NoClassDefFoundError|ClassNotFoundException):?\s+([\w$/.]+)/.exec(output);
	if (!m?.[1]) return undefined;
	return m[1].replace(/\//g, ".").replace(/\$/g, ".").replace(/\.$/, "");
}

const CP_FLAG = /(^|\s)(-cp|-classpath|--class-path)\s+("[^"]*"|'[^']*'|\S+)/;
/** File the model's corrected command writes the resolved classpath to (build output, never source). */
export const CLASSPATH_FILE = "target/classpath.txt";

/**
 * The model's command with the dependency classpath added to its `java -cp` segment, or undefined when the
 * command has no `java -cp` segment to extend. The classpath is built by Maven into CLASSPATH_FILE first, so
 * the command stays short and does not depend on a path the harness resolved on this machine.
 */
export function withDependencyClasspath(command: string, delimiter = ":"): string | undefined {
	const segments = command.split("&&").map((s) => s.trim());
	const at = segments.findIndex((s) => /(^|\s)java\s/.test(s) && CP_FLAG.test(s));
	if (at < 0) return undefined;
	const fixed = segments[at]!.replace(CP_FLAG, (_all, lead: string, flag: string, value: string) => {
		const bare = value.replace(/^["']|["']$/g, "");
		return `${lead}${flag} "${bare}${delimiter}$(cat ${CLASSPATH_FILE})"`;
	});
	const build = `mvn -q dependency:build-classpath -Dmdep.outputFile=${CLASSPATH_FILE}`;
	return [...segments.slice(0, at), build, fixed, ...segments.slice(at + 1)].join(" && ");
}
