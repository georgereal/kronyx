/**
 * The same `Next:` a second time adds what has happened since (vscode-free). In 26 recorded runs up to tiers-r10 four of ten
 * turns were given the message of the turn before word for word, and nothing in it told the model that its reply had not helped.
 */
export interface Said { key: string; /** In a row. */ times: number; /** In a row without an edit between. */ idle: number; seq: number }

/** What the message says, whatever its counters and line numbers are. */
export function nextKey(next: string): string {
	let h = 5381;
	for (const c of next.replace(/\d+/g, "#").replace(/\s+/g, " ").trim()) h = (h * 33 + c.charCodeAt(0)) >>> 0;
	return h.toString(36);
}

/** A change of code is asked for: not the plan, an answer about a requirement, a question or the summary. */
export const asksForEdit = (next: string): boolean =>
	/\b(?:fix|change|write|correct|replace|add|delete|edit)\b/i.test(next.slice(0, 1200)) && !/^Next: the work is done|\bDONE r\d|\bTASK 1\b|compare|hold (?:it|each) against|summary/i.test(next.slice(0, 1200));

export interface SinceThen { edited?: string; /** What the last reply did instead (`only read \`x\``). */ did?: string }

export function withRepeat(next: string, said: Said | undefined, now: SinceThen): string {
	if (!said || said.key !== nextKey(next)) return next;
	// A message that takes an edit or an answer: reading the same code again is neither.
	const answer = /\bDONE (r\d+|t\d+)\b/.exec(next)?.[1];
	if (answer && !now.edited && !/^Next: the work is done/.test(next)) {
		const did = now.did ? `your last reply ${now.did}` : "your last reply held neither an edit nor that answer";
		return `${next}\nThis was said before${said.idle > 1 ? ` ${said.idle + 1} times` : ""}, and ${did}. The code has not changed and its tests give the same result, so looking again shows nothing new. Go through the sentences above one by one: for each, name the line of the code that does it. Where there is none, or it does something else, edit that line in this reply; when each has one, reply \`DONE ${answer}\`.`;
	}
	if (!asksForEdit(next)) return next;
	// The repeat ladder and the stuck error say it in their own words.
	if (now.edited) return /did not change|left it as it was|in a row|did not reach|keep failing/.test(next) ? next : `${next}\nThe edit of ${now.edited} did not settle this: looked at again after it, all of the above still holds.`;
	// Some messages know better themselves what the last replies were spent on.
	if (/shows nothing new/.test(next)) return next;
	const did = now.did ? `your last reply ${now.did}` : "your last reply made no edit";
	return said.idle < 1
		? `${next}\nNothing was changed since this was said: ${did}. The code is as it was, so this is still what is to be done. Make the edit in this reply.`
		: `${next}\nStill nothing was changed: ${did}. Make the edit now. If something keeps you from it, say in one sentence what is missing, and make no other call.`;
}
