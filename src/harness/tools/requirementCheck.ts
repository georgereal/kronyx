/**
 * Requirement check (vscode-free). A green build proves the code compiles and the
 * existing tests pass — not that the task is done. Measured 2026-12-16 (qwen,
 * lean): tests green at turn 32, `new XSSFWorkbook` still in production, the model
 * said so itself, and then spent 49 turns re-verifying. Notes about it were
 * ignored; a failing build is the one signal this model class reliably repairs.
 *
 * This module answers "which of the task's machine-checkable requirements are
 * still unmet": forbidden constructs from the request text still in production
 * source, and requested tests never written. The loop turns a non-empty answer
 * into a failed verification.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { extractForbiddenIds } from "../defaults/doneCriteria";
import { isProductionPath } from "./finishGates";
import { skipsDir } from "../../tools/buildDirs";
import { CAPABILITY_TABLE } from "./capabilities";

export interface UnmetRequirement {
	requirement: string;
	detail: string;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "target", "build", "dist", "out", ".kronyx", ".gradle", ".idea", ".vscode", "vendor", "__pycache__"]);
const MAX_FILES = 4000;
const MAX_FILE_BYTES = 1_000_000;

/** Test commands whose goal is an option (`python3 -m unittest`, `node --test`), from the languages' rule files. */
const OPTION_GOALS = CAPABILITY_TABLE.filter((e) => e.scope === "tests" && e.goal.startsWith("-")).map((e) => new RegExp(`(?<![\\w-])${literal(e.executable)}\\s[^;&]*?(?<![\\w-])${literal(e.goal)}(?![\\w-])`));
function literal(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/** The command runs the test suite — not just a compile. Requirements are judged only against a
 *  test run: measured 2026-12-16 (qwen, l1), checking on `mvn compile` turned every green compile
 *  red, so the model never saw its build succeed and repair-gates refused its reads and reruns. */
export function runsTests(command: string): boolean {
	const c = command.replace(/^\s*cd\s+\S+\s*&&\s*/, "").split("|")[0]!;
	// A whole goal, not part of one: `test-compile` compiles the tests and runs none (nemotron adv-v10-plan-r8: the
	// harness's `mvn -q test-compile` pass met r7's "mvn test passes").
	return /\b(mvnw?|gradlew?)\b[^;&]*(?<![\w-])(test|verify|install|check)(?![\w-])/.test(c) || /\b(npm|yarn|pnpm|bun|go|cargo|dotnet)\s+(?:run\s+)?test\b/.test(c) || /\b(pytest|jest|vitest|rspec|phpunit)\b/.test(c) || OPTION_GOALS.some((g) => g.test(c));
}

/** The test command the user's request names as its done-check ("… and mvn test passes" → "mvn test"),
 *  backticked or plain. Undefined when the request names none. */
export function taskAcceptanceCommand(task: string): string | undefined {
	const candidates = [...task.matchAll(/`([^`]+)`/g)].map((m) => m[1]!.trim());
	for (const m of task.matchAll(/\b((?:\.\/)?(?:mvnw?|gradlew?|npm|yarn|pnpm|bun|pytest|go|cargo|dotnet)\b(?:\s+[\w:.=-]+){0,3}?\s+test\b|\bpytest\b)/gi)) candidates.push(m[1]!.trim());
	return candidates.find((c) => runsTests(c));
}

/** The request asks for new or updated tests, the framework named or not ("Add JUnit tests for dedupe" was read
 *  as asking for none, so nothing checked that requirement). */
export function asksForTests(task: string): boolean {
	return task.split(/[.!?;\n]/).some((clause) =>
		!/\b(?:not|never|without|don't)\b/i.test(clause) &&
		/\b(?:add|write|create|update|extend)(?:\s+or\s+(?:add|update|extend))?\s+(?:(?:new|the|existing|regression|unit|integration|additional|automated|parameterized|end-to-end|e2e|smoke|junit(?:\s*[345])?|testng|jest|vitest|mocha|pytest|a|an)\s+)*(?:tests?\b|test coverage\b|coverage\b)/i.test(clause));
}

/** The sentences of a requirement that say what the code does, without those that ask for its tests: "The last page is
 *  counted. Add a test." is about the last page. Empty when it asks for tests only. */
export const besidesTests = (text: string): string => (text.match(/(?:`[^`]*`|[^.!?\n]|[.!?](?!\s|$))+[.!?]*\s*/g) ?? []).filter((s) => /\w/.test(s) && !asksForTests(s)).join("").trim();

