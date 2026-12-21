/**
 * Shell command analysis (vscode-free): a small, quote-aware reader for the parts of a shell line the
 * harness has to understand to report a result honestly. It does not run anything and it is not a
 * shell parser; it recognises the patterns below and reports what it does not recognise as unknown.
 *
 * The word-level recognisers are DATA: each is a `ShellPattern` in the active rule set (Mongo, see
 * rules/ruleSet.ts `shellPatterns`), so new command shapes are published, not coded. The closed set of
 * kinds below is interpreted here; a pattern never carries code. Operator splitting (`;` `&&` `||` `|`
 * `&` newlines, quote- and substitution-aware) is structural and stays in code.
 *
 *  - "redirect-token": a word that opens an output file (`> f`, `>> f`, `2> f`, `&> f`, `1>f`). Group 1
 *    is the operator (`>` or `>>`), group 2 is `&` for descriptor duplication (`2>&1`, skipped), group 3
 *    is an inline target. The next word is the target when group 3 is empty.
 *  - "tee-command": the command word whose file arguments are outputs (`tee [-a] f`).
 *  - "exit-report": a segment that prints a status (`echo "LABEL: $?"`). Group 2 is the printed prefix.
 */

export type ShellPatternKind = "redirect-token" | "tee-command" | "exit-report";
const PATTERN_KINDS: readonly ShellPatternKind[] = ["redirect-token", "tee-command", "exit-report"];

export interface ShellPattern {
	id: string;
	kind: ShellPatternKind;
	/** JavaScript regular expression source, matched against one word (redirect-token, tee-command) or one segment (exit-report). */
	pattern: string;
	/** Why the pattern exists: the run or command shape it came from. Required so the table stays auditable. */
	reason: string;
}

/** The built-in table: what the harness recognised before the table moved to data. Used when a run has no rule set. */
export const BUILTIN_SHELL_PATTERNS: readonly ShellPattern[] = [
	{ id: "redirect.file", kind: "redirect-token", pattern: "^(?:[12]|&)?(>>?)(&?)(.*)$", reason: "Output redirection to a file, including &> and 2>." },
	{ id: "tee.file", kind: "tee-command", pattern: "^tee$", reason: "tee writes its file arguments; -a appends." },
	{ id: "exit.echo-status", kind: "exit-report", pattern: "^echo\\s+([\"']?)(.*?)\\$(\\?|\\{PIPESTATUS\\[\\d+\\]\\})", reason: "echo \"LABEL: $?\" prints the status of the command before it." },
];

interface CompiledShellPattern {
	id: string;
	kind: ShellPatternKind;
	re: RegExp;
}

/** Validates an untrusted list (rule set document) into shell patterns. Throws with the first problem. */
export function parseShellPatterns(input: unknown): ShellPattern[] {
	if (!Array.isArray(input)) throw new Error("shellPatterns must be an array");
	const seen = new Set<string>();
	return input.map((raw, i): ShellPattern => {
		const p = raw as Record<string, unknown>;
		if (!p || typeof p !== "object") throw new Error(`shell pattern ${i} must be an object`);
		if (typeof p.id !== "string" || p.id === "") throw new Error(`shell pattern ${i} needs an id`);
		if (seen.has(p.id)) throw new Error(`shell pattern ${p.id} appears twice`);
		seen.add(p.id);
		if (!PATTERN_KINDS.includes(p.kind as ShellPatternKind)) throw new Error(`shell pattern ${p.id}: kind must be ${PATTERN_KINDS.join(", ")}`);
		if (typeof p.pattern !== "string") throw new Error(`shell pattern ${p.id} needs a pattern`);
		try {
			new RegExp(p.pattern);
		} catch {
			throw new Error(`shell pattern ${p.id}: pattern does not compile`);
		}
		if (typeof p.reason !== "string" || p.reason.trim() === "") throw new Error(`shell pattern ${p.id} needs a reason`);
		return { id: p.id, kind: p.kind as ShellPatternKind, pattern: p.pattern, reason: p.reason };
	});
}

let active: CompiledShellPattern[] = compileShellPatterns(BUILTIN_SHELL_PATTERNS);

function compileShellPatterns(list: readonly ShellPattern[]): CompiledShellPattern[] {
	return list.map((p) => ({ id: p.id, kind: p.kind, re: new RegExp(p.pattern) }));
}

/**
 * Installs the shell patterns a run uses: the rule set's table, or the built-in table when the set
 * carries none (undefined). Called once per run at assembly, before any tool call.
 */
export function configureShellPatterns(list?: readonly ShellPattern[]): void {
	active = compileShellPatterns(list ?? BUILTIN_SHELL_PATTERNS);
}

function matchersOf(kind: ShellPatternKind): RegExp[] {
	return active.filter((p) => p.kind === kind).map((p) => p.re);
}

export type ShellOperator = ";" | "&&" | "||" | "|" | "&" | "\n";

export interface ShellSegment {
	text: string;
	/** The operator that follows this segment, if any. */
	op?: ShellOperator;
}

export interface RedirectTarget {
	path: string;
	append: boolean;
}

export interface ExitReport {
	/** The text printed before the status, e.g. "TEST EXIT: " or "MVN_TEST_EXIT=". */
	prefix: string;
	/** The segment whose status the echo prints: the command directly before it. */
	follows?: string;
}

export interface ShellPlan {
	segments: ShellSegment[];
	redirects: RedirectTarget[];
	exitReports: ExitReport[];
	/** True when a construct the reader does not model (command substitution, here-docs) was seen. */
	unmodelled: boolean;
}

