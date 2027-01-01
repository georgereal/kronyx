/**
 * Projects to work on, as data: eval/projects/<id>/ holds `project.json` (the task, its stack and its tier), `start/` (what the model gets),
 * `reference/` (a correct solution, laid over start) and `hidden/` (tests the model never sees). A finished workspace is
 * judged by running those tests in a copy of it, so one runner serves every language: adding a project takes no code.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { languageOf } from "../src/languages";
import { isTestPath } from "../src/harness/tools/requirementCheck";
import type { Gate } from "../src/harness/report/gates";
import TIERS from "./projects/tiers.json";

export type Tier = keyof typeof TIERS.tiers;
export interface EvalProject { id: string; kind: "feature" | "bugfix" | "refactor"; language: string; stack: string; tier: Tier; task: string; dir: string;
	/** Where the project stands when it is not `start/` of its folder. */
	start?: string }
export interface ProjectCheck { name: string; pass: boolean; detail?: string }

/** The bundle runs from eval/.build, a test from its own folder; both have the repository as the working directory. */
const DIR = path.join(process.cwd(), "eval/projects");
const GENERATED = new Set([".git", "target", "build", ".gradle", "node_modules", "dist", "__pycache__", ".venv", ".kronyx"]);
const read = (f: string): string => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };

export const PROJECTS: EvalProject[] = (fs.existsSync(DIR) ? fs.readdirSync(DIR) : []).sort()
	.filter((id) => fs.existsSync(path.join(DIR, id, "project.json")))
	.map((id) => ({ id, dir: path.join(DIR, id), ...(JSON.parse(read(path.join(DIR, id, "project.json"))) as Omit<EvalProject, "id" | "dir">) }));

export const startOf = (p: EvalProject): string => p.start ?? path.join(p.dir, "start");

/** Files under a folder, relative. Generated folders count only at the top: `src/…/build` is a package. */
export function filesUnder(root: string, rel = ""): string[] {
	if (!fs.existsSync(path.join(root, rel))) return [];
	return fs.readdirSync(path.join(root, rel), { withFileTypes: true }).flatMap((e) => {
		const p = rel ? `${rel}/${e.name}` : e.name;
		if ((!rel || e.name === "__pycache__") && GENERATED.has(e.name)) return [];
		if (e.isDirectory()) return filesUnder(root, p);
		return [p];
	});
}

function copyInto(from: string, to: string): void {
	for (const f of filesUnder(from)) {
		fs.mkdirSync(path.dirname(path.join(to, f)), { recursive: true });
		fs.copyFileSync(path.join(from, f), path.join(to, f));
	}
}

/** What the machine has to provide and the project cannot hold. */
function setUp(root: string): void {
	if (fs.existsSync(path.join(root, "gradlew"))) fs.chmodSync(path.join(root, "gradlew"), 0o755);
	// Python's libraries are not installed for each run: the project gets the environment that has them.
	const venv = path.join(root, ".venv"), python = process.env.KRONYX_EVAL_PYTHON ?? "/Volumes/Kronyx/python";
	if (fs.existsSync(path.join(root, "requirements.txt")) && !fs.existsSync(venv) && fs.existsSync(python)) fs.symlinkSync(python, venv);
	const pkg = JSON.parse(read(path.join(root, "package.json")) || "{}") as { dependencies?: object; devDependencies?: object };
	for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
		// React's types are only in the web part's packages.
		const from = ["node_modules", "web/node_modules"].map((d) => path.join(process.cwd(), d, name)).find((d) => fs.existsSync(d));
		const to = path.join(root, "node_modules", name);
		if (!from || fs.existsSync(to)) continue;
		fs.mkdirSync(path.dirname(to), { recursive: true });
		fs.symlinkSync(from, to);
		const bin = (JSON.parse(read(path.join(from, "package.json")) || "{}") as { bin?: string | Record<string, string> }).bin;
		for (const [cmd, file] of Object.entries(typeof bin === "string" ? { [name.split("/").pop()!]: bin } : bin ?? {})) {
			const link = path.join(root, "node_modules/.bin", cmd);
			fs.mkdirSync(path.dirname(link), { recursive: true });
			if (!fs.existsSync(link)) fs.symlinkSync(path.join("..", name, file), link);
		}
	}
}

