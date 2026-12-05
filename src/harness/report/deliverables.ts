/**
 * Deliverable checks (vscode-free): does the project contain the change the ask named?
 * Each requirement is evidenced in a specific file, and a constant that is still
 * `static final` does not count as a tunable. A requirement with no evidence is a gap
 * in the work, whatever the build says.
 */

export interface Requirement {
	name: string;
	/** The file that must carry the evidence (matched against the repository-relative path). */
	file: RegExp;
	/** Every pattern must match that file's text. */
	patterns: RegExp[];
}

/** A non-constant field declaration: the name, typed, and not `static final`. */
const field = (name: RegExp) => new RegExp(`(?<!static\\s+final\\s+)\\b(long|int|double|Long|Integer|Double|float)\\s+${name.source}\\b`, "i");

export const TUNABLE_REQUIREMENTS: Requirement[] = [
	{ name: "Config declares the min-time-per-thread tunable", file: /Config\.java$/, patterns: [field(/min[A-Za-z]*PerThread[A-Za-z]*/)] },
	{ name: "Config declares the bytes-per-second tunable", file: /Config\.java$/, patterns: [field(/bytes[A-Za-z]*PerSec[A-Za-z]*/)] },
	{ name: "Config declares the scale tunable", file: /Config\.java$/, patterns: [field(/scale[A-Za-z]*/)] },
	{ name: "Config declares the cores divisor tunable", file: /Config\.java$/, patterns: [field(/cores?[A-Za-z]*Div[A-Za-z]*/)] },
	{ name: "the CLI exposes a flag for the tunables", file: /ThreadEstimator\.java$/, patterns: [/--(min[-_]?time|bytes[-_]?(per[-_]?)?sec|scale|cores[-_]?(div|divisor))/i] },
	{ name: "the JSON request accepts the tunables", file: /api\/[A-Za-z]*\.java$/, patterns: [/"(minTime|bytesPerSec|scale|cores(Div|Divisor))[A-Za-z]*"|\b(minTime|bytesPerSec|scale|cores(Div|Divisor))[A-Za-z]*\s*[:=]/i] },
];

/** Requirements the sources do not evidence. `files` maps repository-relative paths to their text. */
export function unmetRequirements(files: Record<string, string>, requirements: Requirement[] = TUNABLE_REQUIREMENTS): string[] {
	return requirements
		.filter((r) => {
			const text = Object.entries(files).filter(([p]) => r.file.test(p)).map(([, t]) => t).join("\n");
			return !r.patterns.every((p) => p.test(text));
		})
		.map((r) => r.name);
}
