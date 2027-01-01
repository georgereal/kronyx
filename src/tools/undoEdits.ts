/**
 * What the file tools wrote, so the model can take an edit of its own back (`undo_edit`). Only the model calls it: the
 * harness never puts a file back. A fix the harness made on top of an edit goes with that edit.
 */
import fsSync from "node:fs";
import path from "node:path";

interface Written { before: string | null; after: string }

const KEEP = 20;
const STACKS = new Map<string, Map<string, Written[]>>();

const keyOf = (root: string): string => {
	try { return fsSync.realpathSync(path.resolve(root)); } catch { return path.resolve(root); }
};
const lf = (t: string) => t.replace(/\r\n/g, "\n");
const relOf = (rel: string) => rel.replace(/\\/g, "/").replace(/^\.\//, "");

export type Undone = { text: string | null; note: string } | { problem: string };

export class EditHistory {
	constructor(private readonly files: Map<string, Written[]> = new Map()) {}

	wrote(rel: string, before: string | null, after: string): void {
		if (before === after) return;
		const key = relOf(rel);
		const list = this.files.get(key) ?? [];
		list.push({ before, after });
		if (list.length > KEEP) list.shift();
		this.files.set(key, list);
	}

	/** The harness's own change to a file, made on top of the model's latest edit. */
	harnessWrote(rel: string, before: string, after: string): void {
		const top = this.files.get(relOf(rel))?.at(-1);
		if (top && lf(top.after) === lf(before)) top.after = after;
	}

	/** The file without the latest edit. Something else may have changed it since: then only the lines of the edit go
	 *  back, and only where they still stand once. */
	undo(rel: string, now: string | null): Undone {
		const key = relOf(rel);
		const list = this.files.get(key);
		const top = list?.at(-1);
		if (!list || !top) return { problem: `There is no edit of ${key} to undo: no file tool changed it in this session.` };
		const done = (text: string | null, more = "") => {
			list.pop();
			return { text, note: text === null ? `Undone: ${key} did not exist before that edit, so it is gone again.` : `Undone: ${key} reads as it did before your last edit of it.${more}` };
		};
		if (now !== null && lf(now) === lf(top.after)) return done(top.before);
		if (now === null) return { problem: `${key} no longer exists, so there is nothing to undo in it.` };
		if (top.before === null) return { problem: `${key} was created by that edit and has been changed by something else since, so it was not removed. Change it with an edit.` };
		const a = lf(top.before).split("\n"), b = lf(top.after).split("\n");
		let from = 0;
		while (from < a.length && from < b.length && a[from] === b[from]) from++;
		let tail = 0;
		while (tail < a.length - from && tail < b.length - from && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
		const lo = Math.max(0, from - 2), hi = Math.min(b.length, b.length - tail + 2);
		const block = b.slice(lo, hi).join("\n");
		const text = `\n${lf(now)}\n`;
		const at = text.indexOf(`\n${block}\n`);
		if (at < 0 || text.indexOf(`\n${block}\n`, at + 1) >= 0) return { problem: `${key} has been changed by something else since your last edit of it, in the same lines, so that edit cannot be taken out on its own. Change the lines with an edit.` };
		const back = a.slice(lo, a.length - (b.length - hi)).join("\n");
		return done((text.slice(0, at + 1) + back + text.slice(at + 1 + block.length)).slice(1, -1), " What something else changed in the file since is kept.");
	}
}

/** One history per workspace, shared by its file tools and the harness. */
export function editHistory(root: string): EditHistory {
	const key = keyOf(root);
	let files = STACKS.get(key);
	if (!files) STACKS.set(key, (files = new Map()));
	return new EditHistory(files);
}

export const UNDO_EDIT = "undo_edit";
export const UNDO_SPEC = {
	name: UNDO_EDIT,
	description: "Take back your last edit of a file: the file reads as it did before that edit. Call it again to go one edit further back.",
	inputSchema: {
		type: "object" as const,
		properties: { path: { type: "string", description: "Path relative to the workspace root." } },
		required: ["path"],
	},
};