/** A path that is a test file (any common layout). */
export function isTestPath(rel: string): boolean {
	const n = rel.replace(/\\/g, "/");
	return /(^|\/)(test|tests|__tests__|spec|specs)\//i.test(n) || /(Test|Tests|Spec)\.\w+$/.test(n) || /\.(test|spec)\.\w+$/i.test(n) || /_test\.(?:go|py)$|(^|\/)test_[^/]+\.py$/.test(n);
}

const CONSTRUCT = /\b(construct|constructs|create|creates|instantiate|instantiates|build|builds|load|loads)\b/i;

function productionFiles(root: string): string[] {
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
			if (e.name.startsWith(".") && e.name !== ".") continue;
			const p = path.join(dir, e.name);
			if (e.isDirectory()) {
				if (!skipsDir(SKIP_DIRS, e.name, dir, root)) walk(p);
			} else if (e.isFile()) {
				const rel = path.relative(root, p).split(path.sep).join("/");
				if (isProductionPath(rel) && !isTestPath(rel)) out.push(rel);
			}
		}
	};
	walk(root);
	return out;
}

/** The pattern a forbidden criterion means in code: "no longer constructs X" → `new X(`; otherwise any use of X. */
function criterionPattern(c: { id: string; phrase: string }): RegExp {
	const symbol = c.id.replace(/\(\)$/, "").split(".").pop() ?? c.id;
	const esc = symbol.replace(/[$]/g, "\\$");
	return CONSTRUCT.test(c.phrase) ? new RegExp(`\\bnew\\s+(?:[\\w$]+\\s*\\.\\s*)*${esc}\\s*[(<]`) : new RegExp(`\\b${esc}\\b`);
}

/** C-family source with string literals and comments blanked to spaces — newlines kept, so line numbers
 *  stay true. A construct named in a comment or a log message is not a construction (the oracle's rule). */
