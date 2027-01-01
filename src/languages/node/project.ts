/** Where a Node project's files and tests are (vscode-free). */
import { readText as read } from "../engine/read";

function outOf(root: string, file: string): { out: string; from: string } | undefined {
	const config = (read(root, "tsconfig.json") ?? "").replace(/^\s*\/\/.*$/gm, "");
	const out = /"outDir"\s*:\s*"(?:\.\/)?([^"]+?)\/?"/.exec(config)?.[1];
	if (!out) return undefined;
	const from = /"rootDir"\s*:\s*"(?:\.\/)?([^"]*?)\/?"/.exec(config)?.[1] ?? (/^src\//.test(file) && !/"include"[^\]]*test/.test(config) ? "src" : "");
	return { out, from: from === "." ? "" : from };
}

/** What a TypeScript project's compiler writes a file to. */
export function builtFile(root: string, file: string): string | undefined {
	const at = outOf(root, file);
	return at && `${at.out}/${at.from ? file.slice(at.from.length + 1) : file}`.replace(/\.([cm]?)tsx?$/, ".$1js");
}

/** The line of the project's source that a line of a file comes from: the same line, or for a compiled file the line of the
 *  TypeScript file with the same text (the compiler takes types and blank lines out, and keeps the rest). Undefined when a
 *  compiled line has no such line. */
export function sourceLine(root: string, file: string, line: number): { path: string; line: number } | undefined {
	const at = outOf(root, "src/x.ts");
	if (!at || !file.startsWith(`${at.out}/`)) return { path: file, line };
	const rel = file.slice(at.out.length + 1).replace(/\.([cm]?)js$/, "");
	const found = [at.from, "src", ""].map((d) => (d ? `${d}/${rel}` : rel)).flatMap((f) => [".ts", ".tsx", ".mts", ".cts"].map((e) => f + e)).flatMap((f) => { const text = read(root, f); return text === undefined ? [] : [{ path: f, text }]; })[0];
	const built = read(root, file)?.split("\n");
	if (!found || !built) return undefined;
	// Types are left out on both sides as far as a pattern can see them.
	const bare = (l: string) => l.replace(/\s+as\s+(?:const|[\w.<>[\]]+)/g, "").replace(/([\w)\]?])\??:\s*[\w.<>[\]|\s{}:;]+?(?=\s*(?:[,)=]|$|\{$))/g, "$1").replace(/!(?=[.;,)\]])/g, "").replace(/\b(?:private|public|protected|readonly)\s+/g, "").replace(/<[\w\s,|[\]]+>(?=\()/g, "").replace(/['"`]/g, '"').replace(/\s+|;$/g, "");
	const want = bare(built[line - 1] ?? "");
	const nth = built.slice(0, line).filter((l) => bare(l) === want).length;
	const same = found.text.split("\n").flatMap((l, i) => (bare(l) === want ? [i + 1] : []));
	if (!same.length && want.length >= 6) {
		// The compiler puts the body of `if (x) f();` on a line of its own.
		const has = found.text.split("\n").flatMap((l, i) => (bare(l).includes(want) ? [i + 1] : []));
		const mine = built.flatMap((l, i) => (bare(l).includes(want) ? [i + 1] : []));
		return has.length === mine.length && mine.includes(line) ? { path: found.path, line: has[mine.indexOf(line)]! } : undefined;
	}
	return want.length > 1 && same.length && same.length === built.filter((l) => bare(l) === want).length ? { path: found.path, line: same[nth - 1]! } : undefined;
}

const TEST = /(?:^|[^\w.$])(?:it|test)(?:\.(?:only|concurrent|sequential))?\(\s*(?:"((?:[^"\\]|\\.)+)"|'((?:[^'\\]|\\.)+)'|`([^`]+)`)/;
const nameIn = (m: RegExpExecArray | RegExpMatchArray) => (m[1] ?? m[2] ?? m[3])!.replace(/\\(['"])/g, "$1");
export const testNames = (source: string): string[] => [...source.matchAll(new RegExp(TEST.source, "gm"))].map(nameIn);

export interface TestPlace { name: string; from: number; to: number }
function testPlaces(source: string): TestPlace[] {
	const lines = source.split("\n");
	return lines.flatMap((l, i) => {
		const m = TEST.exec(l);
		if (!m) return [];
		// It ends at the first line that closes something as far out as it begins.
		const by = /^\s*/.exec(l)![0];
		let to = i;
		if (!/\)\s*;?\s*$/.test(l)) for (let k = i + 1; k < lines.length; k++) if (lines[k]!.startsWith(`${by}}`) || lines[k]!.startsWith(`${by})`)) { to = k; break; }
		return [{ name: nameIn(m), from: i + 1, to: to + 1 }];
	});
}
/** The test a line stands in. */
export const testAt = (source: string, line: number): TestPlace | undefined => testPlaces(source).filter((t) => t.from <= line && line <= t.to).at(-1);
/** The test of this name, when there is one. */
export const testCalled = (source: string, name: string): TestPlace | undefined => { const all = testPlaces(source).filter((t) => t.name === name); return all.length === 1 ? all[0] : undefined; };
