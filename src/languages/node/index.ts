/** JavaScript and TypeScript on Node. What its messages mean and how its tools are called is in rules/; here is what has to
 *  be worked out from a project (vscode-free). */
import { isTestPath } from "../../harness/tools/requirementCheck";
import { cleanBy } from "../engine/clean";
import { buildBy } from "../engine/compile";
import { explainer } from "../engine/explain";
import { errorPlace, isServer, type RuleFile } from "../engine/files";
import { readText as read } from "../engine/read";
import { askParser } from "../engine/script";
import { testCommand, usedIn, type Tool } from "../engine/tools";
import type { Language } from "../types";
import { RULE_FILES, RULES } from "./rules";

const TOOLS = [RULE_FILES.npm.tool, RULE_FILES.node.tool, RULE_FILES.typescript.tool, ...RULE_FILES.tests.tools] as readonly Tool[];
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** Node's own TypeScript parser, which reads JavaScript too. A Node without it gives no answer. */
const PARSE = `const m=require("module"),t=JSON.parse(require("fs").readFileSync(0,"utf8"));
if(!m.stripTypeScriptTypes)process.exit(1);
console.log(JSON.stringify(t.map(s=>{try{m.stripTypeScriptTypes(s.replace(/^#!.*/,""),{mode:"transform",sourceUrl:"kx.ts"});return{count:0}}
catch(e){return{count:1,line:Number(/^kx\\.ts:(\\d+)/m.exec(e.stack)?.[1]??1),error:e.message.split("\\n")[0]}}})))`;

interface Package { type?: string; main?: string; bin?: string | Record<string, string>; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
function packageOf(root: string): Package | undefined {
	try { return JSON.parse(read(root, "package.json") ?? "") as Package; } catch { return undefined; }
}

const LIKELY = /^(?:src\/)?(?:cli|main|index|app|server)\.[cm]?[jt]s$/;
function entryFile(root: string, files: readonly string[]): string | undefined {
	const pkg = packageOf(root);
	const own = files.filter((f) => EXTENSIONS.some((e) => f.endsWith(e)) && !isTestPath(f) && !f.endsWith(".d.ts"));
	const started = /\bnode\s+(?:--\S+\s+)*(\S+\.[cm]?[jt]s)/.exec(pkg?.scripts?.start ?? "")?.[1];
	// A built file stands for its source: dist/cli.js is src/cli.ts.
	const source = (named: string | undefined) => {
		const f = named?.replace(/^\.\//, "");
		return f && (own.find((x) => x === f) ?? own.find((x) => /^(?:dist|build|lib|out)\//.test(f) && x.replace(/^src\//, "").replace(/\.\w+$/, "") === f.replace(/^\w+\/(?:src\/)?/, "").replace(/\.\w+$/, "")));
	};
	const bin = typeof pkg?.bin === "string" ? pkg.bin : Object.values(pkg?.bin ?? {})[0];
	return source(bin) ?? source(started) ?? own.find((f) => /process\.argv\b/.test(read(root, f) ?? "")) ?? source(pkg?.main) ?? own.filter((f) => LIKELY.test(f))[0];
}

/** What a TypeScript project's compiler writes a file to. */
function builtFile(root: string, file: string): string | undefined {
	const config = (read(root, "tsconfig.json") ?? "").replace(/^\s*\/\/.*$/gm, "");
	const out = /"outDir"\s*:\s*"(?:\.\/)?([^"]+?)\/?"/.exec(config)?.[1];
	if (!out) return undefined;
	const from = /"rootDir"\s*:\s*"(?:\.\/)?([^"]*?)\/?"/.exec(config)?.[1] ?? (/^src\//.test(file) && !/"include"[^\]]*test/.test(config) ? "src" : "");
	return `${out}/${from && from !== "." ? file.slice(from.length + 1) : file}`.replace(/\.([cm]?)tsx?$/, ".$1js");
}

function runCommand(root: string, files: readonly string[]): string | undefined {
	const file = entryFile(root, files);
	if (!file) return undefined;
	if (!/\.[cm]?tsx?$/.test(file)) return `node ${file}`;
	const built = builtFile(root, file);
	return built && packageOf(root)?.scripts?.build ? `npm run build --silent && node ${built}` : `node ${file}`;
}

function facts(root: string): { text: string; command: string; dependencies?: string[] } | undefined {
	if (!usedIn(RULE_FILES.npm.tool as Tool, root)) return undefined;
	const j = packageOf(root);
	if (!j) return { text: "Node project; its package.json cannot be read.", command: "" };
	const deps = Object.entries({ ...j.dependencies, ...j.devDependencies }).map(([k, v]) => `${k}@${v}`);
	const scripts = Object.entries(j.scripts ?? {}).map(([k, v]) => `${k}: ${v}`);
	return {
		text: [`Node project${j.type ? ` (type: ${j.type})` : ""}.`, ...(scripts.length ? [`Scripts: ${scripts.join("; ")}`] : []), ...(deps.length ? [`Dependencies: ${deps.slice(0, 40).join(", ")}`] : [])].join("\n"),
		command: testCommand(TOOLS, root) ?? "",
		dependencies: deps,
	};
}

const DECLARES = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\b|class\b|interface\b|type\s+\w+.*=|enum\b|(?:const|let)\s+\w+\s*(?::[^=]*)?=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*(?::[^=]*)?=>)/;
const testNames = (source: string): string[] => [...source.matchAll(/(?:^|[^\w.$])(?:it|test)(?:\.(?:only|concurrent|sequential))?\(\s*(?:"((?:[^"\\]|\\.)+)"|'((?:[^'\\]|\\.)+)'|`([^`]+)`)/g)].map((m) => (m[1] ?? m[2] ?? m[3])!.replace(/\\(['"])/g, "$1"));

export const node: Language = {
	id: "node",
	name: "TypeScript/JavaScript",
	extensions: EXTENSIONS,
	tools: TOOLS.map((t) => t.id),
	syntax: (texts) => askParser("node", ["--no-warnings", "--experimental-transform-types", "-e", PARSE], texts),
	clean: (command, output) => cleanBy(TOOLS, command, output),
	explain: explainer(RULES, RULE_FILES.node.tool.reads.failure),
	errorPlace: (output) => errorPlace(Object.values(RULE_FILES) as unknown as RuleFile[], output),
	build: buildBy(RULE_FILES.typescript.tool.reads.error, RULES.compile, EXTENSIONS),
	project: { facts, runCommand, serves: (source, dependencies) => isServer(Object.values(RULE_FILES) as unknown as RuleFile[], source, dependencies) },
	outline: (lines) => lines.filter((l) => DECLARES.test(l)).map((l) => l.replace(/\s*(?:\{|=>)\s*.*$/, "").trimEnd()),
	testOutline: (text) => { const names = testNames(text); return `: tests ${names.map((n) => `"${n}"`).join(", ") || "(none)"}`; },
	tests: {
		names: testNames,
		fileFor: (code) => (isTestPath(code) ? undefined : code.replace(/(\.[cm]?[jt]sx?)$/, ".test$1")),
	},
	program: {
		startedBy: (command) => /(?:^|[\s;&|/])(?:node|tsx|ts-node)\s+(?:--?[\w=-]+\s+)*(?!-)(\S+)\.[cm]?[jt]s(?=\s|$)/.exec(command)?.[1]?.split("/").pop(),
		entryFile,
	},
};
