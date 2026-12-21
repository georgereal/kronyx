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
import { adaptIndentation, findMatches, lineNumberAt, mostSimilarRegion } from "./matching";
import { purgeIdeStubClasses } from "./staleBuild";
import { FILTER_HID_OUTCOME_NOTE, isVerificationCommand, NOT_RUN_MARK } from "../harness/tools/verification";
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
	planDir?: () => string;
	maxReadLines?: number;
	/** Persist a durable fact (memory_write). Absent outside the extension. */
	onMemoryFact?: (fact: string) => Promise<void>;
}

export const WRITE_TOOL_NAMES = new Set([
	"write_file",
	"edit_file",
	"append_file",
	"insert_lines",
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
	const withCurrentContent = (output: string, rel: string, text: string, from?: number, to?: number): string => {
		const lines = text.split("\n");
		if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
		if (lines.length <= ECHO_MAX_LINES && text.length <= ECHO_MAX_CHARS)
			return `${output}\n\n${numberedRegion(rel, lines, 1, lines.length)}`;
		const start = Math.max(1, (from ?? 1) - ECHO_REGION_CONTEXT);
		const end = Math.min(lines.length, (to ?? from ?? lines.length) + ECHO_REGION_CONTEXT);
		return `${output}\n\n${numberedRegion(rel, lines, start, end)}`;
	};

	const writeText = async (abs: string, text: string) => {
		const existed = await exists(abs);
		let before: string | null = null;
		if (options.onBeforeWrite || options.onFileChanged) {
			before = existed ? (await fs.readFile(abs)).toString("utf8") : null;
		}
		if (options.onBeforeWrite) options.onBeforeWrite(abs, before);
		await fs.mkdir(path.dirname(abs), { recursive: true });
		await fs.writeFile(abs, text, "utf8");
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
			const existed = await writeText(abs, input.content);
			return `${existed ? "Overwrote" : "Created"} ${guard.relative(abs)} (${countLines(input.content)} lines).`;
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
		if (!run.ok) throw new Error(`edit script failed (changed: ${changed.join(", ") || "none"}).\n${run.out}`);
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
			if (typeof input.script === "string") return runEditScript(input.path, input.script, input.files);
			if (typeof input.edits === "string" && !/^\s*[[{]/.test(input.edits) && shellWriteTargets(input.edits).length > 0) {
				const detected = shellWriteTargets(input.edits);
				return runEditScript(input.path ?? detected[0]!, input.edits, input.files);
			}
			if (typeof input.path !== "string" || input.path === "") throw new Error("edit_file needs path: the file to edit (for a script edit, its primary file).");
			const abs = guard.resolve(input.path);
			assertWritable(abs);
			const original = await readText(abs);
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

			const skipped: string[] = [];
			const editedLines: number[] = [];
			for (const [index, edit] of input.edits.entries()) {
				const label = `Edit ${index + 1}`;
				try {
					// file_editor uses old_str/new_str — models mix the two edit schemas,
					// so accept the aliases rather than failing a call over a key name.
					// original_text: measured 2026-12-16, qwen sent {original_text, new_text} 4 times in one run.
					const e = edit as { old_text?: string; new_text?: string; old_str?: string; new_str?: string; original_text?: string };
					const oldText = normalizeEol(e.old_text ?? e.old_str ?? e.original_text ?? "");
					const newText = normalizeEol(e.new_text ?? e.new_str ?? "");
					if (oldText.trim() === "")
						throw new Error(
							`${label}: old_text is empty or missing (received keys: ${Object.keys(edit).join(", ") || "none"}) — pass the exact text to replace as old_text and its replacement as new_text. To add text without replacing, use insert_lines or append_file.`,
						);
					const matches = findMatches(text, oldText);
					if (matches.length === 0) throw new Error(noMatchMessage(label, guard.relative(abs), text, oldText));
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
							`${label}: old_text matches ${matches.length} places. Matches:\n${shown.join("\n")}${more}\nInclude lines that appear only at the place you mean in old_text (a neighbouring line from the file), or set replace_all.`,
						);
					}
					const firstLine = lineNumberAt(text, matches[0].start);
					for (const match of [...matches].reverse()) {
						const replacement =
							match.strategy === "exact" ? newText : adaptIndentation(text.slice(match.start, match.end), oldText, newText);
						text = text.slice(0, match.start) + replacement + text.slice(match.end);
					}
					report.push(`${label}: replaced ${matches.length} match(es) at line ${firstLine} (${matches[0].strategy}).`);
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
			if (report.length === 0) throw new Error(skipped.join("\n"));

			await writeText(abs, eol === "\n" ? text : text.replace(/\n/g, "\r\n"));
			const syntax = syntaxFactsFor(guard.relative(abs), text);
			const tail = (skipped.length ? `\n${skipped.join("\n")}\nRe-issue only the edits that were not applied, copying old_text from the current text above.` : "") + (syntax.length ? `\n${syntax.join("\n")}` : "");
			return withCurrentContent(
				`Edited ${guard.relative(abs)}: applied ${report.length} of ${input.edits.length} edits.\n${report.join("\n")}${tail}`,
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
			const text = lines.join("\n") + (trailingNewline ? "\n" : "");
			await writeText(abs, eol === "\n" ? text : text.replace(/\n/g, "\r\n"));
			return withCurrentContent(
				`Inserted ${inserted.length} line(s) at line ${input.line} of ${guard.relative(abs)}.`,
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
			for await (const entry of walk(abs, input.recursive ?? false)) {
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
				: walk(abs, true);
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
			const script = shell ? `set -o pipefail; ${input.command}` : input.command;
			const signal = (ctx as { signal?: AbortSignal } | undefined)?.signal;
			return new Promise((resolve, reject) => {
				// Direct spawn (no wrapper shell) + detached: the child leads its own
				// process group, so stop kills the whole tree (npm → node-gyp →
				// compiler) with one group signal. exec() can't do this — its shell
				// indirection makes child.pid a non-leader, the group kill misses,
				// and an orphaned pipeline holds stdout open forever.
				const child = shell
					? spawn("/bin/bash", ["-c", script], { cwd: options.root, detached: true })
					: spawn(script, { cwd: options.root, shell: true });
				let out = "";
				let stopped = false;
				let timedOut = false;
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
				const timer = setTimeout(() => { timedOut = true; killTree("SIGTERM"); }, timeout);
				timer.unref();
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
					clearTimeout(timer);
					reject(new Error(`spawn failed: ${err.message}`));
				});
				child.on("close", (rawCode) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					// A verification command that prints its own status (`echo "TEST EXIT: $?"`) reports the
					// build's status. The shell's last exit can be a trailing ls or echo that failed (eval
					// v5b: four passing test runs logged as failures), so the printed status is the verdict.
					const code = isVerificationCommand(input.command) ? reportedExit(plan, out, (segment) => isVerificationCommand(segment)) ?? rawCode : rawCode;
					let text = clampCmdOut(out.trim());
					text = appendRedirectOutputs(text, plan.redirects, options.root);
					if (purged.length) text = `[harness: removed ${purged.length} IDE-compiled class file(s) with baked-in compile errors before building (${purged.slice(0, 3).join(", ")}${purged.length > 3 ? ", …" : ""}) — the build below reflects current sources]\n${text}`;
					// Maven/Gradle test failures hide the actionable content in report
					// files — stdout ends with "refer to target/surefire-reports" and a
					// weak model cannot fix tests it cannot see (measured: solar's
					// endgame stall, run 03-55). Append the failure details directly.
					if (code !== 0 && /\bmvnw?\b/.test(input.command) && /\b(test|verify|install|package)\b/.test(input.command) && text.includes("surefire-reports")) {
						try {
							const dir = path.join(options.root, "target", "surefire-reports");
							const details: string[] = [];
							for (const f of fsSync.readdirSync(dir).filter((f2) => f2.endsWith(".txt")).slice(0, 8)) {
								const body = fsSync.readFileSync(path.join(dir, f), "utf8");
								if (!/FAILURE|ERROR/.test(body)) continue;
								const lines = body.split("\n");
								const head = lines.find((l) => /Tests run:/.test(l)) ?? "";
								const failedTests = lines.filter((l) => /<<< (FAILURE|ERROR)!/.test(l)).map((l) => l.trim()).slice(0, 6);
								const assertion = lines.find((l) => /AssertionError|ComparisonFailure|expected/.test(l)) ?? "";
								details.push(`${f}: ${head.trim()}${failedTests.length ? ` — ${failedTests.join("; ")}` : ""}${assertion ? ` — ${assertion.trim().slice(0, 300)}` : ""}`);
							}
							if (details.length) text = `${text}\n\nFailed test details (from surefire-reports):\n${details.join("\n")}`.slice(0, 8000);
						} catch { /* no reports dir — output unchanged */ }
					}
					if (stopped) {
						// Interruption is not a failure the model should react to — the run
						// is ending. Say what happened honestly and briefly.
						resolve(`interrupted: stop requested — the command was killed.\n${text}`);
						return;
					}
					if (timedOut) {
						reject(new Error(`exit 124\ncommand timed out after ${timeout / 1000}s — killed. ${text || "Rerun with a higher timeout_seconds if the work is legitimately slow."}`));
						return;
					}
					// A bare exit code is an information-free failure — models respond to the
					// void by retrying blind variations or repeating themselves. Name the
					// silence and point at the fix so the next attempt produces evidence.
					if (code !== 0 && !text) text = "(no output — the command failed silently: stdout and stderr were both empty. Drop quiet flags like -q, break pipelines into steps, or add echo/verbose output so the failing step shows its error.)";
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
					if (code === 1 && !out.trim() && grepLike && isVerificationCommand(input.command)) {
						reject(new Error(`exit 1\n(${FILTER_HID_OUTCOME_NOTE} — the filter hid the build's own output. Run the build/test command without piping it into grep; the harness distills its errors for you.)`));
						return;
					}
					if (code === 1 && !out.trim() && grepLike) {
						resolve("exit 1\n(no matches — the search ran successfully and found nothing. This is a negative result, not an error: the pattern does not occur in the searched input. If you expected hits, re-examine the search itself before retrying: is the pattern what you actually mean, and are you searching the right tree?)");
						return;
					}
					if (code !== 0) reject(new Error(`exit ${code ?? 1}\n${text}`));
					else resolve(`exit 0\n${text}`);
				});
			});
		},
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
							const oldText = normalizeEol(e.old_text ?? e.old_str ?? "");
							const newText = normalizeEol(e.new_text ?? e.new_str ?? "");
							if (!oldText.trim()) throw new Error(`Edit ${index + 1}: old_text is empty — pass the exact text to replace.`);
							const matches = findMatches(text, oldText);
							if (matches.length === 0) throw new Error(noMatchMessage(`Edit ${index + 1}`, guard.relative(abs), text, oldText));
							if (matches.length > 1) throw new Error(`Edit ${index + 1}: old_text matches ${matches.length} places — add surrounding lines to make it unique.`);
							const m = matches[0]!;
							const replacement = m.strategy === "exact" ? newText : adaptIndentation(text.slice(m.start, m.end), oldText, newText);
							text = text.slice(0, m.start) + replacement + text.slice(m.end);
							report.push(`Edit ${index + 1}: replaced at line ${lineNumberAt(text, m.start)} (${m.strategy}).`);
							editedLines.push(lineNumberAt(text, m.start));
						} catch (err) {
							skipped.push(`Edit ${index + 1} NOT applied: ${err instanceof Error ? err.message : String(err)}`);
						}
					}
					if (report.length === 0) throw new Error(skipped.join("\n"));
					assertWritable(abs);
					await writeText(abs, eol === "\n" ? text : text.replace(/\n/g, "\r\n"));
					const syntax = syntaxFactsFor(guard.relative(abs), text);
					const tail = (skipped.length ? `\n${skipped.join("\n")}\nRe-issue only the edits that were not applied, copying old_text from the current text above.` : "") + (syntax.length ? `\n${syntax.join("\n")}` : "");
					return withCurrentContent(
						`Edited ${guard.relative(abs)}: applied ${report.length} of ${edits.length} edits.\n${report.join("\n")}${tail}`,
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
						const report: string[] = [];
						const skipped: string[] = [];
						const editedLines: number[] = [];
						for (let i = 0; i < editsRaw.length; i++) {
							try {
								const entry = editsRaw[i] as Record<string, unknown>;
								const oldE = normalizeEol((entry.old_str ?? entry.old_text ?? "") as string);
								const newE = normalizeEol((entry.new_str ?? entry.new_text ?? "") as string);
								if (!oldE) throw new Error(`edits[${i}] has no old_text/old_str — each entry needs the exact text to replace and its replacement.`);
								const matches = findMatches(text, oldE);
								if (matches.length === 0)
									throw new Error(`edits[${i}] matched nothing in ${guard.relative(abs)}. ` + noMatchMessage("str_replace", guard.relative(abs), text, oldE));
								if (matches.length > 1 && matches[0].strategy === "exact") throw new Error(`edits[${i}] matched ${matches.length} locations — add more surrounding context.`);
								const match = matches[0];
								const replacement = match.strategy === "exact" ? newE : adaptIndentation(text.slice(match.start, match.end), oldE, newE);
								text = text.slice(0, match.start) + replacement + text.slice(match.end);
								report.push(`edits[${i}]: replaced (${match.strategy}).`);
								editedLines.push(lineNumberAt(text, match.start));
							} catch (err) {
								skipped.push(`edits[${i}] NOT applied: ${err instanceof Error ? err.message : String(err)}`);
							}
						}
						if (report.length === 0) throw new Error(`the file is unchanged (no edits written). ${skipped.join("\n")}`);
						assertWritable(abs);
						await snapshot();
						await writeText(abs, text);
						const tail = skipped.length ? `\n${skipped.join("\n")}\nRe-issue only the edits that were not applied, copying old_text from the current text above.` : "";
						return withCurrentContent(
							`Edited ${guard.relative(abs)} — applied ${report.length} of ${editsRaw.length} replacement(s) in sequence.${tail}`,
							guard.relative(abs),
							text,
							Math.min(...editedLines),
							Math.max(...editedLines),
						);
					}
					const text = normalizeEol(await readText(abs));
					const oldText = normalizeEol(input.old_str ?? input.old_text ?? "");
					if (!oldText) {
						const keys = Object.keys(input as object).filter((k) => (input as unknown as Record<string, unknown>)[k] != null).join(", ");
						throw new Error(`old_str is empty or missing (received keys: ${keys || "none"}) — pass the exact text to replace as old_str, and its replacement as new_str.`);
					}
					const matches = findMatches(text, oldText);
					if (matches.length === 0)
						throw new Error(
							noMatchMessage("str_replace", guard.relative(abs), text, oldText) +
								` Next: view the region, retry with exact text; or replace_function "${input.name ?? "<name>"}" for a whole-function swap; or write_file for a full rewrite.`,
						);
					if (matches.length > 1 && matches[0].strategy === "exact")
						throw new Error(
							`old_str matched ${matches.length} locations — add more surrounding context, or split into separate str_replace calls.`,
						);
					const match = matches[0];
					const newText = normalizeEol(input.new_str ?? input.new_text ?? "");
					const replacement = match.strategy === "exact" ? newText : adaptIndentation(text.slice(match.start, match.end), oldText, newText);
					assertWritable(abs);
					await snapshot();
					const next = text.slice(0, match.start) + replacement + text.slice(match.end);
					await writeText(abs, next);
					return withCurrentContent(
						`Edited ${guard.relative(abs)} (lines ${lineNumberAt(text, match.start)}+).`,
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

	return [readFile, writeFile, editFile, appendFile, insertLines, listFiles, searchFiles, memoryWrite, runCommand, fileEditor, savePlan, listPlans, readPlan];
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
	if (!region || region.score <= 0.5) return "";
	const oldLines = oldText.split("\n");
	const fileLines = region.text.split("\n");
	for (let i = 0; i < oldLines.length; i++) {
		if (oldLines[i]!.trim() === (fileLines[i] ?? "").trim()) continue;
		const at = region.startLine + i;
		const quote = (s: string | undefined) => JSON.stringify((s ?? "<missing>").slice(0, 160));
		return `old_text line ${i + 1} is ${quote(oldLines[i])}, but line ${at} of the file is ${quote(fileLines[i])}.`;
	}
	return "";
}

function noMatchMessage(label: string, file: string, text: string, oldText: string): string {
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
	let message = `${label}: old_text was not found in ${file}.`;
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
	const parsed = salvageJson(text) ?? salvageJson(repairInteriorQuotes(text));
	if (parsed === undefined) return { ok: false, reason: `edits looks like JSON but cannot be parsed; check quotes and escapes inside the strings. ${SHAPE}` };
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

async function* walk(dir: string, recursive: boolean): AsyncGenerator<{ path: string; dir: boolean }> {
	const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => undefined);
	if (!entries) return; // missing folder: callers report it as a normal answer, not a failure
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
		const full = path.join(dir, entry.name);
		yield { path: full, dir: entry.isDirectory() };
		if (recursive && entry.isDirectory()) yield* walk(full, true);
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
