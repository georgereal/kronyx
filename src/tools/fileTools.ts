import { pickedNote, WantedLines } from "./wantedLines";
import { recordEditBase } from "./editCapture";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import * as fsSync from "node:fs";
import * as path from "node:path";
import type { AgentTool } from "@cline/shared";
import { computeHunks, formatUnifiedWithContext } from "../diff/hunks";
import { repairInteriorQuotes, salvageJson } from "../agent/jsonSalvage";
import { shellWriteTargets } from "../harness/core/canonical";
import { syntaxFactsFor } from "../harness/tools/syntaxFacts";
import { sameNameFiles } from "../harness/tools/pathFacts";
import { isRunSummaryFact } from "../agent/taskGuard";
import { addsUp, alreadyThere, alreadyThereMessage, cutChoices, indentedLike, braceOnlyEdit, bracketDamage, checkCutAtQuote, identicalEditMessage, keepClosingBrace, meantRange, repeatedEdge, wholeLineEdit, findMatches, labelledNewTexts, lineNumberAt, lineRangeDamage, missingReplacement, nearMatch, mostSimilarRegion, repairContext, replacementFor, type FixTrial, type TextMatch } from "./matching";
import { commandEnv, explainFailure, languageOf, type Language, type SyntaxCheck } from "../languages";
import { reportFor, testSummary, type TestResults } from "../languages/testSummary";
import { skipsDir } from "./buildDirs";
import { editsFromText, elidedMessage } from "./callForm";
import { finishEdit, readsFine } from "./settleEdit";
import { editHistory, UNDO_SPEC } from "./undoEdits";
import { confirmJvmPass, purgeIdeStubClasses } from "./staleBuild";
import { SILENT_HINT_MARK, withStderrRestored, discardsStderr } from "./discardedOutput";
import { retryFetch } from "../harness/tools/fetchRetry";
import { endTree, watchCommand, withoutAsking } from "../harness/tools/stuck";
import { CHAIN_STOPPED_MARK, chainStoppedBeforeVerification, CUT_OFF_MARK, cutOffByReader, FILTER_HID_OUTCOME_NOTE, isVerificationCommand, NOT_RUN_MARK, PROGRAM_FAILED_MARK, programFailedAfterBuild } from "../harness/tools/verification";
import { bsdSedInPlaceHint } from "./shellHints";
import { analyzeShell, reportedExit, type RedirectTarget } from "../harness/tools/shellPlan";
import { IGNORED_DIRS, isSensitivePath, localIgnoreIndex, secretFileStub, WorkspaceGuard } from "./workspace";

export type FileChangeKind = "created" | "modified";

export interface FileToolOptions {
	root: string;
	/** Returns true when the file has unsaved changes in the editor. */
	isDirty?: (absPath: string) => boolean;
	onFileChanged?: (absPath: string, kind: FileChangeKind, stats?: { added: number; removed: number; diff: string }) => void;
	/** Called once before the first write to a file, with its prior content (null for new files). */
	onBeforeWrite?: (absPath: string, before: string | null) => void;
	/** Executes a shell command; return null to fall back to local execution in root. */
	execCommand?: (command: string) => Promise<string | null>;
	/** Where test results are read from: what the runner prints (default), or its own report. */
	testResults?: TestResults;
	planDir?: () => string;
	maxReadLines?: number;
	/** The parser of a file's language (`parserOf`). With it, an edit is settled before it is written (settleEdit.ts). Absent in a replay that must
	 *  write what the recorded run wrote. */
	syntax?: (language: Language) => SyntaxCheck | undefined;
	/** Persist a durable fact (memory_write). Absent outside the extension. */
	onMemoryFact?: (fact: string) => Promise<void>;
}

export const WRITE_TOOL_NAMES = new Set([
	"write_file",
	"edit_file",
	"append_file",
	"insert_lines",
	"replace_lines",
	"undo_edit",
	"run_command",
	"start_process",
	"stop_process",
	"file_editor",
	"rename_symbol",
	"apply_code_action",
	"format_document",
]);

