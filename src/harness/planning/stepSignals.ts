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
import { LANGUAGE_INTEL_TOOLS, READ_ONLY_TOOL_NAMES } from "../tools/readOnly";
import { isSpecTestPath } from "../tools/specFiles";

const LOOKS_LIKE_COMMAND = /^\s*(?:cd\s+\S+\s*&&\s*)?(?:\.\/)?(?:mvn|mvnw|gradle|gradlew|npm|npx|yarn|pnpm|pytest|python3?|go|cargo|make|java|javac|node|dotnet|bash|sh|tsc|jest|vitest|rspec|bundle|ruby|php|composer|swift|xcodebuild)\b|&&/;
/** English words that never appear in a shell command: a path holding them is the step's prose. */
const PROSE_IN_COMMAND = /\s\+\s|\b(?:on|the|prints?|expected|rows?|with|that|to|is|should|must|and)\b(?![=-])/i;
/** Unknown tool names a planner writes for an edit: create_file, str_replace, replace_in_file, write_text… */
const WRITE_LIKE_NAME = /^(?:create|write|edit|str_replace|replace|update|append|insert|patch|modify|overwrite|save)(?:_?(?:file|files|text|in_file|content|lines))?$/i;
const WRITE_TOOLS_NO_PATH = new Set(["write_file", "edit_file", "file_editor", "append_file", "insert_lines", "replace_lines", "apply_patch"]);

/** Step-text verb shapes — shared by board partitioning (loop.ts) and signal
 *  normalization below so they can never disagree about what "work" means. */
export const IMPLEMENTATION_ACTION = /\b(implement|write|edit|modify|replace|rewrite|fix|create|add|update|change|refactor|wire|scaffold|introduce|extend|rework|port|migrate)\b(?!\s+(?:must|should|shall|is|are|was|were|be|been|being|remains?|stays?|needed|required))/i;
export const OPERATION_ACTION = /\b(run|execute|test|compile|build|verify|benchmark|reproduce|start|launch|deploy)\b/i;

const COMMAND_BIN = "(?:npm|pnpm|yarn|npx|bun|deno|pytest|python\\s+-m|cargo|go\\s+test|go\\s+build|make|vitest|jest|tsc|dotnet|mvn|gradle|composer|bundle|rake)";
const COMMAND = new RegExp(`^${COMMAND_BIN}\\b`);
const COMMAND_IN_TEXT = new RegExp(`(?:^|\\b(?:run|execute|verify(?:\\s+with)?|use|then\\s+run|and\\s+run)\\s+)(${COMMAND_BIN}\\b[^\\n;.]{0,200})`, "i");
const MAX_COMMAND_CHARS = 200;

/** Extensions whose files are edit targets (not data/resource literals). */
const SOURCE_EXT = /\.(java|ts|tsx|js|jsx|py|go|rs|c|cc|cpp|h|hpp|cs|rb|php|kt|swift|xml|json|ya?ml|toml|md)$/i;
const SOURCE_EXT_PATTERN = "java|ts|tsx|js|jsx|py|go|rs|c|cc|cpp|h|hpp|cs|rb|php|kt|swift|xml|json|ya?ml|toml|md";

// Prose verbs and fillers that follow a command mention ("how `mvn test` is run", "`mvn test` passes"): the command ends there.
const COMMAND_TRAILING_PROSE = /^(?:and|then|with|without|succeeds?|passes?|fails?|exits?|is|are|was|were|be|been|run|runs|gets?|works?|confirm(?:ing)?|report(?:ing)?|ensure|ensuring|verify|verification|before|after|while|should|must|so|until|both|all|once|that|to|in|for|full)$/i;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** English plan prose often embeds the command without backticks: "mvn -q test
 *  passes" or "verify with npm run build". Keep command/control operators out —
 *  a compound shell invocation is not a clean one-action signal. */
