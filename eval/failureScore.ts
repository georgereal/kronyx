/**
 * Every way a Java program, its tests, its Maven build and the `java` command can fail, and what the harness says about
 * each (PLAN-030). The lists and samples are in eval/faults/failures.ts.
 *
 *   npm run failure-score                 what is said about each recorded output
 *   npm run failure-score -- --only=null  samples whose name contains the text, with the output and the whole message
 *   npm run failure-score -- --record     run every sample again (JDK, JUnit, Mockito, Maven; about a minute) and keep the
 *                                         output (eval/faults/failures-output.json); also checks that every exception type
 *                                         the installed tools have is in one of the groups
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { explainFailure } from "../src/languages";
import { failureEdit, renderFailureEdit } from "../src/languages/java/failureEdits";
import { JDK_NOT_ORDINARY, JDK_SAMPLES, JDK_SETUP, MAVEN_BASE, MAVEN_SAMPLES, MAVEN_SORTED, TEST_NOT_ORDINARY, TEST_SAMPLES } from "./faults/failures";

const FILE = path.resolve("eval/faults/failures-output.json");
const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const sh = (command: string, cwd: string): Promise<{ code: number; out: string }> => new Promise((done) => execFile("bash", ["-o", "pipefail", "-c", `{ ${command}; } 2>&1`], { cwd, encoding: "utf8", timeout: 90_000, maxBuffer: 1 << 26 }, (e, out) => done({ code: e ? Number((e as { code?: unknown }).code) || 1 : 0, out })));
const POM = `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.x</groupId><artifactId>x</artifactId><version>1.0</version>
  <properties><maven.compiler.release>17</maven.compiler.release><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties>
  <dependencies>
    <dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.10.2</version><scope>test</scope></dependency>
  </dependencies>
</project>
`;
const write = (root: string, files: Record<string, string>) => { for (const [f, t] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); } };

/** Runs the samples, then applies the edit offered for each and runs them again. Kept: the output, the edit, whether it mends it. */
async function withEdits(root: string, run: () => Promise<Record<string, string>>, file: (name: string) => string): Promise<{ out: Record<string, string>; edits: Record<string, string> }> {
	const out = await run();
	const edits: Record<string, string> = {};
	const change = new Map<string, Array<{ line: number; now: string }>>();
	for (const [name, text] of Object.entries(out)) {
		const e = failureEdit(text, () => ({ path: file(name), text: readFileSync(path.join(root, file(name)), "utf8") }));
		if (!e) continue;
		edits[name] = renderFailureEdit(e);
		change.set(e.path, [...(change.get(e.path) ?? []), e]);
	}
	for (const [f, all] of change) { const lines = readFileSync(path.join(root, f), "utf8").split("\n"); for (const e of all) lines[e.line - 1] = e.now; writeFileSync(path.join(root, f), lines.join("\n")); }
	const after = change.size ? await run() : out;
	for (const n of Object.keys(edits)) if (!/^NOTHING /.test(after[n] ?? "")) edits[n] = `WRONG: ${edits[n]} -> ${after[n]?.split("\n").slice(0, 3).join(" | ")}`;
	return { out, edits };
}

type Ran = { out: Record<string, string>; edits: Record<string, string> };

async function jdk(base: string): Promise<Ran> {
	const root = path.join(base, "jdk");
	const names = Object.keys(JDK_SAMPLES);
	write(root, { "src/A.java": `public class A {\n${names.map((n, i) => `  static void c${i}() throws Throwable { ${JDK_SETUP}\n    ${JDK_SAMPLES[n]!} }`).join("\n")}
  public static void main(String[] a) throws Throwable { for (int i = 0; i < ${names.length}; i++) { Thread.interrupted(); System.out.println("@@" + i); try { A.class.getDeclaredMethod("c" + i).invoke(null); System.out.println("NOTHING THROWN"); } catch (java.lang.reflect.InvocationTargetException e) { Throwable t = e.getCause(); System.out.print("Exception in thread \\"main\\" "); var w = new java.io.StringWriter(); t.printStackTrace(new java.io.PrintWriter(w)); System.out.println(String.join("\\n", w.toString().lines().limit(40).toList())); } } System.exit(0); } }\n` });
	return withEdits(root, async () => {
		const r = await sh("javac -g -nowarn -d out src/A.java && java -cp out A", root);
	if (!r.out.includes("@@")) throw new Error(r.out.slice(0, 2000));
	return Object.fromEntries(r.out.split("@@").slice(1).map((p) => [names[Number(p.split("\n")[0])]!, p.split("\n").slice(1).join("\n").trim()]));
	}, () => "src/A.java");
}

