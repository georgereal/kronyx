/**
 * The files of a recorded run as they stood at one event: its writes are made again, in order, with today's tools in a
 * copy of the project, and what the observer read back counts over them. A write that today's tools refuse and nothing
 * read back leaves the file unknown.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { SessionEvent } from "../src/harness/core/contracts/events";
import { stripWorkingOutInput } from "../src/harness/tools/leftovers";
import { createFileTools, noteShownLines } from "../src/tools/fileTools";

const WRITES = /^(?:write_file|edit_file|replace_lines|undo_edit|insert_lines|file_editor)$/;

/** Makes the writes of `events` in `root`. Returns the files written, and those whose text is not known for certain. */
export async function writeFilesAt(events: readonly SessionEvent[], root: string): Promise<{ wrote: string[]; unknown: string[] }> {
	const tools = new Map(createFileTools({ root } as never).map((t) => [t.name, t]));
	const calls = new Map<string, { name: string; input: Record<string, unknown> }>();
	const first = new Map<string, string | undefined>();
	const unknown = new Set<string>();
	const read = (p: string) => (existsSync(path.join(root, p)) ? readFileSync(path.join(root, p), "utf8") : undefined);
	const track = (p: string) => { if (!first.has(p)) first.set(p, read(p)); };
	for (const e of events) {
		if (e.type === "model.response") for (const c of e.toolCalls ?? []) calls.set(c.callId, { name: c.name, input: (c.input && typeof c.input === "object" ? c.input : {}) as Record<string, unknown> });
		else if (e.type === "workspace.changed") for (const c of e.changes) {
			if (path.isAbsolute(c.path)) continue;
			track(c.path);
			if (c.kind === "deleted") rmSync(path.join(root, c.path), { force: true });
			else if (typeof c.content === "string") {
				mkdirSync(path.dirname(path.join(root, c.path)), { recursive: true });
				writeFileSync(path.join(root, c.path), c.content);
				unknown.delete(c.path);
			} else unknown.add(c.path);
		} else if (e.type === "tool.finished") {
			const call = calls.get(e.callId);
			const output = String(e.output ?? "");
			const p = call && WRITES.test(call.name) && typeof call.input.path === "string" && !path.isAbsolute(call.input.path) ? call.input.path : undefined;
			const tool = call && tools.get(call.name);
			if (!p || !tool || !(e.ok || /applied [1-9]\d* of \d+ edits/.test(output))) continue;
			track(p);
			// The result shows the file as it was then: that is the file, whatever today's tool would make of the edit.
			const whole = shownWhole(output);
			if (whole !== undefined) {
				mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
				writeFileSync(path.join(root, p), whole);
				unknown.delete(p);
				continue;
			}
			const input = /\[harness: \d+ lines? of working-out comments were left out/.test(output) ? stripWorkingOutInput(call.input, p, first.get(p)).input : call.input;
			const before = read(p);
			if (before !== undefined) noteShownLines(root, p, 1, before.split("\n").length);
			try { await tool.execute(input as never, { agentId: "files-at", iteration: 1 } as never); if (call.name === "write_file") unknown.delete(p); } catch { unknown.add(p); }
		}
	}
	return { wrote: [...first.keys()], unknown: [...unknown] };
}

/** The file a tool result shows from its first line to its last. */
export function shownWhole(output: string): string | undefined {
	const head = /\(lines 1-(\d+) of (\d+)\):?[^\n]*\n/.exec(output);
	if (!head || head[1] !== head[2]) return undefined;
	const lines: string[] = [];
	for (const l of output.slice(head.index + head[0].length).split("\n")) {
		const m = /^\s*(\d+)\| ?(.*)$/.exec(l);
		if (!m || Number(m[1]) !== lines.length + 1) break;
		lines.push(m[2]!);
	}
	return lines.length === Number(head[1]) ? lines.join("\n") : undefined;
}
