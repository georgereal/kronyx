/** JavaScript and TypeScript on Node. What its messages mean and how its tools are called is in rules/; here is what has to
 *  be worked out from a project (vscode-free). */
import { nodePlannedNames } from "./names";
import { isTestPath } from "../../harness/tools/requirementCheck";
import { cleanBy } from "../engine/clean";
import { buildBy, hintsBy } from "../engine/compile";
import { explainer } from "../engine/explain";
import { errorPlace, everyAlphabet, isServer, type RuleFile } from "../engine/files";
import { changed, readText as read } from "../engine/read";
import { askParser } from "../engine/script";
import { testCommand, usedIn, type Tool } from "../engine/tools";
import { existingTestFile, testFolder } from "../layouts";
import type { BuildHint, Language, ReadText } from "../types";
import { addNodeImport, fixHints, nodeSession, typescriptOf, withFixes } from "./overlay";
import { watched } from "../engine/watch";
import { followNode } from "./follow";
import { nodeWatch } from "./watch";
import { nodeGuide, nodeUse } from "./libraryGuide";
import { nodePackages } from "./packages";
import { followingImports } from "./follows";
import { builtFile, sourceLine, testAt, testNames } from "./project";
import { nodeStandsAt } from "./standsAt";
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

const EXPLAIN = explainer(RULES, RULE_FILES.node.tool.reads.failure);

const DECLARES = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\b|class\b|interface\b|type\s+\w+.*=|enum\b|(?:const|let)\s+\w+\s*(?::[^=]*)?=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*(?::[^=]*)?=>)/;

const BUILD = buildBy(RULE_FILES.typescript.tool.reads.error, RULES.compile, EXTENSIONS);

/** A `const` or a private `readonly` field that gets a second value: without the word the program does the same. Only where
 *  the file declares the name once. */
function unlocked(error: string, text: string | undefined): string | undefined {
	const m = /Cannot assign to '([\w$]+)' because it is a (constant|read-only property)/.exec(error);
	if (!m || !text) return undefined;
	const name = m[1]!.replace(/\$/g, "\\$&");
	const at = new RegExp(m[2] === "constant" ? `^\\s*(?:export\\s+)?const\\s+${name}(?![\\w$])` : `^\\s*private\\s+readonly\\s+${name}(?![\\w$])`);
	const any = new RegExp(`(?:\\b(?:const|let|var|function|class|readonly)\\s+|[(,]\\s*)${name}(?![\\w$])\\s*[:=(?]`);
	const lines = text.split(/\r?\n/);
	const found = lines.flatMap((l, i) => (at.test(l) ? [i] : []));
	if (found.length !== 1 || lines.filter((l) => any.test(l)).length > 1) return undefined;
	const now = lines[found[0]!]!.trim().replace(m[2] === "constant" ? /\bconst\b/ : /\breadonly\s+/, m[2] === "constant" ? "let" : "");
	return now.includes("`") ? undefined : `\`${m[1]}\` gets a new value here, so it cannot be ${m[2] === "constant" ? "a `const`" : "`readonly`"}; the program does the same without it. Line ${found[0]! + 1} becomes \`${now}\`.`;
}

/** A rule's sentence, or what the code around it says better. */
function nodeHint(root: string, h: BuildHint, readText: ReadText): BuildHint {
	const open = unlocked(h.error, readText(h.path));
	if (open) return { path: h.path, line: h.line, error: h.error, fix: open, ...(h.source ? { source: h.source } : {}) };
	const m = /(?:Type|Argument of type) '([\w$]+)' is not assignable to (?:type|parameter of type) '([\w$]+)'/.exec(h.error);
	const use = m && nodeUse(root, readText(h.path) ?? "", m[1]!, m[2]!);
	return use ? { ...h, fix: `${h.fix} ${use}` } : h;
}

export const node: Language = {
	id: "node",
	name: "TypeScript/JavaScript",
	extensions: EXTENSIONS,
	declares: { common: RULE_FILES.node.commonMethods, inPlace: RULE_FILES.node.changesInPlace },
	tools: TOOLS.map((t) => t.id),
	syntax: (texts) => askParser("node", ["--no-warnings", "--experimental-transform-types", "-e", PARSE], texts),
	clean: (command, output) => cleanBy(TOOLS, command, output),
	explain: (output, only, context) => EXPLAIN(output, only, undefined, context),
	errorPlace: (output) => errorPlace(Object.values(RULE_FILES) as unknown as RuleFile[], output),
	standsAt: nodeStandsAt,
	alphabets: (text) => everyAlphabet([RULE_FILES.node] as unknown as RuleFile[], text),
	build: {
		...BUILD,
		hintsIn: async (root, output, readText, max, sources) => {
			const hints = (await BUILD.hintsIn(root, output, readText, max, sources)).map((h) => nodeHint(root, h, readText));
			const own = await typescriptOf(root)?.ask(new Map(), true).catch(() => undefined);
			if (!own) return followingImports(hints, readText);
			// Only for errors the build named, as it named them.
			const errors = BUILD.errors(output);
			return followingImports(withFixes(hints, fixHints(own.fixes, readText).filter((f) => errors.some((e) => e.path === f.path && e.line === f.line && e.message.split("\n")[0] === f.error))), readText).slice(0, max);
		},
		session: async (root, sources) => nodeSession(root, sources.filter((f) => EXTENSIONS.some((e) => f.endsWith(e))), (output, read) => hintsBy(BUILD.errors(output), RULES.compile, read, 12, sources).map((h) => nodeHint(root, h, read))),
	},
	addImport: addNodeImport,
	project: { facts, runCommand, serves: (source, dependencies) => isServer(Object.values(RULE_FILES) as unknown as RuleFile[], source, dependencies) },
	packages: nodePackages,
	unknownNames: (root, text) => nodePlannedNames(root, text),
	guide: async (root, text, sources, done, beside) => nodeGuide(root, text, sources.map((s) => s.text), done, beside) ?? null,
	libraries: (root) => changed(root, ["package.json", "node_modules/.package-lock.json", "node_modules/.yarn-integrity", "node_modules/.modules.yaml"]),
	outline: (lines) => lines.filter((l) => DECLARES.test(l)).map((l) => l.replace(/\s*(?:\{|=>)\s*.*$/, "").trimEnd()),
	testOutline: (text) => { const names = testNames(text); return `: tests ${names.map((n) => `"${n}"`).join(", ") || "(none)"}`; },
	tests: {
		names: testNames,
		watch: (source, path, out) => watched(source, out, nodeWatch(/\.[cm]?tsx?$/.test(path))),
		written: (root, file, line) => sourceLine(root, file, line),
		assertion: (source, _test, line) => { const at = testAt(source, line); return at && { from: at.from, to: at.to, files: [] }; },
		follow: followNode,
		fileFor: (code, tests = []) => {
			if (isTestPath(code)) return undefined;
			const name = code.replace(/(\.[cm]?[jt]sx?)$/, `${tests.length && tests.every((t) => /\.spec\.\w+$/.test(t)) ? ".spec" : ".test"}$1`);
			const folder = testFolder(code, tests);
			return existingTestFile(code, tests) ?? (folder === undefined ? name : [folder, name.split("/").pop()].filter(Boolean).join("/"));
		},
	},
	program: {
		startedBy: (command) => /(?:^|[\s;&|/])(?:node|tsx|ts-node)\s+(?:--?[\w=-]+\s+)*(?!-)(\S+)\.[cm]?[jt]s(?=\s|$)/.exec(command)?.[1]?.split("/").pop(),
		entryFile,
	},
};
