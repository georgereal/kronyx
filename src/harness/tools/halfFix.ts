/**
 * A fix of several edits of which only some were made (vscode-free). Each half can compile and be wrong: nemotron
 * adv-focus-r42 T5 added the shared field and left the local variable of the same name in place, so the build passed,
 * the messages went into the one and the program printed the other, for 60 turns. The fix was compiled as a whole, and
 * the model has begun it: what is left of it has one answer.
 */
import type { FixPart } from "../../languages";

const bare = (l: string) => l.trim().replace(/^(?:(?:public|private|protected|static|final)\s+)+/, "").replace(/\s+/g, " ");
const flat = (l: string) => l.trim().replace(/\s+/g, " ");

/** The lines still to change, by file, when part of the fix is in the files and the rest can only go in one place.
 *  Undefined when nothing of it was done, all of it was, or the files have gone another way. */
export function restOfFix(parts: readonly FixPart[], read: (path: string) => string | undefined): Array<{ path: string; line: number; was: string; now: string }> | undefined {
	const files = new Map([...new Set(parts.map((p) => p.path))].map((p) => [p, read(p)?.split("\n")] as const));
	if ([...files.values()].some((l) => !l)) return undefined;
	const left: Array<{ path: string; line: number; was: string; now: string }> = [];
	let done = 0;
	for (const p of parts) {
		const lines = files.get(p.path)!;
		if (p.before) {
			// The line it adds may read like one the fix still has to change: that one is not it.
			const first = p.now.split("\n")[0]!;
			const olds = new Set(parts.filter((x) => !x.before && x.path === p.path).map((x) => flat(x.was)));
			if (!lines.some((l) => bare(l) === bare(first) && !olds.has(flat(l)))) return undefined;
			done++;
			continue;
		}
		const at = lines.flatMap((l, i) => (flat(l) === flat(p.was) ? [i] : []));
		if (!at.length && lines.some((l) => p.now && flat(l) === flat(p.now))) { done++; continue; }
		if (at.length !== 1) return undefined;
		left.push({ path: p.path, line: at[0]! + 1, was: lines[at[0]!]!, now: p.now });
	}
	return done && left.length ? left : undefined;
}
