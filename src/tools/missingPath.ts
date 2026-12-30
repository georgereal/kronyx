/**
 * An edit sent without its path. The text it replaces says which file it is for, when exactly one file holds that text;
 * with several, or none, the model is told which files could be meant. Measured over 300 recorded runs: 3 edits, each
 * refused with "edit_file needs path" and sent again whole.
 */
import { findMatches } from "./matching";

export interface PathGuess { path?: string; note: string }

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.replace(/\r\n/g, "\n") : undefined);

/** `undefined` when the call has a path, or carries nothing to find the file by. `files` in the order to prefer them. */
export function guessPath(name: string, input: unknown, files: readonly string[], read: (rel: string) => string | undefined): PathGuess | undefined {
	if (name !== "edit_file" || !input || typeof input !== "object") return undefined;
	const rec = input as Record<string, unknown>;
	if (typeof rec.path === "string" && rec.path.trim()) return undefined;
	const edits = Array.isArray(rec.edits) ? rec.edits : [rec];
	const olds = edits.map((e) => { const o = (e ?? {}) as Record<string, unknown>; return text(o.old_text) ?? text(o.old_str) ?? text(o.oldText); }).filter((t): t is string => !!t);
	if (!olds.length) return undefined;
	// The file that holds the most of these texts; every one it does not hold is reported by the edit tool as usual.
	const held = files.map((f) => { const t = read(f)?.replace(/\r\n/g, "\n"); return { f, n: t ? olds.filter((o) => findMatches(t, o).length > 0).length : 0 }; }).filter((h) => h.n > 0);
	const most = Math.max(0, ...held.map((h) => h.n));
	const best = held.filter((h) => h.n === most);
	if (best.length === 1) return { path: best[0]!.f, note: `The call named no file. Only ${best[0]!.f} holds the text it replaces, so the edit was made there.` };
	return {
		note: best.length
			? `The text to replace is in ${best.slice(0, 5).map((h) => h.f).join(" and in ")}${best.length > 5 ? ` and ${best.length - 5} more` : ""}: send the edit again with \`path\` set to the one you mean.`
			: "No file in the workspace holds the text to replace: send the edit again with `path`, and old_text as the file has it now.",
	};
}
