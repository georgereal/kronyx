/**
 * Whose code a compile error is about — the question every compile-error rule needs answered before it
 * says anything (vscode-free).
 *
 *  - `unknown-api`: a name looked up on a library (dependency) type or package, or a type name nobody
 *    declares. Only this kind is a knowledge gap: API lookup, classpath facts and research can answer it.
 *  - `standard-api`: a member looked up on a platform type (java.lang.String, a JS string, a Python str).
 *    The model knows that API; it used it wrongly. Not a classpath gap, not a web question.
 *  - `own-code`: a name looked up on a type the workspace declares, or an undeclared local. The facts are
 *    the project's own declarations, never a library's documentation.
 *  - `language`: no missing name at all — incompatible types, array required, missing return, unreported
 *    exception. The compiler's text is the whole answer.
 *
 * Measured solar adv-v11 T22–T39: `.length` on a String, `split()` assigned to a String and an undeclared
 * local were all reported as "unresolved-symbol/API errors … not on the project's classpath", web search
 * was suggested, and the model's own classes were flagged as unconfirmed APIs — 17 turns on a
 * four-line parsing slip.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { packageUsedAsClass } from "../../context/ingest/failureDigest";
import { skipsDir } from "../../tools/buildDirs";

export type CompileErrorKind = "unknown-api" | "standard-api" | "own-code" | "language";

export interface ClassifiedError {
	kind: CompileErrorKind;
	/** The missing name, when there is one. */
	symbol?: string;
	/** The type or package it was looked up on, when the compiler named one. */
	owner?: string;
	/** The error's first line, trimmed. */
	line: string;
	/** What the compiler's text means when it reads as something else (a constructor call missing `new`). */
	hint?: string;
}

/** What the workspace itself declares: type simple names and package/module prefixes. */
export interface WorkspaceDeclarations {
	types: ReadonlySet<string>;
	packages: ReadonlySet<string>;
}

const EMPTY: WorkspaceDeclarations = { types: new Set(), packages: new Set() };

/** Platform namespaces: their members are the language's standard API. */
const STANDARD_PREFIX = /^(?:java|javax|jdk|sun|kotlin|scala)\./;
/** Platform types named without a package (TS/JS/Python receivers, Java primitives and their arrays). */
const STANDARD_SIMPLE = new Set([
	"String", "Object", "Integer", "Long", "Double", "Float", "Boolean", "Character", "Byte", "Short", "Number", "Math", "System",
	"int", "long", "double", "float", "boolean", "char", "byte", "short", "void",
	"string", "number", "bigint", "symbol", "object", "undefined", "null", "never", "unknown", "any",
	"Array", "Map", "Set", "Promise", "Date", "RegExp", "JSON", "Function", "Error",
	"str", "int", "float", "list", "dict", "tuple", "set", "bytes", "NoneType", "bool",
]);

const SKIP_DIRS = new Set(["node_modules", ".git", "target", "build", "dist", "out", ".gradle", ".kronyx", ".idea", ".vscode", "__pycache__", ".venv", "venv"]);
const SOURCE = /\.(?:java|kt|scala|groovy|ts|tsx|js|jsx|mjs|cjs|py|go|rs|cs|swift)$/;
const TYPE_DECL = /\b(?:class|interface|enum|record|object|trait|struct|type|protocol)\s+([A-Z][\w$]*)/g;
const PACKAGE_DECL = /^\s*(?:package|namespace)\s+([\w.]+)/m;

const cache = new Map<string, { at: number; decl: WorkspaceDeclarations }>();

/** Types and packages the workspace's own sources declare. Bounded (2000 files) and cached for 2s: it is
 *  read once per failing build, and files change between builds. */
export function workspaceDeclarations(root: string | undefined, opts: { fresh?: boolean } = {}): WorkspaceDeclarations {
	if (!root || !existsSync(root)) return EMPTY;
	// `fresh` skips the cache: a caller that has just written files must see the new declarations. A cached
	// scan from before the write made the run's own types look unknown (solar v13: RepoRow written at seq 50,
	// flagged as unconfirmed at seq 55 from a scan taken earlier).
	const hit = cache.get(root);
	if (!opts.fresh && hit && Date.now() - hit.at < 2000) return hit.decl;
	const types = new Set<string>();
	const packages = new Set<string>();
	let files = 0;
	const visit = (dir: string, depth: number) => {
		if (files >= 2000 || depth > 14) return;
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of entries) {
			if (files >= 2000) return;
			if (skipsDir(SKIP_DIRS, name, dir, root) || name.startsWith(".")) continue;
			const full = path.join(dir, name);
			let st;
			try {
				st = statSync(full);
			} catch {
				continue;
			}
			if (st.isDirectory()) {
				visit(full, depth + 1);
				continue;
			}
			if (!SOURCE.test(name) || st.size > 400_000) continue;
			files++;
			// A file's own name is a declared module/type in every language here.
			types.add(name.replace(/\.[^.]+$/, ""));
			let text: string;
			try {
				text = readFileSync(full, "utf8");
			} catch {
				continue;
			}
			for (const m of text.matchAll(TYPE_DECL)) types.add(m[1]!);
			const pkg = PACKAGE_DECL.exec(text)?.[1];
			if (pkg) packages.add(pkg);
		}
	};
	visit(root, 0);
	const decl = { types, packages };
	cache.set(root, { at: Date.now(), decl });
	return decl;
}

