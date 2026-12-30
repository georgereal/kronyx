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
import { skipsDir } from "../../tools/buildDirs";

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

export function testFiles(root: string): string[] {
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
				if (!skipsDir(SKIP_DIRS, e.name, dir, root) && !e.name.startsWith(".")) walk(path.join(dir, e.name));
			} else if (e.isFile()) {
				const rel = path.relative(root, path.join(dir, e.name)).split(path.sep).join("/");
				if (isTestSourcePath(rel)) out.push(rel);
			}
		}
	};
	walk(root);
	return out;
}

/** Whether a test line states a written literal: as the whole string literal, or — for a distinctive one (8+ chars,
 *  or punctuation) — as a token. A short plain word is not a contract: adv-v9's "size" and "name" matched
 *  `filesize` in a header array and a word in an assertion message, ~1.5k chars of noise on every request. */
export function statesLiteral(line: string, literal: string): boolean {
	if (line.includes(`"${literal}"`)) return true;
	if (literal.length < 8 && /^[A-Za-z0-9_ ]+$/.test(literal)) return false;
	const esc = literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`).test(line);
}

/** Test-source lines that call a written symbol, or state a written literal verbatim. */
export function existingTestContracts(root: string, facts: WrittenFacts, cap: number, written?: string): ContractLine[] {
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
		// A literal or size in a test pins the written file only when the test is about it: named for it, or naming its
		// class (nemotron adv-v10-plan-r8: ExcelReaderTest's "1.5 MB" was quoted as pinning ThreadEstimator, which
		// ExcelReaderTest never touches). Calls to a symbol the write declares always count.
		const cls = written ? path.basename(written).replace(/\.\w+$/, "") : undefined;
		const about = !cls || path.basename(rel).replace(/\.\w+$/, "").replace(/(?:Tests?|IT|Spec)$|^Test/, "") === cls || lines.some((l) => new RegExp(`\\b${cls}\\b`).test(l));
		for (let i = 0; i < lines.length && found.length < cap; i++) {
			const line = lines[i]!;
			const key = `${rel}:${i + 1}`;
			if (seenLines.has(key)) continue;
			const why = callers.find((c) => (perSymbol.get(c.name) ?? 0) < 2 && c.re.test(line))?.name;
			const quotedHit = about ? facts.quoted.find((q) => statesLiteral(line, q)) : undefined;
			const sizeHit = about ? facts.sizes.find((s) => lineHasSize(line, s.value, s.unit)) : undefined;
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
				const [all, at] = wholeStatement(lines, i, q.index!);
				if (isAssertionMessage(all, at) || isCallInput(all, at)) continue;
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

/** Assertions whose string arguments are only ever failure messages, never compared values. */
const MESSAGE_ONLY = new Set(["assertTrue", "assertFalse", "assertNull", "assertNotNull", "fail", "assertThrows", "assertDoesNotThrow", "assertTimeout"]);
/** Assertions whose LAST string argument is a message when there are three or more (JUnit 5 order). */
const TRAILING_MESSAGE = new Set(["assertEquals", "assertNotEquals", "assertArrayEquals", "assertSame", "assertNotSame", "assertIterableEquals", "assertLinesMatch"]);

/** The statement a place on a line belongs to, over all its lines, and the place in it: an assertion's message often stands on
 *  a line of its own (nemotron adv-focus-r40: `"gamma should be first (2 GB)");` was read as an expected size). */
export function wholeStatement(lines: readonly string[], i: number, at: number): [text: string, at: number] {
	const ends = (l: string) => /[;{}]\s*(?:\/\/.*)?$/.test(l) || !l.trim() || /^\s*(?:\/\/|\*|\/\*|@)/.test(l);
	let from = i;
	while (from > 0 && i - from < 12 && !ends(lines[from - 1]!)) from--;
	let to = i;
	while (to < lines.length - 1 && to - i < 12 && !ends(lines[to]!)) to++;
	const before = lines.slice(from, i).join("\n");
	return [lines.slice(from, to + 1).join("\n"), at + (from < i ? before.length + 1 : 0)];
}

/** Whether the string literal starting at `at` is an assertion's failure message rather than a compared value:
 *  `assertTrue(alpha > beta, "512KB should come before 2KB")` states no expectation about "512KB" (solar
 *  adv-v11: that message was read as a 0-decimal KB expectation and a false conflict was noted five times). */
export function isAssertionMessage(line: string, at: number): boolean {
	// Walk left to the call that directly encloses the literal, counting its arguments on the way.
	let depth = 0;
	let argIndex = 0;
	let open = -1;
	let inString = false;
	for (let i = at - 1; i >= 0; i--) {
		const ch = line[i]!;
		if (ch === '"' && line[i - 1] !== "\\") inString = !inString;
		if (inString) continue;
		if (ch === ")" || ch === "]" || ch === "}") depth++;
		else if (ch === "(" || ch === "[" || ch === "{") {
			if (depth === 0) { open = i; break; }
			depth--;
		} else if (ch === "," && depth === 0) argIndex++;
	}
	if (open < 0 || line[open] !== "(") return false;
	const callee = line.slice(0, open).match(/([A-Za-z_$][\w$]*)\s*$/)?.[1] ?? "";
	if (MESSAGE_ONLY.has(callee)) return true;
	if (!TRAILING_MESSAGE.has(callee)) return false;
	// Count the call's arguments to the right of the literal at depth 0.
	let after = 0;
	depth = 0;
	inString = false;
	for (let i = at + 1; i < line.length; i++) {
		const ch = line[i]!;
		if (ch === '"' && line[i - 1] !== "\\") { inString = !inString; continue; }
		if (inString) continue;
		if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if (ch === ")" || ch === "]" || ch === "}") {
			if (depth === 0) break;
			depth--;
		} else if (ch === "," && depth === 0) after++;
	}
	const total = argIndex + after + 1;
	return total >= 3 && after === 0;
}

/** Calls whose string arguments are compared output: an assertion, or a string comparison on printed text. */
const COMPARES = /^(assert\w*|expect\w*|should\w*|contains|equals|equalsIgnoreCase|startsWith|endsWith|matches|toBe|toEqual|toContain|isEqualTo|containsString|hasToString)$/;

/** Whether the string literal starting at `at` is an argument of an ordinary call — input the test feeds the
 *  program, not text it expects printed. `assertEquals(512 * 1024, parseFilesize("512KB"))` expects a number;
 *  "512KB" is what the parser is given (nemotron adv-v10-plan-r29 T26: read as a 0-decimal KB expectation). */
export function isCallInput(line: string, at: number): boolean {
	let depth = 0;
	let inString = false;
	for (let i = at - 1; i >= 0; i--) {
		const ch = line[i]!;
		if (ch === '"' && line[i - 1] !== "\\") inString = !inString;
		if (inString) continue;
		if (ch === ")" || ch === "]" || ch === "}") depth++;
		else if (ch === "(" || ch === "[" || ch === "{") {
			if (depth > 0) { depth--; continue; }
			if (ch !== "(") return false;
			const callee = line.slice(0, i).match(/([A-Za-z_$][\w$]*)\s*$/)?.[1];
			return !!callee && !COMPARES.test(callee) && !/^(if|while|for|switch|return|of|List|Arrays|asList|Set|Map)$/.test(callee);
		}
	}
	return false;
}

/** An assertion line: an expectation, not test data. Data rows and comments do not count. */
const ASSERTION = /\b(assert\w*|expect\w*|should\w*|contains|equals|toBe|toEqual|isEqualTo)\b|Expected:/i;

export interface PrecisionConflict {
	unit: string;
	/** Every expectation line for this unit, one per line. Lines at the first-seen precision come first, so the
	 *  rule the existing tests pin is listed before the expectations that disagree with it. */
	variants: Array<{ decimals: number } & ContractLine>;
}

/** Units the run's own tests expect at more than one precision (`1.00 KB` and `512.0 KB`). One formatting
 *  rule cannot satisfy both; the model needs the conflict named, not another guess at the formatter. */
export function unitPrecisionConflicts(root: string, cap = 3): PrecisionConflict[] {
	const byUnit = new Map<string, Array<ContractLine & { decimals: number }>>();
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
				const [all, at] = wholeStatement(lines, i, q.index!);
				if (isAssertionMessage(all, at) || isCallInput(all, at)) continue;
				for (const m of q[1]!.matchAll(SIZE)) {
					const decimals = (m[1]!.split(".")[1] ?? "").length;
					const unit = m[2]!;
					const variants = byUnit.get(unit) ?? [];
					// One entry per line: a second wrong expectation at a precision already listed is still a conflict.
					if (!variants.some((v) => v.path === rel && v.line === i + 1)) variants.push({ path: rel, line: i + 1, text: line.trim(), why: `expects "${m[0]}"`, decimals });
					byUnit.set(unit, variants);
				}
			}
		});
	}
	const out: PrecisionConflict[] = [];
	for (const [unit, lines] of byUnit) {
		const precisions = [...new Set(lines.map((v) => v.decimals))];
		if (precisions.length < 2) continue;
		// The first-seen line at each precision, then the rest in file order, capped so a large test suite stays small.
		const first = new Map<number, ContractLine & { decimals: number }>();
		for (const v of lines) if (!first.has(v.decimals)) first.set(v.decimals, v);
		const rest = lines.filter((v) => first.get(v.decimals) !== v);
		out.push({ unit, variants: [...first.values(), ...rest].slice(0, 10) });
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
