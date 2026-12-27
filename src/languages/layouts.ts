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