const simpleName = (name: string): string => name.replace(/<.*$/, "").replace(/\[\]$/, "").split(/[.$]/).filter(Boolean).pop() ?? name;

function ownerKind(owner: string, decl: WorkspaceDeclarations): CompileErrorKind {
	const bare = owner.replace(/<.*$/, "").replace(/(\[\])+$/, "");
	if (STANDARD_PREFIX.test(bare) || STANDARD_SIMPLE.has(bare) || /\[\]$/.test(owner)) return "standard-api";
	if ([...decl.packages].some((p) => bare === p || bare.startsWith(`${p}.`))) return "own-code";
	if (decl.types.has(simpleName(bare))) return "own-code";
	return "unknown-api";
}

/** A missing type or package name: the workspace's own when it declares it, else a gap. */
function missingTypeKind(name: string, decl: WorkspaceDeclarations): CompileErrorKind {
	if (STANDARD_PREFIX.test(name)) return "standard-api";
	if ([...decl.packages].some((p) => name === p || name.startsWith(`${p}.`) || p.startsWith(`${name}.`))) return "own-code";
	return decl.types.has(simpleName(name)) ? "own-code" : "unknown-api";
}

/** Language/type errors: the compiler's own text is the fix; no name is missing. */
const LANGUAGE_ERROR = /incompatible types|cannot be converted to|array required, but|bad operand types?|missing return statement|unreachable statement|might not have been initialized|is already defined in|unreported exception|must be caught or declared to be thrown|non-static \w+ .* cannot be referenced from a static context|is not abstract and does not override|possible lossy conversion|cannot assign a value to final variable|illegal start of|';' expected|class, interface, enum, or record expected|not a statement|cannot return a value from method whose result type is void|Type '.+' is not assignable to type|Argument of type '.+' is not assignable|Expected \d+ arguments?, but got|Object is possibly '(?:null|undefined)'|mismatched types|expected .+, found .+/;

/** Every compile error in the output, classified. Java first (javac's `symbol:`/`location:` block), then the
 *  common one-line shapes of tsc, Python and Go. Unrecognised errors are left out — they are not evidence of
 *  any kind. */
