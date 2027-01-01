/**
 * What the harness says when right code loses the one thing that says where a name comes from: the class or module in front of
 * it, or its import. Every name the sources under eval/projects and eval/faults use is taken once, in Java, Node and Python.
 * No model, no cost.
 *
 *   npm run mistake-score [-- --only=<text>] [--list]
 *
 * fixed: the harness puts it right itself. named: the message has the right class or module. wrong: it names something else.
 * silent: it does not say where the name is from. unseen: nothing failed.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { certainEdit, importsOf } from "../src/harness/tools/certainEdit";
import { java } from "../src/languages/java";
import { lookedUp } from "../src/languages/looks";
import { LIBRARIES, SECOND } from "./faults/library";
import { PROJECTS, projectWorkspace } from "./projects";

type Verdict = "fixed" | "named" | "wrong" | "silent" | "unseen";
interface Case { language: "java" | "node" | "python"; id: string; files: Record<string, string>; file: string; text: string; home: string; name: string; command?: string }
interface Result extends Pick<Case, "language" | "id"> { verdict: Verdict; said: string }

const sh = (cwd: string, program: string, args: readonly string[]): Promise<{ ok: boolean; output: string }> => new Promise((done) => execFile(program, [...args], { cwd, timeout: 40_000, maxBuffer: 1e7, encoding: "utf8" }, (e, out, err) => done({ ok: !e, output: `${out}${err}` })));
const walk = (dir: string, rel = ""): string[] => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => (/^(?:node_modules|target|build|\.git|\.gradle|out)$/.test(e.name) ? [] : e.isDirectory() ? walk(dir, path.join(rel, e.name)) : [path.join(rel, e.name)]));
const load = (dir: string, want: RegExp): Record<string, string> => Object.fromEntries(walk(dir).filter((f) => want.test(f)).map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]));
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Java: `Cls.member(` and `Cls.CONSTANT` of an imported or java.lang class, and each import. */
function javaCases(set: string, files: Record<string, string>, seen: Set<string>): Case[] {
	const out: Case[] = [];
	for (const [file, text] of Object.entries(files)) {
		const imports = new Map([...text.matchAll(/^import (java[\w.]*\.(\w+));/gm)].map((m) => [m[2]!, m[1]!]));
		const add = (key: string, next: string, home: string, name: string) => { if (next !== text && !seen.has(key)) { seen.add(key); out.push({ language: "java", id: `${set} ${key}`, files, file, text: next, home, name }); } };
		for (const m of text.matchAll(/(?<![\w."])([A-Z]\w*)\.([a-z]\w*|[A-Z][A-Z_0-9]+)\b(?!\s*::)/g)) {
			const home = imports.get(m[1]!) ?? (/^(?:Math|Integer|Long|Double|String|Character|Boolean|System|Thread)$/.test(m[1]!) ? `java.lang.${m[1]}` : undefined);
			// What Java has no bare form of: a stream of System, `Cls.class`.
			if (!home || /^(?:out|err|in|class|this)$/.test(m[2]!)) continue;
			add(`${m[1]}.${m[2]} -> ${m[2]}`, text.replace(new RegExp(`(?<![\\w."])${m[1]}\\.${m[2]}\\b`, "g"), m[2]!), home, m[2]!);
		}
		for (const [name, home] of imports) add(`no import ${name}`, text.replace(`import ${home};\n`, ""), home, name);
	}
	return out;
}

/** Node and Python: `module.name` without the module, and each named import. */
function scriptCases(language: "node" | "python", set: string, files: Record<string, string>, command: string, seen: Set<string>): Case[] {
	const out: Case[] = [];
	for (const [file, text] of Object.entries(files)) {
		if (!(language === "python" ? /\.py$/ : /\.[cm]?[jt]s$/).test(file)) continue;
		const add = (key: string, next: string, home: string, name: string) => { if (next !== text && !seen.has(key)) { seen.add(key); out.push({ language, id: `${set} ${key}`, files, file, text: next, home, name, command }); } };
		const modules = language === "python" ? [...text.matchAll(/^import ([\w.]+)$/gm)].map((m) => [m[1]!, m[1]!]) : [...text.matchAll(/^import (?:\* as )?(\w+) from "([^"]+)";$/gm)].map((m) => [m[1]!, m[2]!]);
		for (const [as, home] of modules as [string, string][]) {
			for (const m of text.matchAll(new RegExp(`(?<![\\w."'])${escape(as)}\\.(\\w+)`, "g"))) add(`${as}.${m[1]} -> ${m[1]}`, text.replace(new RegExp(`(?<![\\w."'])${escape(as)}\\.${m[1]}\\b`, "g"), m[1]!), home, m[1]!);
			add(`no import ${as}`, text.replace(language === "python" ? new RegExp(`^import ${escape(home)}\n`, "m") : new RegExp(`^import [^\n]*"${escape(home)}";\n`, "m"), ""), home, as);
		}
		const named = language === "python" ? [...text.matchAll(/^from ([\w.]+) import ([\w, ]+)$/gm)].map((m) => [m[0], m[1]!, m[2]!]) : [...text.matchAll(/^import (?:type )?\{([^}]+)\} from "([^"]+)";$/gm)].map((m) => [m[0], m[2]!, m[1]!]);
		for (const [line, home, names] of named as [string, string, string][]) for (const n of names.split(",").map((x) => x.trim().replace(/^type /, ""))) {
			if (!/^\w+$/.test(n)) continue;
			const rest = names.split(",").filter((x) => x.trim().replace(/^type /, "") !== n).join(",").trim();
			add(`no ${n} from ${home}`, text.replace(line, rest ? line.replace(names, language === "python" ? rest : ` ${rest} `) : ""), home, n);
		}
	}
	return out;
}

async function inFolder<T>(files: Record<string, string>, run: (root: string, put: (f: string, t: string) => void) => Promise<T>): Promise<T> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mistake-"));
	const put = (f: string, t: string) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), t); };
	try { for (const [f, t] of Object.entries(files)) put(f, t); return await run(root, put); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

/** What the harness does after a failed Java build, round by round: imports, certain edits, repairs. */
async function judgeJava(c: Case): Promise<Result> {
	return inFolder({ ...c.files, [c.file]: c.text }, async (root, put) => {
		const names = Object.keys(c.files);
		const now: Record<string, string> = { ...c.files, [c.file]: c.text };
		const build = () => sh(root, "javac", ["-proc:none", "-d", "out", ...names]);
		const first = await build();
		if (first.ok) return { ...c, verdict: "unseen", said: "" };
		let output = first.output, said = "";
		for (let round = 0; round < 6; round++) {
			const hints = await java.build!.hintsIn!(root, output, (p) => now[p], 6, names, []);
			said ||= hints.map((h) => `${h.line}: ${h.fix}`).join("\n");
			let next: [string, string] | undefined;
			for (const h of hints) {
				const text = now[h.path]!;
				const added = importsOf(h.fix).reduce((t, l) => java.addImport!(t, l), text);
				const edit = certainEdit(h.fix);
				const lines = text.split("\n");
				if (edit && edit.end <= lines.length) lines.splice(edit.start - 1, edit.end - edit.start + 1, ...(edit.text ? [edit.text] : []));
				const repair = java.build!.repair!(h, (p) => now[p], names);
				next = added !== text ? [h.path, added] : edit ? [h.path, lines.join("\n")] : repair ? [repair.path, repair.text] : undefined;
				if (next) break;
			}
			if (!next) break;
			now[next[0]] = next[1];
			put(...next);
			// The harness compiled that very edit, and nothing else was wrong: a second build would say the same.
			const r = hints.length === 1 && /The harness compiled it this way: this error/.test(hints[0]!.fix) && !/several|Each of these/.test(hints[0]!.fix) && output.match(/\.java:\d+: error/g)?.length === Number(/ and (\d+) other/.exec(hints[0]!.fix)?.[1] ?? 0) + 1 ? { ok: true, output: "" } : await build();
			// Right only when it is the class that was there: another class's method of that name compiles too, now and then.
			if (r.ok) return { ...c, verdict: now[c.file]!.includes(`${c.home.split(".").pop()}.${c.name}`) || now[c.file]!.includes(`import ${c.home};`) ? "fixed" : "wrong", said };
			output = r.output;
		}
		return { ...c, verdict: verdictOf(c, said), said };
	});
}

const verdictOf = (c: Case, said: string): Verdict => {
	if (c.language === "java") return said.includes(c.home) ? "named" : said ? "wrong" : "silent";
	const last = c.home.split(/[./]/).filter(Boolean).pop()!.replace(/^node:/, "");
	return new RegExp(`(?<![\\w])${escape(last)}(?![\\w])`).test(said.replace(/^\d+: /gm, "")) ? "named" : /\b(?:[Aa]dd|becomes|write|declare it)\b/.test(said) ? "wrong" : "silent";
};

async function judgeScript(c: Case): Promise<Result> {
	return inFolder({ ...c.files, [c.file]: c.text }, async (root) => {
		if (c.command!.includes("tsc")) fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(root, "node_modules"));
		const r = await sh(root, "sh", ["-c", c.command!]);
		if (r.ok) return { ...c, verdict: "unseen", said: "" };
		const said = (await lookedUp(root, r.output, new Set())).map((f) => f.text).join("\n");
		return { ...c, verdict: verdictOf(c, said), said: said || `(nothing) ${r.output.split("\n").find((l) => /Error|error/.test(l)) ?? r.output.slice(0, 200)}` };
	});
}

