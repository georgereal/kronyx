/**
 * Path facts (vscode-free): where a string path named in code points, and whether that file exists.
 *
 * Measured nemotron r28: Config.DEFAULT_INPUT = "src/main/resources/tech_debt.xlsx" in the code the model
 * read. The file does not exist in the repo, and no note said so. The model then ran the program against
 * the missing path from turn 37 to turn 52. The harness owns facts: a path the code names that does not
 * resolve is a fact about the workspace, stated once when the code is read.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { skipsDir } from "../../tools/buildDirs";

/** Basename-matching files under root, for a path that does not resolve: "repos.csv exists at repos.csv". */
const SKIP_WALK = new Set(["node_modules", "target", "build", "dist", "out", "bin", "obj", "__pycache__", "coverage"]);
export function sameNameFiles(root: string, base: string, cap = 3, budget = 5000): string[] {
	const found: string[] = [];
	let seen = 0;
	const walk = (dir: string, depth: number): void => {
		if (depth > 8 || found.length >= cap || seen > budget) return;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			seen++;
			if (found.length >= cap) return;
			if (e.name.startsWith(".") || skipsDir(SKIP_WALK, e.name, dir, root)) continue;
			const full = path.join(dir, e.name);
			if (e.isDirectory()) walk(full, depth + 1);
			else if (e.name === base) found.push(path.relative(root, full).split(path.sep).join("/"));
		}
	};
	walk(root, 0);
	return found;
}

const DATA_PATH = /["'`]((?:\.{0,2}\/)?[A-Za-z0-9_][\w./-]*\.(?:xlsx|xls|csv|tsv|json|txt|properties|xml|ya?ml|pdf|sqlite|db))["'`]/g;

/** Path-like string literals in a source file's text (relative paths with a data or config extension). */
export function pathLiterals(text: string, max = 5): string[] {
	const out = new Set<string>();
	for (const m of text.matchAll(DATA_PATH)) {
		out.add(m[1]!.replace(/^\.\//, ""));
		if (out.size >= max) break;
	}
	return [...out];
}

/** A fact line for each literal that does not resolve under root; empty when all exist. */
export function missingPathFacts(root: string, text: string, where: string): string[] {
	const facts: string[] = [];
	for (const p of pathLiterals(text)) {
		const abs = path.resolve(root, p);
		if (!abs.startsWith(path.resolve(root) + path.sep)) continue;
		if (fs.existsSync(abs)) continue;
		const elsewhere = sameNameFiles(root, path.basename(p));
		const where2 = elsewhere.length ? ` A file with that name is at ${elsewhere.join(", ")}.` : " No file with that name exists in the workspace.";
		facts.push(`${where} names "${p}", but no file exists at ${p}.${where2} Do not treat that path as an existing input.`);
	}
	return facts;
}
