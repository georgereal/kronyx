import { promises as fs } from "node:fs";
import { completionLabelText, noSymbolMatchText, parameterLabelText } from "../tools/ideLabels";
import { cleanHoverMarkdown } from "../context/ingest/apiLookupFacts";
import * as path from "node:path";
import * as vscode from "vscode";
import type { AgentTool } from "@cline/shared";

/** Diagnostic sink — controller wires this to memory_events (op "ide_context"). */
export type IdeReport = (d: Record<string, unknown>) => void;

const TIMEOUT_MS = 10_000;
const MAX_SYMBOLS = 50;
const MAX_REFS = 30;
const MAX_DIAG_FILES = 50;
const MAX_DIAG_PER_FILE = 10;
const TRUNC_MARKER = "...";
const MAX_HOVER_CHARS = 1_500;

async function withTimeout<T>(p: Promise<T> | Thenable<T>, _what: string): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			Promise.resolve(p),
			new Promise<undefined>((res) => {
				timer = setTimeout(() => res(undefined), TIMEOUT_MS);
			}),
		]);
	} catch {
		return undefined; // provider absent, language server cold, or virtual fs
	} finally {
		clearTimeout(timer);
	}
}

const SEVERITY = ["error", "warning", "info", "hint"] as const;
const MAX_CODE_ACTIONS = 50;
/** How long diagnostics must stay unchanged before they become the "before"
 *  baseline post_edit_diagnostics diffs against — covers the republish burst
 *  a save triggers without waiting for the model to ask. */
const DIAG_SETTLE_MS = 1_500;

interface DiagSnap {
	/** Lines as of the last settled publish — the pre-edit baseline. */
	settled: string[];
	/** Lines from the newest publish, promoted to settled once quiet. */
	pending?: string[];
	timer?: ReturnType<typeof setTimeout>;
}

const diagSnaps = new Map<string, DiagSnap>();
let diagWatchStarted = false;

const fmtDiagLines = (uri: vscode.Uri, diags: readonly vscode.Diagnostic[]): string[] =>
	diags
		.filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning)
		.map((d) => `${d.range.start.line + 1}:${d.range.start.character + 1} [${SEVERITY[d.severity]}] ${d.message.split("\n")[0]}`)
		.slice(0, MAX_DIAG_PER_FILE);

/** Keeps a settled per-file diagnostic baseline so post_edit_diagnostics does
 *  not depend on the model carrying a before-snapshot through its own context.
 *  Registered once per extension host; snaps are keyed by absolute path. */
const ensureDiagWatch = (rel: (uri: vscode.Uri) => string): void => {
	if (diagWatchStarted) return;
	diagWatchStarted = true;
	const promote = (fsPath: string) => {
		const snap = diagSnaps.get(fsPath);
		if (!snap?.pending) return;
		snap.settled = snap.pending;
		snap.pending = undefined;
	};
	for (const [uri, diags] of vscode.languages.getDiagnostics()) {
		if (uri.scheme !== "file") continue;
		diagSnaps.set(uri.fsPath, { settled: fmtDiagLines(uri, diags).map((l) => `${rel(uri)}:${l}`) });
	}
	vscode.languages.onDidChangeDiagnostics((e) => {
		for (const uri of e.uris) {
			if (uri.scheme !== "file") continue;
			const snap = diagSnaps.get(uri.fsPath) ?? { settled: [] };
			if (snap.timer) clearTimeout(snap.timer);
			snap.pending = fmtDiagLines(uri, vscode.languages.getDiagnostics(uri)).map((l) => `${rel(uri)}:${l}`);
			snap.timer = setTimeout(() => promote(uri.fsPath), DIAG_SETTLE_MS);
			diagSnaps.set(uri.fsPath, snap);
		}
	});
};

interface IdeToolOptions {
	root: string;
	report?: IdeReport;
	/** Snapshot a file before an LSP edit touches it (diff review). */
	onBeforeWrite?: (abs: string, before: string) => void;
	/** Notify that an LSP edit changed a file on disk. */
	onFileChanged?: (abs: string) => void;
}

/**
 * IDE-context tools: language-service queries (symbols, refs, hover,
 * diagnostics) so the agent doesn't grep/read files the IDE already
 * understands. Extension-only — cloud runs never see these tools.
 */
