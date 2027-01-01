/** Every runner's results in one form below its output (vscode-free). `root` and `since`: where the command ran and when it
 *  began, for a runner that writes its messages to report files. */
import { realpathSync } from "node:fs";
import * as path from "node:path";
import { askForReport, type ReportedRun } from "./engine/report";
import { withTestSummary, type TestRun } from "./engine/results";
import { languageOf } from "./index";
import { NODE_REPORTER } from "./node/reporter";
import { TOOLS } from "./tools";

export type { TestResults } from "./engine/report";
export { TEST_RESULTS } from "./engine/report";
export type { TestRun } from "./engine/results";
/** Reporters a rule may name as `helper`. */
export const REPORTERS: Readonly<Record<string, string>> = { nodeReporter: NODE_REPORTER };

const written = (root: string, file: string, line: number) => {
	const ask = languageOf(file)?.tests?.written;
	if (!ask) return undefined;
	const rel = [root, realpathSync(root)].map((r) => path.relative(r, path.resolve(r, file))).find((r) => !r.startsWith("..")) ?? file;
	return ask(root, rel, line);
};
export const testSummary = (output: string, at?: { root: string; since: number; run?: TestRun }): string => withTestSummary(TOOLS, output, at, written);

/** Asks the project's test runners for a report of this command. Undefined when none can give one, or it does not test. */
export const reportFor = (command: string, root: string): Promise<ReportedRun | undefined> => askForReport(TOOLS, REPORTERS, command, root).catch(() => undefined);
