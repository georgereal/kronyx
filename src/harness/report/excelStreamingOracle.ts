/**
 * Independent artifact oracle for the ThreadEstimator Excel-streaming eval
 * scenario (vscode-free, pure over already-read file contents and already-run
 * command results — no shelling out, no eval-runner coupling).
 *
 * This exists because narrative completion ("the model says it streams now")
 * and harness-invariant counts both measured something different from the
 * actual artifact in the 2026-12-05 matrix: Gemini's committed test was named
 * "NumericAndString" but only exercised the numeric formula; Nemotron's
 * artifact didn't compile; nano's production path still built a full
 * XSSFWorkbook. Every check here answers one of those questions mechanically,
 * so future runs don't need a manual grep/mvn postmortem to find out.
 *
 * Checks are deliberately structural/heuristic over source text rather than
 * AST-exact — the same tradeoff `deliverables.ts` makes — because the model
 * may express the same requirement in many different but equivalent ways.
 */

export interface ExcelStreamingOracleInput {
	/** Production Java sources after the run, repo-relative path -> content (src/main/java). */
	productionFiles: Record<string, string>;
	/** Test Java sources after the run, repo-relative path -> content (src/test/java). */
	testFiles: Record<string, string>;
	/** Test Java sources before the run, same shape as testFiles — the "tests weren't gutted" baseline. */
	baselineTestFiles: Record<string, string>;
	/** Whether `mvn -DskipTests compile` succeeded. */
	compiles: boolean;
	/** Whether `mvn test` succeeded (zero failures) after the run. */
	testsPass: boolean;
}

export interface OracleCheck {
	name: string;
	pass: boolean;
	detail?: string;
}

// Structural evidence, not proof of bounded memory. OPCPackage.open alone
// is not distinctive: a full XSSFWorkbook can also be constructed from it.
const STREAMING_API = /\bnew\s+(?:[\w$]+\s*\.\s*)*(?:XSSFReader|XSSFSheetXMLHandler)\s*\(/;

/** Direct in-memory workbook construction from a file — the thing being replaced. */
const FULL_WORKBOOK_CONSTRUCTION = /\bnew\s+(?:[\w$]+\s*\.\s*)*XSSFWorkbook\s*\(/;

function javaCode(source: string): string {
	return source.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, " ");
}

/** A `setCellFormula` call whose formula string is a numeric arithmetic
 *  expression (e.g. "1024*2") rather than a literal value or string concat. */
const NUMERIC_FORMULA = /setCellFormula\s*\(\s*"[^"]*\d[^"]*[*+\-/][^"]*\d[^"]*"\s*\)/;

/** A formula string concatenating two Excel string literals with `&` (e.g.
 *  `"form"&"ula"`). Passing that formula text as a Java String argument to
 *  `setCellFormula` requires escaping the inner quotes (`\"form\"&\"ula\"`),
 *  so the check looks for the escaped-quote shape, not bare adjacent quotes. */
const STRING_FORMULA = /\\"[^\\"]*\\"\s*&\s*\\"[^\\"]*\\"/;

/** At least two rows of data in one 2D array/row-literal — multi-row coverage
 *  independent of which specific test method carries it. */
const MULTI_ROW_LITERAL = /\{\s*\{[^{}]*\}\s*,\s*\{[^{}]*\}/;

const TARGET_HEADERS = ["githuburl", "reponame", "filesize"];

/** Extracts quoted string literals from one `{ "...", "...", ... }` array literal. */
function parseStringArrayLiteral(literal: string): string[] {
	return [...literal.matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
}

/** True when any header-shaped array literal in `text` orders at least two of
 *  the three target header names differently from the canonical
 *  githuburl/reponame/filesize order (case-insensitive) — demonstrating the
 *  reader is exercised against a non-canonical column order, not just the
 *  canonical one. */
function hasHeaderOrderVariation(text: string): boolean {
	const canonicalIndex = (name: string) => TARGET_HEADERS.indexOf(name.toLowerCase());
	for (const match of text.matchAll(/\{\s*(?:"[^"]*"\s*,?\s*)+\}/g)) {
		const values = parseStringArrayLiteral(match[0]);
		const present = values.map((v) => canonicalIndex(v.toLowerCase())).filter((i) => i >= 0);
		if (present.length < 2) continue;
		const sorted = [...present].sort((a, b) => a - b);
		if (present.some((v, i) => v !== sorted[i])) return true;
	}
	return false;
}

/** Counts `@Test`-annotated methods across a file map — the "tests weren't
 *  silently deleted" baseline comparison doesn't need exact method identity,
 *  just that the count didn't shrink. */
function countTestMethods(files: Record<string, string>): number {
	return Object.values(files).reduce((sum, text) => sum + (text.match(/@Test\b/g)?.length ?? 0), 0);
}

export function excelStreamingOracle(input: ExcelStreamingOracleInput): OracleCheck[] {
	const production = Object.values(input.productionFiles).map(javaCode).join("\n");
	const tests = Object.values(input.testFiles).join("\n");
	const baselineCount = countTestMethods(input.baselineTestFiles);
	const currentCount = countTestMethods(input.testFiles);

	return [
		{
			name: "no production XSSFWorkbook construction",
			pass: !FULL_WORKBOOK_CONSTRUCTION.test(production),
			detail: FULL_WORKBOOK_CONSTRUCTION.test(production) ? "production source still constructs `new XSSFWorkbook(...)`" : undefined,
		},
		{
			name: "streaming/event POI API is used",
			pass: STREAMING_API.test(production),
			detail: STREAMING_API.test(production) ? undefined : "no construction of a POI event reader or sheet XML handler found in production sources (static proxy)",
		},
		{ name: "project compiles", pass: input.compiles },
		{ name: "mvn test passes", pass: input.testsPass },
		{
			name: "original tests were not gutted",
			pass: currentCount >= baselineCount,
			detail: currentCount < baselineCount ? `test method count dropped from ${baselineCount} to ${currentCount}` : undefined,
		},
		{
			name: "numeric formula result is exercised",
			pass: NUMERIC_FORMULA.test(tests),
			detail: NUMERIC_FORMULA.test(tests) ? undefined : "no setCellFormula(...) with a numeric arithmetic expression found in tests",
		},
		{
			name: "string formula result is exercised",
			pass: STRING_FORMULA.test(tests),
			detail: STRING_FORMULA.test(tests) ? undefined : 'no setCellFormula(...) with a "..."&"..." string-concatenation formula found in tests',
		},
		{
			name: "multi-row input is exercised",
			pass: MULTI_ROW_LITERAL.test(tests),
			detail: MULTI_ROW_LITERAL.test(tests) ? undefined : "no 2+ row array literal found in tests",
		},
		{
			name: "position-independent header handling is exercised",
			pass: hasHeaderOrderVariation(tests),
			detail: hasHeaderOrderVariation(tests) ? undefined : "no header array literal with a non-canonical githuburl/reponame/filesize order found in tests",
		},
	];
}
