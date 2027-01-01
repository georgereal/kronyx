import type { AgentTool } from "@cline/shared";
import type { SandboxHandle } from "../sandbox/provider";
import { isSharedManifest, ownsMatch } from "../agent/decompose";
import { computeHunks, formatHunks } from "../diff/hunks";
import { isVerificationCommand } from "../harness/tools/verification";
import { languageOf, parserOf } from "../languages";
import { testSummary } from "../languages/testSummary";
import { finishEdit } from "./settleEdit";
import { EditHistory, UNDO_SPEC } from "./undoEdits";
import { bracketDamage, checkCutAtQuote, findMatches, identicalEditMessage, labelledNewTexts, missingReplacement, repairContext, replacementFor } from "./matching";
import { ignoreIndexLoader, isSensitivePath, secretFileStub } from "./workspace";
import { ambiguousMessage, NO_CONTENT, noMatchMessage } from "./fileTools";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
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

// Post-edit content echo (parity with src/tools/fileTools.ts): small files come
// back whole so the Working-files projection can pin them; larger ones get the
// edited region ±15 lines, headered like a read result.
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

export interface RemoteToolOptions {
	/** Absolute directory for save_plan output; defaults to "<workdir>/.kronyx/plans". */
	planDir?: string;
	/** Live stdout/stderr chunks from the run_command tool (UI streaming). */
	onCommandOutput?: (chunk: string) => void;
	/** Live file-change events after writes (UI diff cards). */
	onFileChanged?: (relPath: string, kind: "created" | "modified", stats: { added: number; removed: number; diff: string }) => void;
	/** Checked inside the run_command poll loop so Stop can kill long commands. */
	isAborted?: () => boolean;
	/** Fires at save_plan time so the worker can persist the plan server-side —
	 *  the sandbox copy alone dies with the VM (stop/kill before run-end capture). */
	onPlanSaved?: (slug: string, markdown: string) => void;
	/** Host-backed plan store — cloud plans live on the backend, not the VM.
	 *  When absent, plan reads fall back to files under planDir. */
	onListPlans?: () => Promise<{ slug: string; updatedAt?: string }[]>;
	onReadPlan?: (slug: string) => Promise<string | null>;
	/**
	 * Multi-agent slice boundary: path globs (workdir-relative) the agent may
	 * write to. Set → mutating file tools refuse paths outside the set; root
	 * shared manifests (package.json, lockfiles, …) are always refused since
	 * the coordinator owns them.
	 */
	allowedPaths?: string[];
}

/**
 * File tools that execute inside a remote sandbox: reads/writes via the
 * provider handle, edits by fetching the file and applying the local
 * matching engine.
 */