const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const cases: Case[] = [];
const seen = new Set<string>();
const fixtures = "eval/faults/programs";
for (const d of fs.readdirSync(fixtures)) cases.push(...javaCases(d, load(path.join(fixtures, d), /\.java$/), seen));
for (const p of PROJECTS) {
	if (/spring/.test(p.stack) || /spring/.test(p.id)) continue;
	const root = projectWorkspace(p, "reference");
	try {
		if (p.language === "java") cases.push(...javaCases(p.id, load(root, /src\/main\/.*\.java$/), seen));
		else if (p.language === "python") cases.push(...scriptCases("python", p.id, load(root, /\.(?:py|csv|txt)$/), "python3 -m unittest discover -s tests 2>&1", seen));
		else cases.push(...scriptCases("node", p.id, load(root, /\.(?:[cm]?[jt]s|json)$/), p.language === "typescript" ? "./node_modules/.bin/tsc --noEmit 2>&1" : "node --test 2>&1", seen));
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
}
for (const l of [...LIBRARIES, ...SECOND]) {
	const js = l.file.endsWith(".js");
	cases.push(...scriptCases(js ? "node" : "python", l.id, { [l.file]: l.source, [l.test]: l.tests, ...(js ? { "package.json": JSON.stringify({ name: "x", type: "module" }) } : { "tests/__init__.py": "" }) }, js ? "node --test 2>&1" : "python3 -m unittest discover -s tests 2>&1", seen));
}

const more = "eval/faults/mistakes";
cases.push(...javaCases("new", load(`${more}/java`, /\.java$/), seen));
cases.push(...scriptCases("node", "new", load(`${more}/node`, /\.js(?:on)?$/), "node --test 2>&1", seen));
cases.push(...scriptCases("python", "new", load(`${more}/python`, /\.py$/), "python3 -m unittest discover -s tests 2>&1", seen));
// A source that does not compile here on its own (a library that is not at hand) shows nothing.
const whole = new Map<Record<string, string>, boolean>();
await Promise.all([...new Set(cases.filter((c) => c.language === "java").map((c) => c.files))].map(async (f) => whole.set(f, await inFolder(f, async (root) => (await sh(root, "javac", ["-proc:none", "-d", "out", ...Object.keys(f)])).ok))));
for (let i = cases.length - 1; i >= 0; i--) if (whole.get(cases[i]!.files) === false) cases.splice(i, 1);

const due = cases.filter((c) => !arg("only") || `${c.language} ${c.id}`.includes(arg("only")!));
const results: Result[] = [];
await Promise.all(Array.from({ length: 4 }, async () => { for (let c = due.shift(); c; c = due.shift()) results.push(await (c.language === "java" ? judgeJava(c) : judgeScript(c)).catch((e: Error) => ({ ...c!, verdict: "silent" as const, said: `failed: ${e.message}` }))); }));

for (const language of ["java", "node", "python"]) {
	const of = results.filter((r) => r.language === language && r.verdict !== "unseen");
	const n = (v: Verdict) => of.filter((r) => r.verdict === v).length;
	console.log(`${language}: ${of.length} mistakes, ${n("fixed")} fixed by the harness, ${n("named")} named, ${n("wrong")} wrong, ${n("silent")} silent (${results.filter((r) => r.language === language && r.verdict === "unseen").length} unseen)`);
}
for (const r of results.sort((a, b) => a.id.localeCompare(b.id))) if (process.argv.includes("--list") || r.verdict === "wrong" || r.verdict === "silent") console.log(`\n${r.verdict} ${r.language} ${r.id}\n  ${r.said.slice(0, 420).replace(/\n/g, "\n  ")}`);
