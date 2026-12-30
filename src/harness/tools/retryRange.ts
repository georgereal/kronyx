import type { SessionEvent } from "../core/contracts";

/** Resolve only the latest matching refusal. The model supplies the reference
 * and confirms the range. The file tool checks the hash again after approval. */
export function resolveRangeRetry(events: readonly SessionEvent[], runId: string, input: Record<string, unknown>) {
	const id = input.reuse_call_id;
	if (typeof id !== "string" || !id || input.new_text != null) return;
	const run = events.filter(e => e.runId === runId);
	const matches = run.filter(e => e.type === "tool.finished" && e.callId === id);
	const prior = matches[0];
	if (matches.length !== 1 || prior?.type !== "tool.finished" || prior.name !== "replace_lines" || prior.ok || prior.refused) return;
	const base = prior.editBase;
	if (!base || !("hash" in base) || !base.retry || base.path !== input.path ||
		base.retry.start !== input.start_line || base.retry.end !== input.end_line) return;
	const requests = run.filter(e => e.type === "tool.requested" && e.callId === id);
	const request = requests[0];
	if (requests.length !== 1 || request?.type !== "tool.requested" || request.name !== prior.name || request.seq >= prior.seq) return;
	const old = request.input as Record<string, unknown> | null;
	if (old?.path !== base.path || typeof old.new_text !== "string" || !old.new_text) return;
	if (run.some(e => e.seq > prior.seq && (e.type === "workspace.changed" ||
		(e.type === "tool.requested" && ["replace_lines", "edit_file", "write_file", "file_editor", "apply_patch", "run_command"].includes(e.name))))) return;
	return { hash: base.hash, input: { path: base.path, start_line: base.retry.start, end_line: base.retry.end, new_text: old.new_text } };
}