export function createRemoteFileTools(sandbox: SandboxHandle, workdir: string, opts: RemoteToolOptions = {}): AgentTool<any, string>[] {
	const runOnce = (command: string): Promise<{ exitCode: number; stdout: string; stderr: string }> =>
		sandbox.run(command, { cwd: workdir, timeoutMs: 60_000 });
	// deadline_exceeded is a transient provider/gateway timeout — retry once
	// instead of surfacing it as a tool error the model must route around.
	const run = async (command: string) => {
		try {
			return await runOnce(command);
		} catch (e) {
			if (!/deadline_exceeded|timed?\s*out|timeout/i.test(String(e))) throw e;
			await new Promise((r) => setTimeout(r, 2000));
			return runOnce(command);
		}
	};

	// Single-quote escape — double quotes leave $vars/backticks expanded.
	const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
	const ignoreIndex = ignoreIndexLoader(() => runOnce("git ls-files --others --ignored --exclude-standard --directory -z 2>/dev/null").then((r) => r.stdout));

	// ripgrep when present: gitignore-aware, faster, saner output. Stock
	// templates may lack it — detect once and fall back to grep/find.
	let rgProbe: Promise<boolean> | undefined;
	const rgAvailable = (): Promise<boolean> =>
		(rgProbe ??= run("command -v rg >/dev/null 2>&1").then((r) => r.exitCode === 0).catch(() => false));

	// Agents sometimes pass absolute paths — resolve them instead of
	// double-prefixing workdir ("/home/user/repo//home/user/repo/x" → 404).
	const abs = (rel: string): string => (rel.startsWith("/") ? rel : `${workdir}/${rel}`);

	const readText = async (rel: string): Promise<string> => {
		const content = await sandbox.readFile(abs(rel)).catch(() => {
			throw new Error(`File not found or unreadable: ${rel}`);
		});
		if (content.length > MAX_FILE_BYTES) throw new Error(`${rel} is larger than 2 MB.`);
		return content.replace(/\r\n/g, "\n");
	};

	const history = new EditHistory();
	const writeText = async (rel: string, text: string, undoing = false): Promise<boolean> => {
		const existed = await exists(rel);
		const before = existed ? await sandbox.readFile(abs(rel)).catch(() => null) : null;
		await sandbox.writeFile(abs(rel), text);
		if (!undoing && (before !== null || !existed)) history.wrote(rel, before, text);
		if (opts.onFileChanged) {
			let added = 0, removed = 0;
			const hunks = computeHunks((before ?? "").replace(/\r\n/g, "\n"), text);
			for (const hunk of hunks) {
				added += hunk.newLines.length;
				removed += hunk.oldLines.length;
			}
			opts.onFileChanged(rel, existed ? "modified" : "created", { added, removed, diff: formatHunks(hunks) });
		}
		return existed;
	};

	const exists = async (rel: string): Promise<boolean> => {
		const r = await run(`test -e "${abs(rel)}"`);
		return r.exitCode === 0;
	};

	/** Slice boundary enforcement — throws on writes outside `allowedPaths`
	 *  or to coordinator-owned root manifests. No-op when unset. */
	const guardWrite = (rel: string): void => {
		if (!opts.allowedPaths) return;
		if (isSharedManifest(rel))
			throw new Error(`Refused: "${rel}" is a shared root manifest owned by the coordinator — note the needed change in your final summary instead of editing it.`);
		if (!ownsMatch(opts.allowedPaths, rel))
			throw new Error(`Refused: "${rel}" is outside this slice's boundary (${opts.allowedPaths.join(", ")}). Write only inside your owned paths.`);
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
			const text = await readText(input.path);
			const secret = secretFileStub(input.path, text, await ignoreIndex());
			if (secret) return secret;
			const lines = text.split("\n");
			if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
			const start = Math.max(1, input.start_line ?? 1);
			const requestedEnd = Math.min(lines.length, input.end_line ?? lines.length);
			// Unbounded reads page at 400 lines; explicit ranges get up to 2000.
			const page = input.end_line === undefined ? 399 : 1999;
			const end = Math.min(requestedEnd, start + page);
			const width = String(end).length;
			const body = lines
				.slice(start - 1, end)
				.map((line, i) => `${String(start + i).padStart(width)}| ${line}`)
				.join("\n");
			const more = end < lines.length ? ` More lines follow; call again with start_line=${end + 1}.` : "";
			return `${input.path} (lines ${start}-${end} of ${lines.length}).${more}\n${body}`;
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
			guardWrite(input.path);
			if (typeof input.content !== "string") throw new Error(NO_CONTENT);
			const existed = await writeText(input.path, input.content);
			return `${existed ? "Overwrote" : "Created"} ${input.path} (${input.content.split("\n").length} lines).`;
		},
	};

	const editFile: AgentTool<{ path: string; edits: EditInput[] }, string> = {
		name: "edit_file",
		description:
			"Edit an existing file by replacing text. Each edit's old_text must match the file (copy it from read_file without the line-number prefix) " +
			"and should include enough surrounding lines to be unique. Indentation and whitespace differences are tolerated. " +
			"Edits are applied in order; an edit that does not match is skipped and reported, the rest still apply.",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string", description: "Path relative to the workspace root." },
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
			required: ["path", "edits"],
		},
		async execute(input) {
			guardWrite(input.path);
			const original = await readText(input.path);
			const eol = original.includes("\r\n") ? "\r\n" : "\n";
			let text = original.replace(/\r\n/g, "\n");
			const report: string[] = [];
			const skipped: string[] = [];
			const editedLines: number[] = [];
			for (const [index, edit] of input.edits.entries()) {
				const label = `Edit ${index + 1}`;
				try {
					let oldText = (edit.old_text ?? "").replace(/\r\n/g, "\n");
					let newText = (edit.new_text ?? "").replace(/\r\n/g, "\n");
					if (oldText.trim() === "") throw new Error(`${label}: old_text is empty.`);
					const noReplacement = missingReplacement(label, edit as unknown as Record<string, unknown>, oldText);
					if (noReplacement) throw new Error(noReplacement);
					if (oldText === newText) throw new Error(identicalEditMessage(label, text, oldText).message);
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
					// Same message as the local tool: the differing line, an already-made change, the closest text.
					if (matches.length === 0) throw new Error(noMatchMessage(label, input.path, text, oldText, newText));
					if (matches.length > 1 && !edit.replace_all) {
						throw new Error(ambiguousMessage(label, oldText, matches.length) ?? `${label}: old_text matches ${matches.length} places. Add surrounding lines to make it unique, or set replace_all.`);
					}
					const firstLine = text.slice(0, matches[0].start).split("\n").length;
					const cutNote = checkCutAtQuote(text, matches, oldText, newText, label);
					for (const match of [...matches].reverse()) {
						const replacement =
							replacementFor(match, text.slice(match.start, match.end), oldText, newText);
						text = text.slice(0, match.start) + replacement + text.slice(match.end);
					}
					report.push(`${label}: replaced ${matches.length} match(es).${repairNote}${cutNote(text)}`);
					editedLines.push(firstLine);
				} catch (err) {
					// Best-effort batching (parity with src/tools/fileTools.ts): one
					// stale edit must not discard the siblings that did match.
					skipped.push(`${label} NOT applied: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			if (report.length === 0) throw new Error(skipped.join("\n"));
			const edited = text;
			const was = original.replace(/\r\n/g, "\n");
			if (edited === was) throw new Error(`Nothing changed: with ${input.edits.length === 1 ? "this edit" : "these edits"} ${input.path} reads exactly as it did.`);
			const language = languageOf(input.path);
			const settled = await finishEdit(input.path, was, edited, language && parserOf(language), (trial) => bracketDamage(input.path, was, edited, labelledNewTexts(input.edits), trial));
			if (settled.unchanged) throw new Error(settled.unchanged);
			text = settled.text;
			report.push(...settled.notes);
			await writeText(input.path, eol === "\n" ? text : text.replace(/\n/g, "\r\n"));
			const tail = skipped.length ? `\n${skipped.join("\n")}\nRe-issue only the edits that were not applied, copying old_text from the current text above.` : "";
			return withCurrentContent(
				`Edited ${input.path}: applied ${editedLines.length} of ${input.edits.length} edits.\n${report.join("\n")}${tail}`,
				input.path,
				text,
				Math.min(...editedLines),
				Math.max(...editedLines),
			);
		},
	};

	const undoEdit: AgentTool<{ path: string }, string> = {
		...UNDO_SPEC,
		async execute(input) {
			guardWrite(input.path);
			const undone = history.undo(input.path, (await exists(input.path)) ? await readText(input.path) : null);
			if ("problem" in undone) throw new Error(undone.problem);
			if (undone.text === null) {
				const r = await run(`rm -f -- ${q(abs(input.path))}`);
				if (r.exitCode !== 0) throw new Error(`${input.path} could not be removed: ${r.stderr.trim()}`);
				return undone.note;
			}
			await writeText(input.path, undone.text, true);
			return withCurrentContent(undone.note, input.path, undone.text.replace(/\r\n/g, "\n"));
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
			guardWrite(input.path);
			const current = (await exists(input.path)) ? await readText(input.path) : "";
			const sep = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
			await writeText(input.path, current + sep + input.content);
			return `Appended to ${input.path}.`;
		},
	};

	const insertLines: AgentTool<{ path: string; line: number; content: string }, string> = {
		name: "insert_lines",
		description: "Insert text before the given 1-based line number.",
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
			guardWrite(input.path);
			const original = await readText(input.path);
			const lines = original.split("\n");
			const trailing = lines.length > 1 && lines[lines.length - 1] === "";
			if (trailing) lines.pop();
			if (input.line > lines.length + 1) throw new Error(`Line ${input.line} is past the end (${lines.length} lines).`);
			const inserted = input.content.replace(/\n$/, "").split("\n");
			lines.splice(input.line - 1, 0, ...inserted);
			await writeText(input.path, lines.join("\n") + (trailing ? "\n" : ""));
			return withCurrentContent(
				`Inserted ${inserted.length} line(s) at line ${input.line} of ${input.path}.`,
				input.path,
				lines.join("\n"),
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
			const limit = input.max_entries ?? 500;
			// rg --files honors .gitignore — the right answer for recursive lists.
			if (input.recursive && (await rgAvailable())) {
				const r = await run(`rg --files ${q(input.path || ".")} 2>/dev/null | head -${limit}`);
				if (r.exitCode <= 1) {
					const lines = r.stdout
						.split("\n")
						.filter(Boolean)
						.map((l) => l.replace(/^\.\//, ""));
					return lines.slice(0, limit).join("\n") || "Empty.";
				}
			}
			const depth = input.recursive ? "" : " -maxdepth 1";
			// One round trip: -printf marks dirs with a trailing slash.
			const r = await run(
				`find ${q(input.path || ".")}${depth} \\( -name .git -o -name node_modules -o -name dist -o -name .next -o -name build -o -name coverage -o -name .turbo \\) -prune -o \\( -type d -printf '%p/\\n' -o -type f -print \\) | head -${limit}`,
			);
			if (r.exitCode !== 0 && !r.stdout.trim()) {
				return `Error listing files: ${(r.stderr || `exit ${r.exitCode}`).slice(0, 300)}`;
			}
			const lines = r.stdout
				.split("\n")
				.filter((l) => l && l !== input.path && l !== `${input.path}/`)
				.map((l) => l.replace(/^\.\//, ""));
			const shown = lines.slice(0, limit);
			if (shown.length === 0) return "Empty.";
			let out = shown.join("\n");
			if (!input.recursive && shown.some((e) => e.endsWith("/")))
				out += `\n(${shown.length} entries — non-recursive; pass recursive: true for the full tree, or a path to drill into a folder.)`;
			return out;
		},
	};

	const searchFiles: AgentTool<
		{ pattern: string; path?: string; file_glob?: string; context_lines?: number; regex?: boolean; case_sensitive?: boolean; max_results?: number },
		string
	> = {
		name: "search_files",
		executionMode: "parallel",
		description:
			"Search file contents (ripgrep when available — respects .gitignore). Returns matching lines as path:line: text.",
		inputSchema: {
			type: "object",
			properties: {
				pattern: { type: "string", description: "Text or regular expression (ERE syntax) to find." },
				path: { type: "string", description: "Folder to search, relative to the root ('.' for the root). A file path is fine too — it searches within that file." },
				file_glob: { type: "string", description: "Only search files matching this path glob, e.g. '**/*.ts' or 'src/ui/**'." },
				context_lines: { type: "integer", minimum: 0, description: "Lines of context around each match." },
				regex: { type: "boolean", description: "Treat pattern as a regular expression. Defaults to true; false searches literal text." },
				case_sensitive: { type: "boolean", description: "Match case-sensitively. Defaults to true." },
				max_results: { type: "integer", minimum: 1, description: "Maximum matches. Defaults to 100." },
			},
			required: ["pattern"],
		},
		async execute(input) {
			const dir = input.path || ".";
			const limit = input.max_results ?? 100;
			const ctx = input.context_lines ? `-C ${Math.min(20, Math.max(0, Math.floor(input.context_lines)))}` : "";
			// Models emit PCRE inline flags ((?i)pat) — strip and map to -i.
			let ci = input.case_sensitive === false ? " -i" : "";
			let pattern = input.pattern;
			const inline = /^\(\?([imsx]+)\)/.exec(pattern);
			if (inline) {
				if (inline[1].includes("i")) ci = " -i";
				pattern = pattern.slice(inline[0].length);
			}
			const wantLiteral = input.regex === false;
			const useRg = await rgAvailable();
			const build = (literal: boolean): string => {
				const lit = literal || wantLiteral ? " -F" : "";
				if (useRg)
					return `rg -n --no-heading --color=never${ctx}${ci}${lit}${input.file_glob ? ` -g ${q(input.file_glob)}` : ""} -- ${q(pattern)} ${q(dir)} 2>/dev/null | head -${limit}`;
				const flags = `-InE${ctx}${ci}${lit}`;
				// grep --include matches basenames only — path globs (src/ui/**)
				// need a find -path filter piped into grep.
				if (input.file_glob?.includes("/"))
					return `find ${q(dir)} -type f -path ${q(input.file_glob)} -print0 2>/dev/null | xargs -0r grep ${flags} -- ${q(pattern)} 2>/dev/null | head -${limit}`;
				return `grep -r${flags}${input.file_glob ? ` --include=${q(input.file_glob)}` : ""} --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.next -- ${q(pattern)} ${q(dir)} 2>/dev/null | head -${limit}`;
			};
			let r = await run(build(false));
			// An invalid regex (e.g. a literal "foo(") retries as plain text
			// instead of erroring — the model meant text, not syntax.
			if (!wantLiteral && r.exitCode > 1 && /regex|regular expression|syntax/i.test(r.stderr)) r = await run(build(true));
			if (r.exitCode > 1) return `Error searching: ${(r.stderr || `exit ${r.exitCode}`).slice(0, 300)}`;
			// Matches from secret-looking or gitignored files never reach the model.
			const index = await ignoreIndex();
			const out = r.stdout
				.split("\n")
				.filter(Boolean)
				.map((l) => l.replace(/^\.\//, "").slice(0, 300))
				.filter((l) => !isSensitivePath(/^(.*?)[:-]\d+[:-]/.exec(l)?.[1] ?? "", index));
			return out.length > 0 ? out.join("\n") : "No matches.";
		},
	};

	const runCommand: AgentTool<{ command: string; timeout_seconds?: number }, string> = {
		name: "run_command",
		description:
			"Run a shell command in the cloud workspace (build, test, install, git). Returns exit code and output. " +
			"Output streams live to the user — do NOT redirect to a file ('> log'); run plainly unless the file itself is needed. " +
			"The command keeps running while the tool polls it — set timeout_seconds generously for installs/builds/test suites (they can take 5–30 minutes). Do NOT give up on a command just because it is slow.",
		inputSchema: {
			type: "object",
			properties: {
				command: { type: "string", description: "Shell command to run." },
				timeout_seconds: {
					type: "integer",
					minimum: 1,
					maximum: 3600,
					description:
						"Total seconds to wait before killing the command (default 1800, max 3600). Short for quick checks, 600–1800 for installs/builds.",
				},
			},
			required: ["command"],
		},
		async execute(input) {
			// Detached execution + polling: a single blocking run() hits the
			// provider's request deadline on long commands. The command runs in
			// its own session writing to a log + exit file; we poll every 10s,
			// stream new output live, and only kill at the real deadline.
			const stamp = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
			const base = `/tmp/kronyx-cmd-${stamp}`;
			const script = `${base}.sh`, logF = `${base}.log`, exitF = `${base}.exit`, pidF = `${base}.pid`;
			await sandbox.writeFile(
				script,
				`#!/bin/bash\necho $$ > ${JSON.stringify(pidF)}\ncd ${JSON.stringify(workdir)}\n{ ${input.command}\n} > ${JSON.stringify(logF)} 2>&1\necho $? > ${JSON.stringify(exitF)}\n`,
			);
			const spawn = () => sandbox.run(`setsid bash ${JSON.stringify(script)} >/dev/null 2>&1 < /dev/null &`, { cwd: "/", timeoutMs: 15_000 });
			try {
				await spawn();
			} catch (e) {
				if (!/deadline_exceeded|timed?\s*out|timeout/i.test(String(e))) throw e;
				await new Promise((r) => setTimeout(r, 2000));
				await spawn();
			}
			const budgetMs = Math.min(Math.max(input.timeout_seconds ?? 1800, 1), 3600) * 1000;
			const deadline = Date.now() + budgetMs;
			const poll = (cmd: string) => sandbox.run(cmd, { cwd: "/", timeoutMs: 15_000 }).catch(() => null);
			// Tail-biased fetch for oversized logs — the failure is at the end.
			const fetchLog = async (size: number): Promise<string> => {
				if (size <= 16_000) return (await poll(`head -c 16000 ${JSON.stringify(logF)}`))?.stdout ?? "";
				const [head, tail] = await Promise.all([
					poll(`head -c 2000 ${JSON.stringify(logF)}`),
					poll(`tail -c 14000 ${JSON.stringify(logF)}`),
				]);
				return `${head?.stdout ?? ""}\n…[log truncated]…\n${tail?.stdout ?? ""}`;
			};
			let offset = 0;
			let lastBeat = Date.now();
			let lastProgress = Date.now();
			let deadPolls = 0;
			const kill = () =>
				poll(`kill -TERM -- -$(cat ${JSON.stringify(pidF)} 2>/dev/null) 2>/dev/null; sleep 1; kill -KILL -- -$(cat ${JSON.stringify(pidF)} 2>/dev/null) 2>/dev/null`);
			for (;;) {
				await new Promise((r) => setTimeout(r, 10_000));
				if (opts.isAborted?.()) {
					const cur = await poll(`stat -c %s ${JSON.stringify(logF)} 2>/dev/null || echo 0`);
					await kill();
					const log = await fetchLog(Number(cur?.stdout.trim()) || 0);
					await poll(`rm -f ${JSON.stringify(base)}.*`);
					return `stopped by user\n${clampCmdOut(log.trim())}`;
				}
				const state = await poll(`cat ${JSON.stringify(exitF)} 2>/dev/null; echo __SIZE__; stat -c %s ${JSON.stringify(logF)} 2>/dev/null || echo 0`);
				// Poll itself is failing — the sandbox is gone/wedged. Don't
				// heartbeat "0 KB" for the whole deadline; report it so the
				// model (or a new sandbox) can recover.
				if (state === null) {
					if (++deadPolls >= 12)
						return `sandbox unreachable for ~2m — the command may still be running (log ${logF}); the VM looks dead. Reconnect/retry rather than waiting.\n${clampCmdOut((await fetchLog(offset).catch(() => "")).trim())}`;
					continue;
				}
				deadPolls = 0;
				const [exitCode = "", , sizeS = "0"] = (state.stdout ?? "\n__SIZE__\n0").split("\n");
				const size = Number(sizeS) || 0;
				if (size > offset) {
					const chunk = await poll(`tail -c +${offset + 1} ${JSON.stringify(logF)} | head -c 20000`);
					if (chunk?.stdout) opts.onCommandOutput?.(chunk.stdout);
					offset = size;
					lastBeat = Date.now();
					lastProgress = Date.now();
				} else if (Date.now() - lastBeat > 30_000) {
					// Quiet command (or output redirected by the agent) — heartbeat so
					// the timeline card shows it is still alive.
					const elapsed = Math.round((Date.now() - (deadline - budgetMs)) / 1000);
					const mm = Math.floor(elapsed / 60), ss = elapsed % 60;
					opts.onCommandOutput?.(`\n… still running (${mm > 0 ? `${mm}m ${ss}s` : `${ss}s`}, ${Math.round(size / 1024)} KB written) …\n`);
					lastBeat = Date.now();
				}
				if (exitCode.trim() !== "") {
					const log = await fetchLog(size);
					await poll(`rm -f ${JSON.stringify(base)}.*`);
					const text = clampCmdOut(log.trim());
					return `exit ${exitCode.trim()}\n${isVerificationCommand(input.command) ? testSummary(text) : text}`;
				}
				// No output growth for 5m: an instant command would have
				// written something — the shell is starved or the command is
				// hung. Return control to the model instead of blocking it for
				// the full deadline; the process stays alive for it to check,
				// wait on, or kill.
				if (Date.now() - lastProgress > 300_000) {
					const pgid = (await poll(`cat ${JSON.stringify(pidF)} 2>/dev/null`))?.stdout.trim() ?? "";
					return (
						`no output for 5m — command appears stalled (still running, pgid ${pgid}, log ${logF}). ` +
						`Decide how to proceed: poll again later (e.g. run "sleep 60 && tail -c 4000 ${logF}"), ` +
						`check the process (ps aux | grep ${pgid}), or kill it ("kill -TERM -- -${pgid}"). ` +
						`Do NOT just retry the same wait.\n${clampCmdOut((await fetchLog(size).catch(() => "")).trim())}`
					);
				}
				if (Date.now() > deadline) {
					// setsid made the script a process-group leader — kill the group.
					await kill();
					const log = await fetchLog(size);
					await poll(`rm -f ${JSON.stringify(base)}.*`);
					return `timeout after ${Math.round(budgetMs / 1000)}s (killed)\n${clampCmdOut(log.trim())}`;
				}
			}
		},
	};

	const savePlan: AgentTool<{ slug: string; plan: string }, string> = {
		name: "save_plan",
		description:
			"Save the implementation plan to <planDir>/<slug>.md. Only usable in Plan mode. Ends the planning phase — the user reviews the plan and starts implementation.",
		inputSchema: {
			type: "object",
			properties: {
				slug: { type: "string", description: "Short kebab-case file name (no extension)." },
				plan: { type: "string", description: "The full plan as markdown." },
			},
			required: ["slug", "plan"],
		},
		async execute(input) {
			// Same slug normalization as fileTools: paths and extensions are
			// stripped before sanitizing (models pass "plans/foo.md" sometimes).
			const rawSlug = String(input.slug || "plan").split("/").pop()!.replace(/\.(md|markdown)$/i, "");
			const slug = rawSlug.replace(/[^\w-]+/g, "-").slice(0, 60) || "plan";
			const dir = (opts.planDir ?? `${workdir}/.kronyx/plans`).replace(/\/+$/, "");
			await sandbox.run(`mkdir -p ${JSON.stringify(dir)}`, { cwd: workdir });
			await sandbox.writeFile(`${dir}/${slug}.md`, input.plan);
			opts.onPlanSaved?.(slug, input.plan);
			return `Saved plan to ${dir}/${slug}.md — share it with the user and stop.`;
		},
	};

	const plansDir = (): string => (opts.planDir ?? `${workdir}/.kronyx/plans`).replace(/\/+$/, "");
	const listPlansTool: AgentTool<Record<string, never>, string> = {
		name: "list_plans",
		description: "List plans saved earlier in this session — slugs, one per line. Read one with read_plan.",
		inputSchema: { type: "object", properties: {} },
		async execute() {
			if (opts.onListPlans) {
				const plans = await opts.onListPlans().catch(() => []);
				if (!plans.length) return "No saved plans.";
				return plans.map((p) => `${p.slug}${p.updatedAt ? `  (${p.updatedAt})` : ""}`).join("\n");
			}
			const ls = await sandbox.run(`ls -1 ${JSON.stringify(plansDir())} 2>/dev/null || true`, { cwd: workdir });
			const names = ls.stdout
				.split("\n")
				.map((n) => n.trim())
				.filter((n) => n.endsWith(".md"));
			return names.length ? names.map((n) => n.slice(0, -3)).join("\n") : "No saved plans.";
		},
	};
	const readPlan: AgentTool<{ slug: string }, string> = {
		name: "read_plan",
		description: "Read a plan saved earlier in this session (see list_plans for slugs). Returns the plan markdown.",
		inputSchema: {
			type: "object",
			properties: { slug: { type: "string", description: "Plan slug, e.g. from list_plans." } },
			required: ["slug"],
		},
		async execute(input) {
			const slug = String(input.slug ?? "").replace(/[^\w-]+/g, "-").slice(0, 60);
			if (!slug) return "read_plan: a slug is required.";
			if (opts.onReadPlan) {
				const md = await opts.onReadPlan(slug).catch(() => null);
				return md ?? `No plan named "${slug}".`;
			}
			const content = await sandbox.readFile(`${plansDir()}/${slug}.md`).catch(() => null);
			return content ?? `No plan named "${slug}".`;
		},
	};

	return [readFile, writeFile, editFile, undoEdit, appendFile, insertLines, listFiles, searchFiles, runCommand, savePlan, listPlansTool, readPlan];
}
