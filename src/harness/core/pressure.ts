/**
 * What the harness counts about a run (turns, rounds of edits, tokens) and when it will ask the user is not the model's
 * concern (vscode-free). In nemotron excel-focus-r4 the model read "5 rounds of edits and 10 turns did not move it", "The run
 * pauses after 3 more turns" and its token budget, wrote "given the time I've spent", and changed the test to fit the code.
 * It is told what is wrong and what comes next. The log keeps the notes whole.
 */
const COUNTS: ReadonlyArray<readonly [RegExp, string]> = [
	[/\b\d+ rounds? of edits and \d+ turns? did not move it\.\s*/g, ""],
	[/ in \d+ rounds? of edits and \d+ turns?\b/g, ""],
	[/^(stuck on one build error) for \d+ turns?(?=:)/, "$1"],
	[/\s*\bThe run pauses after \d+ more turns?[^.\n]*\./g, ""],
	[/^The run is paused, not complete: (?=\S)/, ""],
	[/\s*\bThe run is paused\b[^.\n]*\./g, ""],
];

/** A harness note as the model reads it. */
export const withoutPressure = (text: string): string => COUNTS.reduce((t, [re, to]) => t.replace(re, to), text);
