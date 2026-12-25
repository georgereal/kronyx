/**
 * Progress, measured from what checks report (vscode-free, pure). Edits are not progress; a check that does better
 * than any earlier run of the same check is. "Better" is a rank: compile errors < compiles < tests run with
 * failures < all tests pass, and within a stage fewer errors or failing tests.
 *
 * Measured over 196 recorded matrix runs (2026-12-22): completed runs went up to 19 checks without improving but
 * never past 1.56M input tokens; a 1M-token stall stop interrupts 1 of 65 completed runs and stops 25 of 131 failed
 * ones early, saving 29.3M of their 152.9M input tokens (adv-solar-v18-r3: stop at 1.1M instead of 5.0M).
 */

import { isVerificationCommand, verificationFamily, verificationOutcomeHidden, verificationSegment } from "./verification";

/** [stage, score]: compared stage first, then score (higher is better). */
export type CheckRank = [stage: number, score: number];

/** Rank one check's outcome from its output; undefined when the output does not say how it went. */
export function rankCheck(ok: boolean, output: string): CheckRank | undefined {
	if (verificationOutcomeHidden(output)) return undefined;
	const runs = [...output.matchAll(/Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+)/g)];
	const last = runs.at(-1);
	if (last) {
		const failing = Number(last[2]) + Number(last[3]);
		return failing === 0 && !/BUILD FAILURE/.test(output) ? [3, 0] : [2, -failing];
	}
	const errors = new Set(output.match(/\S+\.\w+:\[\d+,\d+\]/g) ?? []);
	if (errors.size || /COMPILATION ERROR/.test(output)) return [0, -Math.max(1, errors.size)];
	if (ok && !/BUILD FAILURE/.test(output)) return [1, 0];
	return undefined;
}

export function betterRank(a: CheckRank, b: CheckRank | undefined): boolean {
	return b === undefined || a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
}

/** Which check this is: its family, plus the test filter when it runs a subset (a filtered pass is progress for
 *  that test, not for the suite). */
export function checkKey(command: string): string {
	// The LAST verification segment: in `mvn -q compile && mvn test 2>&1 | tail`, the result the rank
	// measures is the test run's (the rank reads the whole output). Keying by the first segment credited
	// the `mvn compile` key with a test pass (solar v20-r1: "best result: mvn compile — all tests pass").
	const segments = command.split(/\s*(?:&&|\|\||;|\n)\s*/).map((s) => s.trim()).filter((s) => isVerificationCommand(s));
	const segment = (segments.at(-1) ?? verificationSegment(command)).replace(/^\s*cd\s+\S+\s*(?:&&|;)\s*/, "").trim();
	const filter = /(?:-Dtest=|--tests[ =]|\s-k\s+|\s-run\s+|--grep[ =]|\s-t\s+)['"]?([^\s'"]+)/.exec(segment)?.[1];
	return `${verificationFamily(segment)}${filter ? `:${filter}` : ""}`;
}

/** The rank in user language. */
export function describeRank(rank: CheckRank): string {
	const [stage, score] = rank;
	if (stage === 0) return `does not compile (${-score} error${score === -1 ? "" : "s"})`;
	if (stage === 1) return "compiles";
	if (stage === 2) return `tests run, ${-score} failing`;
	return "all tests pass";
}
