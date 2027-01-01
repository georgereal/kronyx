/** Whether a reply says that what the task asks for is already in the code. Next asks for exactly that, and models answer it
 *  beside a tool call as often as on its own (nemotron tiers-r2-java-slug T11, T15, T16). One sentence has to say it; the
 *  others explain the code and may hold any word ("only appends `-` after content", tiers-r3-java-slug T11), as long as none
 *  names work that is left. */
const DONE = String.raw`(?:handle[sd]?|cover(?:s|ed)?|implement(?:s|ed)?|satisf(?:y|ies|ied)|does|do|done|meets?|met|in place|there|complete)`;
const STATES = new RegExp(String.raw`\b(?:already|fully|both|all)\b[^\n]{0,80}\b${DONE}\b|\b${DONE}\b[^\n]{0,60}\b(?:already|fully|both|all)\b|\balready\s+[a-z]+(?:s|ed)\b|\b(?:is|are) (?:right|in place|implemented|covered|complete)\b`, "i");
/** The answer Next asks for. */
const ANSWER = /\bDONE\b[\s:*`]*((?:r\d+[\s,*`]*(?:and\s+)?)+)/i;
/** A sentence with one of these plans, asks, limits or denies: it does not say that the work is there. */
const NOT_A_CLAIM = /\b(?:let me|let['’]s|i['’]ll|i will|i(?:['’]m| am) going to|i(?: need|['’]d| would| should| can| want)|should|must|verify|check(?:ing)?|whether|if|once|after|when|not|no|cannot|except|only|but|partly|partially|almost|mostly)\b|n['’]t\b|\?/i;
/** Work that is left, in any sentence: then the comparison is asked for as before. */
const LEFT = /\b(?:not (?:yet|handled|covered|implemented|in place|done|met|complete|quite|correct|right|there|all)|(?:is|are|was|were) (?:still )?(?:missing|wrong|incorrect|broken)|(?:still|but|also) (?:needs?|missing|lacks?|fails?)|needs? (?:to be|a|an|another|one more)\b|(?:i|we) (?:still )?(?:need|have) to (?!run|verify|check|confirm|finish)|(?:let me|let['’]s|i['’]ll|i will|i(?:['’]m| am) going to) (?:now |also |just )?(?:add|change|update|correct|write|implement|fix|rewrite|make|remove|replace|edit)|tests? (?:still )?fails?|fails? (?:for|when|on|with)|(?:a|the) bug)\b|(?:is|are|does|do|has|have|did)n['’]t (?:yet |handle|cover|implement|in place|done|met|there|correct|right)/i;

/** `ids`: the requirements the task covers. A reply that names requirements has to name one of them. */
export function saysInPlace(text: string, ids: readonly string[]): boolean {
	const answer = ANSWER.exec(text)?.[1]?.toLowerCase().match(/r\d+/g);
	if (answer?.some((r) => ids.includes(r))) return true;
	// What stands in code marks or quotes is the code's or the request's wording, not the model's word on it.
	const plain = text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ").replace(/"[^"\n]*"/g, " ").trim();
	if (!plain || /\?\s*$/.test(plain) || LEFT.test(plain)) return false;
	if (!plain.split(/\n+|(?<=[.!?:;])\s+|\s+[—–]\s+/).some((s) => STATES.test(s) && !NOT_A_CLAIM.test(s))) return false;
	const named = [...plain.matchAll(/\br\d+\b/gi)].map((m) => m[0].toLowerCase());
	return !named.length || named.some((n) => ids.includes(n));
}

/** Whether a reply that ends the turn leaves nothing open: it asks nothing and names no work that is left. */
export function leavesNothing(text: string): boolean {
	const plain = text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ").trim();
	return !!plain && !/\?\s*$/.test(plain) && !LEFT.test(plain);
}
