/** Test file places shared by several languages (vscode-free). */
import { isTestPath } from "../harness/tools/requirementCheck";

/** Maven/Gradle `src/main/<lang>/…/X.ext` → `src/test/<lang>/…/XTest.ext`; otherwise `XTest.ext` beside it. */
export function mavenTestFile(codePath: string): string | undefined {
	if (isTestPath(codePath)) return undefined;
	const m = /^(.*?)([^/]+?)(\.[a-z0-9]+)$/i.exec(codePath.replace(/\\/g, "/"));
	if (!m) return undefined;
	const dir = m[1]!.replace(/(^|\/)src\/main\//, "$1src/test/");
	return `${dir}${m[2]}Test${m[3]}`;
}

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
/** The code a test file is named for: `rows.test`, `test_rows`, `RowsTest` and `RowsIT` are all for `rows`/`Rows`. */
const testedName = (p: string) => baseOf(p).replace(/[._-](?:test|spec)$/i, "").replace(/(?:Tests?|TestCase|Spec|IT)$/, "").replace(/^test_/, "").replace(/^Test(?=[A-Z])/, "");

/** The test file the project already has for this code, the nearest one when there are several. */
export function existingTestFile(codePath: string, tests: readonly string[]): string | undefined {
	const code = dirOf(codePath).split("/");
	const near = (t: string) => dirOf(t).split("/").filter((d) => code.includes(d)).length;
	return tests.filter((t) => testedName(t) === baseOf(codePath)).sort((a, b) => near(b) - near(a) || a.length - b.length)[0];
}

/** The folder a new test for this code belongs in, going by where the project keeps its tests: beside the code, in a
 *  `__tests__` folder there, or in a test folder (in the subfolder named like the code's, when it has one). Undefined
 *  when the project has no tests to go by. */
export function testFolder(codePath: string, tests: readonly string[]): string | undefined {
	if (!tests.length) return undefined;
	const own = dirOf(codePath);
	const dirs = tests.map(dirOf);
	if (dirs.includes(own)) return own;
	if (dirs.some((d) => /(?:^|\/)__tests__$/.test(d))) return [own, "__tests__"].filter(Boolean).join("/");
	const top = [...new Set(dirs)].sort((a, b) => a.split("/").length - b.split("/").length || dirs.filter((d) => d === b).length - dirs.filter((d) => d === a).length)[0]!;
	const below = own.split("/").slice(1).join("/");
	return below && dirs.includes(`${top}/${below}`) ? `${top}/${below}` : top;
}
