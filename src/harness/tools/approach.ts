/**
 * Another way to a file that compiles, when small edits have not got it there (vscode-free, pure). A run used to pause on a
 * broken build with most of its budget left (solar excel-solar-r7 T20). Kept as notes in the log, so a resumed run knows
 * which ways were tried.
 */
import type { HarnessState } from "../core/projections";

export const APPROACH_RULE = "task.approach";
/** How often before the user is asked. */
export const MAX_APPROACHES = 3;

export type Approach = "whole" | "simpler";

export const approachNote = (file: string, how: Approach): string => `The edits so far have not made ${file} compile. It is written again ${how === "whole" ? "as a whole" : "in a simpler form"}.`;

const NOTE = /^The edits so far have not made (.+) compile\. It is written again (as a whole|in a simpler form)\.$/;

/** The ways given since the project last built. */
export function approachesGiven(state: HarnessState): Array<{ file: string; how: Approach; seq: number }> {
	const green = Math.max(-1, ...(state.harnessBuilds ?? []).filter((b) => b.ok).map((b) => b.seq));
	return state.messages.flatMap((m) => {
		const hit = m.kind === "system" && m.rule === APPROACH_RULE && (m.seq ?? -1) > green ? NOTE.exec(m.text) : null;
		return hit ? [{ file: hit[1]!, how: hit[2] === "as a whole" ? ("whole" as const) : ("simpler" as const), seq: m.seq! }] : [];
	});
}

/** The two ways in turn. `sentWhole`: the file already came whole last time, so asking for that is no other way. */
export const nextApproach = (given: readonly Approach[], sentWhole: boolean): Approach | undefined =>
	given.length >= MAX_APPROACHES ? undefined : (given.at(-1) ?? (sentWhole ? "whole" : "simpler")) === "whole" ? "simpler" : "whole";

/** How Next asks for it. */
export const APPROACH_ASKS = "Next: the edits so far have not made ";
export const approachMove = (file: string, how: Approach, errors: string): string => {
	const name = file.split("/").pop()!;
	const ask = how === "whole"
		? `Send the whole file once with write_file. Keep your design, write every class and method once, close every block, and get the points below right:`
		: `Write the file again with write_file in a simpler form: only what this step asks for, in as few classes and methods as that takes, each written once. Where the step can do without the code the points below are about, leave it out; anything more can be added once the file compiles. What the last build said:`;
	return `${APPROACH_ASKS}${name} compile. ${ask}\n${errors}`;
};