const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Python statements at the start of a script with no interpreter named: the script is source, not shell. */
export function looksLikePythonSource(script: string): boolean {
	const first = script.trimStart().split("\n")[0] ?? "";
	const pythonLine = /^(?:import |from \w[\w.]* import |def |class |print\(|with open\(|for \w+ in )/.test(first) || /^\w+ = (?:"""|\[|\{|open\(|")/.test(first);
	return pythonLine && !/\b(?:python3?|perl|sed|awk|node|ruby|bash|sh)\b/.test(script.slice(0, 200));
}

/** Runs Python source through python3 in isolated mode (-I: no workspace modules shadow the stdlib). */
export function pythonHeredoc(script: string): string {
	let delim = "KRONYX_PY";
	while (script.split("\n").includes(delim)) delim += "_X";
	return `python3 -I - <<'${delim}'\n${script}\n${delim}`;
}

// Aggregate byte budget for one search_files result — matches past it are
// context-cost noise; narrowing the query is always the right next step.
const SEARCH_OUTPUT_BYTES = 12_000;
// Runaway-output safety cap only. The full output must reach the event log: the harness
// projection decides what the model sees (whole on first exposure, distilled + log_slice
// pointer after), and log_slice can only recover what was logged. Clamping here to 2k+5k
// destroyed qwen's surefire failure summary before anything could distill it (2m-r2).
const CMD_HEAD_CHARS = 20_000;
const CMD_TAIL_CHARS = 180_000;

/** Runaway guard: keep head for context, tail for the failure. */
const clampCmdOut = (out: string): string =>
	out.length <= CMD_HEAD_CHARS + CMD_TAIL_CHARS
		? out
		: `${out.slice(0, CMD_HEAD_CHARS)}\n…[${out.length - CMD_HEAD_CHARS - CMD_TAIL_CHARS} chars elided]…\n${out.slice(-CMD_TAIL_CHARS)}`;

interface EditInput {
	old_text: string;
	new_text: string;
	replace_all?: boolean;
}

// biome-ignore lint/suspicious/noExplicitAny: tool inputs vary per tool
// What the model has been shown of each file, version by version: the text, and which line ranges of it (reads, edit
// echoes, its own write_file content, numbered lines the harness put in the request). A line number means the line that had
// it in the newest version it was shown in; `meantLines` finds where that line is now. Keyed by workspace root, so the
// harness can register what it showed (`noteShownLines`).
type FileView = { text: string; shown: Array<[number, number]> };
const KEEP_VIEWS = 12;
const VIEWS = new Map<string, Map<string, FileView[]>>();
function viewsFor(root: string): Map<string, FileView[]> {
	// The tools key by the guard's realpath; the harness registers by the root it was given. On macOS /var is
	// /private/var, so eval workspaces under /var/folders registered every harness-shown range under a key the
	// tool never read (nemotron adv-v10-plan-r21 T4: "you have not been shown" a file the facts held whole).
	let key = path.resolve(root);
	try {
		key = fsSync.realpathSync(key);
	} catch {
		// a root that does not exist yet keys as given
	}
	let v = VIEWS.get(key);
	if (!v) VIEWS.set(key, (v = new Map()));
	return v;
}
function fileLines(text: string): string[] {
	const lines = text.split("\n");
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}
function noteView(views: Map<string, FileView[]>, rel: string, rawText: string, start: number, end: number): void {
	const text = normalizeEol(rawText);
	const versions = views.get(rel) ?? [];
	const last = versions.at(-1);
	if (last?.text === text) last.shown.push([start, end]);
	else versions.push({ text, shown: [[start, end]] });
	if (versions.length > KEEP_VIEWS) versions.shift();
	views.set(rel, versions);
}

/** Where the lines the model numbered `start`-`end` are in the file now. `gone` when those lines themselves changed.
 *  Undefined when it was never shown them: the numbers are then those of the file as it is. */
function meantLines(versions: readonly FileView[] | undefined, now: readonly string[], replacement: readonly string[], start: number, end: number): { start: number; end: number } | "gone" | undefined {
	const covers = (v: FileView) => { for (let n = start; n <= end; n++) if (!v.shown.some(([a, b]) => n >= a && n <= b)) return false; return true; };
	const at = (versions ?? []).map(covers).lastIndexOf(true);
	if (!versions || at < 0) return undefined;
	// Edit by edit, then in one step: several places may have changed in between.
	const texts = [...versions.slice(at).map((v) => fileLines(v.text)), now];
	let place: { start: number; end: number } | undefined = { start, end };
	for (let i = 1; i < texts.length && place; i++) place = movedRange(texts[i - 1]!, texts[i]!, place.start, place.end);
	place ??= movedRange(texts[0]!, now, start, end);
	if (!place) return "gone";
	if (place.start === start) return place;
	// The model may have moved the numbers itself: the lines more like the new text are the ones it means.
	const words = (ls: readonly string[]) => new Set(ls.join("\n").match(/\w+/g) ?? []);
	const sent = words(replacement);
	const like = (r: { start: number; end: number }) => { const w = words(now.slice(r.start - 1, r.end)); const both = [...w].filter((x) => sent.has(x)).length; return both / Math.max(1, w.size + sent.size - both); };
	return like({ start, end }) > like(place) ? { start, end } : place;
}

/** Lines `from`-`to` of `rel` (workspace-relative) were shown numbered to the model by the harness, as the file is on
 *  disk now: replace_lines may use those numbers (nemotron adv-v10-plan-r15 T8: the next move's numbered excerpt said
 *  "numbered for replace_lines" and replace_lines refused the lines as never shown). */
export function noteShownLines(root: string, rel: string, from: number, to: number): void {
	let text: string;
	try {
		text = fsSync.readFileSync(path.join(root, rel), "utf8");
	} catch {
		return;
	}
	noteView(viewsFor(root), rel.replace(/\\/g, "/").replace(/^\.\//, ""), text, from, to);
}

/** A write call that came without the file's text. */
export const NO_CONTENT = "Nothing was written: the call has no `content`. Send the file's whole text in `content`, or change part of it with edit_file.";

export function createFileTools(options: FileToolOptions): AgentTool<any, string>[] {
	const guard = new WorkspaceGuard(options.root);
	const ignoreIndex = localIgnoreIndex(guard.root);
	const maxReadLines = options.maxReadLines ?? 2000;
	const assertWritable = (abs: string) => {
		if (options.isDirty?.(abs)) {
			throw new Error(
				`${guard.relative(abs)} has unsaved changes in the editor. Ask the user to save or revert it first.`,
			);
		}
	};

	const readText = async (abs: string): Promise<string> => {
		const stat = await fs.stat(abs).catch(() => undefined);
		if (!stat) {
			const rel = guard.relative(abs);
			const hits = sameNameFiles(guard.root, path.basename(abs));
			const hint = hits.length ? ` A file with that name exists at ${hits.join(", ")} — read that path.` : "";
			throw new Error(`File not found: ${rel}.${hint}`);
		}
		if (stat.isDirectory()) throw new Error(`${guard.relative(abs)} is a directory. Use list_files.`);
		if (stat.size > MAX_FILE_BYTES) throw new Error(`${guard.relative(abs)} is larger than 2 MB.`);
		const buffer = await fs.readFile(abs);
		if (buffer.includes(0)) throw new Error(`${guard.relative(abs)} looks like a binary file.`);
		return buffer.toString("utf8");
	};

	// Post-edit content echo: a successful edit is the model's evidence that the
	// file changed, but the report alone leaves it holding stale text (measured:
	// every compile error at "line N" triggered a re-read). Echoing the result
	// ends that — small files come back whole so the Working-files projection
	// can pin them; larger ones get the edited region ±15 lines, headered like a
	// read result so it parses the same way but never qualifies as a full copy.
	const ECHO_MAX_LINES = 400;
	const ECHO_MAX_CHARS = 20_000;
	const ECHO_REGION_CONTEXT = 15;
	const numberedRegion = (rel: string, lines: readonly string[], start: number, end: number): string => {
		const width = String(end).length;
		const body = lines.slice(start - 1, end).map((l, i) => `${String(start + i).padStart(width)}| ${l}`).join("\n");
		return `Current content of ${rel} (lines ${start}-${end} of ${lines.length}):\n${body}`;
	};

	// What the model has been shown of each file: the text it was shown from, and which line ranges of
	// that text it saw (reads, edit echoes, its own write_file content). Line numbers sent to
	// replace_lines are those of one of these texts; `meantLines` finds where the lines are now.
	const views = viewsFor(guard.root);

	// An identical old_text/new_text pair: a no-op, or both cut at an unescaped `"`. For the cut, the line it was
	// meant for is shown numbered (±2) and registered, so replace_lines takes it.
	const identicalEdit = (label: string, rel: string, text: string, oldText: string): string => {
		const { message, line } = identicalEditMessage(label, text, oldText);
		if (line === undefined) return message;
		const lines = fileLines(text);
		const from = Math.max(1, line - 2);
		const to = Math.min(lines.length, line + 2);
		noteView(views, rel, text, from, to);
		return `${message}\n${numberedRegion(rel, lines, from, to)}`;
	};

	const withCurrentContent = (output: string, rel: string, text: string, from?: number, to?: number): string => {
		const lines = fileLines(text);
		if (lines.length <= ECHO_MAX_LINES && text.length <= ECHO_MAX_CHARS) {
			noteView(views, rel, text, 1, lines.length);
			return `${output}\n\n${numberedRegion(rel, lines, 1, lines.length)}`;
		}
		const start = Math.max(1, (from ?? 1) - ECHO_REGION_CONTEXT);
		const end = Math.min(lines.length, (to ?? from ?? lines.length) + ECHO_REGION_CONTEXT);
		noteView(views, rel, text, start, end);
		return `${output}\n\n${numberedRegion(rel, lines, start, end)}`;
	};

	const parserFor = (rel: string) => { const l = languageOf(rel); return l && options.syntax?.(l); };
	/** The edit as it goes into the file, with what the model is told about it. Only an edit that changes nothing throws. */
	const settle = async (rel: string, before: string, after: string, say: (trial: FixTrial) => string | undefined = () => undefined, instead?: { text: string; note: string }) => {
		const s = await finishEdit(rel, before, after, parserFor(rel), say, instead);
		if (s.unchanged) throw new Error(s.unchanged);
		return s;
	};
	/** Whether the file reads no worse with an edit: the parser's word, else that the brackets add up. */
	const fine = async (rel: string, before: string, after: string) => (await readsFine(before, [after], parserFor(rel)))?.[0]!.fine ?? addsUp(before, after);
	/** An old_text cut at a quote: the reading of the edit that adds up. Undefined when nothing was cut, or neither does. */
	const cutReading = async (rel: string, text: string, matches: readonly TextMatch[], oldText: string, newText: string) => {
		for (const c of (matches.length === 1 && cutChoices(text, matches[0]!, oldText, newText)) || []) if (await fine(rel, text, c.text)) return c;
		return undefined;
	};
	const history = editHistory(guard.root);

	const writeText = async (abs: string, text: string, undoing = false) => {
		const existed = await exists(abs);
		const before = existed ? (await fs.readFile(abs)).toString("utf8") : null;
		if (options.onBeforeWrite) options.onBeforeWrite(abs, before);
		await fs.mkdir(path.dirname(abs), { recursive: true });
		await fs.writeFile(abs, text, "utf8");
		if (!undoing) history.wrote(guard.relative(abs), before, text);
		if (options.onFileChanged) {
			let added = 0;
			let removed = 0;
			const hunks = computeHunks(before ?? "", text);
			for (const hunk of hunks) {
				added += hunk.newLines.length;
				removed += hunk.oldLines.length;
			}
			options.onFileChanged(abs, existed ? "modified" : "created", {
				added,
				removed,
				diff: formatUnifiedWithContext(before ?? "", text),
			});
		}
		return existed;
	};

	const readFile: AgentTool<{ path: string; start_line?: number; end_line?: number }, string> = {
		name: "read_file",
		executionMode: "parallel",
		description:
			"Read a text file from the workspace. Returns lines prefixed with their line number and a '|' separator. " +
			"The prefix is not part of the file: never include it in edit_file old_text. Use start_line/end_line for large files.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string", description: "Path relative to the workspace root." },
				start_line: { type: "integer", minimum: 1, description: "First line to return (1-based)." },
				end_line: { type: "integer", minimum: 1, description: "Last line to return (inclusive)." },
			},
			required: ["path"],
		},
		async execute(input) {
			const abs = guard.resolve(input.path);
			const text = normalizeEol(await readText(abs));
			const secret = secretFileStub(guard.relative(abs), text, await ignoreIndex());
			if (secret) return secret;
			const lines = text.split("\n");
			if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
			const start = Math.max(1, input.start_line ?? 1);
			const requestedEnd = Math.min(lines.length, input.end_line ?? lines.length);
			// Unbounded reads page at 400 lines; explicit ranges get maxReadLines.
			const page = input.end_line === undefined ? Math.min(maxReadLines, 400) : maxReadLines;
			const end = Math.min(requestedEnd, start + page - 1);
			const rel = guard.relative(abs);
			const width = String(end).length;
			const body = lines
				.slice(start - 1, end)
				.map((line, i) => `${String(start + i).padStart(width)}| ${line}`)
				.join("\n");
			const more = end < lines.length ? ` More lines follow; call again with start_line=${end + 1}.` : "";
			if (end >= start) noteView(views, rel, text, start, end);
			return `${rel} (lines ${start}-${end} of ${lines.length}).${more}\n${body}`;
		},
	};

	const writeFile: AgentTool<{ path: string; content: string }, string> = {
		name: "write_file",
		description:
			"Create a new file or completely replace an existing one. Prefer edit_file for changes to existing files.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string", description: "Path relative to the workspace root." },
				content: { type: "string", description: "The full file content." },
			},
			required: ["path", "content"],
		},
		async execute(input) {
			const abs = guard.resolve(input.path);
			assertWritable(abs);
			// Older write calls stand in the history with their text left out, and models send that shape back (nemotron
			// adv-focus-r22, r23: five calls with `elided` and no content, each answered with a TypeError).
			if (typeof input.content !== "string") {
				throw new Error(NO_CONTENT);
			}
			// A write that reproduces the file as it is changes nothing: refuse it and say so, so the model
			// does not believe a rewrite happened (the same payload-level check task_replace applies).
			const current = await fs.readFile(abs, "utf8").catch(() => undefined);
			if (current !== undefined && normalizeEol(current) === normalizeEol(input.content)) {
				throw new Error(`Nothing was written: ${guard.relative(abs)} already has exactly this content (${countLines(input.content)} lines). Change the content, or move on.`);
			}
			const elided = current === undefined ? undefined : elidedMessage("content", input.content, current);
			if (elided) throw new Error(`Nothing was written: ${elided}`);
			const existed = await writeText(abs, input.content);
			// The model authored every line, so it knows every line number of the file as written.
			const written = fileLines(normalizeEol(input.content));
			if (written.length) noteView(views, guard.relative(abs), input.content, 1, written.length);
			return `${existed ? "Overwrote" : "Created"} ${guard.relative(abs)} (${countLines(input.content)} lines).`;
		},
	};

	const replaceLines: AgentTool<{ path: string; start_line: number; end_line: number; new_text: string }, string> = {
		name: "replace_lines",
		description:
			"Replace lines start_line..end_line (1-based, inclusive) of an existing file with new_text, using the line numbers from your latest read_file or edit result. " +
			"You do not copy the old text. new_text \"\" deletes the lines. " +
			"If the file changed since you were shown those lines, the numbers are moved to where the lines are now.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string", description: "Path relative to the workspace root." },
				start_line: { type: "integer", minimum: 1, description: "First line to replace (1-based)." },
				end_line: { type: "integer", minimum: 1, description: "Last line to replace (inclusive)." },
				new_text: { type: "string", description: "Replacement text for those lines, without line-number prefixes." },
			},
			required: ["path", "start_line", "end_line", "new_text"],
		},
		async execute(input) {
			const abs = guard.resolve(input.path);
			assertWritable(abs);
			const rel = guard.relative(abs);
			const original = await readText(abs);
			await recordEditBase(guard.relative(abs), original, ignoreIndex, async () => guard.relative(await fs.realpath(abs)));
			const eol = original.includes("\r\n") ? "\r\n" : "\n";
			const text = normalizeEol(original);
			const lines = fileLines(text);
			let start = Number(input.start_line);
			let end = Number(input.end_line);
			if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start)
				throw new Error(`replace_lines needs whole line numbers with 1 <= start_line <= end_line (got ${input.start_line}-${input.end_line}).`);
			let moved = "";
			if (start > lines.length) throw new Error(`${rel} has ${lines.length} lines; start_line ${start} is past the end. Use append_file to add lines at the end.`);
			if (end > lines.length) {
				moved = ` The file has ${lines.length} lines, so everything from line ${start} to its end was replaced.`;
				end = lines.length;
			}
			if (typeof input.new_text !== "string") throw new Error("replace_lines needs new_text: the replacement lines (\"\" deletes them).");
			// Line-number prefixes copied from a read ("12| foo") are stripped only when every line carries one:
			// then they are the read's numbering, not file content.
			const raw = input.new_text === "" ? [] : normalizeEol(input.new_text).replace(/\n$/, "").split("\n");
			const prefixed = raw.length > 0 && raw.every((l) => /^\s*\d+\| ?/.test(l) || l.trim() === "");
			let replacement = prefixed ? raw.map((l) => l.replace(/^\s*\d+\| ?/, "")) : raw;
			// The numbers are those of the text the model was shown them in. When the file has moved since, the lines are looked up;
			// only lines that changed themselves have no place left to put the text.
			const now = meantLines(views.get(rel), lines, replacement, start, end);
			if (now === "gone") {
				const from = Math.max(1, start - 5);
				const to = Math.min(lines.length, end + 5);
				noteView(views, rel, text, from, to);
				throw new Error(`Nothing was written: lines ${start}-${end} of ${rel} themselves changed since you were last shown them, so it is not clear which lines you mean. The current lines are below; send replace_lines with these line numbers.\n${numberedRegion(rel, lines, from, to)}`);
			}
			if (now && now.start !== start) moved += ` The file changed since you were shown those lines: the ones you numbered ${start}-${end} are now ${now.start}-${now.end}, so those were replaced.`;
			if (now) ({ start, end } = now);
			const elided = elidedMessage("new_text", replacement.join("\n"), lines.slice(start - 1, end).join("\n"));
			if (elided) throw new Error(`Nothing was written: ${elided}`);
			replacement = indentedLike(rel, lines.slice(start - 1, end), replacement);
			let braces = braceOnlyEdit(rel, lines, replacement, start, end);
			const asked = end;
			if (braces) { end = braces.end; replacement = braces.replacement; }
			let meant = braces ? undefined : meantRange(rel, lines, replacement, start, end);
			const eof = (ls: readonly string[]) => ls.join("\n") + (text.endsWith("\n") || ls.length === 0 ? "\n" : "");
			const withLines = (from: number, to: number, put: readonly string[]) => eof([...lines.slice(0, from - 1), ...put, ...lines.slice(to)]);
			const corrected = braces ?? meant;
			if (corrected) {
				// Corrected by counting brackets: the parser has the last word on which of the two the file can take.
				const read = await readsFine(text, [withLines(start, asked, raw), braces ? withLines(start, end, replacement) : withLines(meant!.start, meant!.end, meant!.replacement)], parserFor(rel));
				if (read && read[0]!.fine && !read[1]!.fine) {
					end = asked;
					replacement = indentedLike(rel, lines.slice(start - 1, end), prefixed ? raw.map((l) => l.replace(/^\s*\d+\| ?/, "")) : raw);
					braces = undefined;
					meant = undefined;
				}
			}
			if (meant) ({ start, end, replacement } = meant);
			let copied = "";
			let out = withLines(start, end, replacement);
			if (out === text) throw new Error(`Nothing changed: lines ${start}-${end} of ${rel} already read like this. Change the lines, or move on.`);
			// New text that begins or ends with lines already just outside the range puts them in the file twice; the brackets
			// still add up, so nothing else would say so (nemotron adv-pkg-r40 T24/T27, adv-focus-r3 T13). One copy is kept.
			const one = repeatedEdgeLine(lines, replacement, start, end);
			const several = repeatedEdge(lines, replacement, start, end);
			const twice = several ? { from: several.from, to: several.to, above: several.where === "above" } : one ? { from: one.at, to: one.at, above: one.where === "first" } : undefined;
			if (twice) {
				const held = replacement.filter((l) => l.trim()).length === 1 ? alreadyThere(lines, replacement, start, end) : undefined;
				if (held) throw new Error(alreadyThereMessage(rel, held));
				const n = twice.to - twice.from + 1;
				let without = [...replacement];
				if (several) without = twice.above ? without.slice(n) : without.slice(0, -n);
				else without.splice(twice.above ? without.findIndex((l) => l.trim()) : without.map((l) => !!l.trim()).lastIndexOf(true), 1);
				const where = `${n === 1 ? `line ${twice.from}` : `lines ${twice.from}-${twice.to}`} (\`${lines[twice.from - 1]!.trim().slice(0, 120)}\`${n > 1 ? " and on" : ""})`;
				if (await fine(rel, text, withLines(start, end, without))) {
					replacement = without;
					copied = ` Your new_text ${twice.above ? "began" : "ended"} with ${where}, just outside the range, so ${n === 1 ? "it was" : "they were"} not written a second time.`;
					out = withLines(start, end, replacement);
					if (out === text) throw new Error(`Nothing changed: apart from ${where}, which the file already has, your new_text is what lines ${start}-${end} of ${rel} already say.`);
				} else copied = ` Your new_text ${twice.above ? "begins" : "ends"} with ${where}, just outside the range: the file now has ${n === 1 ? "that line" : "those lines"} twice.`;
			}
			const settled = await settle(rel, text, out, (trial) => lineRangeDamage(rel, text, out, lines.slice(start - 1, end).join("\n"), replacement.join("\n"), start, end, trial));
			out = settled.text;
			if (settled.range) ({ s: start, e: end } = settled.range);
			await writeText(abs, eol === "\r\n" ? out.replace(/\n/g, "\r\n") : out);
			const lastNew = start + Math.max(replacement.length, 1) - 1;
			const dropped = droppedStatements(lines.slice(start - 1, end), replacement);
			return withCurrentContent(
				`Replaced lines ${start}-${end} of ${rel} with ${replacement.length} line(s).${braces ? ` Your new_text was only \`}\` lines, one count off: the harness took lines ${start}-${end} out${end > asked ? ` (line ${end} closes the block line ${start} opens)` : ""} and kept the \`}\` the blocks around them need.` : ""}${moved}${meant ? ` The harness corrected the range: ${meant.why}.` : ""}${copied}${dropped}${settled.notes.map((n) => `\n${n}`).join("")}`,
				rel,
				out,
				start,
				lastNew,
			);
		},
	};

	/**
	 * Script form of an edit: a shell script (python/perl/sed/…) that rewrites files. It runs through
	 * run_command's path, then the harness checks the result: every target must change, a failed script
	 * is a failed call, and a script that wrote nothing says so instead of exiting green.
	 */
	const runEditScript = async (primary: string, script: string, extra: unknown): Promise<string> => {
		const listed = [primary, ...(Array.isArray(extra) ? extra.filter((f): f is string => typeof f === "string") : [])];
		// Python source handed over as a shell script would run its first line as a shell command and fail
		// (nemotron r30 T30). The harness knows which interpreter the text needs, so it runs the text under
		// python3 in isolated mode instead of refusing a relevant edit; the observed-changes check below
		// still decides whether the targets actually changed.
		const pythonSource = looksLikePythonSource(script);
		const command = pythonSource ? pythonHeredoc(script) : script;
		const detected = shellWriteTargets(script);
		const targets = [...new Set([...listed, ...detected].map((p) => guard.relative(guard.resolve(p))))];
		const read = (rel: string) => fs.readFile(guard.resolve(rel), "utf8").catch(() => null);
		const before = new Map<string, string | null>();
		for (const rel of targets) before.set(rel, await read(rel));
		const run = await Promise.resolve(runCommand.execute({ command, timeout_seconds: 300 }, undefined as never)).then(
			(out: string) => ({ ok: true as const, out }),
			(err: unknown) => ({ ok: false as const, out: err instanceof Error ? err.message : String(err) }),
		);
		const changed: string[] = [];
		const unchanged: string[] = [];
		for (const rel of targets) ((await read(rel)) !== before.get(rel) ? changed : unchanged).push(rel);
		// Text that is not a shell script fails on its first word: say what script is for and what replaces text.
		const notShell = /: command not found|syntax error near unexpected token/.test(run.out) ? "\nscript runs as a shell command (python3 -c, perl -pi, sed -i). To replace text, send edits: [{\"old_text\": …, \"new_text\": …}] and leave script empty." : "";
		if (!run.ok) throw new Error(`edit script failed (changed: ${changed.join(", ") || "none"}).${notShell}\n${run.out}`);
		if (changed.length === 0) {
			throw new Error(`edit script ran but none of its target files changed: ${targets.join(", ")}. Check that the script's patterns match the current file text, then resend.`);
		}
		return `Edited by script: changed ${changed.join(", ")}${unchanged.length ? `; unchanged: ${unchanged.join(", ")}` : ""}.`;
	};

	const editFile: AgentTool<{ path: string; edits: EditInput[]; script?: string; files?: string[] }, string> = {
		name: "edit_file",
		description:
			"Edit an existing file by replacing text. Each edit's old_text must match the file (copy it from read_file without the line-number prefix) " +
			"and should include enough surrounding lines to be unique. Indentation and whitespace differences are tolerated. " +
			"Edits are applied in order; an edit that does not match is skipped and reported, the rest still apply. " +
			"For changes that are easier as a script (python, perl, sed), pass script instead of edits: path is the primary file, files lists every other file the script rewrites. " +
			"The harness checks that each target actually changed.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string", description: "Path relative to the workspace root. For a script edit, the primary file it rewrites." },
				script: { type: "string", description: "Script form: a shell command that rewrites the files (python3 -c, perl -pi, sed -i, a heredoc). Use instead of edits." },
				files: { type: "array", items: { type: "string" }, description: "Script form: every other file the script rewrites, besides path." },
				edits: {
					type: "array",
					minItems: 1,
					items: {
						type: "object",
						properties: {
							old_text: { type: "string", description: "Existing text to replace." },
							new_text: { type: "string", description: "Replacement text." },
							replace_all: { type: "boolean", description: "Replace every occurrence instead of requiring a unique match." },
						},
						required: ["old_text", "new_text"],
					},
				},
			},
			required: ["path"],
		},
		async execute(input) {
			// Script form, or plain-text edits that are a shell script (it names the files it writes).
			// Both forms filled: the edits are the edit, and the script is not run (nemotron adv-v10-plan-r13: under the
			// strict schema every field is sent, and `script` held "old_text\n" plus the same text as edits[0].old_text;
			// running it as bash lost four turns to `old_text: command not found` while the edits never applied).
			const hasEdits = Array.isArray(input.edits) && input.edits.some((e) => !!e && typeof (e as { old_text?: unknown }).old_text === "string");
			if (typeof input.script === "string" && input.script.trim() && !hasEdits) return runEditScript(input.path, input.script, input.files);
			if (typeof input.edits === "string" && !/^\s*[[{]/.test(input.edits) && shellWriteTargets(input.edits).length > 0) {
				const detected = shellWriteTargets(input.edits);
				return runEditScript(input.path ?? detected[0]!, input.edits, input.files);
			}
			if (typeof input.path !== "string" || input.path === "") throw new Error("edit_file needs path: the file to edit (for a script edit, its primary file).");
			const abs = guard.resolve(input.path);
			assertWritable(abs);
			const original = await readText(abs);
			await recordEditBase(guard.relative(abs), original, ignoreIndex, async () => guard.relative(await fs.realpath(abs)));
			const eol = original.includes("\r\n") ? "\r\n" : "\n";
			let text = normalizeEol(original);
			const report: string[] = [];

			// Models trained on single-edit dialects (old_str/new_str pairs) send the
			// edit at the top level with no edits array at all — normalize to one edit
			// rather than crashing on undefined.forEach.
			// Some models send the edits array as a JSON string (measured 2026-12-18, nemotron csv-r3: the same
			// valid array was re-sent 5 times, each refused as "array is missing", until loop control stopped the run).
			// A string that parses to an array is the same edit, so use it.
			// Strict JSON first, then the salvage parser: nemotron csv-r4 emitted an array with one unescaped
			// quote inside a Java string literal; strict parsing refused it as "array is missing".
			if (!Array.isArray(input.edits)) {
				// camelCase oldText/newText is the form nemotron sent in eval r15: four identical
				// rejected calls then tripped the stuck detector. Same single edit, different spelling.
				const top = input as { old_text?: string; new_text?: string; old_str?: string; new_str?: string; original_text?: string; oldText?: string; newText?: string };
				if (input.edits == null && (top.old_text ?? top.oldText ?? top.old_str ?? top.original_text)) input.edits = [{ old_text: (top.old_text ?? top.oldText ?? top.old_str ?? top.original_text) as string, new_text: top.new_text ?? top.newText ?? top.new_str ?? "" }];
				else {
					const parsed = parseEditsArgument(input.edits);
					if (!parsed.ok) throw new Error(`${parsed.reason} (received keys: ${Object.keys(input).join(", ") || "none"}).`);
					input.edits = parsed.edits as EditInput[];
				}
			}

			if (!input.edits.length) throw new Error("Nothing was changed: `edits` is empty. Send at least one entry with old_text (copied from the file) and new_text.");
			const skipped: string[] = [];
			const editedLines: number[] = [];
			const wanted = new WantedLines(guard.root, guard.relative(abs), text);
			for (const [index, edit] of input.edits.entries()) {
				const label = `Edit ${index + 1}`;
				try {
					// file_editor uses old_str/new_str — models mix the two edit schemas,
					// so accept the aliases rather than failing a call over a key name.
					// original_text: measured 2026-12-16, qwen sent {original_text, new_text} 4 times in one run.
					const e = edit as { old_text?: string; new_text?: string; old_str?: string; new_str?: string; original_text?: string };
					let oldText = normalizeEol(e.old_text ?? e.old_str ?? e.original_text ?? "");
					let newText = normalizeEol(e.new_text ?? e.new_str ?? "");
					const noReplacement = oldText.trim() ? missingReplacement(label, edit as unknown as Record<string, unknown>, oldText) : undefined;
					if (noReplacement) throw new Error(noReplacement);
					if (oldText.trim() === "")
						throw new Error(
							`${label}: old_text is empty or missing (received keys: ${Object.keys(edit).join(", ") || "none"}) — pass the exact text to replace as old_text and its replacement as new_text. To add text without replacing, use insert_lines or append_file.`,
						);
					const elided = elidedMessage("new_text", newText, oldText);
					if (elided) throw new Error(`${label}: ${elided}`);
					if (oldText === newText) throw new Error(identicalEdit(label, guard.relative(abs), text, oldText));
					let matches = findMatches(text, oldText);
					let repairNote = "";
					if (matches.length === 0) {
						const repaired = repairContext(text, oldText, newText);
						if (repaired) {
							oldText = repaired.oldText;
							newText = repaired.newText;
							matches = findMatches(text, oldText);
							repairNote = ` ${repaired.note}`;
						}
					}
					const near = matches.length === 0 ? nearMatch(text, oldText, newText) : undefined;
					// Lines an earlier edit of this call has just written are not what this one was written for.
					if (near && normalizeEol(original).includes(text.slice(near.start, near.end)) && (await readsFine(text, [text.slice(0, near.start) + near.newText + text.slice(near.end)], parserFor(guard.relative(abs))))?.[0]!.fine) {
						matches = [{ start: near.start, end: near.end, strategy: "exact" }];
						oldText = text.slice(near.start, near.end);
						newText = near.newText;
						repairNote = ` ${near.note}`;
					}
					if (matches.length === 0) throw new Error(noMatchMessage(label, guard.relative(abs), text, oldText, newText));
					const picked = matches.length > 1 && !edit.replace_all && /\w/.test(oldText) ? wanted.pick(text, matches) : undefined;
					if (picked) {
						matches = [picked.match];
						repairNote += pickedNote(picked);
					}
					if (matches.length > 1 && !edit.replace_all) {
						// Show what each match looks like, not only its number: a weak model cannot choose a
						// unique anchor from "lines 28, 30, 40". The first lines of the match are enough to see it.
						const fileLines = text.split("\n");
						const shown = matches.slice(0, 4).map((m) => {
							const n = lineNumberAt(text, m.start);
							return `  line ${n}: ${(fileLines[n - 1] ?? "").trim().slice(0, 100)}`;
						});
						const more = matches.length > 4 ? `\n  … and ${matches.length - 4} more` : "";
						throw new Error(
							ambiguousMessage(label, oldText, matches.length) ?? `${label}: old_text matches ${matches.length} places. Matches:\n${shown.join("\n")}${more}\nInclude lines that appear only at the place you mean in old_text (a neighbouring line from the file), or set replace_all.`,
						);
					}
					const firstLine = lineNumberAt(text, matches[0].start);
					const whole = matches.length === 1 ? wholeLineEdit(text, matches[0]!, oldText, newText) : undefined;
					if (whole) {
						matches = [{ ...matches[0]!, end: whole.end, strategy: "exact" }];
						newText = whole.newText;
						repairNote += ` old_text stopped at a quote inside line ${firstLine}; new_text is that whole line, so the whole line was replaced.`;
					}
					const reading = whole ? undefined : await cutReading(guard.relative(abs), text, matches, oldText, newText);
					if (reading) {
						matches = [{ ...matches[0]!, end: reading.end, strategy: "exact" }];
						repairNote += reading.note;
					}
					const cutNote = reading ? () => "" : checkCutAtQuote(text, matches, oldText, newText, label);
					for (const match of [...matches].reverse()) {
						const replacement =
							replacementFor(match, text.slice(match.start, match.end), oldText, newText);
						const old = text.slice(match.start, match.end);
						const from = lineNumberAt(text, match.start);
						// Text that ends in a line break stops before the next line, on both sides.
						const count = (t: string) => t.replace(/\n$/, "").split("\n").length;
						if (old.endsWith("\n") === replacement.endsWith("\n")) wanted.moved(from, from + count(old) - 1, count(replacement));
						else wanted.moved(from, from + old.split("\n").length - 1, replacement.split("\n").length);
						text = text.slice(0, match.start) + replacement + text.slice(match.end);
					}
					report.push(`${label}: replaced ${matches.length} match(es) at line ${firstLine} (${matches[0].strategy}).${repairNote}${cutNote(text)}`);
					editedLines.push(firstLine);
				} catch (err) {
					// Best-effort batching: one stale edit must not discard the
					// siblings that did match. It is skipped with its full message
					// (incl. the most-similar text) so the model can re-issue it.
					skipped.push(`${label} NOT applied: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			// All-or-nothing preserved for the total miss — including the single-edit
			// case, whose failure surface is byte-identical to before.
			if (report.length === 0) throw new Error(editFailures(skipped, false));
			const edited = text;
			const rel = guard.relative(abs);
			const was = normalizeEol(original);
			if (edited === was) throw new Error(`Nothing changed: with ${input.edits.length === 1 ? "this edit" : "these edits"} ${rel} reads exactly as it did.`);
			const only = input.edits.length === 1 ? input.edits[0] : undefined;
			const kept = only ? keepClosingBrace(rel, was, text, normalizeEol(only.old_text ?? ""), normalizeEol(only.new_text ?? "")) : undefined;
			const settled = await settle(rel, was, edited, (trial) => bracketDamage(rel, was, edited, labelledNewTexts(input.edits), trial),
				kept === undefined ? undefined : { text: kept, note: "Your old_text ended with a `}` line that your new_text left out, and the block it closes is still open without it: the harness kept that line." });
			text = settled.text;
			await writeText(abs, eol === "\n" ? text : text.replace(/\n/g, "\r\n"));
			const syntax = [...settled.notes, ...syntaxFactsFor(guard.relative(abs), text)];
			const tail = (skipped.length ? `\n${editFailures(skipped, true)}\nRe-issue only the edits that were not applied, copying old_text from the current text below.` : "") + (syntax.length ? `\n${syntax.join("\n")}` : "");
			return withCurrentContent(
				`Edited ${guard.relative(abs)}: applied ${editedLines.length} of ${input.edits.length} edits.\n${report.join("\n")}${tail}`,
				guard.relative(abs),
				text,
				Math.min(...editedLines),
				Math.max(...editedLines),
			);
		},
	};

	const appendFile: AgentTool<{ path: string; content: string }, string> = {
		name: "append_file",
		description: "Append text to the end of a file. Creates the file when it does not exist.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string", description: "Path relative to the workspace root." },
				content: { type: "string", description: "Text to append." },
			},
			required: ["path", "content"],
		},
		async execute(input) {
			const abs = guard.resolve(input.path);
			assertWritable(abs);
			const current = (await exists(abs)) ? await readText(abs) : "";
			const separator = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
			const combined = current + separator + input.content;
			await writeText(abs, combined);
			// Echo the updated file like edit_file does — the working-files pin
			// is rebuilt from this copy, and a contentless result invalidates it
			// (measured: the append that broke ExcelReaderTest.java:296 deleted the
			// pin, so the model could never see the lines it had to fix).
			return withCurrentContent(
				`Appended ${countLines(input.content)} line(s) to ${guard.relative(abs)}.`,
				guard.relative(abs),
				combined,
				countLines(current) + 1,
			);
		},
	};

	const insertLines: AgentTool<{ path: string; line: number; content: string }, string> = {
		name: "insert_lines",
		description:
			"Insert text before the given 1-based line number. Use line = (number of lines + 1) to insert at the end.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string", description: "Path relative to the workspace root." },
				line: { type: "integer", minimum: 1, description: "Line number to insert before." },
				content: { type: "string", description: "Text to insert." },
			},
			required: ["path", "line", "content"],
		},
		async execute(input) {
			const abs = guard.resolve(input.path);
			assertWritable(abs);
			const original = await readText(abs);
			const eol = original.includes("\r\n") ? "\r\n" : "\n";
			const lines = normalizeEol(original).split("\n");
			const trailingNewline = lines.length > 1 && lines[lines.length - 1] === "";
			if (trailingNewline) lines.pop();
			if (input.line > lines.length + 1) {
				throw new Error(`Line ${input.line} is past the end of the file (${lines.length} lines).`);
			}
			const inserted = normalizeEol(input.content).replace(/\n$/, "").split("\n");
			lines.splice(input.line - 1, 0, ...inserted);
			const settled = await settle(guard.relative(abs), normalizeEol(original), lines.join("\n") + (trailingNewline ? "\n" : ""));
			const text = settled.text;
			await writeText(abs, eol === "\n" ? text : text.replace(/\n/g, "\r\n"));
			return withCurrentContent(
				`Inserted ${inserted.length} line(s) at line ${input.line} of ${guard.relative(abs)}.${settled.notes.map((n) => `\n${n}`).join("")}`,
				guard.relative(abs),
				text,
				input.line,
				input.line + inserted.length - 1,
			);
		},
	};

	const listFiles: AgentTool<{ path?: string; recursive?: boolean; max_entries?: number }, string> = {
		name: "list_files",
		executionMode: "parallel",
		description: "List files and folders. Folders end with '/'. Skips .git, node_modules and build output.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string", description: "Folder to list, relative to the workspace root ('.' for the root)." },
				recursive: { type: "boolean", description: "List sub-folders too. Defaults to false." },
				max_entries: { type: "integer", minimum: 1, description: "Maximum entries to return. Defaults to 500." },
			},
		},
		async execute(input) {
			const abs = guard.resolve(input.path || ".");
			const limit = input.max_entries ?? 500;
			const entries: string[] = [];
			let truncated = false;
			if (!(await fs.stat(abs).catch(() => undefined))) return `${guard.relative(abs)} does not exist — nothing to list.`;
			for await (const entry of walk(abs, input.recursive ?? false, guard.root)) {
				if (entries.length >= limit) {
					truncated = true;
					break;
				}
				entries.push(guard.relative(entry.path) + (entry.dir ? "/" : ""));
			}
			if (entries.length === 0) return `${guard.relative(abs)} is empty.`;
			let out = entries.join("\n");
			if (truncated) out += `\n... truncated at ${limit} entries.`;
			if (!input.recursive && entries.some((e) => e.endsWith("/")))
				out += `\n(${entries.length} entries — non-recursive; pass recursive: true for the full tree, or a path to drill into a folder.)`;
			return out;
		},
	};

	const searchFiles: AgentTool<
		{ pattern: string; path?: string; regex?: boolean; context_lines?: number; file_glob?: string; max_results?: number },
		string
	> = {
		name: "search_files",
		executionMode: "parallel",
		description: "Search file contents. Returns matching lines as path:line: text.",
		inputSchema: {
			type: "object",
			properties: {
				pattern: { type: "string", description: "Text or regular expression to find." },
				path: { type: "string", description: "Folder to search, relative to the root ('.' for the root). A file path is fine too — it searches within that file." },
				regex: { type: "boolean", description: "Treat pattern as a regular expression. Defaults to false." },
				context_lines: { type: "integer", minimum: 0, description: "Lines of context around each match (shown with '-' instead of ':')." },
				file_glob: { type: "string", description: "Only search files whose path matches this glob, e.g. '**/*.ts'." },
				max_results: { type: "integer", minimum: 1, description: "Maximum matches. Defaults to 100." },
			},
			required: ["pattern"],
		},
		async execute(input) {
			const abs = guard.resolve(input.path || ".");
			// Invalid regex falls back to literal search instead of throwing.
			let matcher: RegExp | undefined;
			if (input.regex) {
				try {
					matcher = new RegExp(input.pattern);
				} catch {
					matcher = undefined;
				}
			}
			const glob = input.file_glob ? globToRegExp(input.file_glob) : undefined;
			const limit = input.max_results ?? 100;
			const ctx = Math.min(20, Math.max(0, Math.floor(input.context_lines ?? 0)));
			const results: string[] = [];
			// Models regularly pass a file where a folder is expected — searching
			// the file directly is what they meant, and beats erroring.
			const rootStat = await fs.stat(abs).catch(() => undefined);
			const source: AsyncIterable<{ path: string; dir: boolean }> | { path: string; dir: boolean }[] = rootStat?.isFile()
				? [{ path: abs, dir: false }]
				: walk(abs, true, guard.root);
			const index = await ignoreIndex();
			for await (const entry of source) {
				if (entry.dir) continue;
				const rel = guard.relative(entry.path);
				if (glob && !glob.test(rel)) continue;
				// Harness session logs are bookkeeping, not workspace content —
				// and already readable in structured form via log_slice. Searching
				// them contaminates investigation with meta-data about prior runs
				// (measured: nano reconstructing mangled plan slugs from JSONL noise).
				if (/^\.kronyx\/harness\//.test(rel)) continue;
				// Secret-looking and gitignored files never contribute matches — a search would print their values.
				if (isSensitivePath(rel, index)) {
					if (rootStat?.isFile()) return `${rel} is a credentials/gitignored file — search results are withheld for it.`;
					continue;
				}
				const stat = await fs.stat(entry.path).catch(() => undefined);
				// Sockets, FIFOs and devices can't be read — skip anything that
				// isn't a regular file (e.g. .devhost's *.sock files).
				if (!stat?.isFile() || stat.size > MAX_FILE_BYTES) continue;
				const buffer = await fs.readFile(entry.path).catch(() => undefined);
				if (!buffer) continue;
				if (buffer.includes(0)) continue;
				const lines = normalizeEol(buffer.toString("utf8")).split("\n");
				const printed = new Set<number>();
				for (let i = 0; i < lines.length; i++) {
					const hit = matcher ? matcher.test(lines[i]) : lines[i].includes(input.pattern);
					if (!hit) continue;
					for (let j = Math.max(0, i - ctx); j <= Math.min(lines.length - 1, i + ctx); j++) {
						if (printed.has(j)) continue;
						printed.add(j);
						results.push(`${rel}:${j + 1}${j === i ? ":" : "-"} ${lines[j].trim().slice(0, 300)}`);
						// Byte budget before match count: context-lined matches in a
						// real workspace blow past any sensible context cost long
						// before 100 matches land (measured: 68k chars on one broad
						// search). Past the budget the right move is narrowing —
						// path, file_glob, a tighter pattern — not more output.
						const size = results.reduce((n, r) => n + r.length, 0);
						if (size >= SEARCH_OUTPUT_BYTES) return `${results.join("\n")}\n... stopped at the output budget — narrow the search (path, file_glob, or a tighter pattern) for the rest.`;
						if (results.length >= limit) return `${results.join("\n")}\n... stopped at ${limit} matches.`;
					}
				}
			}
			return results.length > 0 ? results.join("\n") : "No matches.";
		},
	};

	const memoryWrite: AgentTool<{ fact: string }, string> = {
		name: "memory_write",
		executionMode: "parallel",
		description:
			"Record a durable fact about this project for future runs (build/test commands, conventions, gotchas). Appends to .kronyx/memory/facts.md.",
		inputSchema: {
			type: "object",
			properties: {
				fact: { type: "string", description: "One concise fact to remember." },
			},
			required: ["fact"],
		},
		async execute(input) {
			if (!options.onMemoryFact) return "Memory is unavailable in this environment.";
			// Models send key/value or text shapes too (measured qwen 2m-r2: {key, value} crashed
			// with "Cannot read properties of undefined (reading 'trim')"). Accept the obvious aliases.
			const raw = input as { fact?: unknown; value?: unknown; text?: unknown; content?: unknown; key?: unknown };
			const body = [raw.fact, raw.value, raw.text, raw.content].find((v): v is string => typeof v === "string" && v.trim().length > 0);
			if (!body) throw new Error('memory_write needs {"fact": "<one concise fact>"}');
			const fact = typeof raw.key === "string" && raw.key.trim() && body !== raw.fact ? `${raw.key.trim()}: ${body.trim()}` : body.trim();
			if (isRunSummaryFact(fact)) {
				return "Not recorded — that reads as a run/task summary, not a durable project fact. Save build/test commands, conventions, or gotchas instead.";
			}
			await options.onMemoryFact(fact);
			return "Fact recorded.";
		},
	};

	const runCommand: AgentTool<{ command: string; timeout_seconds?: number }, string> = {
		name: "run_command",
		description:
			"Run a shell command (build, test, install, etc). Executes in the configured sandbox when enabled, else in the workspace root. Returns exit code and output. " +
			"Set timeout_seconds generously for slow work — package installs, builds, test suites can take 5–20 minutes. Do NOT give up on a command just because it is slow.",
		inputSchema: {
			type: "object",
			properties: {
				command: { type: "string", description: "Shell command to run." },
				timeout_seconds: {
					type: "integer",
					minimum: 1,
					maximum: 1800,
					description:
						"Max seconds to wait (default 300, max 1800). Use a higher value for installs/builds (e.g. 600–1200), a lower one for quick checks.",
				},
			},
			required: ["command"],
		},
		async execute(input, ctx) {
			const command = String(input.command ?? "");
			try {
				const out = await runCommandOnce(input, ctx);
				if (!isVerificationCommand(command)) return out;
				// A pass is checked for IDE stubs written while the build ran (confirmJvmPass): those sources were skipped.
				const rerun = () => runCommandOnce(input, ctx).then((o) => ({ ok: true, output: o }), (e: unknown) => ({ ok: false, output: e instanceof Error ? e.message : String(e) }));
				const confirmed = await confirmJvmPass(options.root, rerun);
				if (!confirmed.result) return out;
				if (confirmed.result.ok) return `${confirmed.note}\n${confirmed.result.output}`;
				throw new Error([confirmed.note, confirmed.stubErrors ? `[ERROR] COMPILATION ERROR (reported by the Java language server):\n${confirmed.stubErrors}` : "", confirmed.result.output].filter(Boolean).join("\n"));
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				// A silent failure whose only missing output is a 2>/dev/null discard: run the same command once with
				// the discard removed, so the failure's own message comes back. Not for timeouts, interruptions or
				// commands that did not run, and never for a command that also discards stdout.
				const restored = message.includes(SILENT_HINT_MARK) && !message.includes("timed out") ? withStderrRestored(command) : undefined;
				if (!restored) throw err;
				const rerun = await runCommandOnce({ ...input, command: restored }, ctx).then(
					(out) => `exit 0\n${out.replace(/^exit 0\n?/, "")}`,
					(rerr: unknown) => (rerr instanceof Error ? rerr.message : String(rerr)),
				);
				throw new Error(`${message.replace(SILENT_HINT_MARK, "").trimEnd()}\n[harness: the same command re-run without its 2>/dev/null, so the error is shown]\n${rerun}`);
			}
		},
	};

	/** A build tool that could not download something is tried again, whichever way the command ended (`… || true`). */
	const runCommandOnce = async (input: { command: string; timeout_seconds?: number }, ctx: unknown): Promise<string> => {
		const r = await retryFetch(
			() => runCommandNow(input, ctx).then((text) => ({ text, error: undefined as unknown }), (error: unknown) => ({ text: error instanceof Error ? error.message : String(error), error })),
			(result) => result.text,
			(ctx as { signal?: AbortSignal } | undefined)?.signal,
		);
		if (r.error !== undefined) throw r.error;
		return r.text;
	};

	const runCommandNow = async (input: { command: string; timeout_seconds?: number }, ctx: unknown): Promise<string> => {
					if (options.execCommand) {
				const out = await options.execCommand(input.command);
				if (out !== null) return out;
			}
			const timeout = Math.min(Math.max(input.timeout_seconds ?? 300, 1), 1800) * 1000;
			// A `cd` into a path that does not exist fails before anything runs. Say so plainly: the
			// failure is the path, not the code (eval r18: a mistyped workspace path read as a broken build).
			const missing = missingCdTarget(input.command, options.root);
			if (missing) throw new Error(`${NOT_RUN_MARK} ${missing} does not exist. Nothing ran. The workspace root is ${options.root}: run the command there (drop the cd prefix, or cd into that path).`);
			// Verification must judge the current sources, not IDE-compiled stubs with old errors baked in.
			const purged = isVerificationCommand(input.command) ? purgeIdeStubClasses(options.root) : [];
			// What the line does with its output: files it redirects to are read back into the result, so a
			// command that writes its log to /tmp still shows the log (the path stays in the result too).
			const plan = analyzeShell(input.command);
			// A pipeline fails when any stage fails, not just its last one (pipefail);
			// a failed command throws so callers see it as a failed call, with its output.
			const shell = process.platform === "win32" ? undefined : "/bin/bash";
			const report = shell && options.testResults === "reports" && isVerificationCommand(input.command) ? await reportFor(input.command, options.root) : undefined;
			const script = shell ? `set -o pipefail; ${report?.command ?? input.command}` : input.command;
			const signal = (ctx as { signal?: AbortSignal } | undefined)?.signal;
			const started = Date.now();
			return new Promise((resolve, reject) => {
				// Direct spawn (no wrapper shell) + detached: the child leads its own
				// process group, so stop kills the whole tree (npm → node-gyp →
				// compiler) with one group signal. exec() can't do this — its shell
				// indirection makes child.pid a non-leader, the group kill misses,
				// and an orphaned pipeline holds stdout open forever.
				const child = shell
					? spawn("/bin/bash", ["-c", script], { cwd: options.root, detached: true, env: { ...commandEnv(options.root), PYTHONFAULTHANDLER: "1", ...report?.env } })
					: spawn(script, { cwd: options.root, shell: true });
				let out = "";
				let stopped = false;
				let timedOut = "";
				let settled = false;
				child.stdout?.on("data", (d) => { out += d; });
				child.stderr?.on("data", (d) => { out += d; });
				const killTree = (sig: NodeJS.Signals) => {
					try {
						if (shell && child.pid) process.kill(-child.pid, sig);
						else child.kill(sig);
					} catch {
						try { child.kill(sig); } catch { /* already gone */ }
					}
				};
				// A limit the model gave is its own to judge; without one a silent, idle test run is ended early.
				const endLimit = watchCommand({
					pid: child.pid, root: options.root, limitMs: timeout, early: input.timeout_seconds === undefined && isVerificationCommand(input.command), output: () => out,
					end: (why) => { timedOut = why; if (child.pid) void endTree(child.pid); else killTree("SIGTERM"); },
				});
				if (signal) {
					const onAbort = () => {
						stopped = true;
						// SIGTERM the group first, SIGKILL after a grace period — same
						// escalation as the background-process registry.
						killTree("SIGTERM");
						setTimeout(() => killTree("SIGKILL"), 2_000).unref();
					};
					if (signal.aborted) onAbort();
					else signal.addEventListener("abort", onAbort, { once: true });
				}
				child.on("error", (err) => {
					if (settled) return;
					settled = true;
					void endLimit();
					report?.read("");
					reject(new Error(`spawn failed: ${err.message}`));
				});
				child.on("close", async (rawCode) => {
					if (settled) return;
					settled = true;
					await endLimit();
					// A verification command that prints its own status (`echo "TEST EXIT: $?"`) reports the
					// build's status. The shell's last exit can be a trailing ls or echo that failed (eval
					// v5b: four passing test runs logged as failures), so the printed status is the verdict.
					const code = isVerificationCommand(input.command) ? reportedExit(plan, out, (segment) => isVerificationCommand(segment)) ?? rawCode : rawCode;
					const reported = report?.read(out);
					// The report names failing tests that a filter behind the runner (`| grep`, `| head`) took out of the output.
					const red = !!reported?.run?.failures.length;
					let text = clampCmdOut((reported?.output ?? out).trim());
					text = appendRedirectOutputs(text, plan.redirects, options.root);
					if (purged.length) text = `[harness: removed ${purged.length} IDE-compiled class file(s) with baked-in compile errors before building (${purged.slice(0, 3).join(", ")}${purged.length > 3 ? ", …" : ""}) — the build below reflects current sources]\n${text}`;
					// The failing tests in one form whatever the runner, from its report files where the output leaves the
					// messages out (Gradle, `mvn -q`): a model cannot fix tests it cannot see.
					if (isVerificationCommand(input.command)) text = testSummary(text, { root: options.root, since: started, run: reported?.run });
					if (stopped) {
						// Interruption is not a failure the model should react to — the run
						// is ending. Say what happened honestly and briefly.
						resolve(`interrupted: stop requested — the command was killed.\n${text}`);
						return;
					}
					if (timedOut) {
						reject(new Error(`exit 124\n${timedOut}${text ? `\n${withoutAsking(text)}` : ""}`));
						return;
					}
					// A bare exit code is an information-free failure — models respond to the
					// void by retrying blind variations or repeating themselves. Name the
					// silence and point at the fix so the next attempt produces evidence.
					if (code !== 0 && !text && discardsStderr(input.command)) {
						const rerun = withStderrRestored(input.command) !== undefined;
						text = `${SILENT_HINT_MARK} (no output — the command sends stderr to /dev/null, so its error text was discarded before the harness saw it.${rerun ? " The harness re-runs it once without that discard to show the error." : " Remove the 2>/dev/null to see the error."})`;
					}
					else if (code !== 0 && !text) text = "(no output — the command failed silently: stdout and stderr were both empty. Drop quiet flags like -q, break pipelines into steps, or add echo/verbose output so the failing step shows its error.)";
					// grep-family exit 1 with empty output is a negative RESULT, not a
					// failure: the search ran correctly and matched nothing. Presenting
					// it as a tool error teaches the model to retry blind variations of
					// a question whose honest answer is "no". Exit 2+ stays an error
					// (bad pattern, missing file) — that IS a broken invocation.
					const grepLike = /(?:^|[\s|;&])(?:[a-z-]*grep|rg)\b/.test(input.command);
					// A build/test piped into grep is not a search: the grep filtered away the build's
					// own output, so its exit cannot say whether the build passed (measured qwen 2m-r3:
					// `mvn compile | grep -E "error:"` on a failing compile read as "no matches",
					// closed the compile step, and the real check failed one call later).
					if (!red && code === 1 && !out.trim() && grepLike && isVerificationCommand(input.command)) {
						reject(new Error(`exit 1\n(${FILTER_HID_OUTCOME_NOTE} — the filter hid the build's own output. Run the build/test command without piping it into grep; the harness distills its errors for you.)`));
						return;
					}
					if (!red && code === 1 && !out.trim() && grepLike) {
						resolve("exit 1\n(no matches — the search ran successfully and found nothing. This is a negative result, not an error: the pattern does not occur in the searched input. If you expected hits, re-examine the search itself before retrying: is the pattern what you actually mean, and are you searching the right tree?)");
						return;
					}
					// A reader that had enough closes the pipe, and pipefail then reports the writer. The command did what was asked.
					if (code !== 0 && cutOffByReader(input.command, text)) {
						resolve(`exit 0\n${text}\n(${CUT_OFF_MARK}. Run it without \`head\`: its output comes back whole.)`);
						return;
					}
					if (!red && code === 141 && /\|\s*head\b/.test(input.command)) {
						resolve(`exit 0\n${text}`);
						return;
					}
					const bsdSed = bsdSedInPlaceHint(input.command, text);
					if (bsdSed) text = `${text}\n${bsdSed}`;
					const stoppedAt = code !== 0 ? chainStoppedBeforeVerification(input.command, text) : undefined;
					if (stoppedAt) text = `${text}\n(${CHAIN_STOPPED_MARK} (${stoppedAt} failed), so this result says nothing about the build. Fix that command, or run the build on its own.)`;
					const program = code !== 0 && !stoppedAt ? programFailedAfterBuild(input.command, text) : undefined;
					if (program) text = `${text}\n(${PROGRAM_FAILED_MARK} (${program}, exit ${code ?? 1}). The output above is that program's own, not a compile error: the code compiles. Compare it with what the request says the program should print or exit with.)`;
					// The command itself was wrong (a phase, an option, a class name): nothing was built or run, and that says why.
					const usage = code !== 0 && !stoppedAt && !program ? explainFailure(text, "command") : undefined;
					if (usage) text = `${text}\n(${usage})`;
					if (code !== 0) reject(new Error(`exit ${code ?? 1}\n${text}`));
					else resolve(`exit 0\n${text}`);
				});
			});
	};

	const undoStack = new Map<string, (string | null)[]>();

	interface FileEditorInput {
		command: "view" | "create" | "str_replace" | "insert" | "undo_edit" | "symbols" | "replace_function";
		path: string;
		file_text?: string;
		old_str?: string;
		new_str?: string;
		/** Aliases tolerated because edit_file uses these names — models mix the two schemas. */
		old_text?: string;
		new_text?: string;
		name?: string;
		insert_line?: number;
		view_range?: [number, number];
	}

	const SYMBOL_RE =
		/^\s*(?:export\s+|async\s+|static\s+|public\s+|private\s+|protected\s+|abstract\s+|const\s+|let\s+|var\s+)*\s*(?:function\s+|async\s+function\s+|class\s+|interface\s+|type\s+|enum\s+|struct\s+|def\s+|func\s+|impl\s+|fn\s+|const\s+|let\s+|var\s+|public\s+|private\s+|func\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*(?:\(|=|:|\{|\s*=>\s*)/;

	/** Find the declaration line index and end index of a named block (brace- or indent-scoped). */
	const findSymbolBlock = (lines: string[], name: string): { start: number; end: number } | null => {
		const decl = lines.findIndex((l) => {
			const m = l.match(SYMBOL_RE);
			return m?.[1] === name;
		});
		if (decl < 0) return null;
		const line = lines[decl];
		// Brace-scoped: count { } from decl line until balanced close.
		const braceDelta = (s: string) => s.replace(/['"`].*?['"`]/g, "").split("").reduce((n, c) => n + (c === "{" ? 1 : c === "}" ? -1 : 0), 0);
		if (line.includes("{")) {
			let depth = 0;
			for (let i = decl; i < lines.length; i++) {
				depth += braceDelta(lines[i]);
				if (depth <= 0 && i > decl) return { start: decl, end: i };
			}
			return { start: decl, end: lines.length - 1 };
		}
		// Indent-scoped (Python/YAML): ends at first non-blank line with indent ≤ decl indent.
		const indent = line.match(/^\s*/)?.[0].length ?? 0;
		let end = decl;
		for (let i = decl + 1; i < lines.length; i++) {
			const l = lines[i];
			if (l.trim() === "") { end = i; continue; }
			const ind = l.match(/^\s*/)?.[0].length ?? 0;
			if (ind <= indent) break;
			end = i;
		}
		return { start: decl, end };
	};

	const fileEditor: AgentTool<FileEditorInput, string> = {
		name: "file_editor",
		description:
			"Unified file editor. Commands: view (numbered lines, optional view_range), create (new file; fails if exists), " +
			"str_replace (exact unique match old_str→new_str), insert (new_str after insert_line), undo_edit (restore last write), " +
			"symbols (list function/class/type declarations with line numbers), replace_function (replace a named function/class block with new_str). " +
			"Prefer this over raw edit_file for structured edits.",
		inputSchema: {
			type: "object",
			properties: {
				command: { type: "string", enum: ["view", "create", "str_replace", "insert", "undo_edit", "symbols", "replace_function"] },
				path: { type: "string", description: "Path relative to workspace root." },
				file_text: { type: "string", description: "Full content for create." },
				old_str: { type: "string", description: "Exact text to replace (str_replace)." },
				new_str: { type: "string", description: "Replacement text (str_replace/insert/replace_function)." },
				name: { type: "string", description: "Symbol name (replace_function)." },
				insert_line: { type: "integer", description: "Insert after this line (1-based; 0 = top of file)." },
				view_range: { type: "array", items: { type: "integer" }, description: "[start, end] line range (view)." },
			},
			required: ["command", "path"],
		},
		async execute(input) {
			const abs = guard.resolve(input.path);
			const cmd = input.command;
			const snapshot0 = async () => {
				const stack = undoStack.get(abs) ?? [];
				stack.push((await exists(abs)) ? await readText(abs) : null);
				undoStack.set(abs, stack);
			};
			// edit_file-shaped input ({path, edits}) — the tools are offered together
			// and models mix the schemas. Apply the edits as sequential str_replaces
			// rather than failing the call over a missing command field.
			if ((cmd as unknown) === undefined || cmd === null) {
				const raw = (input as unknown as { edits?: unknown }).edits;
				const edits = typeof raw === "string" ? (salvageJson(raw) ?? salvageJson(repairInteriorQuotes(raw))) : raw;
				if (Array.isArray(edits) && edits.length) {
					const original = await readText(abs);
					const eol = original.includes("\r\n") ? "\r\n" : "\n";
					let text = normalizeEol(original);
					const report: string[] = [];
					const skipped: string[] = [];
					const editedLines: number[] = [];
					await snapshot0();
					for (const [index, edit] of edits.entries()) {
						try {
							const e = edit as { old_text?: string; new_text?: string; old_str?: string; new_str?: string };
							let oldText = normalizeEol(e.old_text ?? e.old_str ?? "");
							let newText = normalizeEol(e.new_text ?? e.new_str ?? "");
							if (!oldText.trim()) throw new Error(`Edit ${index + 1}: old_text is empty — pass the exact text to replace.`);
							const noReplacement = missingReplacement(`Edit ${index + 1}`, e as Record<string, unknown>, oldText);
							if (noReplacement) throw new Error(noReplacement);
							const elided = elidedMessage("new_text", newText, oldText);
					if (elided) throw new Error(`Edit ${index + 1}: ${elided}`);
					if (oldText === newText) throw new Error(identicalEdit(`Edit ${index + 1}`, guard.relative(abs), text, oldText));
							let matches = findMatches(text, oldText);
							let repairNote = "";
							if (matches.length === 0) {
								const repaired = repairContext(text, oldText, newText);
								if (repaired) {
									oldText = repaired.oldText;
									newText = repaired.newText;
									matches = findMatches(text, oldText);
									repairNote = ` ${repaired.note}`;
								}
							}
							if (matches.length === 0) throw new Error(noMatchMessage(`Edit ${index + 1}`, guard.relative(abs), text, oldText, newText));
							const picked = matches.length > 1 && /\w/.test(oldText) ? new WantedLines(guard.root, guard.relative(abs), text).pick(text, matches) : undefined;
							if (picked) { matches = [picked.match]; repairNote += pickedNote(picked); }
							if (matches.length > 1) throw new Error(ambiguousMessage(`Edit ${index + 1}`, oldText, matches.length) ?? `Edit ${index + 1}: old_text matches ${matches.length} places — add surrounding lines to make it unique.`);
							const m = matches[0]!;
							const reading = await cutReading(guard.relative(abs), text, matches, oldText, newText);
							if (reading) { m.end = reading.end; repairNote += reading.note; }
							const cutNote = reading ? () => "" : checkCutAtQuote(text, matches, oldText, newText, `Edit ${index + 1}`);
							const replacement =
								replacementFor(m, text.slice(m.start, m.end), oldText, newText);
							text = text.slice(0, m.start) + replacement + text.slice(m.end);
							report.push(`Edit ${index + 1}: replaced at line ${lineNumberAt(text, m.start)} (${m.strategy}).${repairNote}${cutNote(text)}`);
							editedLines.push(lineNumberAt(text, m.start));
						} catch (err) {
							skipped.push(`Edit ${index + 1} NOT applied: ${err instanceof Error ? err.message : String(err)}`);
						}
					}
					if (report.length === 0) throw new Error(editFailures(skipped, false));
					const edited = text;
					const settled = await settle(guard.relative(abs), normalizeEol(original), edited, (trial) => bracketDamage(guard.relative(abs), normalizeEol(original), edited, labelledNewTexts(edits), trial));
					text = settled.text;
					assertWritable(abs);
					await writeText(abs, eol === "\n" ? text : text.replace(/\n/g, "\r\n"));
					const syntax = [...settled.notes, ...syntaxFactsFor(guard.relative(abs), text)];
					const tail = (skipped.length ? `\n${editFailures(skipped, true)}\nRe-issue only the edits that were not applied, copying old_text from the current text below.` : "") + (syntax.length ? `\n${syntax.join("\n")}` : "");
					return withCurrentContent(
						`Edited ${guard.relative(abs)}: applied ${editedLines.length} of ${edits.length} edits.\n${report.join("\n")}${tail}`,
						guard.relative(abs),
						text,
						Math.min(...editedLines),
						Math.max(...editedLines),
					);
				}
				const keys = Object.keys(input as object).filter((k) => (input as unknown as Record<string, unknown>)[k] != null).join(", ");
				throw new Error(`file_editor needs a command (view/create/str_replace/insert/symbols/replace_function/undo_edit) — received keys: ${keys || "none"}. For multi-edit input pass edit_file instead.`);
			}
			const snapshot = async () => {
				const stack = undoStack.get(abs) ?? [];
				stack.push((await exists(abs)) ? await readText(abs) : null);
				undoStack.set(abs, stack);
			};
			switch (cmd) {
				case "view": {
					const text = normalizeEol(await readText(abs));
					const secret = secretFileStub(guard.relative(abs), text, await ignoreIndex());
					if (secret) return secret;
					const lines = text.split("\n");
					const [s, e] = input.view_range ?? [1, lines.length];
					const start = Math.max(1, s);
					const end = Math.min(lines.length, e);
					if (end >= start) noteView(views, guard.relative(abs), text, start, end);
					return lines
						.slice(start - 1, end)
						.map((l, i) => `${start + i}| ${l}`)
						.join("\n");
				}
				case "symbols": {
					const text = normalizeEol(await readText(abs));
					const secret = secretFileStub(guard.relative(abs), text, await ignoreIndex());
					if (secret) return secret;
					const lines = text.split("\n");
					const out: string[] = [];
					lines.forEach((l, i) => {
						const m = l.match(SYMBOL_RE);
						if (m?.[1] && !/^(if|for|while|return|new|else|switch|catch|await|yield|import|from)$/.test(m[1]))
							out.push(`${i + 1}| ${l.trim().slice(0, 120)}`);
					});
					return out.length ? out.join("\n") : "No declarations found.";
				}
				case "create": {
					if (await exists(abs)) {
						// Measured live (qwen r10): the model created a file, lost track of it,
						// and re-attempted create twice more — the bare "use str_replace" error
						// taught it nothing about the actual situation, and it eventually
						// routed around the refusal with a wholesale write_file anyway. The
						// error is the one guaranteed touchpoint, so it carries the facts the
						// tool can prove (the file has real content, N lines) and maps intent
						// to the correct verb for BOTH editing paradigms this toolset offers.
						const existing = normalizeEol(await readText(abs));
						const lines = existing.split("\n").length;
						throw new Error(
							`${guard.relative(abs)} already exists (${lines} lines of real content) — a file cannot be created twice. To replace it entirely, use write_file. To change it surgically, use str_replace (or edit_file) — preferred: whole-file rewrites of working code are checkpointed.`,
						);
					}
					assertWritable(abs);
					await snapshot();
					await writeText(abs, normalizeEol(input.file_text ?? ""));
					return `Created ${guard.relative(abs)}`;
				}
				case "str_replace": {
					// Batch-edits salvage: models trained on multi-edit conventions emit
					// edits: [{old_text|old_str, new_text|new_str}, …] instead of top-level
					// old_str/new_str. The intent is complete and unambiguous — refusing it
					// produced a production impasse (5 identical refusals in one run, the
					// error text meaningless to a model that believes it IS passing old/new).
					// Apply each edit in sequence against the evolving text; a failure
					// names its index and the file stays unchanged.
					const editsRaw = (input as unknown as { edits?: unknown }).edits;
					if (!input.old_str && !input.old_text && Array.isArray(editsRaw) && editsRaw.length > 0) {
						let text = normalizeEol(await readText(abs));
						const before = text;
						const report: string[] = [];
						const skipped: string[] = [];
						const editedLines: number[] = [];
						for (let i = 0; i < editsRaw.length; i++) {
							try {
								const entry = editsRaw[i] as Record<string, unknown>;
								let oldE = normalizeEol((entry.old_str ?? entry.old_text ?? "") as string);
								let newE = normalizeEol((entry.new_str ?? entry.new_text ?? "") as string);
								if (!oldE) throw new Error(`edits[${i}] has no old_text/old_str — each entry needs the exact text to replace and its replacement.`);
								const noReplacement = missingReplacement(`edits[${i}]`, entry, oldE);
								if (noReplacement) throw new Error(noReplacement);
								let matches = findMatches(text, oldE);
								let repairNote = "";
								if (matches.length === 0) {
									const repaired = repairContext(text, oldE, newE);
									if (repaired) {
										oldE = repaired.oldText;
										newE = repaired.newText;
										matches = findMatches(text, oldE);
										repairNote = ` ${repaired.note}`;
									}
								}
								if (matches.length === 0)
									throw new Error(`edits[${i}] matched nothing in ${guard.relative(abs)}. ` + noMatchMessage("str_replace", guard.relative(abs), text, oldE));
								const picked = matches.length > 1 && /\w/.test(oldE) ? new WantedLines(guard.root, guard.relative(abs), text).pick(text, matches) : undefined;
								if (picked) { matches = [picked.match]; repairNote += pickedNote(picked); }
								if (matches.length > 1 && matches[0].strategy === "exact") throw new Error(`edits[${i}] matched ${matches.length} locations — add more surrounding context.`);
								const match = matches[0];
								const reading = await cutReading(guard.relative(abs), text, matches.slice(0, 1), oldE, newE);
								if (reading) { match.end = reading.end; repairNote += reading.note; }
								const cutNote = reading ? () => "" : checkCutAtQuote(text, matches.slice(0, 1), oldE, newE, `edits[${i}]`);
								const replacement = replacementFor(match, text.slice(match.start, match.end), oldE, newE);
								text = text.slice(0, match.start) + replacement + text.slice(match.end);
								report.push(`edits[${i}]: replaced (${match.strategy}).${repairNote}${cutNote(text)}`);
								editedLines.push(lineNumberAt(text, match.start));
							} catch (err) {
								skipped.push(`edits[${i}] NOT applied: ${err instanceof Error ? err.message : String(err)}`);
							}
						}
						if (report.length === 0) throw new Error(`the file is unchanged (no edits written). ${editFailures(skipped, false)}`);
						const edited = text;
						const settled = await settle(guard.relative(abs), before, edited, (trial) => bracketDamage(guard.relative(abs), before, edited, labelledNewTexts(editsRaw, (i) => `edits[${i}]`), trial));
						text = settled.text;
						const fixedNote = settled.notes.map((n) => ` ${n}`).join("");
						assertWritable(abs);
						await snapshot();
						await writeText(abs, text);
						const tail = skipped.length ? `\n${editFailures(skipped, true)}\nRe-issue only the edits that were not applied, copying old_text from the current text below.` : "";
						return withCurrentContent(
							`Edited ${guard.relative(abs)} — applied ${report.length} of ${editsRaw.length} replacement(s) in sequence.${fixedNote}${tail}`,
							guard.relative(abs),
							text,
							Math.min(...editedLines),
							Math.max(...editedLines),
						);
					}
					const text = normalizeEol(await readText(abs));
					let oldText = normalizeEol(input.old_str ?? input.old_text ?? "");
					if (!oldText) {
						const keys = Object.keys(input as object).filter((k) => (input as unknown as Record<string, unknown>)[k] != null).join(", ");
						throw new Error(`old_str is empty or missing (received keys: ${keys || "none"}) — pass the exact text to replace as old_str, and its replacement as new_str.`);
					}
					let matches = findMatches(text, oldText);
					let newText = normalizeEol(input.new_str ?? input.new_text ?? "");
					let repairNote = "";
					if (matches.length === 0) {
						const repaired = repairContext(text, oldText, newText);
						if (repaired) {
							oldText = repaired.oldText;
							newText = repaired.newText;
							matches = findMatches(text, oldText);
							repairNote = ` ${repaired.note}`;
						}
					}
					if (matches.length === 0)
						throw new Error(
							noMatchMessage("str_replace", guard.relative(abs), text, oldText) +
								` Next: view the region, retry with exact text; or replace_function "${input.name ?? "<name>"}" for a whole-function swap; or write_file for a full rewrite.`,
						);
					const picked = matches.length > 1 && /\w/.test(oldText) ? new WantedLines(guard.root, guard.relative(abs), text).pick(text, matches) : undefined;
					if (picked) { matches = [picked.match]; repairNote += pickedNote(picked); }
					if (matches.length > 1 && matches[0].strategy === "exact")
						throw new Error(
							`old_str matched ${matches.length} locations — add more surrounding context, or split into separate str_replace calls.`,
						);
					const match = matches[0];
					const reading = await cutReading(guard.relative(abs), text, matches.slice(0, 1), oldText, newText);
					if (reading) { match.end = reading.end; repairNote += reading.note; }
					const cutNote = reading ? () => "" : checkCutAtQuote(text, matches.slice(0, 1), oldText, newText, "str_replace");
					const replacement = replacementFor(match, text.slice(match.start, match.end), oldText, newText);
					const edited = text.slice(0, match.start) + replacement + text.slice(match.end);
					const settled = await settle(guard.relative(abs), text, edited, (trial) => bracketDamage(guard.relative(abs), text, edited, [{ label: "str_replace", newText, oldText }], trial));
					const next = settled.text;
					repairNote += settled.notes.map((n) => ` ${n}`).join("");
					assertWritable(abs);
					await snapshot();
					await writeText(abs, next);
					return withCurrentContent(
						`Edited ${guard.relative(abs)} (lines ${lineNumberAt(text, match.start)}+).${repairNote}${cutNote(next)}`,
						guard.relative(abs),
						next,
						lineNumberAt(next, match.start),
						lineNumberAt(next, match.start + replacement.length),
					);
				}
				case "insert": {
					const text = normalizeEol(await readText(abs));
					const lines = text.split("\n");
					const at = Math.max(0, Math.min(lines.length, input.insert_line ?? lines.length));
					assertWritable(abs);
					await snapshot();
					const insertedCount = (input.new_str ?? "").split("\n").length;
					lines.splice(at, 0, ...(input.new_str ?? "").split("\n"));
					const next = lines.join("\n");
					await writeText(abs, next);
					return withCurrentContent(
						`Inserted after line ${at} in ${guard.relative(abs)}`,
						guard.relative(abs),
						next,
						at + 1,
						at + insertedCount,
					);
				}
				case "replace_function": {
					const text = normalizeEol(await readText(abs));
					const lines = text.split("\n");
					const block = findSymbolBlock(lines, input.name ?? "");
					if (!block)
						throw new Error(
							`No declaration named "${input.name}" in ${guard.relative(abs)} — run file_editor symbols to list declarations, or fall back to str_replace with the exact text.`,
						);
					assertWritable(abs);
					await snapshot();
					const indent = lines[block.start].match(/^\s*/)?.[0] ?? "";
					const replacement = (input.new_str ?? "")
						.split("\n")
						.map((l) => (l.trim() ? indent + l.replace(/^\s+/, "") : l))
						.join("\n");
					lines.splice(block.start, block.end - block.start + 1, replacement);
					await writeText(abs, lines.join("\n"));
					return `Replaced ${input.name} (lines ${block.start + 1}-${block.end + 1}) in ${guard.relative(abs)}`;
				}
				case "undo_edit": {
					const stack = undoStack.get(abs);
					if (!stack?.length) throw new Error(`Nothing to undo for ${guard.relative(abs)}.`);
					const prev = stack.pop()!;
					assertWritable(abs);
					if (prev === null) {
						await fs.rm(abs, { force: true });
						options.onFileChanged?.(abs, "modified", { added: 0, removed: 0, diff: "" });
						return `Undid creation of ${guard.relative(abs)}`;
					}
					await writeText(abs, prev);
					return `Undid last edit in ${guard.relative(abs)}`;
				}
				default:
					throw new Error(`Unknown command "${cmd}" — valid commands: view, create, str_replace, insert, undo_edit, symbols, replace_function.`);
			}
		},
	};

	const undoEdit: AgentTool<{ path: string }, string> = {
		...UNDO_SPEC,
		async execute(input) {
			const abs = guard.resolve(input.path);
			assertWritable(abs);
			const rel = guard.relative(abs);
			const undone = history.undo(rel, (await exists(abs)) ? await readText(abs) : null);
			if ("problem" in undone) throw new Error(undone.problem);
			if (undone.text === null) {
				options.onBeforeWrite?.(abs, await readText(abs));
				await fs.rm(abs, { force: true });
				options.onFileChanged?.(abs, "modified", { added: 0, removed: 0, diff: "" });
				return undone.note;
			}
			await writeText(abs, undone.text, true);
			return withCurrentContent(undone.note, rel, normalizeEol(undone.text));
		},
	};

	const savePlan: AgentTool<{ content: string; slug?: string; path?: string }, string> = {
		name: "save_plan",
		description:
			"Save a plan/deliverable document as a markdown file (default <planDir>/<slug>.md, planDir defaults to plans/). " +
			"In Plan mode it ends the planning phase; in other modes it asks for approval like any write. Use it whenever a run's output is a plan or report meant to be kept and tracked in git.",
		inputSchema: {
			type: "object",
			properties: {
				content: { type: "string", description: "The plan as markdown: summary, numbered steps, files to modify, verification." },
				slug: { type: "string", description: "Optional filename slug for the plan file (no extension)." },
				path: { type: "string", description: "Optional explicit workspace-relative path override (e.g. plans/tool-audit.md)." },
			},
			required: ["content"],
		},
		async execute(input) {
			// Models sometimes pass a path ("plans/foo.md") instead of a slug —
		// strip directory components and any markdown extension BEFORE sanitizing,
		// or the separators become literal dashes and the extension doubles.
		// No slug given: derive it from the document's own first heading — the
		// rewrite-after-refusal often drops the slug, and a literal "plan.md"
		// default invisibly overwrites whatever was there before.
		const heading = /\n?#\s+(.+)/.exec(input.content ?? "")?.[1] ?? "";
		const fallback = heading.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "plan";
		const rawSlug = (input.slug || fallback).split("/").pop()!.replace(/\.(md|markdown)$/i, "");
		const slug = rawSlug.replace(/[^\w-]+/g, "-").slice(0, 60) || "plan";
			const rel = (typeof input.path === "string" && input.path.trim())
				? input.path.trim().replace(/^\/+/, "")
				: `${(options.planDir?.() ?? "plans").replace(/\/+$/, "")}/${slug}.md`;
			const abs = path.resolve(options.root, rel);
			if (!abs.startsWith(path.resolve(options.root) + path.sep)) return `save_plan: "${rel}" is outside the workspace.`;
			await fs.mkdir(path.dirname(abs), { recursive: true });
			await fs.writeFile(abs, input.content, "utf8");
			options.onFileChanged?.(abs, (await exists(abs)) ? "modified" : "created", { added: 0, removed: 0, diff: "" });
			return `Plan saved to ${rel}`;
		},
	};

	// One default for reads AND writes — save_plan writes to "plans" when the
	// host doesn't override, so reads must look there too. (They historically
	// defaulted to .kronyx/plans, which made saved plans invisible to
	// read_plan/list_plans whenever the host didn't configure planDir.)
	const plansDir = (): string => path.join(options.root, (options.planDir?.() ?? "plans").replace(/\/+$/, ""));
	const listPlans: AgentTool<Record<string, never>, string> = {
		name: "list_plans",
		description: "List plans saved earlier — slugs, one per line. Read one with read_plan.",
		inputSchema: { type: "object", properties: {} },
		async execute() {
			const names = await fs.readdir(plansDir()).catch(() => [] as string[]);
			const slugs = names.filter((n) => n.endsWith(".md")).map((n) => n.slice(0, -3));
			return slugs.length ? slugs.join("\n") : "No saved plans.";
		},
	};
	const readPlan: AgentTool<{ slug: string }, string> = {
		name: "read_plan",
		description: "Read a plan saved earlier (see list_plans for slugs). Returns the plan markdown.",
		inputSchema: {
			type: "object",
			properties: { slug: { type: "string", description: "Plan slug, e.g. from list_plans." } },
			required: ["slug"],
		},
		async execute(input) {
			// Same normalization as save_plan, in the same order: strip path
			// components and extension first — models construct slugs from the
			// file paths they have seen, and the save side forgives it already.
			const raw = String(input.slug ?? "").split("/").pop()!.replace(/\.(md|markdown)$/i, "");
			const slug = raw.replace(/[^\w-]+/g, "-").slice(0, 60);
			if (!slug) return "read_plan: a slug is required.";
			const content = await fs.readFile(path.join(plansDir(), `${slug}.md`), "utf8").catch(() => null);
			return content ?? `No plan named "${slug}".`;
		},
	};

	return [readFile, writeFile, editFile, replaceLines, undoEdit, appendFile, insertLines, listFiles, searchFiles, memoryWrite, runCommand, fileEditor, savePlan, listPlans, readPlan];
}

/** A leading `cd <dir> &&` whose directory does not exist, resolved against the workspace root. */
/** Reads back the files a command redirected to (bounded tail). Paths are kept as written; nothing is stripped. */
function appendRedirectOutputs(text: string, redirects: readonly RedirectTarget[], root: string): string {
	const seen = new Set<string>();
	let out = text;
	for (const r of redirects) {
		if (seen.has(r.path) || r.path.startsWith("/dev/") || r.path === "-") continue;
		seen.add(r.path);
		const full = path.isAbsolute(r.path) ? r.path : path.join(root, r.path);
		try {
			const body = fsSync.readFileSync(full, "utf8");
			const lines = body.split("\n");
			const tail = lines.slice(-40).join("\n").slice(-4000);
			out += `\n\n[output file ${r.path}: ${lines.length} line(s); last lines follow]\n${tail}`;
		} catch {
			out += `\n\n[output file ${r.path}: not found after the command ran]`;
		}
	}
	return out;
}

function missingCdTarget(command: string, root: string): string | undefined {
	const m = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|(\S+?))\s*(?:&&|;)/.exec(command);
	const target = m?.[1] ?? m?.[2] ?? m?.[3];
	if (!target || target === "-") return undefined;
	return fsSync.existsSync(path.resolve(root, target)) ? undefined : target;
}

/** The first line where old_text departs from the closest region of the file, with both texts quoted. */
function firstDifference(text: string, oldText: string): string {
	const region = mostSimilarRegion(text, oldText);
	if (!region) return "";
	const oldLines = oldText.split("\n");
	while (oldLines.length && !oldLines[0]!.trim()) oldLines.shift();
	while (oldLines.length && !oldLines.at(-1)!.trim()) oldLines.pop();
	if (!oldLines.length) return "";
	const all = text.split("\n");
	// Align old_text against a window around the most similar region, line by line (trimmed), with a longest
	// common subsequence. The old fixed-offset walk named the wrong line whenever old_text skipped more than one
	// line, had a different number of blank lines, or stopped partway through a line (nemotron ab2 A/B: "package …
	// is not in the file" about a line at line 5, because old_text then skipped a 6-line javadoc block).
	const from = Math.max(0, region.startLine - 1 - 15);
	const to = Math.min(all.length, region.startLine - 1 + oldLines.length + 40);
	const win = all.slice(from, to).map((l) => l.trim());
	const old = oldLines.map((l) => l.trim());
	const n = old.length;
	const m = win.length;
	const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
	for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = old[i] === win[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
	const pairs: Array<[number, number]> = [];
	for (let i = 0, j = 0; i < n && j < m; ) {
		if (old[i] === win[j] && dp[i]![j] === dp[i + 1]![j + 1]! + 1) { pairs.push([i, j]); i++; j++; }
		else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
		else j++;
	}
	// A match that ties with the next file line slides forward to it (old_text's `}` matched the `}` one line above the
	// one it meant, then "left out" the line it meant: ab2-minimal-r2 seq 115).
	for (let changed = true; changed; ) {
		changed = false;
		for (let k = pairs.length - 2; k >= 0; k--) {
			const [i, j] = pairs[k]!;
			const [ni, nj] = pairs[k + 1]!;
			if (ni === i + 1 && nj > j + 1 && win[j] && win[nj - 1] === win[j]) { pairs[k] = [i, nj - 1]; changed = true; }
		}
	}
	// A run of matched blank lines with no text in it is no anchor (a blank line of old_text "matched" the blank line
	// after the line old_text broke off in: ab2-full-r3 seq 67).
	for (let k = 0; k < pairs.length; ) {
		let e = k;
		while (e + 1 < pairs.length && pairs[e + 1]![0] === pairs[e]![0] + 1 && pairs[e + 1]![1] === pairs[e]![1] + 1) e++;
		if (pairs.slice(k, e + 1).every(([i]) => !old[i])) pairs.splice(k, e - k + 1);
		else k = e + 1;
	}
	// Text with backslashes is quoted as written: JSON quoting doubles each one, so the message showed `\\([^)]+\\)` beside
	// the file's raw `\([^)]+\)` (nemotron adv-v10-plan-r28 T35, a regex line).
	const q = (s: string | undefined) => {
		const t = (s ?? "<missing>").slice(0, 160);
		return t.includes("\\") && !t.includes("`") ? `\`${t}\`` : JSON.stringify(t);
	};
	const fileLine = (j: number) => from + j + 1;
	const lineRange = (a: number, b: number) => (a === b ? `line ${a}` : `lines ${a}-${b}`);
	const quoteFile = (j0: number, j1: number) => {
		const shown = all.slice(from + j0, from + j1).filter((l) => l.trim()).slice(0, 3).map((l) => q(l));
		const more = all.slice(from + j0, from + j1).filter((l) => l.trim()).length - shown.length;
		return shown.length ? `: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}` : " (blank)";
	};
	const matched = (k: number) => {
		const [i, j] = pairs[k]!;
		let a = k;
		while (a > 0 && pairs[a - 1]![0] === pairs[a]![0] - 1 && pairs[a - 1]![1] === pairs[a]![1] - 1) a--;
		return `old_text ${lineRange(pairs[a]![0] + 1, i + 1)} ${pairs[a]![0] === i ? "matches" : "match"} ${lineRange(fileLine(pairs[a]![1]), fileLine(j))} of the file`;
	};
	// One old_text line against one file line: where they differ, by column and characters.
	const lineDiff = (oi: number, fj: number) => {
		const o = oldLines[oi]!.trim();
		const f = all[from + fj]!.trim();
		const at = fileLine(fj);
		const escaping = backslashDifference(o, f);
		if (escaping) {
			// A later line that differs in content is named too, so fixing the backslashes is not a second miss.
			let also = "";
			for (let k = oi + 1; k < n; k++) {
				const ol = old[k]!;
				const fl = (all[from + fj + k - oi] ?? "").trim();
				if (ol === fl || backslashDifference(ol, fl)) continue;
				also = ` old_text line ${k + 1} also differs from line ${at + k - oi} of the file: ${q(oldLines[k])} vs ${q(all[from + fj + k - oi])}.`;
				break;
			}
			return `old_text line ${oi + 1} and line ${at} of the file differ only in backslashes: before \`${escaping.next}\` the file has ${escaping.file} backslash${escaping.file === 1 ? "" : "es"} and your old_text has ${escaping.old}. The file's line ${at}, exactly as written:\n${all[from + fj]}\nCopy the backslashes exactly as the file has them, or use replace_lines with line ${at} so the old text does not need copying.${also}`;
		}
		if (oi === n - 1 && f.startsWith(o)) return `old_text ends partway through line ${at} of the file: its last line is ${q(o)}, the file's line is ${q(f)}. old_text must end at the end of a line: copy line ${at} whole.`;
		let p = 0;
		while (p < o.length && p < f.length && o[p] === f[p]) p++;
		let e = 0;
		while (e < o.length - p && e < f.length - p && o[o.length - 1 - e] === f[f.length - 1 - e]) e++;
		const mine = o.slice(p, o.length - e);
		const theirs = f.slice(p, f.length - e);
		const context = f.slice(Math.max(0, p - 20), p);
		const what = !mine ? `the file has ${q(theirs)} that your old_text leaves out` : !theirs ? `your old_text has ${q(mine)} that the file does not` : `your old_text has ${q(mine)} where the file has ${q(theirs)}`;
		return `old_text line ${oi + 1} differs from line ${at} of the file${context ? ` after ${q(context)}` : ""} (column ${p + 1 + (all[from + fj]!.length - all[from + fj]!.trimStart().length)}): ${what}. The file's line ${at}, exactly as written:\n${all[from + fj]}`;
	};
	// Which part old_text lines a..b are, against file lines c..d, between two matched stretches.
	const gap = (oa: number, ob: number, fa: number, fb: number, k: number): string => {
		const before = k > 0 ? `${matched(k - 1)}, then ` : "";
		const oldBlank = old.slice(oa, ob).every((l) => !l);
		const fileBlank = win.slice(fa, fb).every((l) => !l);
		if (ob - oa > 0 && fb - fa > 0 && oldBlank && fileBlank) return `${before}old_text has ${ob - oa} blank line${ob - oa === 1 ? "" : "s"} where the file has ${fb - fa} (${lineRange(fileLine(fa), fileLine(fb - 1))}). Blank lines count: copy them as the file has them.`;
		if (ob === oa) {
			const cont = fb < m ? `, and continues with line ${fileLine(fb)}` : "";
			if (fb - fa === 1) return `${before}old_text leaves out line ${fileLine(fa)} of the file, ${q(all[from + fa])}, between its lines ${oa} and ${oa + 1}.`;
			return `${before}old_text leaves out ${lineRange(fileLine(fa), fileLine(fb - 1))} of the file${quoteFile(fa, fb)}${cont}.`;
		}
		if (fb === fa) {
			const blank = oldBlank ? `, all blank: the file has no blank line there` : "";
			return `${before}old_text ${ob - oa === 1 ? `line ${oa + 1}, ${q(oldLines[oa])}, is` : `lines ${oa + 1}-${ob} are`} not in the file${blank}${fb < m ? `: the file continues with line ${fileLine(fb)}, ${q(all[from + fb])}` : ""}.`;
		}
		// Both sides differ: compare the first non-blank line of each.
		const oi = old.slice(oa, ob).findIndex((l) => l) + oa;
		const fj = win.slice(fa, fb).findIndex((l) => l) + fa;
		if (oi >= oa && fj >= fa) return `${before}${lineDiff(oi, fj)}`;
		return `${before}old_text ${lineRange(oa + 1, ob)} differ from ${lineRange(fileLine(fa), fileLine(fb - 1))} of the file.`;
	};
	// Similar enough to name a place: the offset comparison, or half of old_text's lines aligned.
	const textLines = old.filter((l) => l).length;
	if (region.score <= 0.5 && pairs.filter(([i]) => old[i]).length * 2 < textLines) return "";
	// No line matches exactly (every line differs a little): compare old_text's first line with the most similar line.
	if (!pairs.length) return lineDiff(0, region.startLine - 1 - from);
	for (let k = 0; k <= pairs.length; k++) {
		const [pi, pj] = k > 0 ? pairs[k - 1]! : [-1, -1];
		if (k === pairs.length) {
			// After the last match: old_text lines left over.
			if (pi + 1 >= n) return "";
			const next = win.slice(pj + 1).findIndex((l) => l) + pj + 1;
			const oi = old.slice(pi + 1).findIndex((l) => l) + pi + 1;
			if (next > pj && oi > pi && (old[oi]!.length >= 3 || n - oi === 1)) {
				// The whole blank run before it: from the last matched line with text.
				let t = k - 1;
				while (t > 0 && !old[pairs[t]![0]]) t--;
				const [ti, tj] = pairs[t]!;
				const oldBlanks = oi - ti - 1;
				const fileBlanks = next - tj - 1;
				const blanks = oldBlanks !== fileBlanks ? ` Before it, old_text has ${oldBlanks} blank line${oldBlanks === 1 ? "" : "s"} where the file has ${fileBlanks}: copy them as the file has them.` : "";
				return `${k > 0 ? `${matched(k - 1)}, then ` : ""}${lineDiff(oi, next)}${blanks}`;
			}
			return gap(pi + 1, n, pj + 1, Math.min(m, pj + 1 + (n - pi - 1)), k);
		}
		const [ci, cj] = pairs[k]!;
		if (k === 0) {
			// Before the first match: only old_text lines count (the file's earlier lines are simply outside old_text).
			if (ci === 0) continue;
			// Compare from the match backwards: the line just above it is the one meant (ab2-minimal-r1 seq 62:
			// an extra `package` line in front, then the license's `/*` copied as `/**`).
			if (cj > 0 && old[ci - 1] && win[cj - 1]) {
				const extra = ci - 1 > 0 ? `old_text ${ci - 1 === 1 ? `line 1, ${q(oldLines[0])}, is` : `lines 1-${ci - 1} are`} not in the file above line ${fileLine(cj - 1)}. ` : "";
				return `${extra}${lineDiff(ci - 1, cj - 1)}`;
			}
			const fa = Math.max(0, cj - ci);
			return gap(0, ci, fa, cj, 0);
		}
		if (ci === pi + 1 && cj === pj + 1) continue;
		return gap(pi + 1, ci, pj + 1, cj, k);
	}
	return "";
}

/** When two lines are identical except for the number of backslashes somewhere, the first such run. */
export function backslashDifference(oldLine: string, fileLine: string): { old: number; file: number; next: string } | undefined {
	if (oldLine === fileLine || oldLine.replace(/\\/g, "") !== fileLine.replace(/\\/g, "")) return undefined;
	let i = 0;
	let j = 0;
	while (i <= oldLine.length && j <= fileLine.length) {
		let a = 0;
		while (oldLine[i + a] === "\\") a++;
		let b = 0;
		while (fileLine[j + b] === "\\") b++;
		if (a !== b) return { old: a, file: b, next: oldLine[i + a] ?? fileLine[j + b] ?? "end of line" };
		i += a + 1;
		j += b + 1;
	}
	return undefined;
}

/** For an old_text too short to name a place (a lone `}`), the way to address one line: its number (nemotron
 *  adv-v10-plan-r16 T14–T15 sent old_text `}`, which matched 77 places, twice). Undefined for longer old_text. */
export function ambiguousMessage(label: string, oldText: string, count: number): string | undefined {
	const t = oldText.trim();
	if (/[A-Za-z0-9]/.test(t) && !(/^[\w.]+;?$/.test(t) && count >= 5)) return undefined;
	return `${label}: old_text ${JSON.stringify(oldText.trim())} matches ${count} places, so it cannot name one. To change or delete one line, use replace_lines with its line number (start_line = end_line = N; new_text "" deletes it), or include the line above it in old_text.`;
}

// Failed siblings may quote different intermediate revisions. Successful batches
// already echo the settled file. Unchanged batches need just one full copy.
function editFailures(messages: string[], hasFinalEcho: boolean): string {
	let included = hasFinalEcho;
	return messages.map(message => {
		const start = message.indexOf(" The current content of ");
		if (start < 0 || !message.endsWith("\n>>>")) return message;
		if (included) return message.slice(0, start);
		included = true;
		return message;
	}).join("\n");
}

export function noMatchMessage(label: string, file: string, text: string, oldText: string, newText?: string): string {
	// An edit whose replacement is already in the file was made before (r14 T9 re-sent T7's applied edit):
	// say so, instead of offering a near match the model then copies into the same edit again.
	// Whole lines only, and at least two of them: a short replacement ("x", one common line) is in many files by chance.
	const newLines = (newText ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
	if (newLines.length >= 2 && newText!.trim() !== oldText.trim()) {
		const fileTrim = text.split("\n").map((l) => l.trim());
		const hits: number[] = [];
		for (let i = 0; i + newLines.length <= fileTrim.length && hits.length < 2; i++) if (newLines.every((l, k) => fileTrim[i + k] === l)) hits.push(i + 1);
		if (hits.length === 1) return `${label}: old_text is not in ${file}, but its new_text already is (lines ${hits[0]}-${hits[0]! + newLines.length - 1}): this change was already made. Do not send it again.`;
	}
	// Whitespace and indentation already match line by line (matching.ts). What fails is a copy
	// that differs in content: a comment block the model did not carry, a line from an older read
	// (eval csv-nemotron r15/r14). Snippets of the closest region keep producing near-misses, so
	// for normal-sized files the model gets the whole current file and re-issues the edit from it.
	const lines = text.split("\n");
	const WHOLE_FILE_LINES = 400;
	const WHOLE_FILE_CHARS = 20000;
	// Name the first line where old_text departs from the file: the model no longer has to find the
	// difference by comparing two blocks (r37: a regex escape on line 2 was the whole failure).
	const diff = firstDifference(text, oldText);
	const prefix = diff ? `${label}: ${diff} ` : "";
	if (lines.length <= WHOLE_FILE_LINES && text.length <= WHOLE_FILE_CHARS) {
		return `${prefix}${label}: old_text was not found in ${file}. The current content of ${file} is below, exactly as it is now. Re-issue the edit with old_text copied from this text (no line numbers):\n<<<\n${text}\n>>>`;
	}
	const region = mostSimilarRegion(text, oldText);
	let message = `${prefix}${label}: old_text was not found in ${file}.`;
	if (region && region.score > 0.5) {
		const endLine = region.startLine + region.text.split("\n").length - 1;
		message += ` The most similar text (${Math.round(region.score * 100)}% similar) is lines ${region.startLine}-${endLine} of the current file:\n<<<\n${region.text}\n>>>\nCopy old_text from those lines exactly (no line numbers); the file is too large to show whole.`;
	} else {
		message += ` Nothing similar exists in the file. Re-read the file and edit from the current text.`;
	}
	return message;
}

/**
 * Reads the `edits` argument by its content, not by its key: an array is used as-is; a string is
 * JSON (strict, then the repairs in jsonSalvage) when it opens with [ or {, and plain text otherwise.
 * Every failure names what the value is and what shape would work, so the model corrects the call
 * instead of resending the same value (nemotron csv-r3/r4: the same array was refused five times as
 * "missing" when the real problem was its JSON string).
 */
export type EditsParse = { ok: true; edits: unknown[] } | { ok: false; reason: string };
export function parseEditsArgument(value: unknown): EditsParse {
	const SHAPE = 'Pass edits as a JSON array of {"old_text": "...", "new_text": "..."} objects.';
	if (Array.isArray(value)) return checkEditEntries(value, SHAPE);
	if (typeof value !== "string") return { ok: false, reason: `edits is missing. ${SHAPE}` };
	const text = value.trim();
	if (text === "") return { ok: false, reason: `edits is an empty string. ${SHAPE}` };
	if (!/^[[{]/.test(text)) {
		return { ok: false, reason: `edits is plain text, not JSON (it starts with ${JSON.stringify(text.slice(0, 40))}). ${SHAPE} For a whole-file change use write_file.` };
	}
	// Read by its field names, never closed for the model: a text cut off in new_text would delete what it left out.
	const parsed = ((): unknown => { try { return JSON.parse(text); } catch { return editsFromText(text); } })();
	if (parsed === undefined) return { ok: false, reason: `edits is text that cannot be read: a text in it does not end, or its quotes are not escaped. Nothing was changed. ${SHAPE}` };
	if (Array.isArray(parsed)) return checkEditEntries(parsed, SHAPE);
	if (parsed && typeof parsed === "object") {
		const inner = (parsed as { edits?: unknown }).edits;
		if (Array.isArray(inner)) return checkEditEntries(inner, SHAPE);
		return checkEditEntries([parsed], SHAPE);
	}
	return { ok: false, reason: `edits must be a JSON array, got ${typeof parsed}. ${SHAPE}` };
}
function checkEditEntries(list: unknown[], shape: string): EditsParse {
	if (list.length === 0) return { ok: false, reason: `edits is an empty array. ${shape}` };
	for (const [i, entry] of list.entries()) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { ok: false, reason: `edits[${i}] is ${Array.isArray(entry) ? "an array" : typeof entry}, not an object. ${shape}` };
	}
	return { ok: true, edits: list };
}

async function* walk(dir: string, recursive: boolean, root: string): AsyncGenerator<{ path: string; dir: boolean }> {
	const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => undefined);
	if (!entries) return; // missing folder: callers report it as a normal answer, not a failure
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (entry.isDirectory() && skipsDir(IGNORED_DIRS, entry.name, dir, root)) continue;
		const full = path.join(dir, entry.name);
		yield { path: full, dir: entry.isDirectory() };
		if (recursive && entry.isDirectory()) yield* walk(full, true, root);
	}
}

export function globToRegExp(glob: string): RegExp {
	let source = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*" && glob[i + 1] === "*") {
			source += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
			i += glob[i + 2] === "/" ? 2 : 1;
		} else if (c === "*") source += "[^/]*";
		else if (c === "?") source += "[^/]";
		else source += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`);
}

function normalizeEol(text: string): string {
	return text.replace(/\r\n/g, "\n");
}

/** Where lines `start`-`end` of the text the model was shown are in the file now: the lines that did not change keep their
 *  distance from the top or from the bottom of it. Undefined when one of them is among the lines that changed. */
export function movedRange(shown: readonly string[], now: readonly string[], start: number, end: number): { start: number; end: number } | undefined {
	let top = 0;
	while (top < shown.length && top < now.length && shown[top] === now[top]) top++;
	let tail = 0;
	while (tail < shown.length - top && tail < now.length - top && shown[shown.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
	if (end <= top) return { start, end };
	const by = now.length - shown.length;
	if (start > shown.length - tail) return { start: start + by, end: end + by };
	// More than one place changed: the lines themselves, when the file still has them once.
	const block = shown.slice(start - 1, end);
	if (end > shown.length || block.join("").trim().length < 12) return undefined;
	const at = now.flatMap((_, i) => (block.every((l, k) => now[i + k] === l) ? [i] : []));
	return at.length === 1 ? { start: at[0]! + 1, end: at[0]! + block.length } : undefined;
}

function countLines(text: string): number {
	if (text.length === 0) return 0;
	return text.replace(/\n$/, "").split("\n").length;
}

async function exists(p: string): Promise<boolean> {
	return fs
		.stat(p)
		.then(() => true)
		.catch(() => false);
}

/** Statements the replaced lines held that new_text no longer has, said in the result: a range wider than the
 *  fix deletes code silently (nemotron adv-v10-plan-r29 T33: replace_lines 126-132 for a one-line fix dropped a
 *  loop and two assertions, and the result said only "Replaced lines 126-132"). Informative, never a refusal. */
export function droppedStatements(old: string[], replacement: string[]): string {
	const norm = (l: string) => l.replace(/\/\/.*$/, "").replace(/\s+/g, "").trim();
	const kept = new Set(replacement.map(norm));
	// Python, and JavaScript written without them: no line ends in `;`, so a statement is known by how it begins or by a call.
	const bare = !old.some((l) => /;\s*(?:\/\/.*)?$/.test(l));
	const statement = (l: string) => {
		const t = l.trim();
		if (!t || t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || /^[{}()\];,\s]*$/.test(t)) return false;
		if (bare && !t.startsWith("#") && (/^(?:return|raise|throw|yield|await|import|from|del|assert|break|continue|with|elif|except|const|let|var)\b/.test(t) || /^[\w.[\]'", ]+\s*[-+*/]?=[^=>]/.test(t) || /^[\w.]+\(.*\)$/.test(t))) return true;
		return /;\s*(\/\/.*)?$/.test(t) || /^(for|while|if|try|switch|do)\b/.test(t);
	};
	// A changed line is not a dropped one: each new statement accounts for one old statement with its head
	// (the text before its first `(` or `=`), so `x = foo(a);` → `x = foo(b);` reports nothing.
	const head = (l: string) => norm(l).split(/[(=]/)[0]!;
	const oldSet = new Set(old.map(norm));
	const whole = wholeFunctions(old, replacement);
	const added = replacement.filter((l) => statement(l) && !oldSet.has(norm(l))).map(head);
	const gone = old
		.filter((l, i) => statement(l) && !kept.has(norm(l)) && !whole.lines.has(i))
		.filter((l) => {
			const at = added.indexOf(head(l));
			if (at < 0) return true;
			added.splice(at, 1);
			return false;
		})
		.map((l) => l.trim());
	const taken = whole.names.length ? ` The lines also held all of ${whole.names.slice(0, 4).map((n) => `\`${n}\``).join(", ")}, which the file no longer has.` : "";
	if (gone.length === 0) return taken;
	const shown = gone.slice(0, 3).map((l) => `\`${l.length > 120 ? `${l.slice(0, 117)}...` : l}\``).join(", ");
	const more = gone.length > 3 ? ` and ${gone.length - 3} more` : "";
	const it = gone.length === 1 ? "it" : "them";
	return ` The replaced lines held ${gone.length === 1 ? "this statement" : `${gone.length} statements`} that your new_text does not: ${shown}${more}. If you did not mean to remove ${it}, put ${it} back.${taken}`;
}

/** Functions that stand whole in the replaced lines and not at all in new_text. To take a function out is a decision; to
 *  lose a line of one is a slip. Said to be a slip too, a made-up helper's only line was asked for again for three turns
 *  after the model had rightly deleted it (nemotron tiers-r10-java-billing). */
function wholeFunctions(old: readonly string[], replacement: readonly string[]): { names: string[]; lines: Set<number> } {
	const header = (l: string) => { const m = /^\s*(?:[\w$<>[\],.?@]+\s+)*([\w$]+)\s*(?:=\s*(?:async\s*)?)?\([^;]*(?:\{|:)\s*$/.exec(l); return m && !/^\s*(?:\}\s*)?(?:if|for|while|switch|catch|else|elif|with|try|do|return|new|synchronized|using)\b/.test(l) ? m[1] : undefined; };
	const indent = (l: string) => l.length - l.trimStart().length;
	const out = { names: [] as string[], lines: new Set<number>() };
	if (replacement.some((l) => header(l) && !old.some((o) => o.trim() === l.trim()))) return out;
	for (let i = 0; i < old.length; i++) {
		const name = header(old[i]!);
		if (!name || replacement.some((l) => l.trim() === old[i]!.trim())) continue;
		const braces = /\{\s*$/.test(old[i]!);
		let end = i + 1;
		while (end < old.length && (!old[end]!.trim() || indent(old[end]!) > indent(old[i]!))) end++;
		if (end === i + 1 || (braces && !/^\s*\}/.test(old[end] ?? ""))) continue;
		out.names.push(name);
		for (let k = i; k < end; k++) out.lines.add(k);
		i = end - 1;
	}
	return out;
}

/** The first or last non-blank line of new_text that repeats the line just outside the range (a line the range also
 *  replaces is a move, not a copy). Short lines (`}`, `});`, `else {`) are too common to count as a copy. */
function repeatedEdgeLine(lines: readonly string[], replacement: readonly string[], start: number, end: number): { line: string; at: number; where: "first" | "last" } | undefined {
	const same = (a: string, b: string) => a.trim().length >= 12 && a.trim() === b.trim();
	const inside = new Set(lines.slice(start - 1, end).map((l) => l.trim()));
	const first = replacement.find((l) => l.trim());
	const last = [...replacement].reverse().find((l) => l.trim());
	if (first && start >= 2 && same(first, lines[start - 2]!) && !inside.has(first.trim())) return { line: first, at: start - 1, where: "first" };
	if (last && end < lines.length && same(last, lines[end]!) && !inside.has(last.trim())) return { line: last, at: end + 1, where: "last" };
	return undefined;
}
