/**
 * The project's own compile and test commands (vscode-free), as the file of its build tool in src/languages gives them.
 * Used when a run wrote code but its board carries no command acceptance: the harness, not the model, runs the tests
 * before the run may stop (csv-solar-v20: a completed run with no harness verdict at all).
 */
import { compileCommand, compilesFile, scratchFolder, testCommand } from "../../languages/engine/tools";
import { languageOf } from "../../languages";
import { TOOLS } from "../../languages/tools";

/** The cheap build check the harness runs after each source edit. It compiles the tests too: a broken test file is
 *  invisible to a compile of the program alone (adv-nemotron-v3 T28–T34). */
export const detectProjectCompileCommand = (root: string): string | undefined => compileCommand(TOOLS, root);

/** The test command for the build tool whose file sits in `root`, or undefined when none is known. */
export const detectProjectTestCommand = (root: string): string | undefined => testCommand(TOOLS, root);

/** Whether the compile command above reads this file, so its result says something about an edit of it. Where the host brings a build of
 *  its own, a file whose language has build errors to read. */
export const compiledByProject = (root: string, file: string): boolean => compilesFile(TOOLS, root, file) ?? !!languageOf(file)?.build;

/** A run on an input the harness writes itself, after the build and right before the program starts. The lines hold no quotes. */
export function runWithInput(root: string, run: string, name: string, lines: readonly string[]): { input: string; command: string } {
	const input = `${scratchFolder(TOOLS, root)}/${name}`;
	const write = `mkdir -p ${input.slice(0, input.lastIndexOf("/"))} && printf '%s\\n' ${lines.map((l) => `'${l}'`).join(" ")} > ${input}`;
	const at = run.lastIndexOf(" && ");
	// After a build its output folder is there.
	return { input, command: at < 0 ? `${write} && ${run} ${input}` : `${run.slice(0, at)} && ${write.replace(/^mkdir -p (?!\.kronyx)\S+ && /, "")} && ${run.slice(at + 4)} ${input}` };
}