// biome-ignore lint/suspicious/noExplicitAny: tool inputs vary per tool
export function createIdeTools(options: IdeToolOptions): AgentTool<any, string>[] {
	const isOutside = (r: string): boolean =>
		!r || r === ".." || r.startsWith(`..${path.sep}`) || path.isAbsolute(r);
	const rel = (uri: vscode.Uri): string => {
		const r = path.relative(options.root, uri.fsPath);
		return (isOutside(r) ? uri.fsPath : r).split(path.sep).join("/");
	};
	const inWorkspace = (uri: vscode.Uri): boolean =>
		uri.scheme === "file" && !isOutside(path.relative(options.root, uri.fsPath));
	const uriFor = (file: string): vscode.Uri =>
		vscode.Uri.file(path.isAbsolute(file) ? file : path.join(options.root, file));

	const fmtLoc = (l: vscode.Location | vscode.LocationLink): string => {
		const range = l instanceof vscode.Location ? l.range : (l.targetSelectionRange ?? l.targetRange);
		const uri = l instanceof vscode.Location ? l.uri : l.targetUri;
		return `${rel(uri)}:${range.start.line + 1}`;
	};

	const hoverText = (h: vscode.Hover): string =>
		h.contents
			.map((c) => cleanHoverMarkdown(typeof c === "string" ? c : "value" in c ? c.value : ""))
			.join("\n")
			.trim()
			.slice(0, MAX_HOVER_CHARS);

	const flatSymbols = (symbols: vscode.DocumentSymbol[], depth = 0): string[] => {
		const lines: string[] = [];
		for (const s of symbols.slice(0, MAX_SYMBOLS)) {
			lines.push(`${"  ".repeat(depth)}${s.name}  ${vscode.SymbolKind[s.kind].toLowerCase()}  :${s.range.start.line + 1}-${s.range.end.line + 1}`);
			if (s.children?.length) lines.push(...flatSymbols(s.children, depth + 1));
		}
		return lines;
	};

	const exec = async <T>(cmd: string, ...args: unknown[]): Promise<T | undefined> =>
		withTimeout<T>(vscode.commands.executeCommand<T>(cmd, ...args), cmd);

	ensureDiagWatch(rel);

	return [
		{
			name: "get_diagnostics",
			executionMode: "parallel",
			description:
				"Errors, warnings and hints the IDE's language servers already computed — no build needed. " +
				"Call before editing (baseline) and after (what your change introduced). Optionally scoped to one file.",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "Optional workspace-relative file; omit for the whole workspace." },
					severity: { type: "string", enum: ["error", "warning", "info", "hint"], description: "Minimum severity (default: warning)." },
				},
			},
			async execute(input: { path?: string; severity?: string }) {
				const t0 = Date.now();
				const sevIdx = SEVERITY.indexOf((input.severity ?? "warning") as (typeof SEVERITY)[number]);
				const minSev = sevIdx < 0 ? SEVERITY.indexOf("warning") : sevIdx;
				const entries = input.path
					? ([[uriFor(input.path), vscode.languages.getDiagnostics(uriFor(input.path))]] as [vscode.Uri, vscode.Diagnostic[]][])
					: vscode.languages.getDiagnostics().filter(([u]) => inWorkspace(u));
				const lines: string[] = [];
				let files = 0;
				let total = 0;
				for (const [uri, diags] of entries) {
					if (files >= MAX_DIAG_FILES) break;
					const kept = diags.filter((d) => d.severity <= minSev).slice(0, MAX_DIAG_PER_FILE);
					if (!kept.length) continue;
					files++;
					for (const d of kept) {
						total++;
						lines.push(`${rel(uri)}:${d.range.start.line + 1}:${d.range.start.character + 1} [${SEVERITY[d.severity]}]${d.source ? ` ${d.source}:` : ""} ${d.message.split("\n")[0]}`);
					}
				}
				options.report?.({ op: "ide_context", tool: "get_diagnostics", files, results: total, tookMs: Date.now() - t0 });
				return lines.length ? lines.join("\n") : "No diagnostics.";
			},
		},
		{
			name: "search_symbols",
			executionMode: "parallel",
			description:
				"Search workspace symbols (classes, functions, methods, interfaces) by name — uses the language server index, " +
				"much faster and more precise than search_files for 'where is X'.",
			inputSchema: {
				type: "object",
				properties: { query: { type: "string", description: "Symbol name or fragment (e.g. PaymentService, processPayment)." } },
				required: ["query"],
			},
			async execute(input: { query?: string }) {
				const t0 = Date.now();
				// Language servers match ONE name fragment per query (jdtls: prefix/camel-case) — a
				// multi-word query like "XSSFReader SheetHandler" matches nothing, ever. Query each
				// term separately and merge, so the model's natural phrasing still finds facts.
				const terms = [...new Set(String(input.query ?? "").split(/[\s,;|]+/).filter(Boolean))].slice(0, 4);
				const batches = await Promise.all((terms.length ? terms : [""]).map((q) => exec<vscode.SymbolInformation[]>("vscode.executeWorkspaceSymbolProvider", q)));
				const seen = new Set<string>();
				const syms = batches.flatMap((b) => b ?? []).filter((s) => {
					const k = `${s.name}|${s.containerName}|${s.location.uri.toString()}`;
					return seen.has(k) ? false : (seen.add(k), true);
				});
				options.report?.({ op: "ide_context", tool: "search_symbols", results: syms.length, tookMs: Date.now() - t0 });
				if (!syms.length) return noSymbolMatchText(terms);
				return syms
					.slice(0, MAX_SYMBOLS)
					.map((s) => `${s.name}  ${vscode.SymbolKind[s.kind].toLowerCase()}${s.containerName ? `  in ${s.containerName}` : ""}  ${fmtLoc(s.location)}`)
					.join("\n");
			},
		},
		{
			name: "get_file_structure",
			executionMode: "parallel",
			description:
				"Hierarchical symbol outline of one file (classes → methods → fields) with line ranges — " +
				"orient on a file's structure without reading it whole.",
			inputSchema: {
				type: "object",
				properties: { path: { type: "string", description: "Workspace-relative file path." } },
				required: ["path"],
			},
			async execute(input: { path?: string }) {
				const t0 = Date.now();
				const result = await exec<vscode.DocumentSymbol[] | vscode.SymbolInformation[]>(
					"vscode.executeDocumentSymbolProvider",
					uriFor(String(input.path ?? "")),
				);
				options.report?.({ op: "ide_context", tool: "get_file_structure", file: input.path, results: result?.length ?? 0, tookMs: Date.now() - t0 });
				if (!result?.length) return "No symbols (file has none, or no document-symbol provider for this language).";
				if ("children" in (result[0] as vscode.DocumentSymbol) || "range" in (result[0] as vscode.DocumentSymbol)) {
					return flatSymbols(result as vscode.DocumentSymbol[]).slice(0, MAX_SYMBOLS * 2).join("\n");
				}
				return (result as vscode.SymbolInformation[])
					.slice(0, MAX_SYMBOLS * 2)
					.map((s) => `${s.name}  ${vscode.SymbolKind[s.kind].toLowerCase()}  :${s.location.range.start.line + 1}`)
					.join("\n");
			},
		},
		{
			name: "get_symbol_context",
			executionMode: "parallel",
			description:
				"Everything the IDE knows about the symbol at a position: definition, references (callers), " +
				"implementations, type definition, declaration, and hover type/signature — replaces several searches and file reads.",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "Workspace-relative file containing the symbol." },
					line: { type: "integer", description: "1-based line of the symbol." },
					character: { type: "integer", description: "1-based column of the symbol." },
					want: {
						type: "array",
						items: {
							type: "string",
							enum: ["definition", "references", "implementations", "typeDefinition", "declaration", "hover"],
						},
						description: "Which facets to fetch (default: all).",
					},
				},
				required: ["path", "line", "character"],
			},
			async execute(input: { path?: string; line?: number; character?: number; want?: string[] }) {
				const t0 = Date.now();
				const uri = uriFor(String(input.path ?? ""));
				const pos = new vscode.Position(Math.max(0, (input.line ?? 1) - 1), Math.max(0, (input.character ?? 1) - 1));
				const FACETS = ["definition", "references", "implementations", "typeDefinition", "declaration", "hover"] as const;
				const want = new Set(input.want?.length ? input.want.filter((f) => (FACETS as readonly string[]).includes(f)) : FACETS);
				if (!want.size) return `No valid facets — want must be a subset of: ${FACETS.join(", ")}.`;
				const sections: string[] = [];
				const [defs, refs, impls, typeDefs, decls, hovers] = await Promise.all([
					want.has("definition") ? exec<(vscode.Location | vscode.LocationLink)[]>("vscode.executeDefinitionProvider", uri, pos) : undefined,
					want.has("references") ? exec<vscode.Location[]>("vscode.executeReferenceProvider", uri, pos, { includeDeclaration: false }) : undefined,
					want.has("implementations") ? exec<(vscode.Location | vscode.LocationLink)[]>("vscode.executeImplementationProvider", uri, pos) : undefined,
					want.has("typeDefinition") ? exec<(vscode.Location | vscode.LocationLink)[]>("vscode.executeTypeDefinitionProvider", uri, pos) : undefined,
					want.has("declaration") ? exec<(vscode.Location | vscode.LocationLink)[]>("vscode.executeDeclarationProvider", uri, pos) : undefined,
					want.has("hover") ? exec<vscode.Hover[]>("vscode.executeHoverProvider", uri, pos) : undefined,
				]);
				const fmtList = (locs: readonly (vscode.Location | vscode.LocationLink)[] | undefined, cap: number) =>
					(locs ?? []).slice(0, cap).map(fmtLoc).join("\n");
				if (defs !== undefined) sections.push(`Definitions:\n${fmtList(defs, 8) || "(none)"}`);
				if (refs !== undefined) {
					sections.push(`References (${refs?.length ?? 0}${(refs?.length ?? 0) > MAX_REFS ? `, first ${MAX_REFS}` : ""}):\n${fmtList(refs, MAX_REFS) || "(none)"}`);
				}
				if (impls !== undefined) sections.push(`Implementations:\n${fmtList(impls, 12) || "(none)"}`);
				if (typeDefs !== undefined) sections.push(`Type definitions:\n${fmtList(typeDefs, 8) || "(none)"}`);
				if (decls !== undefined) sections.push(`Declarations:\n${fmtList(decls, 8) || "(none)"}`);
				if (hovers !== undefined) sections.push(`Hover:\n${(hovers ?? []).map(hoverText).filter(Boolean).join("\n---\n") || "(none)"}`);
				options.report?.({
					op: "ide_context",
					tool: "get_symbol_context",
					file: input.path,
					defs: defs?.length ?? 0,
					refs: refs?.length ?? 0,
					impls: impls?.length ?? 0,
					tookMs: Date.now() - t0,
				});
				return sections.join("\n\n");
			},
		},
		{
			name: "get_call_hierarchy",
			executionMode: "parallel",
			description:
				"Call hierarchy for the function/method at a position: incoming = who calls it, outgoing = what it calls. " +
				"More precise than references for tracing call flow.",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "Workspace-relative file containing the function." },
					line: { type: "integer", description: "1-based line of the function name." },
					character: { type: "integer", description: "1-based column of the function name." },
					direction: { type: "string", enum: ["incoming", "outgoing"], description: "Callers or callees (default: incoming)." },
				},
				required: ["path", "line", "character"],
			},
			async execute(input: { path?: string; line?: number; character?: number; direction?: string }) {
				const t0 = Date.now();
				const uri = uriFor(String(input.path ?? ""));
				const pos = new vscode.Position(Math.max(0, (input.line ?? 1) - 1), Math.max(0, (input.character ?? 1) - 1));
				const roots = await exec<vscode.CallHierarchyItem[]>("vscode.prepareCallHierarchy", uri, pos);
				const root = roots?.[0];
				if (!root) return "No call hierarchy (symbol isn't callable, or no provider for this language).";
				const direction = input.direction === "outgoing" ? "outgoing" : "incoming";
				const calls =
					direction === "incoming"
						? await exec<vscode.CallHierarchyIncomingCall[]>("vscode.provideIncomingCalls", root)
						: await exec<vscode.CallHierarchyOutgoingCall[]>("vscode.provideOutgoingCalls", root);
				options.report?.({ op: "ide_context", tool: "get_call_hierarchy", file: input.path, direction, results: calls?.length ?? 0, tookMs: Date.now() - t0 });
				if (!calls?.length) return `No ${direction} calls.`;
				const lines = calls.slice(0, MAX_REFS).flatMap((c) => {
					const item = direction === "incoming" ? (c as vscode.CallHierarchyIncomingCall).from : (c as vscode.CallHierarchyOutgoingCall).to;
					const ranges = direction === "incoming" ? (c as vscode.CallHierarchyIncomingCall).fromRanges : [item.range];
					return ranges.map((r) => `${item.name}  ${vscode.SymbolKind[item.kind].toLowerCase()}  ${rel(item.uri)}:${r.start.line + 1}`);
				});
				return lines.join("\n");
			},
		},
		{
			name: "rename_symbol",
			description:
				"Rename the symbol at a position across the whole workspace via the language server — updates every " +
				"reference safely. Prefer this over manual search-and-edit for renames.",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "Workspace-relative file containing the symbol." },
					line: { type: "integer", description: "1-based line of the symbol." },
					character: { type: "integer", description: "1-based column of the symbol." },
					new_name: { type: "string", description: "Replacement name." },
				},
				required: ["path", "line", "character", "new_name"],
			},
			async execute(input: { path?: string; line?: number; character?: number; new_name?: string }) {
				const t0 = Date.now();
				const newName = String(input.new_name ?? "").trim();
				if (!newName) return "new_name is empty.";
				const uri = uriFor(String(input.path ?? ""));
				const pos = new vscode.Position(Math.max(0, (input.line ?? 1) - 1), Math.max(0, (input.character ?? 1) - 1));
				const prep = await exec<vscode.Range | { range: vscode.Range; placeholder: string }>("vscode.prepareRename", uri, pos);
				if (!prep) return "Cannot rename here (not a renameable symbol, or no rename provider for this language).";
				const edit = await exec<vscode.WorkspaceEdit>("vscode.executeDocumentRenameProvider", uri, pos, newName);
				if (!edit) return "Rename failed — the language server returned no edit.";
				const files = new Map<string, vscode.Uri>();
				for (const [u] of edit.entries()) {
					if (inWorkspace(u)) files.set(u.fsPath, u);
				}
				if (!files.size) return "Rename produced no in-workspace edits.";
				for (const abs of files.keys()) {
					const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === abs);
					const before = doc ? doc.getText() : await fs.readFile(abs, "utf8").catch(() => "");
					options.onBeforeWrite?.(abs, before);
				}
				const applied = await vscode.workspace.applyEdit(edit);
				if (!applied) return "Rename failed — the workspace edit was rejected.";
				await Promise.all(
					[...files.values()].map(async (u) => {
						const doc = await vscode.workspace.openTextDocument(u);
						await doc.save();
						options.onFileChanged?.(u.fsPath);
					}),
				);
				const edits = [...files.values()].flatMap((u) =>
					(edit.get(u) ?? []).map((e) => `${rel(u)}:${e.range.start.line + 1}`),
				);
				options.report?.({
					op: "ide_context",
					tool: "rename_symbol",
					file: input.path,
					newName,
					files: files.size,
					edits: edits.length,
					tookMs: Date.now() - t0,
				});
				return `Renamed to "${newName}" — ${edits.length} edit(s) in ${files.size} file(s):\n${edits.slice(0, MAX_REFS).join("\n")}`;
			},
		},
		{
			name: "list_code_actions",
			executionMode: "parallel",
			description:
				"List the code actions (quick-fixes, refactors) the language server suggests at a position — " +
				"titles, kinds, and edit previews only; nothing is applied. Use apply_code_action to perform one.",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "Workspace-relative file." },
					line: { type: "integer", description: "1-based line of the position." },
					character: { type: "integer", description: "1-based column of the position." },
				},
				required: ["path", "line", "character"],
			},
			async execute(input: { path?: string; line?: number; character?: number }) {
				const t0 = Date.now();
				const uri = uriFor(String(input.path ?? ""));
				const pos = new vscode.Position(Math.max(0, (input.line ?? 1) - 1), Math.max(0, (input.character ?? 1) - 1));
				const prep = await exec<vscode.CodeAction[]>("vscode.executeCodeActionProvider", uri, new vscode.Range(pos, pos));
				options.report?.({ op: "ide_context", tool: "list_code_actions", providerDown: prep === undefined, results: prep?.length ?? 0, tookMs: Date.now() - t0 });
				if (prep === undefined) return "No code action provider for this language (or it timed out).";
				const actions = prep.slice(0, MAX_CODE_ACTIONS);
				const out: string[] = [];
				for (const [i, a] of actions.entries()) {
					const kind = a.kind?.value ?? "";
					out.push(`${i}: -${a.title}${kind ? ` [${kind}]` : ""}`);
					if (a.edit) {
						for (const [u, edits] of a.edit.entries()) {
							for (const e of edits) {
								out.push(`  ${rel(u)}:${e.range.start.line + 1}:${e.range.start.character + 1} ${e.newText.slice(0, 80)}`);
							}
						}
					}
				}
				if (prep.length > MAX_CODE_ACTIONS) out.push(`${TRUNC_MARKER} ${prep.length - MAX_CODE_ACTIONS} more actions`);
				return out.length ? out.join("\n") : "No code actions.";
			},
		},
		{
			name: "apply_code_action",
			description:
				"Apply one code action listed by list_code_action — performs its workspace edit and saves the touched files. " +
				"Pass the action's index from the list result. Refusals and diagnostics after the edit are yours to check with get_diagnostics.",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "Workspace-relative file." },
					line: { type: "integer", description: "1-based line of the position." },
					character: { type: "integer", description: "1-based column of the position." },
					index: { type: "integer", description: "Index of the action in the list_code_actions result." },
				},
				required: ["path", "line", "character", "index"],
			},
			async execute(input: { path?: string; line?: number; character?: number; index?: number }) {
				const t0 = Date.now();
				const uri = uriFor(String(input.path ?? ""));
				const pos = new vscode.Position(Math.max(0, (input.line ?? 1) - 1), Math.max(0, (input.character ?? 1) - 1));
				const actions = await exec<vscode.CodeAction[]>("vscode.executeCodeActionProvider", uri, new vscode.Range(pos, pos));
				options.report?.({ op: "ide_context", tool: "apply_code_action", providerDown: actions === undefined, tookMs: Date.now() - t0 });
				if (actions === undefined) return "No code action provider for this language (or it timed out).";
				const action = actions[input.index ?? -1];
				if (!action) return `No action at index ${input.index ?? -1} — ${actions.length} action(s) available; re-run list_code_actions.`;
				if (!action.edit) {
					// Command-only actions (e.g. organize imports variants) can't be applied as edits here.
					return `Action "${action.title}" has no workspace edit — it is a command action and cannot be applied through this tool.`;
				}
				const files = new Map<string, vscode.Uri>();
				for (const [u] of action.edit.entries()) {
					if (inWorkspace(u)) files.set(u.fsPath, u);
				}
				if (!files.size) return "Action produced no in-workspace edits.";
				for (const abs of files.keys()) {
					const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === abs);
					const before = doc ? doc.getText() : await fs.readFile(abs, "utf8").catch(() => "");
					options.onBeforeWrite?.(abs, before);
				}
				const applied = await vscode.workspace.applyEdit(action.edit);
				if (!applied) return "Action failed — the workspace edit was rejected.";
				await Promise.all(
					[...files.values()].map(async (u) => {
						const doc = await vscode.workspace.openTextDocument(u);
						await doc.save();
						options.onFileChanged?.(u.fsPath);
					}),
				);
				options.report?.({ op: "ide_context", tool: "apply_code_action", applied: action.title, files: files.size, tookMs: Date.now() - t0 });
				return `Applied "${action.title}" — ${[...files.keys()].map((f) => rel(vscode.Uri.file(f))).join(", ")}. Check get_diagnostics for new issues.`;
			},
		},
		{
			name: "format_document",
			description:
				"Reformat a whole document with the language server's formatter and save it — the real " +
				"'format document' command. For a preview of the edits without applying, there is none; " +
				"this tool always applies.",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "Workspace-relative file to format." },
				},
				required: ["path"],
			},
			async execute(input: { path?: string }) {
				const t0 = Date.now();
				const uri = input.path ? uriFor(input.path) : vscode.window.activeTextEditor?.document.uri;
				if (!uri) return "No active editor and no path provided.";
				const result = await exec<vscode.TextEdit[]>("vscode.executeDocumentFormatProvider", uri);
				options.report?.({ op: "ide_context", tool: "format_document", providerDown: result === undefined, edits: result?.length ?? 0, tookMs: Date.now() - t0 });
				if (result === undefined) return "No format provider for this language (or it timed out).";
				if (!result.length) return "No formatting edits.";
				const abs = uri.fsPath;
				const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === abs);
				const before = doc ? doc.getText() : await fs.readFile(abs, "utf8").catch(() => "");
				options.onBeforeWrite?.(abs, before);
				const edit = new vscode.WorkspaceEdit();
				edit.set(uri, result);
				const applied = await vscode.workspace.applyEdit(edit);
				if (!applied) return "Format failed — the workspace edit was rejected.";
				const saved = await vscode.workspace.openTextDocument(uri);
				await saved.save();
				options.onFileChanged?.(abs);
				return `Formatted ${rel(uri)} — ${result.length} edit(s) applied and saved.`;
			},
		},
		{
			name: "get_selection_context",
			executionMode: "parallel",
			description:
				"Return the current editor selection as context text, plus surrounding lines (up to 10 before/after). " +
				"Useful for keeping agent focus on the active region across turns.",
			inputSchema: {
				type: "object",
				properties: {
					extend: { type: "integer", description: "Lines to extend selection by before/after (default: 5)." },
				},
			},
			async execute(input: { extend?: number }) {
				const editor = vscode.window.activeTextEditor;
				if (!editor) return "No active editor.";
				const doc = editor.document;
				const sel = editor.selection;
				const extend = Math.min(10, Math.max(0, input.extend ?? 5));
				const startLine = Math.max(0, sel.start.line - extend);
				const endLine = Math.min(doc.lineCount - 1, sel.end.line + extend);
				const selectedText = doc.getText(new vscode.Range(startLine, 0, endLine + 1, doc.lineAt(endLine).range.end.character));
				const beforeLines = sel.start.line > startLine ? doc.getText(new vscode.Range(startLine, 0, sel.start.line, 0)).replace(/\n$/, "") : "";
				const afterLines = endLine > sel.end.line ? doc.getText(new vscode.Range(sel.end.line + 1, 0, endLine + 1, 0)).replace(/\n$/, "") : "";
				return `Selection (lines ${sel.start.line + 1}-${sel.end.line + 1}):${selectedText ? " " + selectedText : ""}\n\nBefore:${beforeLines ? " " + beforeLines : ""}\n\nAfter:${afterLines ? " " + afterLines : ""}`;
			},
		},
		{
			name: "post_edit_diagnostics",
			executionMode: "parallel",
			description:
				"Report which diagnostics an edit introduced or resolved. beforeSnapshot is optional — when omitted, " +
				"the host's own settled diagnostic baseline (kept automatically around every write) is used.",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "File that was edited." },
					beforeSnapshot: { type: "string", description: "Optional diagnostics string from before the edit (as returned by get_diagnostics); omit to use the host baseline." },
				},
				required: ["path"],
			},
			async execute(input: { path: string; beforeSnapshot?: string }) {
				const t0 = Date.now();
				const target = uriFor(input.path);
				const after = vscode.languages.getDiagnostics(target);
				const afterLines = after
					.filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning)
					.map((d) => `${rel(uriFor(input.path))}:${d.range.start.line + 1}:${d.range.start.character + 1} [${SEVERITY[d.severity]}] ${d.message.split("\n")[0]}`)
					.slice(0, MAX_DIAG_PER_FILE);
				const hostBaseline = diagSnaps.get(target.fsPath)?.settled;
				const before = input.beforeSnapshot ?? (hostBaseline ? hostBaseline.join("\n") : "");
				if (!input.beforeSnapshot && hostBaseline === undefined) {
					options.report?.({ op: "ide_context", tool: "post_edit_diagnostics", path: input.path, baseline: "none", tookMs: Date.now() - t0 });
					return `No baseline diagnostics for ${input.path} yet — the language server has not published a settled snapshot. Call get_diagnostics first if you need the pre-edit state.`;
				}
				// Compare by file + severity + message so shifted line numbers don't count as new.
				const key = (l: string) => l.replace(/:\d+:\d+ /, " ");
				const beforeKeys = new Set(before.split("\n").filter(Boolean).map(key));
				const afterKeys = new Set(afterLines.map(key));
				const newDiagnostics = afterLines.filter((l) => !beforeKeys.has(key(l)));
				const resolved = before.split("\n").filter((b) => b.startsWith(`${rel(target)}:`) && !afterKeys.has(key(b)));
				const report: string[] = [];
				if (newDiagnostics.length) report.push(`New ${newDiagnostics.length} diagnostics:`);
				report.push(...newDiagnostics.slice(0, 10));
				if (resolved.length) report.push(`\nResolved ${resolved.length} diagnostics:`);
				report.push(...resolved.slice(0, 10));
				options.report?.({ op: "ide_context", tool: "post_edit_diagnostics", path: input.path, newCount: newDiagnostics.length, resolvedCount: resolved.length, tookMs: Date.now() - t0 });
				return report.join("\n") || "No diagnostic changes.";
			},
		},
		{
			name: "get_completions",
			executionMode: "parallel",
			description:
				"Code completions the language server suggests at a position — real API signatures, " +
				"not guesses. Use before writing a call to an unfamiliar class/method/package.",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "Workspace-relative file." },
					line: { type: "integer", description: "1-based line of the cursor position." },
					character: { type: "integer", description: "1-based column of the cursor position." },
				},
				required: ["path", "line", "character"],
			},
			async execute(input: { path?: string; line?: number; character?: number }) {
				const t0 = Date.now();
				const uri = uriFor(String(input.path ?? ""));
				const pos = new vscode.Position(Math.max(0, (input.line ?? 1) - 1), Math.max(0, (input.character ?? 1) - 1));
				const result = await exec<vscode.CompletionList | vscode.CompletionItem[]>("vscode.executeCompletionItemProvider", uri, pos);
				const items = Array.isArray(result) ? result : (result?.items ?? []);
				options.report?.({ op: "ide_context", tool: "get_completions", providerDown: result === undefined, results: items.length, tookMs: Date.now() - t0 });
				if (result === undefined) return "No completion provider for this language (or it timed out).";
				if (!items.length) return "No completions at this position.";
				return items
					.slice(0, MAX_SYMBOLS)
					.map((i) => `${completionLabelText(i.label)}${i.detail ? `  ${i.detail}` : ""}${i.kind !== undefined ? `  [${vscode.CompletionItemKind[i.kind].toLowerCase()}]` : ""}`)
					.join("\n");
			},
		},
		{
			name: "get_signature_help",
			executionMode: "parallel",
			description:
				"Signature help at a call position — the overloads, parameter names/types, and which " +
				"parameter is active. Use when writing or fixing a call to confirm arity and argument order.",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "Workspace-relative file." },
					line: { type: "integer", description: "1-based line inside the call's parentheses." },
					character: { type: "integer", description: "1-based column inside the call's parentheses." },
				},
				required: ["path", "line", "character"],
			},
			async execute(input: { path?: string; line?: number; character?: number }) {
				const t0 = Date.now();
				const uri = uriFor(String(input.path ?? ""));
				const pos = new vscode.Position(Math.max(0, (input.line ?? 1) - 1), Math.max(0, (input.character ?? 1) - 1));
				const help = await exec<vscode.SignatureHelp>("vscode.executeSignatureHelpProvider", uri, pos);
				options.report?.({ op: "ide_context", tool: "get_signature_help", providerDown: help === undefined, results: help?.signatures.length ?? 0, tookMs: Date.now() - t0 });
				if (help === undefined) return "No signature-help provider for this language (or it timed out).";
				if (!help.signatures.length) return "No signature help at this position (not inside a call, or no provider).";
				const active = help.activeSignature;
				return help.signatures
					.map((s, i) => {
						const marker = i === active ? "> " : "  ";
						const params = s.parameters?.map((p) => parameterLabelText(p.label, s.label)).join(", ") ?? "";
						return `${marker}${s.label}${params ? ` — params: ${params}` : ""}`;
					})
					.join("\n");
			},
		},
		{
			name: "get_type_hierarchy",
			executionMode: "parallel",
			description:
				"Type hierarchy around the symbol at a position — supertypes (what it extends/implements) " +
				"and subtypes (what extends/implements it), one level deep, with locations.",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "Workspace-relative file." },
					line: { type: "integer", description: "1-based line of the type symbol." },
					character: { type: "integer", description: "1-based column of the type symbol." },
					direction: { type: "string", enum: ["supertypes", "subtypes", "both"], description: "Which side to show (default: both)." },
				},
				required: ["path", "line", "character"],
			},
			async execute(input: { path?: string; line?: number; character?: number; direction?: string }) {
				const t0 = Date.now();
				const uri = uriFor(String(input.path ?? ""));
				const pos = new vscode.Position(Math.max(0, (input.line ?? 1) - 1), Math.max(0, (input.character ?? 1) - 1));
				const roots = await exec<vscode.TypeHierarchyItem[]>("vscode.prepareTypeHierarchy", uri, pos);
				options.report?.({ op: "ide_context", tool: "get_type_hierarchy", providerDown: roots === undefined, results: roots?.length ?? 0, tookMs: Date.now() - t0 });
				if (roots === undefined) return "No type-hierarchy provider for this language (or it timed out).";
				const root = roots[0];
				if (!root) return "No type hierarchy here (symbol is not a type, or no provider).";
				const direction = input.direction === "supertypes" || input.direction === "subtypes" ? input.direction : "both";
				const [supers, subs] = await Promise.all([
					direction !== "subtypes" ? exec<vscode.TypeHierarchyItem[]>("vscode.provideSupertypes", root) : undefined,
					direction !== "supertypes" ? exec<vscode.TypeHierarchyItem[]>("vscode.provideSubtypes", root) : undefined,
				]);
				const fmt = (items: vscode.TypeHierarchyItem[] | undefined, label: string) =>
					items?.length
						? [`${label}:`, ...items.slice(0, MAX_SYMBOLS).map((i) => `  ${i.name}  ${vscode.SymbolKind[i.kind].toLowerCase()}  ${rel(i.uri)}:${i.selectionRange.start.line + 1}`)]
						: [];
				const lines = [`${root.name}  ${vscode.SymbolKind[root.kind].toLowerCase()}  ${rel(root.uri)}:${root.selectionRange.start.line + 1}`, ...fmt(supers, "Extends/implements"), ...fmt(subs, "Extended/implemented by")];
				return lines.join("\n");
			},
		},
		{
			name: "get_repair_context",
			executionMode: "parallel",
			description:
				"One bounded repair briefing at a position: hover type/signature, signature help, top completions, " +
				"diagnostics on nearby lines, and suggested quick fixes — everything needed to fix a compiler " +
				"error without orchestrating five separate language queries.",
			inputSchema: {
				type: "object",
				properties: {
					path: { type: "string", description: "Workspace-relative file containing the error." },
					line: { type: "integer", description: "1-based line of the error or symbol." },
					character: { type: "integer", description: "1-based column of the error or symbol." },
				},
				required: ["path", "line", "character"],
			},
			async execute(input: { path?: string; line?: number; character?: number }) {
				const t0 = Date.now();
				const uri = uriFor(String(input.path ?? ""));
				const line0 = Math.max(0, (input.line ?? 1) - 1);
				const pos = new vscode.Position(line0, Math.max(0, (input.character ?? 1) - 1));
				const range = new vscode.Range(pos, pos);
				const [hovers, help, completions, actions] = await Promise.all([
					exec<vscode.Hover[]>("vscode.executeHoverProvider", uri, pos),
					exec<vscode.SignatureHelp>("vscode.executeSignatureHelpProvider", uri, pos),
					exec<vscode.CompletionList | vscode.CompletionItem[]>("vscode.executeCompletionItemProvider", uri, pos),
					exec<vscode.CodeAction[]>("vscode.executeCodeActionProvider", uri, range),
				]);
				const nearDiags = vscode.languages
					.getDiagnostics(uri)
					.filter((d) => Math.abs(d.range.start.line - line0) <= 3 && d.severity <= vscode.DiagnosticSeverity.Warning)
					.slice(0, MAX_DIAG_PER_FILE);
				const sections: string[] = [];
				const hover = hovers?.map(hoverText).filter(Boolean).join("\n");
				if (hover) sections.push(`Hover:\n${hover}`);
				if (help?.signatures.length) {
					sections.push(`Signature:\n${help.signatures.map((s) => `  ${s.label}`).join("\n")}`);
				}
				const items = Array.isArray(completions) ? completions : (completions?.items ?? []);
				if (items.length) sections.push(`Completions:\n${items.slice(0, 10).map((i) => `  ${completionLabelText(i.label)}${i.detail ? ` — ${i.detail}` : ""}`).join("\n")}`);
				if (nearDiags.length) {
					sections.push(`Nearby diagnostics:\n${nearDiags.map((d) => `  ${rel(uri)}:${d.range.start.line + 1}:${d.range.start.character + 1} [${SEVERITY[d.severity]}] ${d.message.split("\n")[0]}`).join("\n")}`);
				}
				if (actions?.length) {
					sections.push(`Quick fixes:\n${actions.slice(0, 10).map((a, i) => `  ${i}: ${a.title}${a.kind ? ` [${a.kind.value}]` : ""}`).join("\n")}`);
				}
				options.report?.({
					op: "ide_context",
					tool: "get_repair_context",
					file: input.path,
					hover: !!hover,
					signature: !!help?.signatures.length,
					completions: items.length,
					diagnostics: nearDiags.length,
					actions: actions?.length ?? 0,
					tookMs: Date.now() - t0,
				});
				return sections.length ? sections.join("\n\n") : "No language intelligence at this position (no provider, or nothing to report).";
			},
		},
		];
}
