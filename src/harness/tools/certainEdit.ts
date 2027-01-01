/** The exact edit a build hint spells out, when it spells one out: lines to delete, or a whole line to write. The hints
 *  come from the language modules (src/languages) as sentences for the model; this reads the edit back so the harness
 *  can make it. Undefined for a hint that leaves anything to decide, or whose line was cut for length. */
export function certainEdit(fix: string): { start: number; end: number; text: string } | undefined {
	const gone = /delete (?:that line|lines? [\d-]+) with replace_lines \(start_line (\d+), end_line (\d+), new_text ""\)/i.exec(fix);
	if (gone) return { start: Number(gone[1]), end: Number(gone[2]), text: "" };
	const lines = [...fix.matchAll(/[Ll]ine (\d+) becomes `([^`]+)`/g)];
	if (lines.length !== 1 || /\b(?:or|either)\b/i.test(fix.replace(/`[^`]*`/g, ""))) return undefined;
	const text = lines[0]![2]!;
	return text.endsWith("…") ? undefined : { start: Number(lines[0]![1]), end: Number(lines[0]![1]), text };
}

/** The import lines a hint tells the model to add, when it names one class for the error and not a choice of them. */
export function importsOf(fix: string): string[] {
	return [...fix.matchAll(/[Aa]dd `(import [^`]+)` with the other imports/g)].map((m) => m[1]!);
}
