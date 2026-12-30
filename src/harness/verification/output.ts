import { isDeepStrictEqual } from "node:util";

/** Compare complete JSON documents structurally. A fragment, a mixed log or a
 * number JSON.parse cannot represent safely falls back to the text contract. */
function document(text: string): unknown {
	if (!/^\s*[{[]/.test(text)) return undefined;
	try {
		return JSON.parse(text, (_, value) => {
			if (typeof value === "number" && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)) throw new RangeError();
			return value;
		});
	} catch {
		return undefined;
	}
}

const normalized = (s: string) => s.replace(/\s+/g, " ").toLowerCase();

export function outputMatcher(output: string): (literal: string) => boolean {
	const text = normalized(output);
	const actual = document(output);
	return (literal) => {
		const expected = actual === undefined ? undefined : document(literal);
		if (expected !== undefined) return isDeepStrictEqual(actual, expected);
		return text.includes(normalized(literal));
	};
}