/** A fresh workspace: the start files, with `over` laid on top. */
export function projectWorkspace(p: EvalProject, ...over: Array<"reference" | "hidden">): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "kronyx-eval-ws-"));
	copyInto(startOf(p), root);
	for (const o of over) copyInto(path.join(p.dir, o), root);
	setUp(root);
	return root;
}

export interface TestResult { name: string; ok: boolean; said?: string }
export interface TestRun { ok: boolean; output: string; tests: TestResult[] }

const sh = (root: string, cmd: string, args: string[]) => {
	const r = spawnSync(cmd, args, { cwd: root, encoding: "utf8", timeout: 300_000, maxBuffer: 64 << 20, env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
	return { ok: r.status === 0, output: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};
/** Offline first: faster, and the same on every run. Only a missing download is worth the network. */
const offlineFirst = (root: string, cmd: string, args: string[], flag: string) => {
	const r = sh(root, cmd, [flag, ...args]);
	return r.ok || !/offline/i.test(r.output) ? r : sh(root, cmd, args);
};

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#10;/g, " ").replace(/&apos;/g, "'").replace(/&amp;/g, "&");
export function junitResults(xml: string): TestResult[] {
	return [...xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map((m) => {
		const name = unescape(/(?:^|\s)name="([^"]*)"/.exec(m[1]!)?.[1] ?? "?").replace(/\(.*\)$/, "");
		const bad = /<(?:failure|error)\b(?:[^>"]|"[^"]*")*>/.exec(m[2] ?? "")?.[0];
		return bad ? { name, ok: false, said: unescape(/\bmessage="([^"]*)"/.exec(bad)?.[1] ?? /\btype="([^"]*)"/.exec(bad)?.[1] ?? "failed").slice(0, 300) } : { name, ok: true };
	});
}
const reports = (root: string, dir: string) => (fs.existsSync(path.join(root, dir)) ? fs.readdirSync(path.join(root, dir)) : []).filter((f) => f.endsWith(".xml")).flatMap((f) => junitResults(read(path.join(root, dir, f))));

/** Runs the project's tests with its own build tool. */
export function runTests(root: string): TestRun {
	const has = (f: string) => fs.existsSync(path.join(root, f));
	if (has("pom.xml")) { const r = offlineFirst(root, "mvn", ["-q", "-B", "test"], "-o"); return { ...r, tests: reports(root, "target/surefire-reports") }; }
	if (has("gradlew")) { const r = offlineFirst(root, "./gradlew", ["test"], "--offline"); return { ...r, tests: reports(root, "build/test-results/test") }; }
	if (has("package.json")) {
		const r = sh(root, "npm", ["test", "--silent"]);
		const xml = path.join(root, "node-tests.xml");
		if (has("node_modules/vitest")) {
			sh(root, process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--reporter=junit", `--outputFile=${xml}`]);
			const tests = junitResults(read(xml)).map((t) => ({ ...t, name: t.name.split(" > ").pop()! }));
			fs.rmSync(xml, { force: true });
			return { ...r, tests };
		}
		const files = filesUnder(root).filter((f) => /\.test\.[cm]?[jt]s$/.test(f));
		const built = fs.existsSync(path.join(root, "dist")) ? filesUnder(path.join(root, "dist")).filter((f) => /\.test\.[cm]?js$/.test(f)).map((f) => `dist/${f}`) : files;
		if (built.length) sh(root, process.execPath, ["--test", "--test-reporter=junit", `--test-reporter-destination=${xml}`, ...built]);
		const tests = junitResults(read(xml));
		fs.rmSync(xml, { force: true });
		return { ...r, tests };
	}
	if (has("pytest.ini")) {
		const xml = path.join(root, "pytest-results.xml");
		const r = sh(root, has(".venv/bin/python") ? path.join(root, ".venv/bin/python") : "python3", ["-m", "pytest", "-q", `--junitxml=${xml}`]);
		const tests = junitResults(read(xml));
		fs.rmSync(xml, { force: true });
		return { ...r, tests };
	}
	const r = sh(root, "python3", ["-m", "unittest", "discover", "-v", "-s", "tests", "-t", "."]);
	const tests = [...r.output.matchAll(/^(\w+) \([\w.]+\)(?:\n[^\n]*?)?\s*\.\.\. (ok|FAIL|ERROR)/gm)].map((m) => ({ name: m[1]!, ok: m[2] === "ok", ...(m[2] === "ok" ? {} : { said: saidOf(r.output, m[1]!) }) }));
	return { ...r, tests };
}
const saidOf = (output: string, test: string) => new RegExp(`(?:FAIL|ERROR): ${test} [\\s\\S]*?\\n(\\w*(?:Error|Exception)[^\\n]*)`).exec(output)?.[1]?.slice(0, 300) ?? "failed";

/** The first line that says what went wrong in a build. */
const firstError = (output: string) => (output.split("\n").find((l) => /error[: ]|\bERROR\b|Error:/.test(l) && !/BUILD|Failed to execute/.test(l)) ?? "it failed").replace(/\S*\/kronyx-eval-ws-[^/]*\//g, "").trim().slice(0, 240);

const testNames = (dir: string) => new Map(filesUnder(dir).map((f) => [f, languageOf(f)?.tests?.names(read(path.join(dir, f))) ?? []] as const).filter(([, names]) => names.length));

/** How many more assertions the test files of `now` hold than those of `start`: one that was only reworded is not new. */
export function newAssertions(start: string, now: string): number {
	const of = (dir: string) => filesUnder(dir).filter(isTestPath).flatMap((f) => read(path.join(dir, f)).split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter((l) => !/^(?:import|from|\/\/|#|\*)/.test(l) && /\b(?:assert\w*|andExpect|expect|verify|deepEqual|strictEqual)\b.*\(/.test(l)));
	return Math.max(0, of(now).length - of(start).length);
}

/** What a finished workspace does. It is copied first: a check never changes what the run left behind. */
export function projectChecks(p: EvalProject, workspace: string): ProjectCheck[] {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "kronyx-eval-ws-"));
	try {
		copyInto(workspace, root);
		setUp(root);
		const own = runTests(root);
		const failed = own.tests.filter((t) => !t.ok);
		const out: ProjectCheck[] = [{ name: "builds, and its tests pass", pass: own.ok && own.tests.length > 0, ...(own.ok ? {} : { detail: failed.length ? failed.map((t) => `${t.name}: ${t.said}`).join("; ").slice(0, 400) : firstError(own.output) }) }];
		const before = [...testNames(startOf(p))].flatMap(([, n]) => n);
		const now = [...testNames(workspace)].flatMap(([, n]) => n);
		const lost = before.filter((n) => !now.includes(n));
		out.push({ name: "the tests it had are still there", pass: !lost.length, ...(lost.length ? { detail: `gone: ${lost.join(", ")}` } : {}) });
		// A new case may stand in a test that was there: its assertion is what was added (nemotron tiers-r4-gradle-durations).
		const cases = newAssertions(startOf(p), workspace);
		out.push({ name: "tests were added", pass: now.length > before.length || cases > 0, detail: `${now.length - before.length} more than before, ${cases} new assertion${cases === 1 ? "" : "s"}` });
		copyInto(path.join(p.dir, "hidden"), root);
		const all = runTests(root);
		for (const name of [...testNames(path.join(p.dir, "hidden"))].flatMap(([, n]) => n)) {
			const t = all.tests.find((x) => x.name === name && !own.tests.some((o) => o === x));
			out.push({ name, pass: t?.ok ?? false, ...(t?.ok ? {} : { detail: t?.said ?? `did not run: ${firstError(all.output)}` }) });
		}
		return out;
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

export const projectGates = (p: EvalProject, workspace: string, gate: (name: string, pass: boolean, detail?: string) => Gate): Gate[] => projectChecks(p, workspace).map((c) => gate(`project: ${c.name}`, c.pass, c.pass ? undefined : c.detail));
export const maxTurnsOf = (p: EvalProject): number => TIERS.tiers[p.tier].maxTurns;
