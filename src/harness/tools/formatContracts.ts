/**
 * Existing test contracts for written code (vscode-free). When a write declares a
 * function/class or introduces a literal, the repo's own tests may already pin its
 * behavior: a call site with the expected argument shape, or an assertion on the
 * exact string or value. Surfacing those lines before the next edit is the fact the
 * model otherwise pays for in failed-test loops (eval csv-nemotron r12: `%.0f` vs
 * `%.2f` flipped for a dozen writes against the existing `1.0 KB` assertions).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { isTestSourcePath } from "./verification";

export interface ContractLine { path: string; line: number; text: string; why: string }

export interface WrittenFacts {
	/** Functions, methods and types the written text declares. */
	symbols: string[];
	/** Quoted strings the written text introduces. */
	quoted: string[];
	/** Number+unit values (`1.00 KB`) the written text introduces, compared by value. */
	sizes: Array<{ value: number; unit: string }>;
}

const SIZE = /(\d+(?:\.\d+)?)\s?(KB|MB|GB|TB)\b/g;
const QUOTED = /"([^"\n]{4,80})"/g;
const METHOD = /^\s*(?:[\w$<>[\],.?]+\s+)*?([A-Za-z_$][\w$]*)\s*\([^)\n]*\)\s*(?::\s*[^{\n]+)?\{/gm;
const TYPE = /\b(?:class|interface|enum|struct|record)\s+([A-Z][\w$]*)/g;
const CONTROL = new Set(["if", "for", "while", "switch", "catch", "return", "new", "synchronized", "try", "else", "do"]);
const COMMON = new Set(["main", "toString", "equals", "hashCode", "constructor", "setUp", "tearDown", "run", "get", "set", "apply", "call", "build", "init"]);
const SKIP_DIRS = new Set(["node_modules", ".git", ".kronyx", "target", "build", "dist", "out", ".gradle", "eval", "results"]);
const MAX_FILES = 2000;
const MAX_FILE_BYTES = 200_000;

/** What a write declares and introduces. Test-source writes declare tests, not contracts, so
 *  their symbols are skipped; literals are kept since an edited assertion may carry a new value. */
export function writtenFacts(text: string, writtenPath: string): WrittenFacts {
	const symbols = new Set<string>();
	if (!isTestSourcePath(writtenPath)) {
		for (const m of text.matchAll(METHOD)) {
			const name = m[1]!;
			if (!CONTROL.has(name) && !COMMON.has(name)) symbols.add(name);
		}
		for (const m of text.matchAll(TYPE)) symbols.add(m[1]!);
	}
	const quoted = new Set<string>();
	for (const m of text.matchAll(QUOTED)) {
		const s = m[1]!;
		if (/[%{}]/.test(s) || !/[A-Za-z0-9]/.test(s)) continue;
		quoted.add(s);
	}
	const sizes = new Map<string, { value: number; unit: string }>();
	for (const m of text.matchAll(SIZE)) sizes.set(`${Number(m[1])}${m[2]}`, { value: Number(m[1]), unit: m[2]! });
	return { symbols: [...symbols].slice(0, 6), quoted: [...quoted].slice(0, 8), sizes: [...sizes.values()].slice(0, 6) };
}

function testFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		if (out.length >= MAX_FILES) return;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (out.length >= MAX_FILES) return;
			if (e.isDirectory()) {
				if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(path.join(dir, e.name));
			} else if (e.isFile()) {
				const rel = path.relative(root, path.join(dir, e.name)).split(path.sep).join("/");
				if (isTestSourcePath(rel)) out.push(rel);
			}
		}
	};
	walk(root);
	return out;
}

