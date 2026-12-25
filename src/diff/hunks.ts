import { diffLines } from "diff";

export interface Hunk {
	/** 0-based start line in the "before" document. */
	beforeStart: number;
	/** 0-based start line in the "after" document. */
	afterStart: number;
	/** Lines removed from "before" (empty for pure additions). */
	oldLines: string[];
	/** Lines added in "after" (empty for pure deletions). */
	newLines: string[];
}

/**
 * Line-level diff hunks between two texts, with coordinates in both.
 * Hunks describe contiguous changed regions (unchanged gaps are skipped).
 */
export function computeHunks(before: string, after: string): Hunk[] {
	const parts = diffLines(before, after);
	const hunks: Hunk[] = [];
	let beforeLine = 0;
	let afterLine = 0;

	const count = (s: string) => (s === "" ? 0 : s.replace(/\n$/, "").split("\n").length);

	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		if (!part.added && !part.removed) {
			beforeLine += count(part.value);
			afterLine += count(part.value);
			continue;
		}
		const oldLines: string[] = [];
		const newLines: string[] = [];
		const bStart = beforeLine;
		const aStart = afterLine;
		// Consume consecutive changed parts as one hunk
		while (i < parts.length && (parts[i].added || parts[i].removed)) {
			const p = parts[i];
			const lines = p.value.replace(/\n$/, "").split("\n");
			if (p.removed) oldLines.push(...lines);
			else newLines.push(...lines);
			i++;
		}
		i--;
		beforeLine += oldLines.length;
		afterLine += newLines.length;
		hunks.push({ beforeStart: bStart, afterStart: aStart, oldLines, newLines });
	}
	return hunks;
}

/** Compact unified-diff text for a hunk list, capped at `maxLines` lines. */
export function formatHunks(hunks: Hunk[], maxLines = 60): string {
	const lines: string[] = [];
	hunks.forEach((h, i) => {
		lines.push(`@@ -${h.beforeStart + 1},${h.oldLines.length} +${h.afterStart + 1},${h.newLines.length} @@`);
		for (const l of h.oldLines) lines.push(`-${l}`);
		for (const l of h.newLines) lines.push(`+${l}`);
		if (i < hunks.length - 1) lines.push("…");
	});
	if (lines.length > maxLines) {
		return `${lines.slice(0, maxLines).join("\n")}\n… (${lines.length - maxLines} more lines)`;
	}
	return lines.join("\n");
}

/**
 * Unified diff with `context` unchanged lines around each change. Nearby hunks
 * whose context windows overlap share one `@@` block. Output is capped at
 * `maxLines` with a trailing note.
 */
export function formatUnifiedWithContext(before: string, after: string, { context = 3, maxLines = 400 } = {}): string {
	const hunks = computeHunks(before, after);
	if (hunks.length === 0) return "";
	const afterLines = after === "" ? [] : after.replace(/\n$/, "").split("\n");

	const groups: Hunk[][] = [];
	for (const h of hunks) {
		const group = groups.at(-1);
		const prev = group?.at(-1);
		if (group && prev && h.afterStart - (prev.afterStart + prev.newLines.length) <= 2 * context) group.push(h);
		else groups.push([h]);
	}

	const lines: string[] = [];
	for (const group of groups) {
		const first = group[0];
		const last = group[group.length - 1];
		const start = Math.max(0, first.afterStart - context);
		const end = Math.min(afterLines.length, last.afterStart + last.newLines.length + context);
		const body: string[] = [];
		let oldCount = 0;
		let newCount = 0;
		let cursor = start;
		const pushContext = (until: number) => {
			for (; cursor < until; cursor++) {
				body.push(` ${afterLines[cursor]}`);
				oldCount++;
				newCount++;
			}
		};
		for (const h of group) {
			pushContext(h.afterStart);
			for (const l of h.oldLines) body.push(`-${l}`);
			for (const l of h.newLines) body.push(`+${l}`);
			oldCount += h.oldLines.length;
			newCount += h.newLines.length;
			cursor = h.afterStart + h.newLines.length;
		}
		pushContext(end);
		const oldStart = first.beforeStart - (first.afterStart - start);
		lines.push(`@@ -${oldStart + 1},${oldCount} +${start + 1},${newCount} @@`, ...body);
	}

	if (lines.length > maxLines) {
		return `${lines.slice(0, maxLines).join("\n")}\n… (${lines.length - maxLines} more lines)`;
	}
	return lines.join("\n");
}

/** Apply hunk edits: replace `oldLines` at `beforeStart` in `before` with `newLines`. */
export function applyHunk(before: string, hunk: Hunk): string {
	const lines = before.split("\n");
	lines.splice(hunk.beforeStart, hunk.oldLines.length, ...hunk.newLines);
	return lines.join("\n");
}

/** Revert hunk edits: replace `newLines` at `afterStart` in `after` with `oldLines`. */
export function revertHunk(after: string, hunk: Hunk): string {
	const lines = after.split("\n");
	// Verify the hunk still applies; tolerate drift by searching nearby.
	const match = (offset: number) =>
		hunk.newLines.every((l, i) => lines[offset + i] === l);
	let start = -1;
	for (const offset of [0, -1, 1, -2, 2, -3, 3]) {
		if (match(hunk.afterStart + offset)) {
			start = hunk.afterStart + offset;
			break;
		}
	}
	if (start === -1) {
		const idx = lines.findIndex((l) => l === hunk.newLines[0]);
		if (idx === -1 || !match(idx)) return after; // hunk no longer identifiable
		start = idx;
	}
	lines.splice(start, hunk.newLines.length, ...hunk.oldLines);
	return lines.join("\n");
}

/** Lines added and removed between two texts (whole-line diff). */
export function lineStats(before: string, after: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const hunk of computeHunks(before, after)) {
		added += hunk.newLines.length;
		removed += hunk.oldLines.length;
	}
	return { added, removed };
}

/** The net change per file from its text before the run (`null`: it did not exist) to its text now (`null`: gone).
 *  A file back to its original text is listed with 0/0: across the run it did not change. */
export function netFileChanges(
	baseline: ReadonlyMap<string, string | null>,
	readNow: (path: string) => string | null,
): Array<{ path: string; kind: "created" | "modified" | "deleted"; added: number; removed: number }> {
	const out: Array<{ path: string; kind: "created" | "modified" | "deleted"; added: number; removed: number }> = [];
	for (const [path, before] of baseline) {
		const now = readNow(path);
		// Back to its original text: listed with no lines changed, so the card does not fall back to the edits' sum.
		if (before === now) {
			if (before !== null) out.push({ path, kind: "modified", added: 0, removed: 0 });
			continue;
		}
		const kind = before === null ? "created" : now === null ? "deleted" : "modified";
		out.push({ path, kind, ...lineStats(before ?? "", now ?? "") });
	}
	return out;
}