/** Splits a command at unquoted operators. Quotes, escapes and $(…)/backtick substitutions are kept whole. */
export function splitShell(command: string): ShellSegment[] {
	const segments: ShellSegment[] = [];
	let current = "";
	let quote: "'" | '"' | undefined;
	let depth = 0;
	let backtick = false;
	const push = (op?: ShellOperator) => {
		const text = current.trim();
		if (text || op) segments.push({ text, ...(op ? { op } : {}) });
		current = "";
	};
	for (let i = 0; i < command.length; i++) {
		const c = command[i]!;
		const next = command[i + 1];
		if (quote) {
			current += c;
			if (c === "\\" && quote === '"' && next !== undefined) {
				current += next;
				i++;
			} else if (c === quote) quote = undefined;
			continue;
		}
		if (c === "\\" && next !== undefined) {
			current += c + next;
			i++;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			current += c;
			continue;
		}
		if (c === "`") {
			backtick = !backtick;
			current += c;
			continue;
		}
		if (c === "$" && next === "(") {
			depth++;
			current += "$(";
			i++;
			continue;
		}
		if (c === ")" && depth > 0) {
			depth--;
			current += c;
			continue;
		}
		if (depth > 0 || backtick) {
			current += c;
			continue;
		}
		// Descriptor moves are not separators: `2>&1`, `>&2`, `&>file`, `&>>file`.
		if (c === "&" && (next === ">" || current.endsWith(">"))) {
			current += c;
			continue;
		}
		if (c === ";" || c === "\n") {
			push(c === "\n" ? "\n" : ";");
			continue;
		}
		if (c === "&" && next === "&") {
			push("&&");
			i++;
			continue;
		}
		if (c === "|" && next === "|") {
			push("||");
			i++;
			continue;
		}
		if (c === "|") {
			push("|");
			continue;
		}
		if (c === "&") {
			push("&");
			continue;
		}
		current += c;
	}
	push();
	return segments;
}

/** Words of one segment, quotes removed. Operators stay as their own words only when they are redirections. */
function words(segment: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quote: "'" | '"' | undefined;
	let has = false;
	for (let i = 0; i < segment.length; i++) {
		const c = segment[i]!;
		if (quote) {
			if (c === quote) quote = undefined;
			else cur += c;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			has = true;
			continue;
		}
		if (c === " " || c === "\t") {
			if (has || cur) out.push(cur);
			cur = "";
			has = false;
			continue;
		}
		cur += c;
		has = true;
	}
	if (has || cur) out.push(cur);
	return out;
}

/** Output redirections in one segment. Descriptor duplication (`2>&1`, `>&2`) is not a file target. */
function redirectsIn(segment: string): RedirectTarget[] {
	const found: RedirectTarget[] = [];
	const tokens = words(segment);
	const redirect = matchersOf("redirect-token");
	const tee = matchersOf("tee-command");
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i]!;
		const m = redirect.map((re) => re.exec(t)).find((x) => x !== null);
		if (m) {
			if (m[2] === "&") continue; // descriptor duplication such as 2>&1
			const append = m[1] === ">>";
			const inline = m[3] ?? "";
			const target = inline || tokens[i + 1];
			if (inline === "" && target !== undefined) i++;
			if (target && !/^&\d?$/.test(target)) found.push({ path: target, append });
		}
	}
	if (tokens.length > 0 && tee.some((re) => re.test(tokens[0]!))) {
		for (const path of tokens.slice(1).filter((w) => !w.startsWith("-"))) found.push({ path, append: tokens.includes("-a") });
	}
	return found;
}

/** `echo "LABEL: $?"` (or `${PIPESTATUS[n]}`): the printed prefix before the status. */
function exitReportIn(segment: string): ExitReport | undefined {
	for (const re of matchersOf("exit-report")) {
		const m = re.exec(segment);
		if (m) return { prefix: (m[2] ?? "").replace(/^["']/, "") };
	}
	return undefined;
}

export function analyzeShell(command: string): ShellPlan {
	const segments = splitShell(command);
	const redirects: RedirectTarget[] = [];
	const exitReports: ExitReport[] = [];
	let previous: string | undefined;
	for (const s of segments) {
		redirects.push(...redirectsIn(s.text));
		const report = exitReportIn(s.text);
		if (report) exitReports.push({ ...report, ...(previous !== undefined ? { follows: previous } : {}) });
		previous = s.text;
	}
	const unmodelled = /\$\(|`|<<-?\s*['"]?\w+/.test(command);
	return { segments, redirects, exitReports, unmodelled };
}

/**
 * The status a command reports for itself: the last `LABEL: n` line its own echo printed for a
 * verification command. An echo that follows a non-verification segment (a trailing `java …; echo
 * "EXIT=$?"`) reports that segment, not the build, so it does not decide the verdict (v9-r2: a passing
 * `mvn test` was labelled failed by a later `java` line). When no echo follows a verification
 * segment, every echo is used, as before. Undefined when the output does not show a status.
 */
export function reportedExit(plan: ShellPlan, output: string, isVerification?: (segment: string) => boolean): number | undefined {
	if (plan.exitReports.length === 0) return undefined;
	const verifying = isVerification ? plan.exitReports.filter((r) => r.follows !== undefined && isVerification(r.follows)) : plan.exitReports;
	const reports = verifying.length > 0 ? verifying : plan.exitReports;
	const lines = output.split("\n");
	let value: number | undefined;
	for (const report of reports) {
		const prefix = report.prefix.trimEnd();
		if (!prefix) continue;
		for (const line of lines) {
			const at = line.indexOf(prefix);
			if (at < 0) continue;
			const m = /^\s*[:=]?\s*(\d+)/.exec(line.slice(at + prefix.length));
			if (m) value = Number(m[1]);
		}
	}
	return value;
}
