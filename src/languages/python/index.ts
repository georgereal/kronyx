/** Python, with unittest or pytest. What its messages mean and how its tools are called is in rules/; here is what has to be
 *  worked out from a project (vscode-free). */
import { pythonPlannedNames } from "./names";
import { MANIFESTS, pythonPackages } from "./packages";
import { existsSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { isTestPath } from "../../harness/tools/requirementCheck";
import { cleanBy } from "../engine/clean";
import { buildBy } from "../engine/compile";
import { explainer } from "../engine/explain";
import { errorPlace, everyAlphabet, isServer, type RuleFile } from "../engine/files";
import { changed, readText as read } from "../engine/read";
import { askParser } from "../engine/script";
import { testCommand, type Tool } from "../engine/tools";
import { existingTestFile, testFolder } from "../layouts";
import type { Language } from "../types";
import { watched } from "../engine/watch";
import { activeVenv } from "./venv";
import { followPython } from "./follow";
import { pythonWatch } from "./watch";
import { pythonGuide, requirementsIn } from "./libraryGuide";
import { RULE_FILES, RULES } from "./rules";

const TOOLS = [RULE_FILES.pytest.tool, RULE_FILES.python.tool] as readonly Tool[];
const READS = RULE_FILES.python.tool.reads;

const PARSE = `import ast,json,sys,warnings
warnings.simplefilter("ignore")
def one(t):
    try:
        ast.parse(t)
        return {"count": 0}
    except SyntaxError as e:
        return {"count": 1, "line": e.lineno or 1, "error": e.msg}
    except ValueError as e:
        return {"count": 1, "line": 1, "error": str(e)}
print(json.dumps([one(t) for t in json.load(sys.stdin)]))`;

const MAIN = /^if\s+__name__\s*==\s*["']__main__["']\s*:/m;
const LIKELY = ["__main__.py", "main.py", "cli.py", "app.py"];
function entryFile(root: string, files: readonly string[]): string | undefined {
	const all = files.filter((f) => f.endsWith(".py") && !isTestPath(f) && (path.posix.basename(f) === "__main__.py" || MAIN.test(read(root, f) ?? "")));
	const rank = (f: string) => { const i = LIKELY.indexOf(path.posix.basename(f)); return i < 0 ? LIKELY.length : i; };
	return all.sort((a, b) => rank(a) - rank(b) || a.split("/").length - b.split("/").length)[0];
}

/** A file in a package is started by its module's name, so its imports work. */
function runCommand(root: string, files: readonly string[]): string | undefined {
	const file = entryFile(root, files);
	if (!file) return undefined;
	const python = existsSync(path.join(root, ".venv/bin/python")) ? ".venv/bin/python" : "python3";
	const src = file.startsWith("src/") ? "PYTHONPATH=src " : "";
	const inside = src ? file.slice(4) : file;
	return inside.includes("/") ? `${src}${python} -m ${inside.replace(/(?:\/__main__)?\.py$/, "").replaceAll("/", ".")}` : `${src}${python} ${file}`;
}

function facts(root: string): { text: string; command: string; dependencies: string[] } | undefined {
	const project = read(root, "pyproject.toml");
	const wanted = read(root, "requirements.txt");
	const command = testCommand(TOOLS, root);
	if (project === undefined && wanted === undefined && !command && !existsSync(path.join(root, "setup.py"))) return undefined;
	const deps = [...(/^dependencies\s*=\s*\[([^\]]*)\]/m.exec(project ?? "")?.[1]?.matchAll(/["']([^"']+)["']/g) ?? [])].map((m) => m[1]!);
	const lines = (wanted ?? "").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean);
	const version = /^requires-python\s*=\s*["']([^"']+)["']/m.exec(project ?? "")?.[1];
	return {
		text: [
			`Python project${version ? ` (Python ${version})` : ""}${existsSync(path.join(root, ".venv")) ? ", with a virtual environment in .venv, which is active for every command" : ""}.`,
			`Dependencies: ${[...deps, ...lines].join(", ") || "none, only Python's own library"}`,
			...(command ? [`Tests: ${command.includes("pytest") ? "pytest" : "unittest"}, run by \`${command}\`.`] : []),
		].join("\n"),
		command: command ?? "",
		dependencies: [...deps, ...lines],
	};
}

