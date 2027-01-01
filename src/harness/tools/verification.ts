/**
 * Verification-command classification (vscode-free). The executable/tool/operator
 * knowledge lives in `verificationRules.ts`; this file only interprets that
 * declarative ledger against shell text. A failed compile/test is useful
 * implementation feedback only when the invocation is failure-closed:
 * `mvn test; echo ok` can mask the very failure the edit loop needs because the
 * sequence exit is the last command.
 */

import { fetchFailure } from "../../languages/fetch";
import { TOOLS } from "../../languages/tools";
import { VERIFICATION_RULES, type InherentVerificationRule } from "./verificationRules";

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const executableAlternation = [...VERIFICATION_RULES.executables].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
const EXECUTABLE = new RegExp(`(^|[\\s;&|/(])((?:\\./)?(?:${executableAlternation}))(?=$|[\\s;&|/)])`, "gi");
// A goal is a whole argument (`mvn test`, `gradle :app:test`, `surefire:test`) — never a word inside
// another argument: `mvn dependency:build-classpath` is a classpath lookup, not a build (measured r-solar v22).
const GOAL = new RegExp(`(?:^|[\\s:])(?:${VERIFICATION_RULES.validatingGoals.map(escapeRegExp).join("|")})(?=$|[\\s;&|)])`, "i");
const goalRegex = (goals: readonly string[]): RegExp => new RegExp(`(?:^|[\\s:])(?:${goals.map(escapeRegExp).join("|")})(?=$|[\\s;&|)])`, "i");
const EXECUTABLE_GOAL_CACHE = new Map<string, RegExp | undefined>();
/** Goals that validate only for this executable (`VERIFICATION_RULES.executableGoals`). */
const executableGoalRegex = (executable: string): RegExp | undefined => {
	if (!EXECUTABLE_GOAL_CACHE.has(executable)) {
		const goals = VERIFICATION_RULES.executableGoals[executable];
		EXECUTABLE_GOAL_CACHE.set(executable, goals?.length ? goalRegex(goals) : undefined);
	}
	return EXECUTABLE_GOAL_CACHE.get(executable);
};
const goalMatches = (re: RegExp | undefined, tail: string): boolean => re !== undefined && re.test(tail);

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
		// `javac -version` compiles nothing: read as a passing build, it hid the real error for the rest of a run (adv-focus-r1 T21).
		if (/^\s+(?:-{1,2}version|-{1,2}help|-v|-V|-h)\s*(?:$|[;&|>]|2>)/.test(tail)) continue;
		const inherent = VERIFICATION_RULES.inherentlyValidating.some((rule) => inherentlyValidating(rule, executable, tail));
		if (inherent || (!VERIFICATION_RULES.ownGoals.includes(executable) && goalMatches(GOAL, tail)) || goalMatches(executableGoalRegex(executable), tail)) return { start, end, executable, tail };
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

/** Marker the shell tool writes when an `&&` chain stopped before its build/test segment. Solar adv-v1
 *  T34: `sed -i … && mvn compile` failed in sed, mvn never ran, and the harness counted a failed
 *  compile — verify-before-reconstruction then refused the real compile three times. */
export const CHAIN_STOPPED_MARK = "the build/test did not run: an earlier command in the && chain failed";

/** Marker the shell tool writes when the build/test of an `&&` chain passed and a program the chain ran after it
 *  exited non-zero. nemotron adv-v10-plan-r27 T6: `mvn -q compile … && java … input.txt` printed the program's own
 *  "unsupported file extension" error (the behaviour the request asks for) and exited 1; the harness read a failed
 *  compile, quoted the program's message as "javac's message as-is" for three turns, and refused two compiles. */
export const PROGRAM_FAILED_MARK = "the build passed; the program this command ran after it exited non-zero";

/** Marker the shell tool writes when a build/test was cut off by the command it was piped into. */
export const CUT_OFF_MARK = "the build/test was cut off by the command after it, so this result does NOT tell whether it passed";

/** Whether the exit of a build/test says nothing because a later command of its pipe (`head`, `grep -m`, `sed 5q`) stopped
 *  reading before it had finished: writing into a closed pipe ends the writer with 141 in a shell and with another status
 *  where the runtime reports it itself (Node: 7). Lines that show a failure still count. nemotron tiers-r4-spring-rooms T17:
 *  `mvn test -X | grep … | head -20` was read as red tests, and three runs that would have cleared it up were refused. */
export function cutOffByReader(command: string, output: string): boolean {
	const inv = verificationInvocation(command);
	if (!inv || BUILD_FAILED.test(output)) return false;
	const flat = command.slice(inv.start).replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''").replace(/\|\|/g, ";");
	const stages = flat.split(/&&|;|\n/)[0]!.split("|").slice(1);
	return stages.some((s) => /^&?\s*head\b|^&?\s*(?:[a-z]*grep|rg)\b.*\s(?:-\w*m\s*\d|--max-count)|^&?\s*sed\b.*\d+q\b/.test(s));
}

/** True when a verification's output says its own outcome is unknown, or that the failure was not the build's. A build tool
 *  that could not download something built and tested nothing. */
