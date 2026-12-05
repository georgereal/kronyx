/**
 * Step-signal inference (vscode-free). A step whose text names a command
 * ("Run `mvn clean compile`" or "mvn test passes") gets a run_command signal;
 * a step naming a source file gets the read or write signal its verb implies —
 * data literals (xlsx/csv/…) are never edit targets. Class-style references
 * (ExcelReader or ExcelReader.read()) resolve only when sibling plan text names
 * the matching source file; library class names must never become invented
 * workspace paths. The signal flows model→harness: work the model does advances
 * the board without manual bookkeeping. Steps with no concrete target stay manual.
 */

const COMMAND_BIN = "(?:npm|pnpm|yarn|npx|bun|deno|pytest|python\\s+-m|cargo|go\\s+test|go\\s+build|make|vitest|jest|tsc|dotnet|mvn|gradle|composer|bundle|rake)";
const COMMAND = new RegExp(`^${COMMAND_BIN}\\b`);
const COMMAND_IN_TEXT = new RegExp(`(?:^|\\b(?:run|execute|verify(?:\\s+with)?|use|then\\s+run|and\\s+run)\\s+)(${COMMAND_BIN}\\b[^\\n;.]{0,200})`, "i");
const MAX_COMMAND_CHARS = 200;

/** Extensions whose files are edit targets (not data/resource literals). */
const SOURCE_EXT = /\.(java|ts|tsx|js|jsx|py|go|rs|c|cc|cpp|h|hpp|cs|rb|php|kt|swift|xml|json|ya?ml|toml|md)$/i;
const SOURCE_EXT_PATTERN = "java|ts|tsx|js|jsx|py|go|rs|c|cc|cpp|h|hpp|cs|rb|php|kt|swift|xml|json|ya?ml|toml|md";

const COMMAND_TRAILING_PROSE = /^(?:and|then|with|without|succeeds?|passes?|fails?|exits?|confirm(?:ing)?|report(?:ing)?|ensure|ensuring|verify|verification|before|after|while|should|must|so|that|to|in|for|full)$/i;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** English plan prose often embeds the command without backticks: "mvn -q test
 *  passes" or "verify with npm run build". Keep command/control operators out —
 *  a compound shell invocation is not a clean one-action signal. */
function cleanCommand(raw: string): string | undefined {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	const out: string[] = [];
	for (const token of tokens) {
		if (/[|&;<>]/.test(token)) return undefined;
		const prose = token.replace(/[.,;:)"']+$/, "");
		if (out.length > 1 && COMMAND_TRAILING_PROSE.test(prose)) break;
		out.push(token);
	}
	const command = out.join(" ").trim().replace(/[.,;:)"']+$/, "");
	return COMMAND.test(command) && command.length <= MAX_COMMAND_CHARS ? command : undefined;
}

function inferCommandSignal(text: string): { tool: string; path: string } | undefined {
	for (const span of text.matchAll(/`([^`\n]+)`/g)) {
		const cmd = cleanCommand(span[1]!);
		if (cmd) return { tool: "run_command", path: cmd };
	}
	const bare = COMMAND_IN_TEXT.exec(text)?.[1];
	const cmd = bare ? cleanCommand(bare) : undefined;
	return cmd ? { tool: "run_command", path: cmd } : undefined;
}

function fileMentions(text: string): string[] {
	const mentions: string[] = [];
	for (const span of text.matchAll(/`([^`\n]+)`/g)) {
		const tok = span[1]!.trim();
		if (/^[\w./-]+\.[A-Za-z0-9]+$/.test(tok) && !/\s/.test(tok)) mentions.push(tok);
	}
	if (!mentions.length) {
		for (const span of text.matchAll(/(?<![\w/.-])([\w./-]+\.(?:java|ts|tsx|js|jsx|py|go|rs|xml|json|ya?ml|toml))(?![\w-])/g)) {
			mentions.push(span[1]!);
		}
	}
	return mentions;
}

/** Resolve a class-style target only through a file explicitly named elsewhere
 *  in the same proposed plan. This is what makes "in ExcelReader.read()" useful
 *  without turning library types such as XSSFWorkbook into invented repo files. */
function classTargetFile(text: string, planContext: string): string | undefined {
	for (const candidate of text.matchAll(/\b([A-Z][A-Za-z0-9_]{2,})(?:\.[A-Za-z_$][\w$]*\s*\(|\b)/g)) {
		const name = candidate[1]!;
		const file = new RegExp(`(?<![\\w./-])([\\w./-]*${escapeRegExp(name)}\\.(?:${SOURCE_EXT_PATTERN}))(?![\\w-])`, "i").exec(planContext)?.[1];
		if (file) return file;
	}
	return undefined;
}

/** A step saying only "add/update tests" can still resolve when the evidence
 *  context contains exactly one plausible test file. Multiple candidates mean
 *  the target is genuinely ambiguous and must stay manual rather than guess. */
function testTargetFile(text: string, planContext: string): string | undefined {
	if (!/\btests?\b/i.test(text)) return undefined;
	const files = new Set<string>();
	for (const match of planContext.matchAll(/(?<![\w./-])([\w./-]*(?:Test|Tests|test|spec)\.(?:java|ts|tsx|js|jsx|py|go|rs|kt|cs|rb|php))(?![\w-])/g)) {
		files.add(match[1]!);
	}
	return files.size === 1 ? [...files][0] : undefined;
}

export function inferStepSignal(text: string, planContext = text): { tool: string; path?: string } | undefined {
	const command = inferCommandSignal(text);
	if (command) return command;
	// File inference: collect file-looking mentions (backticked or bare), prefer
	// source files over data/resource literals — in "replace the literal X in
	// Foo.java" the xlsx is data but Foo.java is the edit target.
	const mentions = fileMentions(text);
	const readish = /\b(inspect|examine|review|trace|open|pin|study|understand|map|check)\b/i.test(text) || /(?<![\w.])read\b(?!\s*\()/i.test(text);
	const writeish = /\b(implement|replace|edit|modify|update|change|rewrite|fix|create|add|write|generate|scaffold|introduce|extend|refactor|route|wire)\b/i.test(text);
	const pick = mentions.find((m) => SOURCE_EXT.test(m) && !/\.(xlsx?|csv|pdf|png|jpe?g|gif|zip|jar)$/i.test(m)) ?? classTargetFile(text, planContext) ?? (writeish ? testTargetFile(text, planContext) : undefined);
	if (!pick) return undefined;
	// The path as written (basename is fine — ownsMatch handles loose matching).
	const path = pick.replace(/^\.`?/, "").replace(/[.,;:)`'"]+$/, "");
	if (readish && !writeish) return { tool: "read_file", path };
	if (!writeish) return undefined;
	// Create-ish verbs mean the file doesn't exist yet (write_file); everything
	// else is a modification. Matching is lenient across write-ish tools, so the
	// distinction barely matters — both are the same evidence.
	const createish = /\b(create|add|write|generate|scaffold|introduce)\b/i.test(text);
	return { tool: createish ? "write_file" : "edit_file", path };
}
