/**
 * Tool surface (vscode-free). Overlapping edit tools are a measured error source
 * for non-frontier models (qwen, 2026-12-16: four file_editor argument-shape errors
 * in one run with write_file/edit_file also offered). When the control matrix asks
 * for a single editor, the duplicates are hidden — but only when edit_file and
 * write_file are both available, so no run ever loses the ability to edit.
 */
const DUPLICATE_EDITORS = ["file_editor", "insert_lines", "append_file"];

export function singleEditorHidden(enabled: boolean, available: Iterable<string>): string[] {
	if (!enabled) return [];
	const names = new Set(available);
	if (!names.has("edit_file") || !names.has("write_file")) return [];
	return DUPLICATE_EDITORS.filter((n) => names.has(n));
}
