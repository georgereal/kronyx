/**
 * Finish-gate helpers (vscode-free): the pure classification and
 * command-rewriting logic behind the loop's finish-time gates —
 * which written paths count as production code, and how a test-filtered
 * acceptance command broadens back to the full suite.
 */

/** Extensions that count as production source for the integration gate. */
const SOURCE_EXTENSIONS = new Set([
	"java", "kt", "scala", "ts", "tsx", "js", "jsx", "mjs", "cjs",
	"py", "go", "rs", "cs", "cpp", "cc", "c", "h", "swift", "rb", "php",
]);

/** Path segments that mark a file as test/build-support rather than production. */
const NON_PRODUCTION_SEGMENTS = new Set(["test", "tests", "__tests__", "spec", "docs"]);

/** True for a workspace-relative source path that is production code — a source
 *  extension and not a test/doc path or a test-named file. */
export function isProductionPath(rel: string): boolean {
	const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
	const segments = norm.split("/");
	const name = segments[segments.length - 1]!;
	const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
	if (!SOURCE_EXTENSIONS.has(ext)) return false;
	if (segments.slice(0, -1).some((s) => NON_PRODUCTION_SEGMENTS.has(s.toLowerCase()))) return false;
	if (/\.(test|spec)\.[^.]+$/i.test(name)) return false;
	if (/_test\.go$/.test(name)) return false;
	if (/^test_.*\.py$|_test\.py$/.test(name)) return false;
	if (/(?:Test|Tests)\.[^.]+$/.test(name)) return false;
	if (/IT\.java$/.test(name)) return false;
	return true;
}

/** Basename without extension — the symbol a probe searches references for. */
export function pathStem(rel: string): string {
	const name = rel.replace(/\\/g, "/").split("/").pop()!;
	return name.replace(/\.[^.]+$/, "");
}

/** The extension family a reference probe should scan for this path: files that
 *  could plausibly reference it (js/ts dialects together, jvm languages together). */
export function sourceExtFamily(rel: string): string[] {
	const ext = rel.split(".").pop()!.toLowerCase();
	if (["ts", "tsx", "js", "jsx", "mjs", "cjs"].includes(ext)) return ["ts", "tsx", "js", "jsx", "mjs", "cjs"];
	if (["java", "kt", "scala"].includes(ext)) return ["java", "kt", "scala"];
	if (["cpp", "cc", "c", "h"].includes(ext)) return ["cpp", "cc", "c", "h"];
	return [ext];
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole-word, case-sensitive occurrence — the task-text exemption for the
 *  integration gate (the user asked for that component by name). */
export function wordAppearsIn(stem: string, text: string): boolean {
	return new RegExp(`\\b${escapeRegExp(stem)}\\b`).test(text);
}

/** Flags that take their value as the NEXT token. */
const SEPARATE_VALUE_FLAGS = new Set(["--tests", "-t", "--testNamePattern", "-k", "-run", "--grep"]);
/** Flags whose value rides in the same token (`-Dtest=Foo`, `--tests=Foo`, …). */
const INLINE_VALUE_FLAG = /^-D(?:test|it\.test)=|^--tests=|^--testNamePattern=|^-run=|^--grep=/;

/**
 * Removes test-selection filters from a build/test command, returning the
 * broadened full-suite command — or undefined when there was nothing to strip.
 * Handles maven -Dtest=/-Dit.test=, gradle --tests, jest/vitest -t and
 * --testNamePattern, pytest -k, go -run, mocha --grep. Values may be quoted or
 * bare; adjacent duplicate goals left by the strip collapse (mvn -q test test →
 * mvn -q test). Commands joined with &&/; are only stripped in place.
 */
export function broadenTestCommand(cmd: string): string | undefined {
	// A token is a whitespace-free run that may contain quoted sections
	// (-Dtest="Foo Bar" is one token); &&, ; and pipes stay verbatim tokens.
	const tokens = cmd.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
	const kept: string[] = [];
	let stripped = false;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (INLINE_VALUE_FLAG.test(token)) {
			stripped = true;
			continue;
		}
		if (SEPARATE_VALUE_FLAGS.has(token) && i + 1 < tokens.length) {
			stripped = true;
			i++;
			continue;
		}
		kept.push(token);
	}
	if (!stripped) return undefined;
	const collapsed = kept.filter((token, i) => i === 0 || token !== kept[i - 1] || /^[-;&|]/.test(token));
	return collapsed.join(" ").replace(/\s+/g, " ").trim();
}
