/**
 * Conservative read-only shell classifier (vscode-free). A command counts as
 * read-only only when every pipeline segment runs a known read-only binary
 * with no writes possible: no redirects, no command substitution, no mutating
 * flags. False negatives just keep today's behavior (treated as a write);
 * false positives would let a write count as exploration, so the allowlist
 * stays tight.
 */

/** Binaries that never modify the filesystem or environment given plain args. */
const READ_BINARIES = new Set([
	"ls",
	"cat",
	"head",
	"tail",
	"grep",
	"egrep",
	"fgrep",
	"rg",
	"wc",
	"pwd",
	"stat",
	"file",
	"du",
	"df",
	"sort",
	"uniq",
	"tr",
	"cut",
	"nl",
	"basename",
	"dirname",
	"realpath",
	"readlink",
	"which",
	"type",
	"test",
	"[",
	"comm",
	"diff",
	"md5",
	"shasum",
	"column",
	"tac",
	"rev",
	"paste",
	"fold",
	"expand",
	"unexpand",
	"od",
	"xxd",
	"hexdump",
	"strings",
	"cd",
	"echo",
	"printf",
	"true",
	"jq",
	"yq",
	"tree",
	"javap",
]);

/** git subcommands that only read. Everything else (config writes, stash, checkout...) is out. */
const GIT_READ = new Set(["status", "log", "diff", "show", "branch", "remote", "tag", "ls-files", "ls-tree", "blame", "describe", "rev-parse", "rev-list", "grep", "shortlog", "reflog", "count-objects"]);

const tokenize = (s: string): string[] => s.trim().split(/\s+/).filter(Boolean);

const segmentReadOnly = (segment: string): boolean => {
	const tokens = tokenize(segment);
	while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!)) tokens.shift();
	const [bin, ...args] = tokens;
	if (!bin) return false;
	if (bin === "git") {
		if (args[0] === "config") return args[1] === "--get" || args[1] === "--list" || args[1] === "-l" || args[1] === "--get-regexp";
		// `git branch foo` / `git remote add` / `git tag -d` write — bare or list flags only.
		if (args[0] === "branch" || args[0] === "remote" || args[0] === "tag") return args[1] === undefined || /^-[lvra]*$|--list/.test(args[1]);
		return args[0] !== undefined && GIT_READ.has(args[0]);
	}
	if (bin === "find") return !args.some((a) => a === "-delete" || a === "-exec" || a === "-execdir" || a === "-ok" || a === "-fls" || a === "-fprint");
	if (bin === "sed") return !args.some((a) => a === "-i" || a === "--in-place" || /^-[^-\s]*i/.test(a));
	if (bin === "jq" || bin === "yq") return !args.some((a) => a === "-i" || a === "--in-place");
	// awk reads by default; its program can write (print > file), pipe to a command, or run one.
	// Double-quoted strings in the program are text, so a "|" inside a printf format is not a pipe.
	if (bin === "awk" || bin === "gawk" || bin === "mawk") {
		const program = segment.replace(/"(?:\\.|[^"\\])*"/g, '""');
		return !/\bprint(f)?\b[^;}]*[|>]/.test(program) && !/system\s*\(|getline|close\s*\(|fflush/.test(program);
	}
	return READ_BINARIES.has(bin);
};

/** The command with quoted spans blanked: separators and redirects inside quotes are text, not syntax. */
const unquoted = (command: string): string => command.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""');

/** Heuristic reconnaissance detector for steering gates. Unlike
 * `isReadOnlyCommand`, this is not a safety classification: it only recognizes
 * commands dominated by obvious search/read utilities when shell control flow or
 * variable expansion defeats the strict parser. Build/test/runtime commands and
 * obvious mutators stay false. False negatives are acceptable; verification must
 * never be mistaken for reconnaissance after the harness demands a decision. */
export function isLikelyReconnaissanceCommand(command: string): boolean {
	if (isReadOnlyCommand(command)) return true;
	if (!command.trim()) return false;
	// Builds, tests, package managers and language runtimes are progress or
	// verification even when their output is later inspected with tail/grep.
	if (/(?<!\.)\b(mvn|gradle|npm|pnpm|yarn|bun|node|deno|python(?:\d+(?:\.\d+)?)?|pytest|go|cargo|make|cmake|ninja|javac|java|tsc|eslint|vitest|vite|ctest)\b/.test(command)) return false;
	// Redirection and obvious mutators mean the command is not mere reconnaissance.
	if (/(^|[^&|])>/.test(command) || /\b(rm|mv|mkdir|rmdir|touch|tee|dd|chmod|chown|ln|unzip|curl|wget)\b|(?<!-)\bcp\b/.test(command)) return false;
	if (/\bgit\s+(checkout|restore|reset|clean|apply|commit|config|stash|pull|clone|add|rm|mv)\b/.test(command)) return false;
	if (/\bfind\b[^;&|]*\s-(delete|exec|execdir|ok)\b/.test(command)) return false;
	if (/\bsed\b[^;&|]*\s(?:-i|--in-place)\b/.test(command)) return false;
	return /\b(cat|grep|egrep|fgrep|rg|find|ls|head|tail|sed|awk|wc|pwd|stat|file|md5sum|shasum|javap)\b/.test(command) ||
		/\bgit\s+(status|log|diff|show|branch|ls-files|ls-tree|grep|reflog|rev-parse)\b/.test(command);
}

/** True only when every segment of the command is provably read-only. */
/** Whether one git invocation only reads: its subcommand is on the read list (see GIT_READ). */
export function isReadOnlyGit(command: string): boolean {
	return segmentReadOnly(command.trim());
}

export function isReadOnlyCommand(command: string): boolean {
	if (!command.trim()) return false;
	// Command substitution or heredocs can execute arbitrary code.
	// Single-quoted text is literal, so a "<" in an awk comparison is not a redirect; double-quoted text still executes.
	if (/[`<]|\$\(/.test(command.replace(/'[^']*'/g, "''"))) return false;
	// Redirects write — except stderr dupes to /dev/null or onto stdout. A quoted ">" is text, not a redirect.
	const scrubbed = unquoted(command).replace(/2>\/dev\/null/g, "").replace(/2>&1/g, "").replace(/1>&2/g, "").replace(/>&2/g, "");
	if (/>/.test(scrubbed)) return false;
	const segments = splitOutsideQuotes(command).map((s) => s.trim()).filter(Boolean);
	return segments.length > 0 && segments.every(segmentReadOnly);
}

/**
 * Splits on command separators (&&, ||, ;, |, newline) only where they are not inside a
 * quoted string. A grep alternation like "a\|b" is one pattern, not a pipe, so the
 * classifier must not see its parts as commands.
 */
function splitOutsideQuotes(command: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quote: '"' | "'" | undefined;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (quote) {
			cur += ch;
			if (ch === "\\" && quote === '"' && i + 1 < command.length) cur += command[++i]!;
			else if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
		if (ch === "\\" && i + 1 < command.length) { cur += ch + command[++i]!; continue; }
		if (ch === "&" && command[i + 1] === "&") { out.push(cur); cur = ""; i++; continue; }
		if (ch === "|" && command[i + 1] === "|") { out.push(cur); cur = ""; i++; continue; }
		if (ch === ";" || ch === "|" || ch === "\n") { out.push(cur); cur = ""; continue; }
		cur += ch;
	}
	out.push(cur);
	return out;
}