export function classifyCompileErrors(output: string, decl: WorkspaceDeclarations = EMPTY): ClassifiedError[] {
	const lines = output.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
	const out: ClassifiedError[] = [];
	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i]!;
		const line = raw.trim();
		if (!line) continue;
		// javac: "X.java:[12,5] cannot find symbol" + "symbol: variable length" + "location: variable rest of type java.lang.String"
		if (/cannot find symbol/.test(line)) {
			let symbolKind: string | undefined;
			let symbol: string | undefined;
			let owner: string | undefined;
			let ownerIsPackage = false;
			for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
				const sm = /symbol:\s+(class|interface|enum|record|method|variable|constructor|package)\s+([\w.$<>]+)/.exec(lines[j]!);
				if (sm && !symbol) { symbolKind = sm[1]; symbol = sm[2]!.replace(/\(.*$/, ""); }
				const typed = /location:\s+variable\s+[\w$]+\s+of\s+type\s+([\w.$<>,\s\[\]]+?)\s*$/.exec(lines[j]!);
				const plain = /location:\s+(class|interface|enum|record|package)\s+([\w.$<>]+)/.exec(lines[j]!);
				if (typed && !owner) owner = typed[1]!.trim();
				else if (plain && !owner) { owner = plain[2]!; ownerIsPackage = plain[1] === "package"; }
			}
			// A package segment named as a missing class is a qualified constructor call without `new`: a language
			// slip, not an unknown API (nemotron adv-v7-r1).
			const cont = lines.slice(i + 1, i + 5).map((l) => l.trim().replace(/^\[ERROR\]\s*/, ""));
			const symLine = cont.find((l) => l.startsWith("symbol:")) ?? "";
			const locLine = cont.find((l) => l.startsWith("location:")) ?? "";
			const hint = packageUsedAsClass(symLine, locLine);
			if (hint) {
				out.push({ kind: "language", ...(symbol ? { symbol } : {}), ...(owner ? { owner } : {}), line, hint });
				continue;
			}
			let kind: CompileErrorKind;
			if (symbolKind && ["class", "interface", "enum", "record", "package"].includes(symbolKind)) kind = missingTypeKind(owner && ownerIsPackage ? `${owner}.${symbol}` : symbol ?? "", decl);
			else if (owner) kind = ownerIsPackage ? missingTypeKind(owner, decl) : ownerKind(owner, decl);
			// No location line: nothing proves it is the project's own code, so it stays a gap (the old behaviour).
			else kind = symbolKind === "variable" ? "own-code" : "unknown-api";
			out.push({ kind, ...(symbol ? { symbol } : {}), ...(owner ? { owner } : {}), line });
			continue;
		}
		const pkg = /package ([\w.]+) does not exist/.exec(line);
		if (pkg) { out.push({ kind: missingTypeKind(pkg[1]!, decl), symbol: pkg[1]!, line }); continue; }
		// javac: "method m in class C cannot be applied to given types" — C's API, used with the wrong arguments.
		const applied = /(?:method|constructor) ([\w$]+) in (?:class|interface|enum|record) ([\w.$<>]+) cannot be applied/.exec(line);
		if (applied) { out.push({ kind: ownerKind(applied[2]!, decl), symbol: applied[1]!, owner: applied[2]!, line }); continue; }
		// tsc
		const prop = /Property '([\w$]+)' does not exist on type '([^']+)'/.exec(line);
		if (prop) { out.push({ kind: ownerKind(prop[2]!, decl), symbol: prop[1]!, owner: prop[2]!, line }); continue; }
		const tsName = /Cannot find name '([\w$]+)'/.exec(line);
		if (tsName) { out.push({ kind: /^[a-z_$]/.test(tsName[1]!) ? "own-code" : missingTypeKind(tsName[1]!, decl), symbol: tsName[1]!, line }); continue; }
		const tsModule = /Cannot find module '([^']+)'|has no exported member '([\w$]+)'/.exec(line);
		if (tsModule) { const name = tsModule[1] ?? tsModule[2]!; out.push({ kind: name.startsWith(".") ? "own-code" : "unknown-api", symbol: name, line }); continue; }
		// Python
		const attr = /'([\w.]+)' (object|module) has no attribute '([\w$]+)'/.exec(line);
		if (attr) {
			const owner = attr[1]!;
			const kind = attr[2] === "object" && STANDARD_SIMPLE.has(owner) ? "standard-api" : attr[2] === "module" ? missingTypeKind(owner, decl) : ownerKind(owner, decl);
			out.push({ kind, symbol: attr[3]!, owner, line });
			continue;
		}
		const noModule = /No module named '([\w.]+)'/.exec(line);
		if (noModule) { out.push({ kind: missingTypeKind(noModule[1]!, decl), symbol: noModule[1]!, line }); continue; }
		// Go
		const goUndef = /undefined: ([\w.]+)/.exec(line);
		if (goUndef) { out.push({ kind: goUndef[1]!.includes(".") ? missingTypeKind(goUndef[1]!.split(".")[0]!, decl) : "own-code", symbol: goUndef[1]!, line }); continue; }
		if (LANGUAGE_ERROR.test(line) && /error|\.java|\.ts|\.go|\.rs|\.kt|\[ERROR\]/i.test(line)) {
			// A mismatch involving a library type is an API question (which call produces an OPCPackage?);
			// one between the project's own and platform types is the compiler's whole answer.
			const library = [...line.replace(/^\S*\.\w+:\[?\d+[,:\]]\S*\s*/, "").matchAll(/\b((?:[a-z][\w]*\.)+[A-Z][\w$]*)/g)].map((m) => m[1]!).find((t) => ownerKind(t, decl) === "unknown-api");
			out.push(library ? { kind: "unknown-api", owner: library, line } : { kind: "language", line });
		}
	}
	return out;
}

/** Whether a failing build has a gap that API lookup or research can answer: at least one error is about a
 *  library type or an undeclared type name. */
export function hasUnknownApiError(output: string, decl: WorkspaceDeclarations = EMPTY): boolean {
	return classifyCompileErrors(output, decl).some((e) => e.kind === "unknown-api");
}
