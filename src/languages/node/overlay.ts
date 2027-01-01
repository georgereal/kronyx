/** The project's own TypeScript, asked about changed texts without writing them, and about the corrections it knows itself
 *  (its code fixes), (vscode-free). One process per project, kept for a minute: the second question costs milliseconds. */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import type { BuildHint, CheckSession, ReadText } from "../types";

/** `sure`: it leaves what the program does alone, or there is no other reading. The rest are for the model to take or leave. Left
 *  out are those that only silence the compiler or write a stand-in (`// @ts-ignore`, `throw new Error("not implemented")`). */
const FIXES: Readonly<Record<string, "sure" | "ask">> = {
	import: "sure", fixOverrideModifier: "sure", addMissingNewOperator: "sure", fixInvalidJsxCharacters: "sure", convertToTypeOnlyImport: "sure", fixInvalidImportSyntax: "sure",
	bracket: "ask", forgottenThisPropertyAccess: "sure", fixReturnTypeInAsyncFunction: "sure", fixNaNEquality: "sure", extendsInterfaceBecomesImplements: "sure", useBigintLiteral: "ask", fixPropertyAssignment: "sure",
	spelling: "ask", addMissingAwait: "ask", fixAwaitInSyncFunction: "ask", fixMissingCallParentheses: "ask", returnValueCorrect: "ask", constructorForDerivedNeedSuperCall: "ask", classSuperMustPrecedeThisAccess: "ask", addMissingConst: "ask", correctQualifiedNameToIndexedAccessType: "sure", addVoidToPromise: "ask",
};

