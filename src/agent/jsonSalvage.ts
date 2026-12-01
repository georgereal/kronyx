/**
 * Tolerant JSON parsing for model-generated tool arguments (vscode-free).
 * Small models malform arguments in predictable ways: trailing garbage after a
 * complete root object, truncated output with unclosed structures, trailing
 * commas. Strict JSON.parse failures are unrecoverable on the wire — providers
 * validate replayed function arguments and 400 the whole request — so salvage
 * is a survival concern, not a convenience. Unsalvageable input returns
 * undefined and the caller degrades as before.
 */

const tryParse = (s: string): { ok: true; value: unknown } | undefined => {
	try {
		return { ok: true, value: JSON.parse(s) };
	} catch {
		return undefined;
	}
};

/** Scans raw for the first balanced root object/array, respecting strings and escapes. */
function scanRoot(raw: string): { start: number; end: number; openStack: string[]; inString: boolean } {
	const openStack: string[] = [];
	let start = -1;
	let inString = false;
	let escaped = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			continue;
		}
		if (ch === "{" || ch === "[") {
			if (!openStack.length) start = i;
			openStack.push(ch === "{" ? "}" : "]");
			continue;
		}
		if (ch === "}" || ch === "]") {
			if (openStack.pop() === undefined) break;
			if (!openStack.length) return { start, end: i, openStack, inString };
		}
	}
	return { start, end: -1, openStack, inString };
}

/**
 * Best-effort parse of model-generated JSON. Returns the parsed value or
 * undefined when nothing salvageable exists. Only object/array roots are
 * salvaged — a bare scalar root is either valid strict JSON or noise.
 */
export function salvageJson(raw: string): unknown | undefined {
	const direct = tryParse(raw);
	if (direct) return direct.value;
	const { start, end, openStack, inString } = scanRoot(raw);
	if (start < 0) return undefined;
	if (end > start) {
		// Root closed — anything after it is trailing garbage. Trim and retry,
		// tolerating trailing commas before closers.
		const slice = raw.slice(start, end + 1);
		const closed = tryParse(slice) ?? tryParse(slice.replace(/,\s*([}\]])/g, "$1"));
		if (closed) return closed.value;
	}
	// Root never closed — truncated generation. Close open structures over a
	// bounded trim loop: each iteration drops the dangling tail (a partial key,
	// value or string) and retries with the structure closers applied.
	let fragment = raw.slice(start);
	const closers = [...openStack].reverse().join("");
	const inStringNow = (s: string): boolean => {
		let inside = false;
		let esc = false;
		for (const ch of s) {
			if (esc) esc = false;
			else if (ch === "\\") esc = true;
			else if (ch === '"') inside = !inside;
		}
		return inside;
	};
	for (let attempt = 0; attempt < 24 && fragment.length > 1; attempt++) {
		let tail = fragment.replace(/[\s,]+$/, "");
		if (inStringNow(tail)) tail += '"';
		tail = tail.replace(/,\s*([}\]])/g, "$1");
		const candidate = tryParse(tail + closers);
		if (candidate) return candidate.value;
		// Trim back past the last structural character, dropping the partial token.
		const cut = Math.max(tail.lastIndexOf(","), tail.lastIndexOf("{"), tail.lastIndexOf("["), tail.lastIndexOf(":"));
		if (cut <= 0) break;
		fragment = tail.slice(0, cut + (tail[cut] === ":" ? 0 : 1));
		if (tail[cut] === ":") fragment = fragment.slice(0, -1);
	}
	return undefined;
}