async function tests(base: string): Promise<Ran> {
	const root = path.join(base, "tests");
	const names = Object.keys(TEST_SAMPLES);
	const head = "package com.x;\nimport org.junit.jupiter.api.*;\nimport static org.junit.jupiter.api.Assertions.*;\n";
	const mock = "import org.mockito.*;\nimport org.mockito.junit.jupiter.MockitoExtension;\nimport static org.mockito.Mockito.*;\nimport static org.mockito.ArgumentMatchers.*;\n";
	const files: Record<string, string> = { "pom.xml": POM.replace("</dependencies>", `<dependency><groupId>org.mockito</groupId><artifactId>mockito-junit-jupiter</artifactId><version>5.23.0</version><scope>test</scope></dependency></dependencies><dependencyManagement><dependencies>${["byte-buddy", "byte-buddy-agent"].map((a) => `<dependency><groupId>net.bytebuddy</groupId><artifactId>${a}</artifactId><version>1.18.11</version></dependency>`).join("")}</dependencies></dependencyManagement>`) };
	// Mockito judges a call's arguments only when it comes from outside the test's own file.
	files["src/test/java/com/x/Use.java"] = "package com.x; class Use { static void second(java.util.List<String> l) { l.get(2); } }\n";
	names.forEach((n, i) => {
		const s = TEST_SAMPLES[n]!;
		const cls = `S${i}Test`;
		files[`src/test/java/com/x/${cls}.java`] = `${head}${s.mockito ? `${mock}@org.junit.jupiter.api.extension.ExtendWith(MockitoExtension.class)\n` : ""}${s.raw ? s.raw.replaceAll("NAME", cls) : `class ${cls} { ${s.body} }`}\n`;
	});
	write(root, files);
	return withEdits(root, async () => {
		const r = await sh("mvn -q -o test", root);
	if (!r.out.includes("Tests run")) throw new Error(r.out.slice(0, 3000));
	const lines = r.out.split("\n");
	return Object.fromEntries(names.map((n, i) => {
		const mine = new RegExp(`\\bS${i}Test\\b`);
		const out: string[] = [];
		let on = false;
		for (const l of lines) {
			if (/^\[ERROR\]/.test(l)) on = mine.test(l) && !/^\[ERROR\] Tests run/.test(l);
			if (on) out.push(l);
		}
		return [n, out.join("\n").replaceAll(`S${i}Test`, "RowsTest").trim() || "NOTHING FAILED"];
	}));
	}, (n) => `src/test/java/com/x/S${names.indexOf(n)}Test.java`);
}

async function maven(base: string): Promise<Record<string, string>> {
	const names = Object.keys(MAVEN_SAMPLES);
	const queue = [...names];
	const out: Record<string, string> = {};
	await Promise.all(Array.from({ length: 5 }, async () => {
		for (let n = queue.shift(); n; n = queue.shift()) {
			const s = MAVEN_SAMPLES[n]!;
			const root = path.join(base, `mvn-${n}`);
			const pom = s.pom ? s.pom(POM) : POM;
			write(root, { ...(pom ? { "pom.xml": pom } : {}), ...MAVEN_BASE, ...s.files });
			const r = await sh(s.run, root);
			out[n] = r.code ? r.out.replaceAll(realpathSync(root), "/w").replaceAll(root, "/w").trim() : "NOTHING FAILED";
		}
	}));
	return Object.fromEntries(names.map((n) => [n, out[n]!]));
}

const LIST = `import java.nio.file.*; import java.util.*; import java.net.*;
public class Names { public static void main(String[] a) throws Exception {
 try (var s = Files.walk(FileSystems.getFileSystem(URI.create("jrt:/")).getPath("/modules/java.base/java"))) { for (String n : s.map(Object::toString).filter(x -> x.endsWith(".class") && !x.contains("$")).toList()) show(n.substring("/modules/java.base/".length()), Names.class.getClassLoader()); }
 URL[] u = new URL[a.length]; for (int i = 0; i < a.length; i++) u[i] = Path.of(a[i]).toUri().toURL(); var cl = new URLClassLoader(u);
 for (String j : a) try (var z = new java.util.zip.ZipFile(j)) { for (var e : Collections.list(z.entries())) if (e.getName().endsWith(".class") && !e.getName().contains("$") && !e.getName().startsWith("META-INF")) show(e.getName(), cl); } }
 static void show(String f, ClassLoader l) { String n = f.replace('/', '.').replaceAll("\\\\.class$", ""); try { if (Throwable.class.isAssignableFrom(Class.forName(n, false, l))) System.out.println(n); } catch (Throwable t) { } } }`;

