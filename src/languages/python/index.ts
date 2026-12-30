/** Python, with unittest or pytest. What its messages mean and how its tools are called is in rules/; here is what has to be
 *  worked out from a project (vscode-free). */
import { existsSync } from "node:fs";
import * as path from "node:path";
import { isTestPath } from "../../harness/tools/requirementCheck";
import { cleanBy } from "../engine/clean";
import { buildBy } from "../engine/compile";
import { explainer } from "../engine/explain";
import { errorPlace, isServer, type RuleFile } from "../engine/files";
import { readText as read } from "../engine/read";
import { askParser } from "../engine/script";
import { testCommand, type Tool } from "../engine/tools";
import type { Language } from "../types";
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
			`Python project${version ? ` (Python ${version})` : ""}${existsSync(path.join(root, ".venv")) ? ", with a virtual environment in .venv" : ""}.`,
			`Dependencies: ${[...deps, ...lines].join(", ") || "none, only Python's own library"}`,
			...(command ? [`Tests: ${command.includes("pytest") ? "pytest" : "unittest"}, run by \`${command}\`.`] : []),
		].join("\n"),
		command: command ?? "",
		dependencies: [...deps, ...lines],
	};
}

const DECLARES = /^\s*(?:async\s+def|def|class)\s+\w+/;
const testNames = (source: string): string[] => [...source.matchAll(/^[ \t]*(?:async[ \t]+)?def[ \t]+(test\w*)[ \t]*\(/gm)].map((m) => m[1]!);

export const python: Language = {
	id: "python",
	name: "Python",
	extensions: [".py"],
	tools: TOOLS.map((t) => t.id),
	syntax: (texts) => askParser("python3", ["-I", "-c", PARSE], texts),
	clean: (command, output) => cleanBy(TOOLS, command, output),
	explain: explainer(RULES, READS.failure),
	errorPlace: (output) => errorPlace(Object.values(RULE_FILES) as unknown as RuleFile[], output),
	build: buildBy(READS.error, RULES.failure.filter((r) => /^(?:Syntax|Indentation|Tab)$/.test(r.name ?? "")).map((r) => ({ ...r, name: `${r.name}Error` })), [".py"]),
	project: { facts, runCommand, serves: (source, dependencies) => isServer(Object.values(RULE_FILES) as unknown as RuleFile[], source, dependencies) },
	outline: (lines) => lines.filter((l) => DECLARES.test(l)).map((l) => l.replace(/:\s*(?:#.*)?$/, "").trimEnd()),
	testOutline: (text) => {
		const names = testNames(text);
		const helpers = [...text.matchAll(/^[ \t]*def[ \t]+((?!test)\w+[ \t]*\([^)]*\))/gm)].map((m) => m[1]!);
		const classes = [...text.matchAll(/^class[ \t]+(\w+)/gm)].map((m) => m[1]!);
		return `${classes.length ? ` (class ${classes.join(", ")})` : ""}: tests ${names.join(", ") || "(none)"}${helpers.length ? `; helpers: ${helpers.join("; ")}` : ""}`;
	},
	tests: {
		names: testNames,
		fileFor: (code) => (isTestPath(code) ? undefined : `tests/test_${path.posix.basename(code)}`),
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
