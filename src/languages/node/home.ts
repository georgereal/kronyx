/** Where a name nothing declared belongs: a method of the same file's class, the project's own modules, a module of Node's,
 *  or a package the project imports (vscode-free). Files are read, never loaded. */
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { LookUp } from "../engine/looks";
import { exportsOf, packageExports } from "./names";

const code = (t: string) => `\`${t}\``;
const SKIP = /^(?:\.|node_modules$|dist$|build$|out$|coverage$)/;

function sources(root: string, dir = root, found: string[] = []): string[] {
	let all: string[] = [];
	try { all = readdirSync(dir).sort(); } catch { /* not a folder that can be read */ }
	for (const f of all) {
		if (found.length >= 2000 || SKIP.test(f)) continue;
		const at = path.join(dir, f);
		let s;
		try { s = statSync(at); } catch { continue; }
		if (s.isDirectory()) sources(root, at, found);
		else if (/(?<!\.d)\.[cm]?[jt]sx?$/.test(f) && s.size < 500_000) found.push(at);
	}
	return found;
}

/** The module's path as the project writes it in imports: with the ending its other files use, or none. */
function specOf(from: string, to: string, style: string): string {
	const rel = path.relative(path.dirname(from), to).replaceAll(path.sep, "/");
	const ending = /from\s+["']\.[^"']*?(\.[cm]?[jt]sx?)?["']/.exec(style);
	const plain = rel.replace(/\.[cm]?[jt]sx?$/, "");
	const kind = /\.([cm]?)[jt]sx?$/.exec(rel)![1]!;
	const end = ending ? (ending[1] ? (/ts/.test(ending[1]) ? path.extname(rel) : `.${kind}js`) : "") : /\.[cm]?js$/.test(rel) ? path.extname(rel) : "";
	return `${rel.startsWith(".") ? "" : "./"}${plain}${end}`;
}

