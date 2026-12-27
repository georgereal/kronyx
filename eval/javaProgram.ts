/**
 * Runs a finished Maven project's program, for functional checks that judge behavior rather than source text.
 * Builds once (offline first, then online), resolves the dependency classpath once, finds the main class, and
 * runs it with arguments from the project root (the program's relative default paths resolve there).
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface ProgramRun {
	status: number | null;
	stdout: string;
	stderr: string;
}

export interface JavaProgram {
	/** Why the program cannot be run, when it cannot. */
	unavailable?: string;
	/** False when only target/classes is on the classpath (dependencies could not be resolved). */
	withDependencies: boolean;
	run(args: string[]): ProgramRun;
	/** Runs `mvn test` and says whether it passed. */
	testsPass(): boolean;
}

const mvn = (root: string, args: string[], timeout = 240000) =>
	spawnSync("mvn", ["-q", "-B", ...args], { cwd: root, encoding: "utf8", timeout });

/** mvn offline first (fast, no network), then online when the offline attempt fails. */
const mvnEither = (root: string, args: string[]) => {
	const offline = mvn(root, ["-o", ...args]);
	return offline.status === 0 ? offline : mvn(root, args);
};

function javaFiles(dir: string): string[] {
	if (!fs.existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...javaFiles(p));
		else if (entry.name.endsWith(".java")) out.push(p);
	}
	return out;
}

/** The fully qualified name of the class with `static void main`, preferring `preferred` when several have one. */
export function mainClassOf(root: string, preferred?: string): string | undefined {
	const candidates: string[] = [];
	for (const file of javaFiles(path.join(root, "src/main/java"))) {
		const text = fs.readFileSync(file, "utf8");
		if (!/public\s+static\s+void\s+main\s*\(/.test(text)) continue;
		const pkg = text.match(/^\s*package\s+([\w.]+)\s*;/m)?.[1];
		const name = path.basename(file, ".java");
		candidates.push(pkg ? `${pkg}.${name}` : name);
	}
	return candidates.find((c) => preferred && c.endsWith(`.${preferred}`)) ?? candidates[0];
}

const cache = new Map<string, JavaProgram>();

export function javaProgram(root: string, preferredMain?: string): JavaProgram {
	const key = `${root}\0${preferredMain ?? ""}`;
	const known = cache.get(key);
	if (known) return known;
	const program = buildProgram(root, preferredMain);
	cache.set(key, program);
	return program;
}

function buildProgram(root: string, preferredMain?: string): JavaProgram {
	const none = (unavailable: string): JavaProgram => ({
		unavailable,
		withDependencies: false,
		run: () => ({ status: null, stdout: "", stderr: unavailable }),
		testsPass: () => false,
	});
	const compiled = mvnEither(root, ["compile"]);
	if (compiled.status !== 0) return none(`does not compile: ${firstError(compiled.stdout + compiled.stderr)}`);
	const mainClass = mainClassOf(root, preferredMain);
	if (!mainClass) return none("no class with a main method under src/main/java");
	const cpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "kronyx-cp-")), "cp.txt");
	const cp = mvnEither(root, ["dependency:build-classpath", `-Dmdep.outputFile=${cpFile}`]);
	const deps = cp.status === 0 && fs.existsSync(cpFile) ? fs.readFileSync(cpFile, "utf8").trim() : "";
	const classpath = [path.join(root, "target/classes"), deps].filter(Boolean).join(path.delimiter);
	let tests: boolean | undefined;
	return {
		withDependencies: deps !== "",
		run(args) {
			const r = spawnSync("java", ["-cp", classpath, mainClass, ...args], { cwd: root, encoding: "utf8", timeout: 30000 });
			return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
		},
		testsPass() {
			tests ??= mvnEither(root, ["test"]).status === 0;
			return tests;
		},
	};
}

function firstError(output: string): string {
	const lines = output.split("\n");
	const located = lines.find((l) => /\.java:\[\d+,\d+\]|\.java:\d+: error/.test(l));
	const line = located ?? lines.find((l) => /\bERROR\b|error:/.test(l)) ?? "build failed";
	return line.replace(/^.*\/src\//, "src/").trim().slice(0, 200);
}

/** Writes a scratch input file outside the workspace (so checks never change the project) and returns its path. */
export function scratchFile(name: string, text: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kronyx-fn-"));
	const file = path.join(dir, name);
	fs.writeFileSync(file, text);
	return file;
}

export { methodsOf, stripComments, testMethods } from "../src/languages/java/javaSource";
