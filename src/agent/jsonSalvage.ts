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

/** Line ends and tabs typed as they are inside a JSON string, which JSON wants written `\n` and `\t`. */
function escapeRawControls(raw: string): string {
	return raw.replace(/"(?:[^"\\]|\\[\s\S])*"/g, (s) => (/[\n\r\t]/.test(s) ? s.replace(/\r?\n/g, "\\n").replace(/\t/g, "\\t").replace(/\r/g, "") : s));
}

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
	const lined = escapeRawControls(raw);
	const whole = lined === raw ? undefined : tryParse(lined);
	if (whole) return whole.value;
	const { start, end, openStack } = scanRoot(raw);
	if (start < 0) return undefined;
	if (end > start) {
		// Root closed — anything after it is trailing garbage. Trim and retry,
		// tolerating trailing commas before closers.
		const slice = raw.slice(start, end + 1);
		const closed = tryParse(slice) ?? tryParse(slice.replace(/,\s*([}\]])/g, "$1")) ?? tryParse(escapeRawControls(slice));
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

/**
 * Repairs the commonest structural slip in long generated JSON: a nested object left unclosed before
 * the next array element (`…"x"}, {"id": …` where the outer `}` is missing). At a parse error on a `{`
 * that follows a comma, the missing `}` is inserted before the comma; a resulting surplus closer at the
 * very end is dropped. Bounded retries; anything else returns undefined. Measured 2026-12-16: qwen's
 * 3,168-char task_replace payload failed on exactly one missing brace and the whole plan was lost.
 */
export function repairMissingClosers(raw: string): unknown | undefined {
	let s = raw;
	for (let i = 0; i < 8; i++) {
		try {
			return JSON.parse(s);
		} catch (e) {
			const m = /position (\d+)/.exec(String((e as Error).message));
			if (!m) return undefined;
			const p = Number(m[1]);
			let j = p - 1;
			while (j >= 0 && /\s/.test(s[j]!)) j--;
			if (s[p] === "{" && s[j] === ",") {
				s = `${s.slice(0, j)}}${s.slice(j)}`;
				continue;
			}
			if ((s[p] === "]" || s[p] === "}") && p >= s.trimEnd().length - 3) {
				s = s.slice(0, p) + s.slice(p + 1);
				continue;
			}
			return undefined;
		}
	}
	return undefined;
}

/**
 * Escapes a quote that sits inside a string value and is not followed by a JSON delimiter
 * (`,` `}` `]` `:`), and raw newlines inside strings. Models emit `"say "hi""` inside JSON
 * string values (nemotron csv-r4: an edit's Java literal with an unescaped quote made the whole
 * edits array unparseable). Structural quotes are untouched, so valid JSON round-trips unchanged.
 */
export function repairInteriorQuotes(raw: string): string {
	let out = "";
	let inStr = false;
	for (let i = 0; i < raw.length; i++) {
		const c = raw[i]!;
		if (!inStr) {
			out += c;
			if (c === '"') inStr = true;
			continue;
		}
		if (c === "\\") {
			out += c + (raw[i + 1] ?? "");
			i++;
			continue;
		}
		if (c === "\n") {
			out += "\\n";
			continue;
		}
		if (c === '"') {
			const next = /^\s*(.)/.exec(raw.slice(i + 1))?.[1];
			if (next === undefined || next === "," || next === "}" || next === "]" || next === ":") {
				out += c;
				inStr = false;
			} else out += '\\"';
			continue;
		}
		out += c;
	}
	return out;
}

const CLOSER: Record<string, string> = { "{": "}", "[": "]" };

/**
 * Repairs bracket structure that a model closed in the wrong order (measured 2026-12-21: qwen's task_replace
 * payload ended `}]}]` where the nesting needed `}}]}]`, so no closer-appending repair could recover it).
 * A closer that matches an open container closes everything opened after it first; a closer that matches
 * nothing open is dropped; anything still open at the end is closed. String contents are never touched.
 */
export function repairBrackets(raw: string): unknown | undefined {
	const stack: string[] = [];
	let out = "";
	let inString = false;
	let escaped = false;
	for (const ch of raw) {
		if (inString) {
			out += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
		} else if (ch === "{" || ch === "[") {
			stack.push(ch);
			out += ch;
		} else if (ch === "}" || ch === "]") {
			const opener = ch === "}" ? "{" : "[";
			const at = stack.lastIndexOf(opener);
			if (at < 0) continue; // a closer with nothing open to close
			while (stack.length - 1 > at) out += CLOSER[stack.pop()!]!;
			stack.pop();
			out += ch;
		} else {
			out += ch;
		}
	}
	while (stack.length > 0) out += CLOSER[stack.pop()!]!;
	try {
		return JSON.parse(out);
	} catch {
		return undefined;
	}
}

/**
 * Turns a string argument into the structure the schema asks for, trying each repair in turn. Returns
 * undefined when no repair yields the right kind, so the caller can report what was received.
 */
export function coerceJsonText(raw: string, kind: "array" | "object"): unknown | undefined {
	const ok = (v: unknown) => (kind === "array" ? Array.isArray(v) : typeof v === "object" && v !== null && !Array.isArray(v));
	const attempts: (() => unknown)[] = [
		() => JSON.parse(raw),
		() => salvageJson(raw),
		() => salvageJson(repairInteriorQuotes(raw)),
		() => repairMissingClosers(raw),
		() => repairBrackets(raw),
		() => repairBrackets(repairInteriorQuotes(raw)),
	];
	for (const attempt of attempts) {
		try {
			const v = attempt();
			if (ok(v)) return v;
		} catch {
			// next repair
		}
	}
	return undefined;
}