export function blankStringsAndComments(source: string): string {
	return source.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

/** Code lines (never imports, comments or string literals) matching a pattern. */
function codeHits(text: string, re: RegExp): { line: number; text: string }[] {
	const out: { line: number; text: string }[] = [];
	const original = text.split("\n");
	blankStringsAndComments(text).split("\n").forEach((line, i) => {
		const t = line.trim();
		if (/^(import|from|#include|using|package)\b/.test(t) || /^#/.test(t)) return;
		if (re.test(line)) out.push({ line: i + 1, text: (original[i] ?? line).trim().slice(0, 140) });
	});
	return out;
}

/** The text a write call would put into its file (whole content, or the replacement fragments). */
function writtenText(input: Record<string, unknown>): string {
	const parts: string[] = [];
	for (const k of ["content", "new_text", "new_str", "text"]) if (typeof input[k] === "string") parts.push(input[k] as string);
	if (Array.isArray(input.edits)) for (const e of input.edits) {
		const n = (e as { new_text?: unknown; new_str?: unknown })?.new_text ?? (e as { new_str?: unknown })?.new_str;
		if (typeof n === "string") parts.push(n);
	}
	return parts.join("\n");
}

/** Post-change form for script edits (their text is known only after the run): a forbidden construct
 *  the change added to a production file that did not contain it before. */
export function forbiddenIntroducedBy(task: string, rel: string, added: string, before: string): { requirement: string; construct: string } | undefined {
	if (!rel || !isProductionPath(rel) || isTestPath(rel)) return undefined;
	const criteria = extractForbiddenIds(task);
	for (const c of criteria) {
		const re = criterionPattern(c);
		const hits = codeHits(added, re);
		if (hits.length && codeHits(before, re).length === 0) return { requirement: c.phrase.trim(), construct: hits[0]!.text };
	}
	return undefined;
}

/** A write that would put back a construct the task forbids, into a production file that is currently
 *  free of it. Measured 2026-12-16 (qwen, l1): the model removed `new XSSFWorkbook`, failed to compile
 *  the streaming rewrite, and wrote the whole file back with XSSFWorkbook to get a green build. */
export function reintroducedForbidden(root: string, task: string, input: unknown): { requirement: string; construct: string; name: string } | undefined {
	const i = (input ?? {}) as Record<string, unknown>;
	const rel = typeof i.path === "string" ? i.path.replace(/^\.\//, "") : "";
	if (!rel || !isProductionPath(rel) || isTestPath(rel)) return undefined;
	const criteria = extractForbiddenIds(task);
	if (!criteria.length) return undefined;
	const incoming = writtenText(i);
	let current = "";
	try {
		current = fs.readFileSync(path.isAbsolute(rel) ? rel : path.join(root, rel), "utf8");
	} catch {
		/* new file — currently free of everything */
	}
	for (const c of criteria) {
		const re = criterionPattern(c);
		const added = codeHits(incoming, re);
		if (added.length && codeHits(current, re).length === 0) return { requirement: c.phrase.trim(), construct: added[0]!.text, name: forbiddenName(c.id, added[0]!.text) };
	}
	return undefined;
}

/** Lines of production code still holding a forbidden construct (imports and comments never count). */
export function forbiddenHits(root: string, task: string): UnmetRequirement[] {
	const criteria = extractForbiddenIds(task);
	if (!criteria.length) return [];
	const files = productionFiles(root);
	const unmet: UnmetRequirement[] = [];
	for (const c of criteria) {
		const re = criterionPattern(c);
		const hits: string[] = [];
		for (const rel of files) {
			let text: string;
			try {
				const abs = path.join(root, rel);
				if (fs.statSync(abs).size > MAX_FILE_BYTES) continue;
				text = fs.readFileSync(abs, "utf8");
			} catch {
				continue;
			}
			for (const h of codeHits(text, re)) if (hits.length < 4) hits.push(`${rel}:${h.line}: ${h.text}`);
		}
		if (hits.length) unmet.push({ requirement: c.phrase.trim(), detail: hits.join("\n    ") });
	}
	return unmet;
}

/** A board step whose work is writing tests ("Add formula cell tests"), not running them. */
export function isTestWritingStep(text: string): boolean {
	return /\b(add|write|create|update|extend|cover)\w*\b[^.]*\btests?\b/i.test(text) && !/^\s*(run|execute)\b/i.test(text);
}

/** A board step whose work is running a check ("Run full test suite", "Verify …"). */
export function isVerificationStep(text: string): boolean {
	return /^\s*(run|execute|verify|confirm|check)\b/i.test(text);
}

/** All unmet requirements for this run. `testWrites` = test files successfully written this run;
 *  `includeTests` = the plan's test-writing step is due (or was closed) and must be backed by a write. */
export function unmetRequirements(root: string, task: string, testWrites: number, includeTests = false): UnmetRequirement[] {
	const unmet = forbiddenHits(root, task);
	if (includeTests && testWrites === 0)
		unmet.push({
			requirement: "the plan's test step",
			detail: "no test file has been written in this run. Existing test files are protected as the specification — add a NEW test file beside them (for example <ClassName>FormulaTest) that covers the requested cases.",
		});
	return unmet;
}

/** The failed-verification text the model sees. */
export function requirementFailure(unmet: readonly UnmetRequirement[], originalOutput: string): string {
	const lines = unmet.map((u) => `- "${u.requirement}" — ${u.detail}`).join("\n");
	return `exit 1\nREQUIREMENT NOT MET — the build and existing tests pass, but the task is not done:\n${lines}\nFix these in the code, then rerun the same verification. Re-running without a change will give the same result.\n\n[original command output follows]\n${originalOutput}`;
}

/** What the request rules out, in the words a message uses: the constructor when the line calls it, else the name. */
export function forbiddenName(id: string, line: string): string {
	const bare = id.replace(/\(\)$/, "");
	return id !== bare || new RegExp(`\\bnew\\s+(?:\\w+\\.)*${bare.replace(/[^\w.]/g, "")}\\s*\\(`).test(line) ? `new ${bare}(…)` : bare;
}
