/**
 * Verification-command classification (vscode-free). The executable/tool/operator
 * knowledge lives in `verificationRules.ts`; this file only interprets that
 * declarative ledger against shell text. A failed compile/test is useful
 * implementation feedback only when the invocation is failure-closed:
 * `mvn test; echo ok` can mask the very failure the edit loop needs because the
 * sequence exit is the last command.
 */

import { VERIFICATION_RULES, type InherentVerificationRule } from "./verificationRules";

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const executableAlternation = [...VERIFICATION_RULES.executables].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
const EXECUTABLE = new RegExp(`(^|[\\s;&|/(])((?:\\./)?(?:${executableAlternation}))(?=$|[\\s;&|/)])`, "gi");
const GOAL = new RegExp(`\\b(?:${VERIFICATION_RULES.validatingGoals.map(escapeRegExp).join("|")})\\b`, "i");

interface Invocation {
	/** Index of the executable itself — not its shell delimiter. */
	start: number;
	end: number;
	executable: string;
	tail: string;
}

const firstArgument = (tail: string): string => {
	const match = /^\s+([^\s;&|]+)/.exec(tail);
	return (match?.[1] ?? "").replace(/^['"]|['"]$/g, "").toLowerCase();
};

const inherentlyValidating = (rule: InherentVerificationRule, executable: string, tail: string): boolean => {
	if (rule.executable !== executable) return false;
	if (!rule.firstArguments) return true;
	return rule.firstArguments.includes(firstArgument(tail));
};

/** Finds the first invocation that is genuinely validating. Iterating all
 *  executable-looking tokens matters for dispatch shapes such as `npx tsc`:
 *  `npx` is the first token, but `tsc` is the validating executable. */
const verificationInvocation = (command: string): Invocation | undefined => {
	EXECUTABLE.lastIndex = 0;
	for (let match = EXECUTABLE.exec(command); match; match = EXECUTABLE.exec(command)) {
		const delimiter = match[1] ?? "";
		const token = match[2] ?? "";
		const start = match.index + delimiter.length;
		const end = start + token.length;
		const executable = token.replace(/^\.\//, "").toLowerCase();
		const tail = command.slice(end);
		const inherent = VERIFICATION_RULES.inherentlyValidating.some((rule) => inherentlyValidating(rule, executable, tail));
		if (inherent || GOAL.test(tail)) return { start, end, executable, tail };
	}
	return undefined;
};

/** Marker the shell tool writes when a command never started (its `cd` target does not exist). Nothing
 *  ran, so the outcome is unknown: never a failed verification, never a repair obligation. Eval r18: a
 *  mistyped `cd` path read as a failed build and steered the model into repairing code that was fine. */
export const NOT_RUN_MARK = "the command did not run: its cd target";

/** Marker the shell tool writes when a filter in a build/test pipeline matched
 *  nothing, hiding the build's own outcome. Shared so tool and harness agree. */
export const FILTER_HID_OUTCOME_NOTE = "the grep in this pipeline matched nothing, so this exit status does NOT tell whether the build/test passed";

/** True when a verification's output says its own outcome is unknown. */
export function verificationOutcomeHidden(output: string | undefined): boolean {
	return typeof output === "string" && (output.includes(FILTER_HID_OUTCOME_NOTE) || output.includes(NOT_RUN_MARK));
}

export function isVerificationCommand(command: string): boolean {
	return verificationInvocation(command) !== undefined;
}

const operatorRules = [...VERIFICATION_RULES.shellOperators].sort((a, b) => b.token.length - a.token.length);

/** True when shell control flow after the verification executable can hide its
 *  exit status. Quote-aware scanning starts after the executable itself, so
 *  delimiters and wrappers such as `./mvnw` cannot shift operator positions. */
export function verificationExitCanBeMasked(command: string, output?: string): boolean {
	const invocation = verificationInvocation(command);
	if (!invocation) return false;
	// Output-aware: a build piped into a filter that matched nothing has an exit
	// that cannot say whether the build passed — its outcome is unknown, neither
	// pass nor failure (measured qwen 2m-r5 T77-81: the tool said "rerun without
	// grep", then verify-before-reconstruction refused exactly that rerun four
	// times as "this verification already failed"; 2m-r3 T79 read the same shape
	// as a pass while the real compile failed).
	if (verificationOutcomeHidden(output)) return true;
	let quote: '"' | "'" | undefined;
	for (let i = invocation.end; i < command.length; i++) {
		const ch = command[i]!;
		if (quote) {
			if (ch === "\\" && quote === '"') i++;
			else if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (ch === "\\") {
			i++;
			continue;
		}
		// `2>&1` is redirection syntax, not backgrounding.
		if (ch === "&" && command[i - 1] === ">") continue;
		const operator = operatorRules.find((rule) => command.startsWith(rule.token, i));
		if (!operator) continue;
		const followedByCommand = command.slice(i + operator.token.length).trim().length > 0;
		if (operator.masksExit && (!operator.requiresFollowingCommand || followedByCommand)) return true;
		i += operator.token.length - 1;
	}
	return false;
}


/** The verification's own identity for stuck-episode scoping — the build tool
 *  plus its first non-flag goal/phase ("mvn test", "npm build"), with shell
 *  noise (cd prefixes, redirects, pipes, flags) stripped. */
export function verificationFamily(command: string): string {
	const stripped = command
		.replace(/^\s*cd\s+\S+\s*&&\s*/, "")
		.split("|")[0]!
		.split("2>&1")[0]!
		.split(">")[0]!
		.trim();
	const tokens = stripped.split(/\s+/).filter((t) => t && !t.startsWith("-"));
	const tool = tokens[0] ?? stripped.split(/\s+/)[0] ?? command.trim();
	const goal = tokens.slice(1).find((t) => !/^[\w.-]+=/.test(t) && !t.includes("/"));
	return goal ? `${tool} ${goal}` : tool;
}

/** Families that only compile/typecheck: a later passing run of ANY family proves they pass too
 *  (tests compile first), so their earlier failures are resolved by it. */
export const COMPILE_ONLY_GOALS: ReadonlySet<string> = new Set(["compile", "build", "check", "typecheck", "tsc", "assemble", "compileJava", "test-compile"]);

/** The part of a compound shell command that is the verification itself. A
 *  `git checkout -- f; mvn -q compile` line is a revert followed by a compile;
 *  naming it after the revert hid what the check actually covered (eval r10). */
export function verificationSegment(command: string): string {
	const segments = command.split(/\s*(?:&&|\|\||;|\n)\s*/).map((s) => s.trim()).filter(Boolean);
	return segments.find((s) => isVerificationCommand(s)) ?? command.trim();
}

/** Whether a build-tool invocation compiles test sources. `undefined` when the
 *  command is not a build tool we know the coverage of — never claim a gap there. */
export function compilesTestSources(command: string): boolean | undefined {
	const invocation = verificationInvocation(verificationSegment(command));
	if (!invocation || !["mvn", "mvnw", "gradle", "gradlew"].includes(invocation.executable)) return undefined;
	// The first named phase that the ledger knows decides coverage (`mvn clean test` → test).
	const goals = invocation.tail.split(/\s+/).map((t) => t.replace(/['"]/g, "")).filter((t) => t && !t.startsWith("-") && !t.includes("=") && !t.includes("/") && !t.includes("|") && !t.includes(">"));
	const goal = goals.find((t) => VERIFICATION_RULES.testCompilingGoals.includes(t) || VERIFICATION_RULES.mainOnlyGoals.includes(t));
	if (!goal) return undefined;
	return VERIFICATION_RULES.testCompilingGoals.includes(goal);
}

/** Whether a workspace path is a test source (see `testSourcePatterns`). */
export function isTestSourcePath(path: string): boolean {
	const normalized = path.replace(/\\/g, "/");
	return VERIFICATION_RULES.testSourcePatterns.some((p) => p.test(normalized));
}