const DECLARES = /^\s*(?:async\s+def|def|class)\s+\w+/;
const testNames = (source: string): string[] => [...source.matchAll(/^[ \t]*(?:async[ \t]+)?def[ \t]+(test\w*)[ \t]*\(/gm)].map((m) => m[1]!);

const installedIn = (root: string): string[] => [".venv", "venv"].flatMap((d) => { try { return readdirSync(path.join(root, d, "lib")).map((v) => path.join(d, "lib", v, "site-packages")); } catch { return []; } });

export const python: Language = {
	id: "python",
	name: "Python",
	extensions: [".py"],
	declares: { indented: true, common: RULE_FILES.python.commonMethods, inPlace: RULE_FILES.python.changesInPlace },
	tools: TOOLS.map((t) => t.id),
	syntax: (texts) => askParser("python3", ["-I", "-c", PARSE], texts),
	clean: (command, output) => cleanBy(TOOLS, command, output),
	explain: (output, only, context) => explainer(RULES, READS.failure)(output, only, undefined, context),
	commandEnv: activeVenv,
	errorPlace: (output) => errorPlace(Object.values(RULE_FILES) as unknown as RuleFile[], output),
	// Its fault handler, turned on by PYTHONFAULTHANDLER, writes every frame when the process is aborted.
	standsAt: async (pid, command, output) => {
		if (!/^\S*(?:python[\d.]*|Python)\s|\/pytest\b/.test(command)) return undefined;
		const from = output().length;
		process.kill(pid, "SIGABRT");
		for (let i = 0; i < 20 && !/most recent call first/.test(output().slice(from)); i++) await new Promise((r) => setTimeout(r, 100));
		await new Promise((r) => setTimeout(r, 100));
		const part = /Current thread [^\n]*\n((?: +File .*\n?)+)/.exec(output().slice(from))?.[1] ?? "";
		return { frames: [...part.matchAll(/File "([^"]+)", line (\d+) in (\S+)/g)].map((m) => ({ path: m[1]!, line: Number(m[2]), ...(m[3] === "<module>" ? {} : { name: m[3]! }) })) };
	},
	alphabets: (text) => everyAlphabet([RULE_FILES.python] as unknown as RuleFile[], text),
	build: buildBy(READS.error, RULES.failure.filter((r) => /^(?:Syntax|Indentation|Tab)$/.test(r.name ?? "")).map((r) => ({ ...r, name: `${r.name}Error` })), [".py"]),
	project: { facts, runCommand, serves: (source, dependencies) => isServer(Object.values(RULE_FILES) as unknown as RuleFile[], source, dependencies) },
	outline: (lines) => lines.filter((l) => DECLARES.test(l)).map((l) => l.replace(/:\s*(?:#.*)?$/, "").trimEnd()),
	guide: async (root, text, sources, done, beside) => (await pythonGuide(root, text, sources.filter((f) => f.path.endsWith(".py")).map((f) => f.text), requirementsIn(Object.fromEntries(MANIFESTS.flatMap((f) => { const t = read(root, f); return t === undefined ? [] : [[f, t]]; }))), done, beside)) ?? null,
	packages: pythonPackages(MANIFESTS),
	libraries: (root) => changed(root, [...MANIFESTS, ...installedIn(root)]),
	unknownNames: (root, text, sources) => pythonPlannedNames(root, text, sources.filter((f) => f.path.endsWith(".py")).map((f) => f.text)),
	testOutline: (text) => {
		const names = testNames(text);
		const helpers = [...text.matchAll(/^[ \t]*def[ \t]+((?!test)\w+[ \t]*\([^)]*\))/gm)].map((m) => m[1]!);
		const classes = [...text.matchAll(/^class[ \t]+(\w+)/gm)].map((m) => m[1]!);
		return `${classes.length ? ` (class ${classes.join(", ")})` : ""}: tests ${names.join(", ") || "(none)"}${helpers.length ? `; helpers: ${helpers.join("; ")}` : ""}`;
	},
	tests: {
		names: testNames,
		watch: (source, _path, out) => watched(source, out, pythonWatch()),
		assertion: (source, _test, line) => {
			const lines = source.split("\n");
			const depth = (l: string) => /^\s*/.exec(l)![0].length;
			const from = lines.slice(0, line).flatMap((l, i) => (/^\s*(?:async\s+)?def\s+test\w*/.test(l) ? [i] : [])).at(-1);
			if (from === undefined) return undefined;
			const next = lines.findIndex((l, i) => i > from && !!l.trim() && depth(l) <= depth(lines[from]!) && !/^\s*\)/.test(l));
			let to = next < 0 ? lines.length : next;
			while (to > from + 1 && !lines[to - 1]!.trim()) to--;
			return line <= to ? { from: from + 1, to, files: [] } : undefined;
		},
		follow: followPython,
		fileFor: (code, tests = []) => (isTestPath(code) ? undefined : existingTestFile(code, tests) ?? path.posix.join(testFolder(code, tests) ?? "tests", `test_${path.posix.basename(code)}`)),
	},
	program: {
		startedBy: (command) => {
			const m = /(?:^|[\s;&|/])python[\d.]*\s+(?:-[A-Zbdiqsuv]+\s+)*(?:-m\s+([\w.]+)|(\S+)\.py)(?=\s|$)/.exec(command);
			const name = m?.[1]?.split(".").pop() ?? m?.[2]?.split("/").pop();
			return m?.[1] && /^(?:unittest|pytest|compileall|py_compile|pip|venv|mypy)$/.test(name!) ? undefined : name;
		},
		entryFile,
	},
};
