/**
 * Step-signal inference (vscode-free). A step whose text names a backticked
 * command ("Run `mvn clean compile`") gets a run_command signal; a step naming
 * a source file ("Create `Config.java`") gets a write_file/edit_file signal —
 * data literals (xlsx/csv/…) are never edit targets. The signal flows
 * model→harness: work the model does advances the board without manual
 * bookkeeping. Steps naming neither stay manual.
 */

const COMMAND = /^(npm|pnpm|yarn|npx|bun|deno|pytest|python\s+-m|cargo|go test|go build|make|vitest|jest|tsc|dotnet|mvn|gradle|composer|bundle|rake)\b/;
const MAX_COMMAND_CHARS = 200;

/** Extensions whose files are edit targets (not data/resource literals). */
const SOURCE_EXT = /\.(java|ts|tsx|js|jsx|py|go|rs|c|cc|cpp|h|hpp|cs|rb|php|kt|swift|xml|json|ya?ml|toml|md)$/i;

export function inferStepSignal(text: string): { tool: string; path?: string } | undefined {
	for (const span of text.matchAll(/`([^`\n]+)`/g)) {
		const cmd = span[1]!.trim();
		if (COMMAND.test(cmd) && cmd.length <= MAX_COMMAND_CHARS && !/[|&;<>]/.test(cmd)) {
			return { tool: "run_command", path: cmd };
		}
	}
	// File inference: collect file-looking mentions (backticked or bare), prefer
	// source files over data/resource literals — in "replace the literal X in
	// Foo.java" the xlsx is data but the .java is the edit target.
	const mentions: string[] = [];
	for (const span of text.matchAll(/`([^`\n]+)`/g)) {
		const tok = span[1]!.trim();
		if (/^[\w./-]+\.[A-Za-z0-9]+$/.test(tok) && !/\s/.test(tok)) mentions.push(tok);
	}
	if (!mentions.length) {
		for (const span of text.matchAll(/(?<![\w/.-])([\w-]+\.(?:java|ts|tsx|js|jsx|py|go|rs|xml|json|ya?ml|toml))(?![\w-])/g)) {
			mentions.push(span[1]!);
		}
	}
	if (!mentions.length) return undefined;
	const pick = mentions.find((m) => SOURCE_EXT.test(m) && !/\.(xlsx?|csv|pdf|png|jpe?g|gif|zip|jar)$/i.test(m)) ?? undefined;
	if (!pick) return undefined;
	// The path as written (basename is fine — ownsMatch handles loose matching).
	const path = pick.replace(/^\.`?/, "").replace(/[.,;:)`'"]+$/, "");
	// Create-ish verbs mean the file doesn't exist yet (write_file); everything
	// else is a modification. Matching is lenient across write-ish tools, so the
	// distinction barely matters — both are the same evidence.
	const createish = /\b(create|add|write|generate|scaffold|introduce)\b/i.test(text);
	return { tool: createish ? "write_file" : "edit_file", path };
}
