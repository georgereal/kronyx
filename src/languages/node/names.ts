/** What a JavaScript or TypeScript module really exports, and whether a package is there (vscode-free). The files are read,
 *  never loaded: loading would run them. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { LookUp } from "../engine/looks";
import { edits, sharingWords } from "../engine/near";

const code = (t: string) => `\`${t}\``;
const read = (f: string): string | undefined => { try { return statSync(f).isFile() ? readFileSync(f, "utf8") : undefined; } catch { return undefined; } };
const json = (f: string): Record<string, unknown> | undefined => { try { return JSON.parse(read(f) ?? "") as Record<string, unknown>; } catch { return undefined; } };
const ENDINGS = ["", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".tsx", ".jsx", ".d.ts", "/index.js", "/index.ts", "/index.d.ts"];
const fileAt = (at: string): string | undefined => ENDINGS.map((e) => at + e).find((f) => read(f) !== undefined) ?? (/\.[mc]?js$/.test(at) ? [at.replace(/js$/, "ts"), at.replace(/\.js$/, ".tsx")].find((f) => read(f) !== undefined) : undefined);

const near = (word: string, names: readonly string[]): string | undefined => {
	const letters = (w: string) => [...w.toLowerCase()].sort().join("");
	const swapped = word.length > 2 ? names.find((n) => letters(n) === letters(word)) : undefined;
	if (swapped) return swapped;
	const best = names.map((n) => [n, edits(n.toLowerCase(), word.toLowerCase())] as const).sort((a, b) => a[1] - b[1])[0];
	return best && best[1] <= Math.max(1, Math.floor(word.length / 4)) ? best[0] : undefined;
};

/** The names a file exports. `all` is false when it passes on another file's, or exports in a way only running it shows. */
export function exportsOf(source: string): { names: string[]; hasDefault: boolean; all: boolean } {
	const text = source.replace(/\/\*[^]*?\*\/|(^|\s)\/\/[^\n]*/g, "$1");
	const names = new Set<string>();
	for (const m of text.matchAll(/^\s*export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|class|const enum|const|let|var|interface|type|enum|namespace)\s+([\w$]+)/gm)) names.add(m[1]!);
	for (const m of text.matchAll(/^\s*export\s+(?:type\s+)?\{([^}]*)\}/gm)) for (const n of m[1]!.split(",")) { const as = n.trim().split(/\s+as\s+/).pop()!.replace(/^type\s+/, ""); if (as) names.add(as); }
	for (const m of text.matchAll(/^\s*(?:module\.)?exports\.([\w$]+)\s*=/gm)) names.add(m[1]!);
	const whole = /^\s*module\.exports\s*=\s*(?:\{([^{}]*)\}|(.))/m.exec(text);
	for (const n of whole?.[1]?.split(",") ?? []) { const k = /^\s*([\w$]+)\s*(?::|$)/.exec(n)?.[1]; if (k) names.add(k); }
	const hasDefault = names.delete("default") || /^\s*export\s+default\b/m.test(text);
	const destructured = /^\s*export\s+(?:const|let|var)\s*[{[]/m.test(text);
	return { names: [...names], hasDefault, all: !/^\s*export\s*(?:\*|=)/m.test(text) && !destructured && !(whole && (whole[1] === undefined || whole[1].includes("..."))) };
}

const list = (n: readonly string[]) => `${n.slice(0, 40).map(code).join(", ")}${n.length > 40 ? ` and ${n.length - 40} more` : ""}`;

function packageOf(root: string, spec: string) {
	const name = spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
	for (let dir = root; ; dir = path.dirname(dir)) {
		const at = path.join(dir, "node_modules", name);
		const about = json(path.join(at, "package.json"));
		if (about) return { name, at, about };
		if (dir === path.dirname(dir)) return { name };
	}
}

/** The file with a package's types, else its main file. */
const entryOf = (p: { at: string; about: Record<string, unknown> }): string | undefined =>
	[p.about.types, p.about.typings, p.about.module, p.about.main, "index.d.ts", "index.js"].filter((f): f is string => typeof f === "string").map((f) => fileAt(path.join(p.at, f))).find(Boolean);

/** The names an installed package's entry file shows, or undefined when it is not there. */
export function packageExports(root: string, spec: string): string[] | undefined {
	const p = packageOf(root, spec);
	const entry = p.at ? entryOf(p) : undefined;
	return entry ? exportsOf(read(entry)!).names : undefined;
}

export const nodeNames: LookUp = async (root, { pack, sub: part, module = `${pack}/${part}`, name = "", from = "" }) => {
	const plain = (f: string) => { try { return f.startsWith("file:") ? fileURLToPath(f) : f; } catch { return f; } };
	const spec = plain(module);
	const inside = (f: string) => { const r = path.relative(root, f); return !!r && !r.startsWith("..") && !path.isAbsolute(r); };
	const show = (f: string) => code(inside(f) ? path.relative(root, f) : f);
	const asker = from ? path.resolve(root, plain(from).replace(/[(:]\d+.*$/, "")) : undefined;

	if (spec.startsWith(".") || path.isAbsolute(spec)) {
		if (!path.isAbsolute(spec) && !asker) return undefined;
		const at = path.isAbsolute(spec) ? spec : path.resolve(path.dirname(asker!), spec);
		if (!inside(at)) return undefined;
		const file = fileAt(at);
		if (!name) {
			if (file) return file === at ? undefined : `There is ${show(file)}: the import has to name it with that ending.`;
			const dir = path.dirname(at);
			let there: string[];
			try { there = readdirSync(dir).filter((f) => !f.startsWith(".")); } catch { return `There is no folder ${show(dir)}.`; }
			const like = near(path.basename(at).replace(/\.\w+$/, ""), there.map((f) => f.replace(/\.\w+$/, "")));
			return `There is no ${show(at)}. ${there.length ? `The folder has ${list(there)}.` : "The folder is empty."}${like ? ` The nearest name is ${code(there.find((f) => f.replace(/\.\w+$/, "") === like)!)}.` : ""}`;
		}
		return file ? holds(show(file), read(file)!, name) : undefined;
	}
	const bare = spec.replace(/^node:/, "");
	if (builtinModules.includes(bare)) {
		if (!name) return undefined;
		const has = Object.keys(process.getBuiltinModule?.(bare) ?? {});
		const like = near(name, has);
		return has.length && !has.includes(name) && like ? `Node's module ${code(bare)} has no ${code(name)}. The nearest name is ${code(like)}.` : undefined;
	}
	const p = packageOf(root, spec);
	if (!p.at) {
		const mine = json(path.join(root, "package.json"));
		const kind = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].find((k) => Object.hasOwn((mine?.[k] ?? {}) as object, p.name));
		if (kind) return `${code(p.name)} stands in \`${kind}\` of \`package.json\` and is not in \`node_modules\`: the project's packages are not installed. The code is not the cause.`;
		const like = near(p.name, Object.keys({ ...(mine?.dependencies as object), ...(mine?.devDependencies as object) }));
		return `${code(p.name)} is not in \`package.json\` and not installed.${like ? ` The project has ${code(like)}.` : ""}`;
	}
	const version = `${code(p.name)} ${String(p.about!.version ?? "")}`.trim();
	const sub = spec.slice(p.name.length + 1);
	if (sub && p.about!.exports && typeof p.about!.exports === "object") {
		const open = Object.keys(p.about!.exports).filter((k) => k.startsWith("."));
		if (open.length && !open.includes(`./${sub}`) && !open.some((k) => k.includes("*"))) return `${version} is installed and does not give out ${code(sub)}. It gives out ${list(open.map((k) => path.posix.join(p.name, k)))}.`;
	}
	if (!name) return undefined;
	const file = sub ? fileAt(path.join(p.at, sub)) : entryOf({ at: p.at, about: p.about! });
	return file ? holds(`${version} (${show(file)})`, read(file)!, name) : undefined;
};

function holds(where: string, source: string, name: string): string | undefined {
	const e = exportsOf(source);
	if (name === "default" ? e.hasDefault : e.names.includes(name)) return undefined;
	if (!e.all) return undefined;
	const like = near(name, e.names);
	// Of a long list only a part is shown: the names made of the same words first. With each, the line that declares it.
	const alike = sharingWords(name, e.names).slice(0, 5);
	const shown = [...alike, ...e.names.filter((n) => !alike.includes(n))];
	const says = alike.slice(0, 3).flatMap((n) => { const l = new RegExp(`^\\s*export\\s[^\\n]*\\b${n.replace(/\$/g, "\\$")}\\b[^\\n]*`, "m").exec(source)?.[0].trim(); return l && l.length < 240 && !/^export\s*(?:type\s*)?\{/.test(l) ? [`\n  ${l}`] : []; });
	const declared = new RegExp(`^\\s*(?:async\\s+)?(?:function\\s*\\*?|class|const|let|var|interface|type|enum)\\s+${name.replace(/\$/g, "\\$")}\\b`, "m").test(source);
	return `${where} exports ${[...(e.hasDefault ? ["a default"] : []), ...(e.names.length ? [list(shown)] : [])].join(" and ") || "nothing"}.${declared ? ` It has ${code(name)} without \`export\` in front.` : like ? ` The nearest to ${code(name)} is ${code(like)}.` : ""}${says.length ? ` It declares:${says.join("")}` : ""}`;
}

/** Names of a plan that an installed package of the project does not have. The project's own modules are left out: the plan
 *  may be about to write them. */
export async function nodePlannedNames(root: string, text: string): Promise<string[]> {
	const j = json(path.join(root, "package.json"));
	const deps = Object.keys({ ...(j?.dependencies as object), ...(j?.devDependencies as object) });
	const asked: Array<{ module: string; name: string; member?: true }> = [];
	for (const m of text.matchAll(/\{([\w$\s,]+)\}\s*(?:from\s*|=\s*require\(\s*)["'`]([^"'`]+)["'`]/g)) for (const n of m[1]!.split(",")) { const name = n.trim().split(/\s+as\s+/)[0]!; if (name && !m[2]!.startsWith(".")) asked.push({ module: m[2]!, name }); }
	for (const m of text.matchAll(/(?<![\w@/.-])(@?[\w-]+(?:\/[\w-]+)*)\.([A-Za-z_$][\w$]*)/g)) if (deps.includes(m[1]!) && !/^(?:[cm]?[jt]sx?|json|md|d|config)$/.test(m[2]!)) asked.push({ module: m[1]!, name: m[2]!, member: true });
	const said = await Promise.all(asked.map(async (a) => {
		const found = await nodeNames(root, { module: a.module, name: a.name });
		// `pack.name` can also be a member of the package's default export, which its exports do not show.
		return found && !(a.member && / exports a default/.test(found)) ? found.startsWith("`" + a.module) && / exports /.test(found) ? `${code(a.name)} is not in it: ${found}` : found : undefined;
	}));
	return [...new Set(said.filter((s): s is string => !!s))].slice(0, 2);
}
