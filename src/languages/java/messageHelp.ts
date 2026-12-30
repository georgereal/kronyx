/** What javac's own messages mean, for the errors no rule in compileHints explains (PLAN-029): rules/javac.json. A correction
 *  that was compiled (tryFixes) takes its place. vscode-free, pure. */
import { answer } from "../engine/messages";
import { JAVA_FILTERS } from "./failureHelp";
import { RULES } from "./rules";

export const messageHelp = (message: string, detail = ""): string | undefined => answer(RULES.compile, { name: "", msg: detail ? `${message}\n${detail}` : message }, {}, JAVA_FILTERS);
