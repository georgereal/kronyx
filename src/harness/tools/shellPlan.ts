import { UNIX_COMMANDS } from "./capabilities";
import * as nodePath from "node:path";
import { isVerificationCommand } from "./verification";
import { isReadOnlyGit } from "./shellReadOnly";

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
 *  - "command-role": the first word of a segment names what it does. `role` is run, read, search or echo.
 *    Verification is not in this table: it stays the ledger in verificationRules.ts, which is the one
 *    place that decides whether a command is a check.
 *
 * Every segment also gets a role (see `SegmentRole`), computed from these patterns, the verification
 * ledger and the workspace root. A heredoc body belongs to the segment that opened it, never to the
 * operators inside it.
 */

export type ShellPatternKind = "redirect-token" | "tee-command" | "exit-report" | "command-role";
const PATTERN_KINDS: readonly ShellPatternKind[] = ["redirect-token", "tee-command", "exit-report", "command-role"];
/** What a command-role pattern can say a segment is for. */
const COMMAND_ROLES = ["run", "read", "search", "echo"] as const;

export interface ShellPattern {
	id: string;
	kind: ShellPatternKind;
	/** JavaScript regular expression source, matched against one word (redirect-token, tee-command) or one segment (exit-report). */
	pattern: string;
	/** Why the pattern exists: the run or command shape it came from. Required so the table stays auditable. */
	reason: string;
	/** command-role only: what a segment whose first word matches is for. */
	role?: string;
}

/** The built-in table: what the harness recognised before the table moved to data. Used when a run has no rule set. */
export const BUILTIN_SHELL_PATTERNS: readonly ShellPattern[] = [
	{ id: "redirect.file", kind: "redirect-token", pattern: "^(?:[12]|&)?(>>?)(&?)(.*)$", reason: "Output redirection to a file, including &> and 2>." },
	{ id: "tee.file", kind: "tee-command", pattern: "^tee$", reason: "tee writes its file arguments; -a appends." },
	{ id: "exit.echo-status", kind: "exit-report", pattern: "^echo\\s+([\"']?)(.*?)\\$(\\?|\\{PIPESTATUS\\[\\d+\\]\\})", reason: "echo \"LABEL: $?\" prints the status of the command before it." },
	{ id: "role.program-run", kind: "command-role", pattern: "^(java|python3?|node|ruby|\\./[^\\s]+)$", role: "run", reason: "Runs a program the workspace built or ships; its output is information, not a verdict." },
	{ id: "role.read", kind: "command-role", pattern: "^(cat|head|tail|ls|wc|find|file|stat|diff)$", role: "read", reason: "Shows file contents or metadata without changing anything." },
	{ id: "role.search", kind: "command-role", pattern: "^(grep|rg|ag)$", role: "search", reason: "Searches file contents." },
	{ id: "role.echo", kind: "command-role", pattern: "^(echo|printf)$", role: "echo", reason: "Prints text; an exit echo is read by reportedExit." },
];

interface CompiledShellPattern {
	id: string;
	kind: ShellPatternKind;
	re: RegExp;
	role?: string;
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
		if (p.kind === "command-role" && !(COMMAND_ROLES as readonly string[]).includes(String(p.role))) {
			throw new Error(`shell pattern ${p.id}: command-role needs a role of ${COMMAND_ROLES.join(", ")}`);
		}
		return { id: p.id, kind: p.kind as ShellPatternKind, pattern: p.pattern, reason: p.reason, ...(p.kind === "command-role" ? { role: String(p.role) } : {}) };
	});
}

let active: CompiledShellPattern[] = compileShellPatterns(BUILTIN_SHELL_PATTERNS);

function compileShellPatterns(list: readonly ShellPattern[]): CompiledShellPattern[] {
	return list.map((p) => ({ id: p.id, kind: p.kind, re: new RegExp(p.pattern), ...(p.role ? { role: p.role } : {}) }));
}

/** Command-role patterns for the Unix commands whose capability is read, search or echo, generated from the capability table. */
function unixRolePatterns(): ShellPattern[] {
	const byRole = new Map<string, string[]>();
	for (const cmd of UNIX_COMMANDS) {
		const role = cmd.capability === "read" ? "read" : cmd.capability === "search" ? "search" : cmd.capability === "none" ? "echo" : undefined;
		if (!role || (role === "echo" && cmd.name !== "echo" && cmd.name !== "printf")) continue;
		byRole.set(role, [...(byRole.get(role) ?? []), cmd.name]);
	}
	return [...byRole].map(([role, names]) => ({ id: `unix.${role}`, kind: "command-role", pattern: `^(${names.join("|")})$`, role }) as ShellPattern);
}

