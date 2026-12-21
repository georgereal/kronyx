/**
 * Read-only call classification (vscode-free). Shared by steering, the kernel's
 * divergence tracking, and report analytics — kept in tools/ so core modules
 * can use it without importing defaults/steering (which itself consumes these).
 */

import { isReadOnlyCommand } from "./shellReadOnly";

/** Read-only tools whose calls can be batched into one turn (mirrors the parallel-read set). */
const READ_TOOL_NAMES = new Set([
	"read_file",
	"read_files",
	"list_files",
	"search_files",
	"recall_context",
	"get_diagnostics",
	"search_symbols",
	"get_type_api",
	"get_file_structure",
	"get_symbol_context",
	"get_call_hierarchy",
	"get_selection_context",
	"get_completions",
	"get_signature_help",
	"get_type_hierarchy",
	"get_repair_context",
	"list_code_actions",
	"post_edit_diagnostics",
	"list_plans",
	"read_plan",
]);

/** Language-intelligence (language-server-backed) tools. These are never
 *  gated as "reconstruction" reads — their output carries facts the edit spec
 *  cannot provide (real classpath symbols, diagnostics), so verify-before-
 *  reconstruction, repair-read rationing, refused-tool hiding and the steering
 *  circuit breaker all treat them as allowed. Mirrors symbolGrounding's set. */
export const LANGUAGE_INTEL_TOOLS: ReadonlySet<string> = new Set([
	"search_symbols",
	"get_type_api",
	"get_completions",
	"get_signature_help",
	"get_file_structure",
	"get_symbol_context",
	"get_type_hierarchy",
	"get_repair_context",
	"list_code_actions",
	"get_diagnostics",
	"get_selection_context",
	"post_edit_diagnostics",
	"get_call_hierarchy",
]);

/** Tools that gather context without changing anything — a turn made only of
 *  these is "exploration" for the wandering detector. */
export const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([...READ_TOOL_NAMES, "explore_codebase", "log_slice"]);

/** Shell tools whose `command` input is classified read-only by isReadOnlyCommand. */
export const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(["run_command", "start_process"]);

/** file_editor commands that only look at a file. Viewing is a read; a repeated view must escalate like a repeated read, not as a write. */
const READ_EDITOR_COMMANDS: ReadonlySet<string> = new Set(["view", "symbols"]);

/** True when a tool call is provably read-only: a read tool, or a shell call whose command classifies read-only. */
export const callIsReadOnly = (name: string, input: unknown): boolean =>
	READ_ONLY_TOOL_NAMES.has(name) ||
	(name === "file_editor" && READ_EDITOR_COMMANDS.has(String((input as { command?: unknown })?.command ?? ""))) ||
	(SHELL_TOOL_NAMES.has(name) && isReadOnlyCommand(String((input as { command?: unknown })?.command ?? "")));