/** Exception types of the installed tools that no list names. */
function unplaced(base: string): string[] {
	const root = path.join(base, "names");
	write(root, { "Names.java": LIST });
	execFileSync("javac", ["-nowarn", "-d", root, path.join(root, "Names.java")]);
	const m2 = path.join(homedir(), ".m2/repository");
	const jars = ["org/junit/jupiter/junit-jupiter-api/5.10.2", "org/junit/jupiter/junit-jupiter-params/5.10.2", "org/junit/platform/junit-platform-commons/1.10.2", "org/opentest4j/opentest4j/1.3.0", "org/mockito/mockito-core/5.23.0", "org/mockito/mockito-junit-jupiter/5.23.0", "org/apiguardian/apiguardian-api/1.1.2"].map((d) => path.join(m2, d)).filter(existsSync).flatMap((d) => readdirSync(d).filter((f) => f.endsWith(".jar") && !/sources|javadoc/.test(f)).map((f) => path.join(d, f)));
	const home = /Maven home: (.*)/.exec(execFileSync("mvn", ["-v"], { encoding: "utf8" }))?.[1]?.trim();
	if (home) jars.push(...readdirSync(path.join(home, "lib")).filter((f) => /^(?:maven|wagon)-.*\.jar$/.test(f)).map((f) => path.join(home, "lib", f)));
	const names = [...new Set(execFileSync("java", ["-cp", root, "Names", ...jars], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\n").filter(Boolean))];
	if (names.length < 200) throw new Error(`only ${names.length} exception types were read from the installed tools`);
	const sampled = new Set([...Object.keys(JDK_SAMPLES), ...Object.keys(TEST_SAMPLES)].map((n) => n.replace(/#.*$/, "")));
	return names.filter((n) => !sampled.has(n) && !JDK_NOT_ORDINARY.some((g) => g.names.test(n)) && !TEST_NOT_ORDINARY.some((g) => g.names.test(n)) && !(/^org\.(?:apache\.maven|eclipse)/.test(n) && MAVEN_SORTED.some((g) => g.names.test(n))));
}

async function main(): Promise<void> {
	if (process.argv.includes("--record")) {
		const base = mkdtempSync(path.join(tmpdir(), "failures-"));
		try {
			const [a, b, c] = await Promise.all([jdk(base), tests(base), maven(base)]);
			writeFileSync(FILE, `${JSON.stringify({ jdk: a.out, tests: b.out, maven: c, edits: { ...a.edits, ...b.edits } }, null, 1).replaceAll(homedir(), "/home/me")}\n`);
			const left = unplaced(base);
			console.log(left.length ? `in no list: ${left.join(", ")}` : "every exception type of the installed tools is in a list");
		} finally { rmSync(base, { recursive: true, force: true }); }
	}
	const saved = JSON.parse(readFileSync(FILE, "utf8")) as Record<string, Record<string, string>>;
	const only = arg("only");
	const { edits = {}, ...areas } = saved;
	const wrong = Object.entries(edits).filter(([, e]) => e.startsWith("WRONG"));
	console.log(`${Object.keys(edits).length} with an exact edit, ${wrong.length} of them wrong`);
	for (const [n, e] of Object.entries(edits)) if (only ? only === "all" || n.toLowerCase().includes(only.toLowerCase()) : e.startsWith("WRONG")) console.log(`  ${n}: ${e}`);
	for (const [area, all] of Object.entries(areas)) {
		const rows = Object.entries(all).map(([name, out]) => ({ name, out, said: /^NOTHING /.test(out) ? undefined : explainFailure(out) }));
		console.log(`${area}: ${rows.length} samples, ${rows.filter((r) => r.said).length} explained, ${rows.filter((r) => /^NOTHING /.test(r.out)).length} that do not fail`);
		for (const r of rows) if (only ? only === "all" || r.name.toLowerCase().includes(only.toLowerCase()) : !r.said) console.log(only ? `## ${r.name}\n${r.out.slice(0, 1500)}\n=> ${r.said ?? "nothing"}` : `  ${r.name}: ${r.out.split("\n").filter((l) => l.trim()).slice(0, 2).join(" | ").slice(0, 260)}`);
	}
}
void main().catch((e) => { console.error(e); process.exit(1); });
