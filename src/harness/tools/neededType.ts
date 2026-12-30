/** Which number type the data asks for, read from the right result and the printed one (vscode-free, pure): a whole number
 *  past the range of an `int` needs a `long`, a fraction that was cut off needs a `double`. Undefined when the right number
 *  fits: the type is then not what is wrong. */
import { sizeBytes } from "./valueMismatch";

export interface NeededType { need: "long" | "double"; value: number; want: string; got: string }

const INT_MAX = 2147483647;
const NUMBER = /(?<![\w.])-?\d+(?:\.\d+)?(?:E[+-]?\d+)?(?:\s*[KMGT]?B\b)?/gi;

export function neededType(want: string, got: string): NeededType | undefined {
	const read = (line: string) => [...line.matchAll(NUMBER)].map((m) => m[0]);
	const wants = read(want);
	const gots = read(got);
	// The same line with other numbers: anything else is not a number that was cut.
	if (wants.length !== gots.length) return undefined;
	for (let i = 0; i < wants.length; i++) {
		const w = wants[i]!;
		const g = gots[i]!;
		if (w === g) continue;
		const sized = /B$/i.test(w);
		const value = sized ? sizeBytes(w) : Number(w);
		const printed = /B$/i.test(g) ? sizeBytes(g.replace(/^-/, "")) : Number(g);
		if (value === undefined || printed === undefined || Number.isNaN(value) || Number.isNaN(printed)) continue;
		const shown = g.startsWith("-") ? -Math.abs(printed) : printed;
		// Held at the largest `int`, or wrapped round it: both are what an `int` makes of a number too large for it. The
		// printed form may have two decimals, so the largest `int` reads 2.00 GB.
		const slack = sized && /\./.test(w) ? 0.005 * 1024 ** Math.floor(Math.log(value) / Math.log(1024)) : 0;
		const near = (x: number) => Math.abs(shown - x) <= slack + 1;
		const wrapped = ((value + INT_MAX + 1) % 2 ** 32) - INT_MAX - 1;
		if (Math.abs(value) > INT_MAX && (near(INT_MAX) || near(-INT_MAX - 1) || near(wrapped))) return { need: "long", value, want: w, got: g };
		if (!sized && !Number.isInteger(value) && /^-?\d+(?:\.0+)?$/.test(g) && shown === Math.trunc(value)) return { need: "double", value, want: w, got: g };
	}
	return undefined;
}