const SERVICE = String.raw`
const path = require("node:path"), fs = require("node:fs");
const root = process.cwd(), ts = require(require.resolve("typescript", { paths: [root] })), names = new Set(JSON.parse(process.argv[1]));
const real = (f) => path.resolve(root, f).split(path.sep).join("/"), short = (f) => path.relative(root, f).split(path.sep).join("/");
const at = (c) => { const r = ts.readConfigFile(c, ts.sys.readFile); return r.config && ts.parseJsonConfigFileContent(r.config, ts.sys, path.dirname(c)); };
let config = real("tsconfig.json"), made = at(config);
// A project in parts: the part with the program.
if (made && !made.fileNames.length && made.projectReferences) for (const r of made.projectReferences) { const c = ts.resolveProjectReferencePath(r), m = fs.existsSync(c) && at(c); if (m && m.fileNames.length) { config = c; made = m; break; } }
if (!made) process.exit(1);
let changed = {}, files = [];
const text = (f) => changed[f] ?? ts.sys.readFile(f);
const version = (f) => { const t = changed[f]; if (t !== undefined) { let h = 5381; for (let i = 0; i < t.length; i++) h = (h * 33 + t.charCodeAt(i)) >>> 0; return "c" + h; } try { const s = fs.statSync(f); return s.mtimeMs + "-" + s.size; } catch { return "0"; } };
const host = {
	getCompilationSettings: () => made.options, getScriptFileNames: () => files, getScriptVersion: version, getCurrentDirectory: () => root, getProjectVersion: undefined,
	getScriptSnapshot: (f) => { const t = text(f); return t === undefined ? undefined : ts.ScriptSnapshot.fromString(t); },
	getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o), fileExists: (f) => f in changed || ts.sys.fileExists(f), readFile: text, readDirectory: ts.sys.readDirectory, directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories, realpath: ts.sys.realpath,
};
const service = ts.createLanguageService(host);
const form = { getCanonicalFileName: (f) => f, getCurrentDirectory: () => root, getNewLine: () => "\n" };
// A bracket left out or too many: each one place by place around the error, and the parser says which of them makes a whole file.
const faults = (f, t) => ts.createSourceFile(f, t, 99, false).parseDiagnostics.length;
const brackets = (d, t) => {
	if (d.code !== 1005 && d.code !== 1109 && d.code !== 1128 && d.code !== 1381 && d.code !== 1382) return [];
	const f = d.file.fileName, had = faults(f, t), from = t.lastIndexOf("\n", d.start - 1) + 1, to = (t + "\n").indexOf("\n", d.start), found = new Map();
	if (!had) return [];
	const places = new Set([d.start]);
	for (let i = from; i < to; i++) if (/[)\]}>;,]/.test(t[i])) places.add(i);
	places.add(to);
	const keep = (now, at) => { if (!faults(f, now)) found.set(now.replace(/\s/g, ""), { now, near: Math.abs(at - d.start) }); };
	for (const i of places) {
		for (const b of ")]}") keep(t.slice(0, i) + b + t.slice(i), i);
		if (/[)\]}]/.test(t[i] || "")) keep(t.slice(0, i) + t.slice(i + 1), i);
	}
	return [...found.values()].sort((a, b) => a.near - b.near);
};
const fixesOf = (d) => {
	const f = d.file.fileName, t = text(f), line = d.file.getLineAndCharacterOfPosition(d.start).line + 1;
	let got = [];
	const q = /from\s+'/.test(t) ? "single" : "double";
	try { got = service.getCodeFixesAtPosition(f, d.start, d.start + d.length, [d.code], ts.getDefaultFormatCodeSettings("\n"), { quotePreference: q, includeCompletionsForModuleExports: true, allowIncompleteCompletions: false }); } catch { }
	const ways = [];
	const diff = (now, name, about) => {
		const a = t.split("\n"), b = now.split("\n");
		let s = 0; while (s < a.length && s < b.length && a[s] === b[s]) s++;
		let e = 0; while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
		ways.push({ name, about, from: s + 1, was: a.slice(s, a.length - e), now: b.slice(s, b.length - e) });
	};
	const whole = brackets(d, t);
	// At the very place where the parser stopped, or the only one.
	if (whole.length === 1 || whole.length && !whole[0].near && whole[1].near) diff(whole[0].now, "bracket", "a bracket is " + (whole[0].now.length > t.length ? "missing" : "too much"));
	for (const x of got) {
		if (!names.has(x.fixName) || x.changes.length !== 1 || x.changes[0].fileName !== f || x.commands && x.commands.length) continue;
		let now = t;
		for (const c of [...x.changes[0].textChanges].sort((a, b) => b.span.start - a.span.start)) now = now.slice(0, c.span.start) + c.newText + now.slice(c.span.start + c.span.length);
		diff(now, x.fixName, x.description);
	}
	return { path: short(f), line, code: "TS" + d.code, message: ts.flattenDiagnosticMessageText(d.messageText, "\n"), ways };
};
const answer = (q) => {
	changed = {}; for (const [f, t] of Object.entries(q.files)) changed[real(f)] = t;
	const now = at(config); if (now) made = now;
	files = made.fileNames;
	const p = service.getProgram(), own = p.getSourceFiles().filter((f) => !p.isSourceFileFromExternalLibrary(f) && !f.fileName.includes("/node_modules/") && !f.isDeclarationFile);
	// A build stops at the syntax errors, so this does too.
	let found = [...p.getOptionsDiagnostics(), ...own.flatMap((f) => p.getSyntacticDiagnostics(f))].filter((d) => d.category === 1);
	if (!found.length) found = own.flatMap((f) => p.getSemanticDiagnostics(f)).filter((d) => d.category === 1);
	return { out: ts.formatDiagnostics(found, form), fixes: q.fixes ? found.filter((d) => d.file && d.start !== undefined).slice(0, 20).map(fixesOf) : [] };
};
let rest = "";
process.stdin.setEncoding("utf8").on("data", (d) => { rest += d; for (let i; (i = rest.indexOf("\n")) >= 0;) { const l = rest.slice(0, i); rest = rest.slice(i + 1); let r; try { r = answer(JSON.parse(l)); } catch (e) { r = { failed: String(e && e.message) }; } process.stdout.write(JSON.stringify(r) + "\n"); } }).on("end", () => process.exit(0));
`;