export const nodeHome: LookUp = async (at, { name = "", from = "" }) => {
	if (!/^[A-Za-z_$][\w$]*$/.test(name)) return undefined;
	// Node names a file by its real place, whatever link the project was opened by.
	const root = realpathSync(at);
	let asker = "";
	try { asker = from && path.resolve(root, (from.startsWith("file:") ? fileURLToPath(from) : from).replace(/[(:]\d+.*$/, "")); } catch { /* not a path */ }
	const files = sources(root);
	const texts = new Map(files.map((f) => [f, readFileSync(f, "utf8")]));
	const here = asker ? texts.get(asker) ?? "" : "";
	const required = /\brequire\(/.test(here) && !/^\s*import\s/m.test(here);
	const bring = (names: string, spec: string) => code(required ? `const ${names} = require("${spec}");` : `import ${names} from "${spec}";`);

	const word = name.replace(/\$/g, "\\$");
	if (new RegExp(`^[ \\t]+(?:(?:public|private|protected|static|async|override|readonly)\\s+)*[#*]?${word}\\s*(?:<[^>\\n]*>)?\\([^;]*\\)[^;{\\n]*\\{`, "m").test(here) && /\bclass\b/.test(here) && !new RegExp(`\\bfunction\\s+${word}\\b`).test(here)) {
		const fixed = new RegExp(`^[ \\t]+(?:\\w+\\s+)*static\\s+(?:\\w+\\s+)*${word}\\s*[(<]`, "m").test(here);
		const cls = /\bclass\s+([\w$]+)/.exec(here)?.[1];
		return `${code(name)} is a method of ${cls ? `the class ${code(cls)}` : "a class"} in the same file: ${fixed && cls ? `it is static, so it is called as ${code(`${cls}.${name}(…)`)}` : `inside that class it is called as ${code(`this.${name}(…)`)}, elsewhere on an object of it`}.`;
	}
	// The project brings that very name in elsewhere: the same line, with the path as seen from here.
	for (const [f, t] of texts) {
		if (f === asker) continue;
		for (const m of t.matchAll(/^import\s+(?:type\s+)?([^"';]+?)\s+from\s+["']([^"']+)["']/gm)) {
			const inBraces = new RegExp(`\\{[^}]*(?<![\\w$])${word}(?![\\w$])(?!\\s+as\\b)[^}]*\\}`).test(m[1]!);
			if (!inBraces && !new RegExp(`^(?:\\*\\s+as\\s+)?${word}(?:\\s*,|$)`).test(m[1]!)) continue;
			const target = m[2]!.startsWith(".") ? files.find((x) => x.replace(/\.[cm]?[jt]sx?$/, "") === path.resolve(path.dirname(f), m[2]!).replace(/\.[cm]?[jt]sx?$/, "")) : undefined;
			if ((m[2]!.startsWith(".") && (!target || !asker)) || target === asker) continue;
			const clause = inBraces ? `{ ${name} }` : m[1]!.startsWith("*") ? `* as ${name}` : name;
			return `${code(name)} is not imported here. ${code(path.relative(root, f))} has it from ${code(m[2]!)}: add ${bring(clause, target ? specOf(asker, target, t) : m[2]!)}.`;
		}
	}
	const own = files.filter((f) => f !== asker && !/\.(?:test|spec)\./.test(f) && exportsOf(texts.get(f)!).names.includes(name));
	// A file that only passes another's names on is not where the name is from.
	const first = own.filter((f) => new RegExp(`(?:function\\s*\\*?|class|const|let|var|interface|type|enum|namespace)\\s+${word}\\b|exports`).test(texts.get(f)!));
	const from1 = first.length ? first : own;
	if (from1.length) {
		const show = from1.slice(0, 3).map((f) => code(path.relative(root, f))).join(", ");
		const style = [here, ...texts.values()].find((t) => /from\s+["']\./.test(t)) ?? "";
		return `${code(name)} is exported by ${show} and not imported here.${from1.length === 1 && asker ? ` Add ${bring(`{ ${name} }`, specOf(asker, from1[0]!, style))}.` : ""}`;
	}
	const used = new Set([...texts.values()].flatMap((t) => [...t.matchAll(/(?:from\s+|require\(\s*|import\s+)["']([^"'.][^"']*)["']/g)].map((m) => m[1]!)));
	if (/^(?:test|it|describe|suite|before|after|beforeEach|afterEach)$/.test(name) && !/"(?:vitest|jest|mocha)"/.test((() => { try { return readFileSync(path.join(root, "package.json"), "utf8"); } catch { return ""; } })())) return `${code(name)} is Node's own test function and not imported here. Add ${bring(name === "test" ? "test" : `{ ${name} }`, "node:test")}.`;
	const builtin = builtinModules.filter((m) => !/^_|\/(?:posix|win32)$|^(?:node:|test|punycode|sys|process|module|constants)\b/.test(m));
	if (builtin.includes(name)) return `${code(name)} is a module of Node's and not imported here. Add ${bring(name, `node:${name}`)}.`;
	const packs = [...used].filter((u) => !builtinModules.includes(u.replace(/^node:/, "")) && packageExports(root, u)?.includes(name));
	if (packs.length) return `${code(name)} is exported by ${packs.slice(0, 3).map(code).join(", ")} and not imported here. Add ${bring(`{ ${name} }`, packs[0]!)}.`;
	const has = builtin.filter((m) => Object.hasOwn((process.getBuiltinModule?.(m) ?? {}) as object, name));
	const near = has.filter((m) => used.has(m) || used.has(`node:${m}`));
	const there = near.length ? near : has;
	if (!there.length || there.length > 3) return undefined;
	return `${code(name)} is in Node's own ${there.map((m) => code(`node:${m}`)).join(" and ")}, and its bare name finds nothing here. ${there.length === 1 ? "Add" : "For the one that is meant, add"} ${there.map((m) => bring(`{ ${name} }`, `node:${m}`)).join(", or ")}.`;
};
