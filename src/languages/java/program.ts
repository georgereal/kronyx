/** Which class is the program, and which one a command starts (vscode-free). */
import type { OptionUse } from "../types";
import { gradleBuild } from "./gradle";
import { readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { methodsOf } from "./javaSource";
import { blankStringsAndComments, isTestPath } from "../../harness/tools/requirementCheck";

export const read = (root: string, rel: string): string | undefined => {
	try {
		const abs = path.join(root, rel);
		return statSync(abs).size > 400_000 ? undefined : readFileSync(abs, "utf8");
	} catch {
		return undefined;
	}
};
export const stem = (p: string): string => path.basename(p).replace(/\.[^.]+$/, "");

/** The project's main class, fully qualified: as the build file names it, else the entry point's package and name. */
export function mainClass(root: string, files: readonly string[]): string | undefined {
	const pom = read(root, "pom.xml");
	const declared = pom && /<exec\.mainClass>([^<]+)<\/exec\.mainClass>/.exec(pom)?.[1]?.trim();
	if (declared) return declared;
	const named = !pom && gradleBuild(root)?.main;
	if (named) return named;
	for (const f of files) {
		if (!f.endsWith(".java") || isTestPath(f)) continue;
		const text = read(root, f);
		if (!text || !/\bstatic\s+void\s+main\s*\(/.test(text)) continue;
		const pkg = /^\s*package\s+([\w.]+)/m.exec(text)?.[1];
		return pkg ? `${pkg}.${stem(f)}` : stem(f);
	}
	return undefined;
}

/** The class a `java` command starts, past its options (`-cp target/classes` takes the next word too). */
export function javaMainClass(command: string): string | undefined {
	// A quoted argument is one word: the classpath is often "target/classes:$(cat target/cp.txt)", with a space in it.
	const words = command.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? [];
	const at = words.findIndex((w) => w === "java");
	if (at < 0) return undefined;
	for (let i = at + 1; i < words.length; i++) {
		const w = words[i]!;
		if (w === "-cp" || w === "-classpath" || w === "--class-path") { i++; continue; }
		if (w.startsWith("-")) continue;
		const m = /^([A-Za-z_][\w.$]*)$/.exec(w);
		return m ? m[1]!.split(".").pop()! : undefined;
	}
	return undefined;
}

/** The main class's source file, workspace-relative. */
export function mainClassFile(root: string, files: readonly string[]): string | undefined {
	const main = mainClass(root, files);
	return main ? files.find((f) => f.endsWith(`${main.replace(/\./g, "/")}.java`)) : undefined;
}

/** A static fact about the actual entry point. Never infer that an indirect
 * call is unreachable just because a particular class name is absent. */
export function ignoredArguments(source: string): string | undefined {
	const code = blankStringsAndComments(source);
	const decl = [...code.matchAll(/\bstatic\s+void\s+main\s*\(\s*(?:final\s+)?String\s*(?:\[\s*\]|\.\.\.)\s*(\w+)\s*\)/g)];
	const mains = methodsOf(code).filter(m => m.name === "main");
	if (decl.length !== 1 || mains.length !== 1 || /\b(?:forName|invoke|ServiceLoader|getMethod)\b/.test(code)) return undefined;
	const arg = decl[0]![1]!;
	return new RegExp(`\\b${arg}\\b`).test(mains[0]!.body) ? undefined : arg;
}

/** The innermost loop that looks for one of these options, and the line that ends it early: a `break` of that loop, or its own
 *  header when it goes on only while the argument is an option. */
export function optionLoop(source: string, options: readonly string[]): { from: number; to: number; stop?: number } | undefined {
	const lines = source.split("\n");
	const names = options.map((o) => o.split("=")[0]!);
	const reads = lines.findIndex((l) => names.some((n) => new RegExp(`"${n}(?:=[^"]*)?"`).test(l)));
	if (reads < 0) return undefined;
	const blank = blankStringsAndComments(source).split("\n");
	const stack: Array<{ kind: string; from: number }> = [];
	const loops: Array<{ from: number; to: number }> = [];
	const breaks: Array<{ line: number; of: number }> = [];
	let head = "";
	blank.forEach((l, i) => {
		for (const part of l.split(/([{};])/)) {
			if (part === "{") {
				const kind = /(?:^|[^\w])(for|while|switch|do)\b/.exec(head)?.[1] ?? "";
				stack.push({ kind, from: i + 1 });
				head = "";
			} else if (part === "}") {
				const b = stack.pop();
				if (b && /^(?:for|while|do)$/.test(b.kind)) loops.push({ from: b.from, to: i + 1 });
				head = "";
			} else if (part === ";") {
				// Its own `for (a; b; c)` header goes on past the `;`.
				if (/\bbreak\s*$/.test(head)) { const b = [...stack].reverse().find((x) => x.kind); if (b && b.kind !== "switch") breaks.push({ line: i + 1, of: b.from }); }
				if ((head.match(/\(/g) ?? []).length <= (head.match(/\)/g) ?? []).length) head = "";
			} else head += part;
		}
		head += " ";
	});
	const loop = loops.filter((x) => x.from <= reads + 1 && x.to >= reads + 1).sort((a, b) => (a.to - a.from) - (b.to - b.from))[0];
	if (!loop) return undefined;
	const mine = breaks.filter((b) => b.of === loop.from);
	const stop = mine.length === 1 ? mine[0]!.line : !mine.length && /\bwhile\b.*startsWith\(\s*"-/.test(lines[loop.from - 1]!) ? loop.from : undefined;
	return { ...loop, ...(stop ? { stop } : {}) };
}

/** What becomes of an option after the line that looks for it (nemotron adv-focus-r35 T16-T20: `format = "csv"` was set and
 *  nothing read it, and Next asked to correct the loop that sets it, which was right). Read from the branch in braces; any
 *  other form says nothing. "unused" is said only of a variable that no other file can see. */
export function optionUse(source: string, option: string): OptionUse | undefined {
	const lines = source.split("\n");
	const blank = blankStringsAndComments(source).split("\n");
	const name = option.split("=")[0]!;
	// Every line that compares with the option. Read in two places (skipped in one loop, used in another), or in a test that is
	// turned round or joined with other options: what this one branch does is not the whole of it.
	const looks = lines.flatMap((l, i) => (new RegExp(`(?:\\b(?:equals|equalsIgnoreCase|startsWith|contains|matches|indexOf)\\s*\\(\\s*|\\bcase\\s+)"${name}(?:=[^"]*)?"|"${name}(?:=[^"]*)?"\\s*\\.\\s*equals`).test(l) && blank[i]!.trim() ? [i] : []));
	const reads = looks[0]!;
	if (looks.length !== 1 || !/\{\s*$/.test(blank[reads]!)) return undefined;
	const test = /\b(equals(?:IgnoreCase)?|startsWith)\s*\(\s*"([^"]*)"\s*\)/.exec(lines[reads]!);
	if (!test || /!|&&|\|\|/.test(blank[reads]!) || !(test[1] === "startsWith" ? option.startsWith(test[2]!) : option === test[2])) return undefined;
	let depth = 0;
	let to = -1;
	for (let i = reads; i < blank.length && to < 0; i++) {
		// `} else if (…) {`: the brace that closes the branch before is not this one's.
		for (const c of i === reads ? blank[i]!.slice(blank[i]!.lastIndexOf("{")) : blank[i]!) {
			if (c === "{") depth++;
			else if (c === "}" && --depth === 0) { to = i; break; }
		}
	}
	if (to < 0) return undefined;
	const body = blank.slice(reads + 1, to);
	if (!body.join("").replace(/\b(?:continue|break)\b|[;\s]/g, "")) return { kind: "empty", line: reads + 1 };
	const set = body.flatMap((l, i) => { const m = /^\s*([a-zA-Z_]\w*)\s*=(?!=)/.exec(l); return m ? [{ name: m[1]!, line: reads + 2 + i }] : []; });
	if (set.length !== 1) return undefined;
	const v = set[0]!;
	const declared = new RegExp(`(?:^|[\\s(])(?!return\\b|new\\b|else\\b)[A-Za-z_][\\w.<>\\[\\],]*\\s+${v.name}\\s*(?:=(?!=)|;)`);
	let level = 0;
	let local = false;
	blank.forEach((l) => {
		if (declared.test(l) && (level >= 2 || /\bprivate\b/.test(l))) local = true;
		for (const c of l) level += c === "{" ? 1 : c === "}" ? -1 : 0;
	});
	const use = new RegExp(`(?<![\\w])${v.name}\\b(?!\\s*=(?!=))`);
	// `String.format(…)` is not the variable `format`.
	const uses = blank.flatMap((l, i) => (i >= reads && i <= to ? [] : use.test(l.replace(new RegExp(`(?:\\bString|\\bout|\\berr|")\\s*\\.\\s*${v.name}\\s*\\(`, "g"), "(").replace(declared, " ")) ? [i + 1] : []));
	if (uses.length) return { kind: "used", line: v.line, name: v.name, uses };
	return local ? { kind: "unused", line: v.line, name: v.name } : undefined;
}
