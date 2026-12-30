#!/usr/bin/env node
/**
 * Boundary check: vscode-free directories must never import "vscode" —
 * the backend worker bundles src/{agent,tools,sandbox,diff} via esbuild and
 * has no vscode runtime. Exits 1 listing every violation.
 *
 * Language check: shared code asks src/languages (index.ts) and names no language. What it still names from before the
 * split is counted per file in language-debt.json. A count may only go down: `--write` records lower ones, never higher.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FREE_DIRS = ["src/agent", "src/tools", "src/sandbox", "src/diff", "src/harness", "src/context", "src/languages"];
const PATTERN = /(?:from\s+["']vscode["']|import\s*\(\s*["']vscode["']|require\s*\(\s*["']vscode["'])/;

const violations = [];
const walk = (dir) => {
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, e.name);
		if (e.isDirectory()) walk(p);
		else if (/\.tsx?$/.test(e.name) && PATTERN.test(readFileSync(p, "utf8"))) violations.push(p);
	}
};
for (const d of FREE_DIRS) walk(d);

if (violations.length) {
	console.error("vscode import found in vscode-free directories:");
	for (const v of violations) console.error(`  ${v}`);
	process.exit(1);
}
console.log(`boundary check: ${FREE_DIRS.length} vscode-free directories clean`);

const SHARED = ["src/agent", "src/tools", "src/harness", "src/context"];
/** Code that names one language: its files, its tools, or a module below the registry. */
const NAMES_A_LANGUAGE = /languages\/(?!engine\/)[a-z]+\/|\\?\.java\b|\bjavac\b|\bmvnw?\b|\bmaven\b|\bjunit\b|\bsurefire\b|pom\\?\.xml/i;
const DEBT = new URL("./language-debt.json", import.meta.url);
const counts = {};
const count = (dir) => {
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, e.name).replace(/\\/g, "/");
		if (e.isDirectory()) count(p);
		else if (/\.tsx?$/.test(e.name)) {
			const n = readFileSync(p, "utf8").split("\n").filter((l) => !/^\s*(?:\/\/|\/?\*)/.test(l) && NAMES_A_LANGUAGE.test(l)).length;
			if (n) counts[p] = n;
		}
	}
};
for (const d of SHARED) count(d);
const total = (o) => Object.values(o).reduce((a, b) => a + b, 0);
let debt = {};
try { debt = JSON.parse(readFileSync(DEBT, "utf8")); } catch { debt = counts; }
const grown = Object.entries(counts).filter(([p, n]) => n > (debt[p] ?? 0));
if (grown.length) {
	console.error("language-specific code added to shared files (put it in src/languages/<language> and ask the registry):");
	for (const [p, n] of grown) console.error(`  ${p}: ${n} lines, ${debt[p] ?? 0} allowed`);
	process.exit(1);
}
if (process.argv.includes("--write")) writeFileSync(DEBT, `${JSON.stringify(Object.fromEntries(Object.entries(counts).sort()), null, "\t")}\n`);
console.log(`language check: ${total(counts)} lines in ${Object.keys(counts).length} shared files still name a language (${total(debt)} allowed)`);
