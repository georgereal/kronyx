/**
 * Structural integrity of an edit (vscode-free). Compares a file before and after a
 * write and reports what the edit changed in ways that are cheap to see without a
 * build: bracket balance, an unterminated string or comment, declarations that
 * vanished, and import lines that were dropped. Language differences live in the
 * LANGUAGES table, the same pattern as verificationRules.ts. This is a note, never a
 * refusal: the compiler and tests remain the authority.
 *
 * Eval csv-nemotron r14: an edit replaced `    }\n}` with `    }` and dropped the class's
 * closing brace. Nothing flagged it, and three later edits failed trying to match it.
 */

import * as fs from "node:fs";
import * as path from "node:path";

interface LexRules {
	/** Line-comment openers. */
	line: string[];
	/** Block comments as [open, close]. */
	block: Array<[string, string]>;
	/** Single-line string delimiters; backslash escapes apply. */
	quotes: string[];
	/** Multi-line string delimiters (raw/template/triple-quoted), longest first. */
	multiline: string[];
	/** Whether `{}`, `()` and `[]` carry structure in this language. */
	brackets: boolean;
	/** Declaration names, as a regex with one capture group. */
	declarations: RegExp[];
	/** Import-line pattern. */
	imports: RegExp;
}

const C_DECLS = [
	/^\s*(?:[\w$<>[\],.?]+\s+)*?([A-Za-z_$][\w$]*)\s*\([^)\n]*\)\s*(?::\s*[^{\n]+)?\{/gm,
	/\b(?:class|interface|enum|struct|record|type|function)\s+([A-Za-z_$][\w$]*)/g,
];
const C_LIKE: LexRules = { line: ["//"], block: [["/*", "*/"]], quotes: ['"', "'"], multiline: [], brackets: true, declarations: C_DECLS, imports: /^\s*(?:import\b|#include\b)/ };

const LANGUAGES: Record<string, LexRules> = {
	java: { ...C_LIKE, imports: /^\s*import\s/ },
	kt: { ...C_LIKE, multiline: ['"""'], imports: /^\s*import\s/ },
	ts: { ...C_LIKE, multiline: ["`"], imports: /^\s*import\s/ },
	tsx: { ...C_LIKE, multiline: ["`"], imports: /^\s*import\s/ },
	js: { ...C_LIKE, multiline: ["`"], imports: /^\s*import\s/ },
	jsx: { ...C_LIKE, multiline: ["`"], imports: /^\s*import\s/ },
	mjs: { ...C_LIKE, multiline: ["`"], imports: /^\s*import\s/ },
	cjs: { ...C_LIKE, multiline: ["`"], imports: /^\s*import\s|require\(/ },
	c: { ...C_LIKE, declarations: [], imports: /^\s*#include\b/ },
	cc: { ...C_LIKE, declarations: [], imports: /^\s*#include\b/ },
	cpp: { ...C_LIKE, declarations: [], imports: /^\s*#include\b/ },
	h: { ...C_LIKE, declarations: [], imports: /^\s*#include\b/ },
	hpp: { ...C_LIKE, declarations: [], imports: /^\s*#include\b/ },
	cs: { ...C_LIKE, imports: /^\s*using\s/ },
	go: {
		line: ["//"], block: [["/*", "*/"]], quotes: ['"', "'"], multiline: ["`"], brackets: true,
		declarations: [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/gm, /^type\s+([A-Za-z_]\w*)/gm],
		imports: /^\s*import\b/,
	},
	rs: {
		line: ["//"], block: [["/*", "*/"]], quotes: ['"'], multiline: [], brackets: true,
		declarations: [/\bfn\s+([A-Za-z_]\w*)/g, /\b(?:struct|enum|trait)\s+([A-Za-z_]\w*)/g],
		imports: /^\s*use\s/,
	},
	py: {
		line: ["#"], block: [], quotes: ['"', "'"], multiline: ['"""', "'''"], brackets: true,
		declarations: [/^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/gm],
		imports: /^\s*(?:import|from)\s/,
	},
};

export function languageFor(file: string): LexRules | undefined {
	return LANGUAGES[path.extname(file).slice(1).toLowerCase()];
}

export interface LexFacts {
	/** Net opens minus closes per bracket kind, outside strings and comments. */
	net: { "{": number; "(": number; "[": number };
	/** A multi-line string or block comment still open at end of file. */
	unterminated?: string;
	declarations: Set<string>;
	imports: number;
}

const CONTROL_WORDS = new Set(["if", "for", "while", "switch", "catch", "return", "new", "else", "do", "try", "synchronized", "function"]);
const PAIRS: Record<string, "{" | "(" | "["> = { "}": "{", ")": "(", "]": "[" };

/** Lexes a file with the language's rules. Brackets inside strings and comments do not count. */
export function lexFacts(text: string, rules: LexRules): LexFacts {
	const net = { "{": 0, "(": 0, "[": 0 };
	let unterminated: string | undefined;
	let i = 0;
	const n = text.length;
	const startsAt = (token: string, at: number): boolean => text.startsWith(token, at);
	while (i < n) {
		const ch = text[i]!;
		const block = rules.block.find(([open]) => startsAt(open, i));
		if (block) {
			const end = text.indexOf(block[1], i + block[0].length);
			if (end < 0) {
				unterminated = `block comment ${block[0]}`;
				break;
			}
			i = end + block[1].length;
			continue;
		}
		if (rules.line.some((t) => startsAt(t, i))) {
			const nl = text.indexOf("\n", i);
			i = nl < 0 ? n : nl;
			continue;
		}
		const multi = rules.multiline.find((d) => startsAt(d, i));
		if (multi) {
			const end = text.indexOf(multi, i + multi.length);
			if (end < 0) {
				unterminated = `string ${multi}`;
				break;
			}
			i = end + multi.length;
			continue;
		}
		if (rules.quotes.includes(ch)) {
			let j = i + 1;
			while (j < n && text[j] !== ch && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
			i = j + 1;
			continue;
		}
		if (rules.brackets) {
			if (ch === "{" || ch === "(" || ch === "[") net[ch] += 1;
			else if (PAIRS[ch]) net[PAIRS[ch]] -= 1;
		}
		i++;
	}
	const declarations = new Set<string>();
	for (const re of rules.declarations) for (const m of text.matchAll(re)) if (m[1]) declarations.add(m[1]);
	const imports = text.split("\n").filter((l) => rules.imports.test(l)).length;
	return { net, ...(unterminated ? { unterminated } : {}), declarations, imports };
}

/** What an edit changed about a file's structure, as plain sentences. Empty when nothing changed or
 *  the language is unknown. `before` is undefined for a file the write created. */
export function structureIssues(file: string, before: string | undefined, after: string): string[] {
	const rules = languageFor(file);
	if (!rules || before === undefined) return [];
	const a = lexFacts(before, rules);
	const b = lexFacts(after, rules);
	const issues: string[] = [];
	if (rules.brackets) {
		for (const kind of ["{", "(", "["] as const) {
			const delta = b.net[kind] - a.net[kind];
			if (delta !== 0) {
				const close = kind === "{" ? "}" : kind === "(" ? ")" : "]";
				// The count alone cannot say which bracket was removed, only which side now outweighs the other.
				issues.push(`\`${kind}\` and \`${close}\` now differ by ${Math.abs(delta)} (${delta > 0 ? "more opening" : "more closing"} than the file had before)`);
			}
		}
	}
	if (b.unterminated && b.unterminated !== a.unterminated) issues.push(`left a ${b.unterminated} open at the end of the file`);
	const lost = [...a.declarations].filter((d) => !b.declarations.has(d) && !CONTROL_WORDS.has(d));
	if (lost.length) issues.push(`no longer declares ${lost.slice(0, 4).join(", ")}`);
	if (b.imports < a.imports) issues.push(`dropped ${a.imports - b.imports} import line(s)`);
	return issues;
}

/** The file's current text, or undefined when it does not exist. Paths outside the root are refused. */
export function readWorkspaceText(root: string, rel: string): string | undefined {
	const abs = path.resolve(root, rel);
	if (abs !== root && !abs.startsWith(root + path.sep)) return undefined;
	try {
		return fs.readFileSync(abs, "utf8");
	} catch {
		return undefined;
	}
}
