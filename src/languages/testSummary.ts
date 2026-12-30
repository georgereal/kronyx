/** Every runner's results in one form below its output (vscode-free). `root` and `since`: where the command ran and when it
 *  began, for a runner that writes its messages to report files. */
import { withTestSummary } from "./engine/results";
import { TOOLS } from "./tools";

export const testSummary = (output: string, at?: { root: string; since: number }): string => withTestSummary(TOOLS, output, at);
