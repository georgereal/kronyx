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

export function isVerificationCommand(command: string): boolean {
	return verificationInvocation(command) !== undefined;
}

const operatorRules = [...VERIFICATION_RULES.shellOperators].sort((a, b) => b.token.length - a.token.length);

/** True when shell control flow after the verification executable can hide its
 *  exit status. Quote-aware scanning starts after the executable itself, so
 *  delimiters and wrappers such as `./mvnw` cannot shift operator positions. */
export function verificationExitCanBeMasked(command: string): boolean {
	const invocation = verificationInvocation(command);
	if (!invocation) return false;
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