/**
 * Installs the shell patterns a run uses: the rule set's table, or the built-in table when the set
 * carries none (undefined). Called once per run at assembly, before any tool call.
 */
export function configureShellPatterns(list?: readonly ShellPattern[]): void {
	const chosen = list ?? BUILTIN_SHELL_PATTERNS;
	// A rule set published before the command-role library has no role entries: keep the built-in ones, so
	// runs don't lose what a segment is for until the set is republished with its own.
	const roles = chosen.some((p) => p.kind === "command-role") ? [] : BUILTIN_SHELL_PATTERNS.filter((p) => p.kind === "command-role");
	// Unix read/search/echo roles come from the capability table (CAPABILITY_TABLE via UNIX_COMMANDS), not the
	// rule set, so a set published without them still classifies `cat`, `grep` and `echo` correctly.
	active = compileShellPatterns([...chosen, ...roles, ...unixRolePatterns()]);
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
	/** True when a construct the reader does not model (command substitution) was seen. */
	unmodelled: boolean;
	/** One role per non-empty segment, in order. */
	roles: SegmentRoleInfo[];
}

/** Splits a command at unquoted operators. Quotes, escapes and $(…)/backtick substitutions are kept whole. */
export function splitShell(command: string): ShellSegment[] {
	const segments: ShellSegment[] = [];
	let current = "";
	let quote: "'" | '"' | undefined;
	let depth = 0;
	let backtick = false;
	// Here-doc tags opened on the current line; their bodies are read whole at the newline.
	const heredocs: string[] = [];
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
		if (c === "<" && next === "<" && command[i + 2] !== "<") {
			const m = /^<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(command.slice(i));
			if (m) {
				heredocs.push(m[2]!);
				current += m[0];
				i += m[0].length - 1;
				continue;
			}
		}
		if (c === "\n" && heredocs.length > 0) {
			// The body and its terminator belong to this segment: read them whole, without splitting on their newlines.
			current += "\n";
			let j = i + 1;
			for (const tag of heredocs.splice(0)) {
				while (j <= command.length) {
					const eol = command.indexOf("\n", j);
					const line = command.slice(j, eol === -1 ? command.length : eol);
					current += line + (eol === -1 ? "" : "\n");
					j = eol === -1 ? command.length + 1 : eol + 1;
					if (line.trim() === tag) break;
				}
			}
			i = j - 2;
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

/**
 * What a segment is for. `verify` is a check the verification ledger recognises (and that does not write its
 * build output outside the workspace). `write` changes a workspace file. `scratch` writes only outside the
 * workspace (a probe program, a log in /tmp): it can't change the workspace and is not a check. `run`,
 * `read`, `search` and `echo` come from the command-role library. `other` is anything the library doesn't know.
 */
export type SegmentRole = "verify" | "write" | "scratch" | "run" | "read" | "search" | "echo" | "other";

export interface SegmentRoleInfo {
	text: string;
	role: SegmentRole;
	/** Workspace files this segment writes (redirects, tee, compiler output). */
	writes: string[];
	/** Paths outside the workspace this segment writes. */
	scratch: string[];
}

/** Writes a segment makes, from its header (the part before any heredoc body). */
/**
 * Scripted and file-operator writes: python open(PATH,'w'|'a'|…), perl -i, sed -i, cp/mv/install
 * destinations. Redirects and tee are covered by redirectsIn. The python form is matched over the
 * whole segment because the script often sits in a heredoc body, not on the header line.
 */
function scriptedWriteTargets(text: string, header: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(/\bopen\(\s*['"]([^'"\s]+)['"]\s*,\s*['"](?:w|a|x|w\+|a\+|r\+)b?['"]/g)) out.push(m[1]!);
	// Redirect tokens are not operands: strip them before reading positionals.
	const tokens = words(header.replace(/>>?\s*[^\s;&|]+/g, " "));
	const head = tokens[0] ?? "";
	const positional = tokens.slice(1).filter((t) => !t.startsWith("-"));
	if (head === "perl" && tokens.some((t) => /^-[A-Za-z]*i/.test(t))) {
		const operands = positional.filter((t) => !/^s[\/|#]/.test(t));
		if (operands.length) out.push(operands.at(-1)!);
	}
	if (head === "sed" && tokens.some((t) => t === "-i" || t === "--in-place" || /^-i/.test(t)) && positional.length >= 2) {
		out.push(positional.at(-1)!); // sed -i SCRIPT FILE: the file is the last operand.
	}
	if ((head === "cp" || head === "mv" || head === "install") && positional.length >= 2) {
		const dst = positional.at(-1)!;
		if (!dst.endsWith("/")) out.push(dst);
	}
	return out;
}

function writeTargetsOf(text: string): { paths: string[]; compilerOutput?: string } {
	const header = (text.split("\n")[0] ?? "").trim();
	const tokens = words(header);
	const paths = [...redirectsIn(header).map((r) => r.path), ...scriptedWriteTargets(text, header)];
	const compile = tokens[0] === "javac" ? tokens.indexOf("-d") : -1;
	if (compile >= 0 && tokens[compile + 1] !== undefined) return { paths, compilerOutput: tokens[compile + 1] };
	return { paths };
}

/**
 * Every path the command may write, before any workspace or verification judgment. This is the
 * single write detector: canonical's shellWriteTargets filters these paths, and classifySegment
 * reads the same paths per segment.
 */
export function shellWritePaths(command: string): string[] {
	const out = new Set<string>();
	for (const s of splitShell(command)) for (const p of writeTargetsOf(s.text).paths) out.add(p);
	return [...out];
}

/** Without a known workspace root nothing can be called outside it: every path counts as inside. */
const insideRoot = (p: string, root: string | undefined): boolean => {
	if (root === undefined || !nodePath.isAbsolute(p)) return true;
	return root !== undefined && (p === root || p.startsWith(root.endsWith("/") ? root : `${root}/`));
};

export function classifySegment(text: string, root?: string, isVerification: (segment: string) => boolean = isVerificationCommand): SegmentRoleInfo {
	const header = (text.split("\n")[0] ?? "").trim();
	const { paths, compilerOutput } = writeTargetsOf(text);
	const writes = paths.filter((p) => insideRoot(p, root));
	const scratch = [...paths.filter((p) => !insideRoot(p, root)), ...(compilerOutput && !insideRoot(compilerOutput, root) ? [compilerOutput] : [])];
	const compilesOutside = compilerOutput !== undefined && !insideRoot(compilerOutput, root);
	// A check stays a check when its log goes to /tmp: only compiler output outside the workspace makes it a probe.
	if (isVerification(header) && !compilesOutside) return { text, role: "verify", writes, scratch };
	if (writes.length > 0) return { text, role: "write", writes, scratch };
	if (scratch.length > 0 || compilesOutside) return { text, role: "scratch", writes, scratch };
	const first = words(header)[0] ?? "";
	// git's read subcommands (status, log, diff…) are reads: the capability table says so, and the read-only
	// classifier decides which subcommands those are. Without this, `git status` fell to `other` (a drift the
	// post-run check reported on solar adv-v12).
	if (first === "git" && isReadOnlyGit(header)) return { text, role: "read", writes, scratch };
	for (const p of active) {
		if (p.kind === "command-role" && p.re.test(first)) return { text, role: (p.role ?? "other") as SegmentRole, writes, scratch };
	}
	return { text, role: "other", writes, scratch };
}

/** True when the command has a verify segment: the one question the check rules ask of a shell call. */
export function isCheckCommand(command: string, root?: string): boolean {
	return analyzeShell(command, root).roles.some((r) => r.role === "verify");
}

export function analyzeShell(command: string, root?: string): ShellPlan {
	const segments = splitShell(command);
	const redirects: RedirectTarget[] = [];
	const exitReports: ExitReport[] = [];
	const roles: SegmentRoleInfo[] = [];
	let previous: string | undefined;
	for (const s of segments) {
		const header = (s.text.split("\n")[0] ?? "").trim();
		redirects.push(...redirectsIn(header));
		const report = exitReportIn(header);
		if (report) exitReports.push({ ...report, ...(previous !== undefined ? { follows: previous } : {}) });
		if (s.text) roles.push(classifySegment(s.text, root));
		previous = s.text;
	}
	const unmodelled = /\$\(|`/.test(command);
	return { segments, redirects, exitReports, unmodelled, roles };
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