function cleanCommand(raw: string): string | undefined {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	const out: string[] = [];
	for (const token of tokens) {
		if (/[|&<>]/.test(token)) return undefined;
		// Punctuation and prose connectors terminate the command — "mvn test
		// until both pass" is `mvn test`, never the trailing goal clause.
		if (/[;(),]/.test(token)) break;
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
	const found: Array<{ file: string; changed: boolean; onlyNamed: boolean }> = [];
	for (const candidate of text.matchAll(/\b([A-Z][A-Za-z0-9_]{2,})(?:\.[A-Za-z_$][\w$]*\s*\(|\b)/g)) {
		const name = candidate[1]!;
		const lead = text.slice(0, candidate.index);
		const file = new RegExp(`(?<![\\w./-])([\\w./-]*${escapeRegExp(name)}\\.(?:${SOURCE_EXT_PATTERN}))(?![\\w-])`, "i").exec(planContext)?.[1];
		if (file) found.push({ file, changed: CHANGES_IT.test(lead), onlyNamed: ONLY_NAMED.test(lead) });
	}
	// The file the step changes, before one it only mentions: "`COL` already exists in Config … Modify Report.main" is about
	// Report (nemotron adv-focus-r44 T3: Next asked for Config, whole).
	const named = found.filter((f) => !f.onlyNamed);
	return (named.find((f) => f.changed) ?? named[0])?.file;
}

const CHANGES_IT = /\b(?:implement|edit|modify|update|change|rewrite|fix|extend|refactor)\s+(?:the\s+)?(?:class\s+|method\s+)?[`"']?$/i;
const ONLY_NAMED = /\b(?:(?:exists?|existing|already|defined|declared|found|as)\s+(?:in|on|by)|use|uses|using|reuse|reuses|reusing|calls?|calling|from|via|with|like|see|new|existing)\s+(?:the\s+)?(?:existing\s+)?(?:class\s+)?[`"']?$/i;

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

const READ_LEAD_VERBS = new Set(["read", "inspect", "examine", "review", "trace", "open", "study", "understand", "map", "check", "survey", "investigate", "audit", "explore", "locate", "find", "identify", "pin"]);
const WRITE_LEAD_VERBS = new Set(["implement", "replace", "edit", "modify", "update", "change", "rewrite", "fix", "create", "add", "write", "generate", "scaffold", "introduce", "extend", "refactor", "route", "wire"]);

export function inferStepSignal(text: string, planContext = text): { tool: string; path?: string } | undefined {
	const command = inferCommandSignal(text);
	if (command) return command;
	// File inference: collect file-looking mentions (backticked or bare), prefer
	// source files over data/resource literals — in "replace the literal X in
	// Foo.java" the xlsx is data but Foo.java is the edit target.
	const mentions = fileMentions(text);
	// The step's own verb decides what it is: a step that starts "Run the CLI…" is an execution, not a read, even
	// when its text mentions a file or a word like "check". Only a leading verb makes a file signal; anything else
	// is signal-free and is settled by the model's own answer, not by an unrelated read of the file it names.
	const lead = (text.trim().match(/^[`*_"'(\s]*([A-Za-z]+)/)?.[1] ?? "").toLowerCase();
	const readish = READ_LEAD_VERBS.has(lead);
	const writeish = WRITE_LEAD_VERBS.has(lead);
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

/** Signals that predict gathering, not change — a read-shaped signal on an
 *  implementation step lets reads auto-close work that never produced a write
 *  (the "rework xlsx streaming" planner failure: s1–s3 auto-closed at zero
 *  writes). Covers READ_ONLY plus aliases some planners emit anyway. */
// Language-server and research lookups are investigation too: a planner (or model) that signals
// an implementation step with one ("Rework ExcelReader" → get_completions, measured qwen 2m-r3)
// leaves a step no write can ever close — the task could never complete though its acceptance passed.
const READ_SHAPED_SIGNALS: ReadonlySet<string> = new Set([...READ_ONLY_TOOL_NAMES, ...LANGUAGE_INTEL_TOOLS, "open_file", "glob", "find_files", "web_search", "fetch_url"]);

/** Constraint steps ("Preserve the public read API") are implementation work
 *  too — a read can't prove them. IMPLEMENTATION_ACTION stays strict for board
 *  partitioning, so the extra verbs live only here — and only as the step's
 *  own imperative. A constraint mentioned in a subordinate clause ("read the
 *  tests to capture contracts that must be preserved") is investigation: the
 *  passive/deontic use sits at the clause end, so only a verb opening the step
 *  (optionally behind a connective) classifies as constraint work. Run
 *  b19dce9a deadlocked on exactly this inversion — a read-only investigation
 *  step rewritten to write_file could never close on the reads that were its
 *  honest evidence. */
const CONSTRAINT_IMPERATIVE = /^\s*(?:then\s+|and\s+|also\s+)?(?:preserve|preserves|preserving|maintain|maintains|maintaining|keep|keeps|keeping)\b/i;
/** Active participial use anywhere in the step ("read cached formula results
 *  preserving numeric behavior") is constraint-as-work too — the gerund cannot
 *  be passive, so it always names behavior the implementation itself must
 *  exhibit. Past participles (preserved/maintained/kept) are excluded entirely:
 *  they only appear in passive/perfect constructions, never as the step's own
 *  imperative. */
const CONSTRAINT_GERUND = /\b(?:preserving|maintaining|keeping)\b/i;
/** A step that opens with a verb naming program behavior is code to write, even without "implement": "Parse CLI
 *  args: …", "Handle --top=N", "Skip malformed rows". Only at the start of the step, where it is the instruction —
 *  "read X to see how args are parsed" stays a read. Measured nemotron adv-v10-plan-r4: "Parse CLI args" carried a
 *  read_file signal on ThreadEstimator.java and closed on the turn-1 read, before a line of code was written. */
const BEHAVIOR_IMPERATIVE = /^\s*(?:\d+[.)]\s*)?(?:parse|handle|support|skip|sort|dedupe|deduplicate|filter|format|print|output|emit|compute|calculate|convert|reject|return|throw|enforce)\b/i;
const normalizeImplementationStep = (text: string): boolean => IMPLEMENTATION_ACTION.test(text) || BEHAVIOR_IMPERATIVE.test(text) || CONSTRAINT_IMPERATIVE.test(text) || CONSTRAINT_GERUND.test(text);

/** signal.path survives only when it names an actual file (an extension), not
 *  a glob, a class name, or a directory the model invented. */
const FILE_PATH_LIKE = /\.[A-Za-z0-9]{1,6}$/;

/** The last command-looking token run in the text — in "Run mvn compile and
 *  mvn test" the trailing `mvn test` is the stronger check, so it wins. */
function lastCommandInText(text: string): string | undefined {
	const bare = text.replace(/`/g, "");
	const bin = new RegExp(`\\b${COMMAND_BIN}\\b`, "gi");
	let lastIndex = -1;
	for (let m = bin.exec(bare); m; m = bin.exec(bare)) lastIndex = m.index;
	if (lastIndex < 0) return undefined;
	return cleanCommand(bare.slice(lastIndex));
}

/**
 * Deterministic step-signal normalization, applied wherever a board is built
 * (planner output, task_replace): reads must never close implementation, so a
 * read/search-shaped signal on an implementation step becomes a write signal,
 * and a verification step with no usable signal gets its command back. Steps
 * keep their own shape otherwise — investigation keeps reads, signal-free
 * implementation stays manual. Returns the normalized steps + a count.
 * Read-only runs are skipped: a write signal there could never be satisfied.
 */
export function normalizeStepSignals<S extends { text: string; signal?: { tool: string; path?: string } }>(
	steps: readonly S[],
	opts: { writable?: boolean } = {},
): { steps: S[]; normalized: number } {
	if (opts.writable === false) return { steps: [...steps], normalized: 0 };
	let normalized = 0;
	const out = steps.map((step) => {
		const sig = step.signal;
		// A test-writing step does not name a file: the model picks where the tests go. A path the
		// planner guessed (often the source file under test) would misdirect the step, so drop it.
		// Planners and models invent write-tool names this harness does not have (create_file, str_replace).
		// A write-shaped name is the same write: map it to write_file, keep the path. Bookkeeping only.
		if (sig && !WRITE_TOOLS_NO_PATH.has(sig.tool) && WRITE_LIKE_NAME.test(sig.tool)) {
			normalized++;
			return { ...step, signal: { tool: "write_file", ...(sig.path ? { path: sig.path } : {}) } };
		}
		// A run_command signal names the command that proves the step. A sentence in that slot (the
		// step's own prose) can never match any command, so the signal becomes "any run_command".
		if (sig?.tool === "run_command" && sig.path && (!LOOKS_LIKE_COMMAND.test(sig.path) || PROSE_IN_COMMAND.test(sig.path))) {
			normalized++;
			return { ...step, signal: { tool: "run_command" } };
		}
		if (sig && WRITE_TOOLS_NO_PATH.has(sig.tool) && sig.path && !isSpecTestPath(sig.path) && /\b(?:add|update|write|create|extend)(?:\/update)?\s+(?:\w+\s+){0,2}tests?\b/i.test(step.text)) {
			normalized++;
			return { ...step, signal: { tool: sig.tool } };
		}
		const readShaped = !!sig && READ_SHAPED_SIGNALS.has(sig.tool);
		if (readShaped && normalizeImplementationStep(step.text)) {
			// Write signals are interchangeable across write tools — write_file
			// satisfies an edit the step will actually need.
			normalized++;
			const keep = sig!.path && FILE_PATH_LIKE.test(sig!.path) ? { path: sig!.path } : {};
			return { ...step, signal: { tool: "write_file", ...keep } };
		}
		const command = lastCommandInText(step.text);
		// Model/planner-supplied run_command paths get the same treatment: trimmed
		// of trailing goal clauses and upgraded to the last-named command ("mvn
		// compile then mvn test" verifies on `mvn test`, not the weaker first run).
		if (sig?.tool === "run_command" && sig.path && OPERATION_ACTION.test(step.text)) {
			const desired = command ?? cleanCommand(sig.path);
			if (desired && desired !== sig.path) {
				normalized++;
				return { ...step, signal: { tool: "run_command", path: desired } };
			}
		}
		const weakRun = !!sig && sig.tool === "run_command" && command !== undefined && sig.path !== command;
		if ((!sig || readShaped || weakRun) && command !== undefined && OPERATION_ACTION.test(step.text)) {
			// run_command signals match by ordered token subsequence, so a bare
			// "mvn test" still hits real invocations like `mvn -q test`.
			normalized++;
			return { ...step, signal: { tool: "run_command", path: command } };
		}
		return step;
	});
	return { steps: out, normalized };
}