export function verificationOutcomeHidden(output: string | undefined): boolean {
	return typeof output === "string" && (output.includes(FILTER_HID_OUTCOME_NOTE) || output.includes(NOT_RUN_MARK) || output.includes(CHAIN_STOPPED_MARK) || output.includes(PROGRAM_FAILED_MARK) || output.includes(CUT_OFF_MARK) || !!fetchFailure(output));
}

/** Lines a build tool or compiler prints when it fails. */
const BUILD_FAILED = /^\[ERROR\]|BUILD FAILURE|BUILD FAILED|^FAILURE:|COMPILATION ERROR|npm ERR!|error TS\d+|\.\w+:\d+: error:|^error(?:\[E\d+\])?: |^Tests run:.*(?:Failures: [1-9]|Errors: [1-9])/m;

/** Executables that only report on what ran before them (`echo "EXIT: $?"`, `true`): never the failing program. */
const REPORTERS = new Set(["echo", "printf", "true", "false", "cat", "tail", "head", "tee"]);

/** The program that failed after a passing build/test in a `&&` chain, or undefined. Claimed only when every
 *  segment from the last build/test to that program is joined by `&&` (so the program ran only because the build
 *  passed) and the output carries none of the build tool's failure lines. */
export function programFailedAfterBuild(command: string, output: string): string | undefined {
	if (BUILD_FAILED.test(output)) return undefined;
	// Quoted text and `$(…)` are not shell control flow.
	const flat = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''").replace(/\$\([^()]*\)/g, "''");
	const parts = flat.split(/(&&|\|\||;|\n|\|)/);
	const segments: Array<{ text: string; joinedBy: string }> = [];
	for (let i = 0; i < parts.length; i += 2) segments.push({ text: parts[i]!.trim(), joinedBy: i ? parts[i - 1]! : "" });
	const lastBuild = segments.map((s) => isVerificationCommand(s.text)).lastIndexOf(true);
	if (lastBuild < 0) return undefined;
	for (let j = lastBuild + 1; j < segments.length; j++) {
		const seg = segments[j]!;
		if (seg.joinedBy !== "&&") return undefined;
		const exe = (seg.text.split(/\s+/).find((w) => w && !/^\w+=/.test(w)) ?? "").replace(/^.*\//, "");
		if (!exe || exe === "cd" || REPORTERS.has(exe)) continue;
		return exe;
	}
	return undefined;
}

/** Lines a build tool or compiler prints once it has started. */
const BUILD_RAN = /^\[(?:ERROR|INFO|WARNING)\]|^BUILD |^FAILURE|\.(?:java|kt|scala|groovy|ts|js|py|go|rs):\d+|^> Task |^Tests run:/m;

/** The executable that failed before the build/test segment of a pure `&&` chain ran, or undefined.
 *  Only claimed when that executable's own `<name>: ` error line is in the output and nothing in it
 *  shows the build started. */
export function chainStoppedBeforeVerification(command: string, output: string): string | undefined {
	const inv = verificationInvocation(command);
	if (!inv) return undefined;
	// Quoted text (a sed script's `;`, a message's `&`) is not shell control flow.
	const prefix = command.slice(0, inv.start).replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''").trimEnd();
	if (!prefix.endsWith("&&") || /;|\|\||\n|(?<!&)&(?!&)/.test(prefix)) return undefined;
	if (BUILD_RAN.test(output)) return undefined;
	const executables = prefix
		.split("&&")
		.map((segment) => segment.trim().split(/\s+/).find((word) => !/^\w+=/.test(word)) ?? "")
		.map((word) => word.replace(/^.*\//, ""))
		.filter((word) => word && word !== "cd");
	return executables.find((exe) => new RegExp(`^(?:\\S*/)?${exe.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: `, "m").test(output));
}

export function isVerificationCommand(command: string): boolean {
	return verificationInvocation(command) !== undefined;
}

const operatorRules = [...VERIFICATION_RULES.shellOperators].sort((a, b) => b.token.length - a.token.length);

/** True when shell control flow after the verification executable can hide its
 *  exit status. Quote-aware scanning starts after the executable itself, so
 *  delimiters and wrappers such as `./mvnw` cannot shift operator positions. */
/** An echo that prints the status (`echo "LABEL: $?"`) as the segment right after a separator. */
const EXIT_ECHO_AFTER = /^echo\s+(["']?)[^;&|\n]*?\$(\?|\{PIPESTATUS\[\d+\]\})/;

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
		// `; echo "MVN_EXIT=$?"` reports the status of the command before it: the exit is observable, so
		// the separator does not hide it (measured csv-solar-v19: five passing runs written this way
		// were never accepted as verdicts, so the acceptance check never ran).
		// Not when the checked segment is a pipeline: `$?` then reports the last stage (tail), not the build.
		const checked = command.slice(0, i).split(/&&|\|\||;|\n/).at(-1) ?? "";
		const piped = /(^|[^|])\|([^|]|$)/.test(checked);
		if (!piped && EXIT_ECHO_AFTER.test(command.slice(i + operator.token.length).trimStart())) { i += operator.token.length - 1; continue; }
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
	if (!invocation || !TOOLS.some((t) => t.compilesTests && t.programs.includes(invocation.executable))) return undefined;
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