/** Test-source lines that call a written symbol, or state a written literal verbatim. */
export function existingTestContracts(root: string, facts: WrittenFacts, cap: number): ContractLine[] {
	if (!facts.symbols.length && !facts.quoted.length && !facts.sizes.length) return [];
	const callers = facts.symbols.map((name) => ({ name, re: new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\s*\\(`) }));
	const found: ContractLine[] = [];
	const perSymbol = new Map<string, number>();
	const seenLines = new Set<string>();
	for (const rel of testFiles(root)) {
		let lines: string[];
		try {
			if (fs.statSync(path.join(root, rel)).size > MAX_FILE_BYTES) continue;
			lines = fs.readFileSync(path.join(root, rel), "utf8").split("\n");
		} catch {
			continue;
		}
		for (let i = 0; i < lines.length && found.length < cap; i++) {
			const line = lines[i]!;
			const key = `${rel}:${i + 1}`;
			if (seenLines.has(key)) continue;
			const why = callers.find((c) => (perSymbol.get(c.name) ?? 0) < 2 && c.re.test(line))?.name;
			const quotedHit = facts.quoted.find((q) => line.includes(q));
			const sizeHit = facts.sizes.find((s) => lineHasSize(line, s.value, s.unit));
			if (!why && !quotedHit && !sizeHit) continue;
			seenLines.add(key);
			if (why) perSymbol.set(why, (perSymbol.get(why) ?? 0) + 1);
			const reason = why ? `calls ${why}` : quotedHit ? `states "${quotedHit}" verbatim` : `states ${sizeHit!.value} ${sizeHit!.unit}`;
			found.push({ path: rel, line: i + 1, text: line.trim(), why: reason });
		}
		if (found.length >= cap) break;
	}
	return found;
}

const QUANTITY = /(\d+(?:\.\d+)?)\s?(B|KB|MB|GB|TB)\b/g;
const UNIT_BYTES: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };

export interface QuantityConflict {
	/** The one byte count the expectations describe. */
	bytes: number;
	/** Each unit the tests spell that byte count in, with the first assertion line that uses it. */
	variants: Array<ContractLine & { unit: string }>;
}

/** One byte count written in two units across the run's assertions (`1024 B` and `1.00 KB` both mean 1024
 *  bytes). A formatter returns one string per byte count, so these cannot all hold (eval csv-solar v17 seq 345:
 *  "expected 1024 B but was 1.00 KB"). Precision conflicts within one unit are `unitPrecisionConflicts`. */
export function unitQuantityConflicts(root: string, cap = 3): QuantityConflict[] {
	const byBytes = new Map<number, Map<string, ContractLine & { unit: string }>>();
	for (const rel of testFiles(root)) {
		let lines: string[];
		try {
			if (fs.statSync(path.join(root, rel)).size > MAX_FILE_BYTES) continue;
			lines = fs.readFileSync(path.join(root, rel), "utf8").split("\n");
		} catch {
			continue;
		}
		lines.forEach((line, i) => {
			if (!ASSERTION.test(line)) return;
			for (const q of line.matchAll(QUOTED)) {
				for (const m of q[1]!.matchAll(QUANTITY)) {
					const bytes = Number(m[1]) * UNIT_BYTES[m[2]!]!;
					if (!Number.isFinite(bytes)) continue;
					const units = byBytes.get(bytes) ?? new Map<string, ContractLine & { unit: string }>();
					if (!units.has(m[2]!)) units.set(m[2]!, { path: rel, line: i + 1, text: line.trim(), why: `expects "${m[0]}"`, unit: m[2]! });
					byBytes.set(bytes, units);
				}
			}
		});
	}
	const out: QuantityConflict[] = [];
	for (const [bytes, units] of byBytes) {
		if (units.size < 2) continue;
		out.push({ bytes, variants: [...units.values()].slice(0, 4) });
		if (out.length >= cap) break;
	}
	return out;
}

function lineHasSize(line: string, value: number, unit: string): boolean {
	for (const m of line.matchAll(SIZE)) if (Number(m[1]) === value && m[2] === unit) return true;
	return false;
}

/** An assertion line: an expectation, not test data. Data rows and comments do not count. */
const ASSERTION = /\b(assert\w*|expect\w*|should\w*|contains|equals|toBe|toEqual|isEqualTo)\b|Expected:/i;

export interface PrecisionConflict {
	unit: string;
	/** Distinct decimal-place counts this unit is expected with, each with the first line that uses it. */
	variants: Array<{ decimals: number } & ContractLine>;
}

/** Units the run's own tests expect at more than one precision (`1.00 KB` and `512.0 KB`). One formatting
 *  rule cannot satisfy both; the model needs the conflict named, not another guess at the formatter. */
export function unitPrecisionConflicts(root: string, cap = 3): PrecisionConflict[] {
	const byUnit = new Map<string, Map<number, ContractLine & { decimals: number }>>();
	for (const rel of testFiles(root)) {
		let lines: string[];
		try {
			if (fs.statSync(path.join(root, rel)).size > MAX_FILE_BYTES) continue;
			lines = fs.readFileSync(path.join(root, rel), "utf8").split("\n");
		} catch {
			continue;
		}
		lines.forEach((line, i) => {
			if (!ASSERTION.test(line)) return;
			for (const q of line.matchAll(QUOTED)) {
				for (const m of q[1]!.matchAll(SIZE)) {
					const decimals = (m[1]!.split(".")[1] ?? "").length;
					const unit = m[2]!;
					const variants = byUnit.get(unit) ?? new Map<number, ContractLine & { decimals: number }>();
					if (!variants.has(decimals)) variants.set(decimals, { path: rel, line: i + 1, text: line.trim(), why: `expects "${m[0]}"`, decimals });
					byUnit.set(unit, variants);
				}
			}
		});
	}
	const out: PrecisionConflict[] = [];
	for (const [unit, variants] of byUnit) {
		if (variants.size < 2) continue;
		out.push({ unit, variants: [...variants.values()].slice(0, 4) });
		if (out.length >= cap) break;
	}
	return out;
}

const TEST_DECL = /@Test\b|\[test\]|\bvoid\s+test\w*\s*\(|\bfunc\s+Test\w*\s*\(|\bdef\s+test_\w*\s*\(|\b(?:it|test)\(\s*["'`]/g;

/** Test declarations in a file, across the common frameworks (JUnit, Go, pytest, Rust, Jest/Mocha). */
export function countTestDeclarations(text: string): number {
	return (text.match(TEST_DECL) ?? []).length;
}

/** Lines of the original text that carry an expectation or a number+unit value, and are absent from the
 *  new text. Matching is by trimmed content, so re-indenting alone does not count as removal. */
export function removedContractLines(original: string, after: string, cap = 4): string[] {
	const now = new Set(after.split("\n").map((l) => l.trim()));
	const out: string[] = [];
	for (const raw of original.split("\n")) {
		const line = raw.trim();
		if (!line || now.has(line)) continue;
		if (!ASSERTION.test(line) && !SIZE.test(line)) continue;
		SIZE.lastIndex = 0;
		if (!out.includes(line)) out.push(line);
		if (out.length >= cap) break;
	}
	return out;
}
