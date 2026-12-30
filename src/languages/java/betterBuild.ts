/**
 * Whether a build is better for a change the harness made itself (vscode-free). "The same error is gone" is not enough:
 * nemotron adv-focus-r43 T22 changed a call to a new name because the old method returned the wrong type, the harness put
 * the old name back, and the type error stood on that line again.
 */
import type { BuildError } from "../types";

const PARSE = /expected$|^illegal start of|^not a statement$|^unclosed |^reached end of file|^class, interface, enum|^illegal (?:character|escape|text block)|^'\w+' without|^orphaned|^malformed|^empty character/;
/** What the compiler looks at only once every type is right. */
const FLOW = /^unreported exception|might (?:not have been|already have been) (?:initialized|assigned)|^missing return statement|^unreachable statement|is never thrown in body/;

/** `at`: the lines the change left, when known. */
export function betterBuild(before: readonly BuildError[], after: readonly BuildError[], hint: { path: string; line: number; error: string }, at?: { path: string; from: number; to: number }): boolean {
	if (!after.length) return true;
	const parses = !before.some((e) => PARSE.test(e.message));
	// A parse error hides the ones after it, so more errors can be progress; the same one again is not.
	if (!parses) return after.length < before.length || !after.some((e) => e.path === hint.path && e.message === hint.error && Math.abs(e.line - hint.line) <= 2);
	if (after.some((e) => PARSE.test(e.message))) return false;
	if (at && after.some((e) => e.path === at.path && e.line >= at.from && e.line <= at.to && !before.some((b) => b.path === e.path && b.line === e.line && b.message === e.message))) return false;
	const told = (es: readonly BuildError[]) => es.filter((e) => !FLOW.test(e.message)).length;
	return told(after) < told(before) || (told(before) === 0 && after.length < before.length);
}
