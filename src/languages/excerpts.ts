/** Source excerpts as shown to the model (vscode-free). */
import type { SourceExcerpt } from "./types";

/** Excerpts as numbered lines, `⋮` between ranges of one file. */
export function renderExcerpts(excerpts: readonly SourceExcerpt[]): string {
	const width = String(Math.max(...excerpts.map((x) => x.from + x.lines.length - 1), 1)).length;
	const parts: string[] = [];
	let last: string | undefined;
	for (const x of excerpts) {
		if (x.path !== last) parts.push(`${x.path}:`);
		else parts.push(" ".repeat(width) + " ⋮");
		last = x.path;
		x.lines.forEach((l, i) => parts.push(`${String(x.from + i).padStart(width)}| ${l}`));
	}
	return parts.join("\n");
}