interface Way { name: string; about: string; from: number; was: string[]; now: string[] }
export interface Fixed { path: string; line: number; code: string; message: string; ways: Way[] }
interface Answer { out: string; fixes: Fixed[]; failed?: string }

const ANSWER_MS = 30_000;
const KEPT_MS = 60_000;

class Service {
	private readonly child: ChildProcess;
	private text = "";
	private over = false;
	private wake: (() => void) | undefined;
	private last: Promise<unknown> = Promise.resolve();
	private timer: NodeJS.Timeout | undefined;
	constructor(root: string, private readonly gone: () => void) {
		this.child = spawn(process.execPath, ["-e", SERVICE, JSON.stringify(Object.keys(FIXES))], { cwd: root, stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "" } });
		const end = () => { this.over = true; gone(); this.wake?.(); };
		this.child.stdout!.setEncoding("utf8").on("data", (d: string) => { this.text += d; if (d.includes("\n")) this.wake?.(); });
		this.child.stdin!.on("error", () => undefined);
		this.child.on("error", end).on("close", end);
		// A run that ends does not wait for it.
		this.child.unref();
		for (const s of [this.child.stdin, this.child.stdout]) (s as unknown as { unref?: () => void }).unref?.();
		this.keep();
	}
	private keep() { clearTimeout(this.timer); this.timer = setTimeout(() => this.end(), KEPT_MS); this.timer.unref(); }
	end() { this.over = true; this.gone(); this.child.kill("SIGKILL"); this.wake?.(); }
	ask(files: ReadonlyMap<string, string>, fixes: boolean): Promise<Answer | undefined> {
		const mine = this.last.then(async () => {
			if (this.over) return undefined;
			this.keep();
			this.child.stdin!.write(`${JSON.stringify({ files: Object.fromEntries(files), fixes })}\n`);
			const until = Date.now() + ANSWER_MS;
			while (!this.text.includes("\n") && !this.over) await new Promise<void>((done) => { const t = setTimeout(() => this.end(), Math.max(1, until - Date.now())); this.wake = () => { clearTimeout(t); this.wake = undefined; done(); }; });
			const i = this.text.indexOf("\n");
			if (i < 0) return undefined;
			const line = this.text.slice(0, i);
			this.text = this.text.slice(i + 1);
			const a = JSON.parse(line) as Answer;
			return a.failed === undefined ? a : undefined;
		});
		this.last = mine.catch(() => undefined);
		return mine;
	}
}

const services = new Map<string, Service>();
export function typescriptOf(root: string): Service | undefined {
	if (!existsSync(path.join(root, "tsconfig.json")) || !existsSync(path.join(root, "node_modules/typescript"))) return undefined;
	let s = services.get(root);
	if (!s) { const made: Service = new Service(root, () => { if (services.get(root) === made) services.delete(root); }); services.set(root, (s = made)); }
	return s;
}

const one = (lines: readonly string[]) => lines.length === 1;
/** An edit in the words the harness reads back: one line that changes, or an import line that is added. */
function spelled(w: Way): { said: string; kind: "import" | "line" } | undefined {
	const now = w.now.map((l) => l.trim()).filter(Boolean);
	if (now.some((l) => l.includes("`")) || now.join("").length > 400) return undefined;
	if (w.name === "import" && !w.was.some((l) => l.trim()) && one(now)) return { said: `add \`${now[0]}\` with the other imports`, kind: "import" };
	return one(w.was) && one(now) ? { said: `line ${w.from} ${FIXES[w.name] === "sure" ? "becomes" : "to"} \`${now[0]}\``, kind: "line" } : undefined;
}

/** What the compiler itself would correct, as hints. Several ways: the model chooses. */
export function fixHints(fixed: readonly Fixed[], read: ReadText): BuildHint[] {
	return fixed.flatMap((f): BuildHint[] => {
		const ways = [...new Map(f.ways.flatMap((w) => { const s = spelled(w); return s ? [[s.said, { ...s, w }] as const] : []; })).values()];
		// The nearest of several spellings or imports is no more than near.
		if (!ways.length || ways.length > 4) return [];
		const source = read(f.path)?.split(/\r?\n/)[f.line - 1]?.trim();
		const about = (w: Way) => w.about.replace(/"/g, "`").replace(/'/g, "`");
		const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
		const verb = (s: { said: string; kind: string; w: Way }) => (s.kind === "line" && FIXES[s.w.name] === "ask" ? `change ${s.said}` : s.said);
		const fix = one(ways.map((w) => w.said))
			? `${ways[0]!.w.name === "bracket" ? `On line ${ways[0]!.w.from} ${about(ways[0]!.w)}. With this change the file can be read again; see that it is the place you mean` : `TypeScript's own correction: ${about(ways[0]!.w)}`}. ${cap(verb(ways[0]!))}.`
			: `TypeScript knows ${ways.length} corrections; take the one that is meant: ${ways.map((w, i) => `${i + 1}) ${verb(w).replace(/ becomes `/, " to `").replace(/^line/, "change line").replace(/ with the other imports$/, "")}`).join("; ")}.`;
		return [{ path: f.path, line: f.line, error: `${f.code}: ${f.message.split("\n")[0]}`, fix, ...(source ? { source } : {}) }];
	});
}

/** An import goes below the last one, or in front of the first line of code. */
export function addNodeImport(text: string, statement: string): string {
	const lines = text.split("\n");
	if (lines.some((l) => l.trim() === statement)) return text;
	let at = -1;
	for (let i = 0, open = false; i < lines.length; i++) {
		if (!open && /^import\b(?!\s*\()/.test(lines[i]!)) open = true;
		if (open && /["'][^"']*["']\s*;?\s*(?:\/\/.*)?$/.test(lines[i]!)) { at = i; open = false; }
	}
	if (at < 0) { at = -1; while (/^(?:#!|["']use \w+["'])/.test(lines[at + 1] ?? "")) at++; }
	lines.splice(at + 1, 0, statement);
	return lines.join("\n");
}

export function nodeSession(root: string, sources: readonly string[], rules: (output: string, read: ReadText) => BuildHint[] | Promise<BuildHint[]>): CheckSession | undefined {
	const service = typescriptOf(root);
	let fixed: Fixed[] = [];
	return service && {
		files: sources,
		// Nothing but a shebang has to stand first, and an import may share a line.
		withImports: (t, imports) => (/^#!/.test(t) ? t.replace(/^(#!.*\n)/, `$1${imports.join(" ")} `) : `${imports.join(" ")} ${t}`),
		errors: async (changed) => { const a = await service.ask(changed, true); fixed = a?.fixes ?? []; return a?.out; },
		hints: async (output, read) => withFixes(await rules(output, read), fixHints(fixed, read)),
		close: () => undefined,
	};
}

/** What a rule states; what it then advises gives way to the correction. */
const firstSentence = (t: string) => t.split(/(?<=[.`])\s+(?=[A-Z`])/)[0]!;

/** The compiler's correction counts over what a rule says of its message. */
export function withFixes(hints: readonly BuildHint[], fixes: readonly BuildHint[]): BuildHint[] {
	const out = [...hints];
	for (const f of fixes) {
		const i = out.findIndex((h) => h.path === f.path && h.line === f.line && h.error === f.error);
		if (i < 0) out.push(f);
		else if (!/becomes `/.test(out[i]!.fix)) out[i] = { ...out[i]!, fix: `${/Did you mean|Cannot find name/.test(f.error) ? "" : `${firstSentence(out[i]!.fix)} `}${f.fix}`, general: undefined };
	}
	return out;
}
