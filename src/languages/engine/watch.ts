/**
 * What a project's tests see, written down while they run (vscode-free). A test asserts a part of what it gets; the rest can
 * change without a red test (nemotron excel-focus-r5: `500.00 KB` became `500 B` under fourteen green tests). The same tests run
 * on the code as it was and as it is, and each value a test keeps from a call is compared. A language says how a value is
 * written down (`WatchRules`); the copies the tests run in are the harness's.
 */
import { withoutText } from "./hidden";

export interface WatchRules {
	/** An assignment at the start of a line, its variable as the first group that matched. */
	assigns: RegExp;
	/** The statement that writes variable `name` down as value number `n`. */
	record(n: number, name: string): string;
	/** What the file needs for it, put at its end. */
	helper(out: string): string;
	/** A line ends the statement when no bracket is open: there is no `;` to look for. */
	byLine?: boolean;
	/** How deep in blocks a statement is at least: less is a field, not a variable of a test. */
	depth?: number;
}
export interface Watched { source: string; /** Value number n: where it is kept, in the file as it was. */ places: Array<{ line: number; name: string }> }

/** A test file that writes down what its variables get from calls. Undefined when none does. */
export function watched(source: string, out: string, rules: WatchRules): Watched | undefined {
	const code = withoutText(source);
	const places: Watched["places"] = [];
	const at: Array<{ end: number; text: string }> = [];
	const lines = code.split("\n");
	let offset = 0;
	const open: string[] = [];
	lines.forEach((l, i) => {
		// A statement stands in a block, not in a call's brackets; the callback of `test("…", () => {` is a block.
		const m = (open.at(-1) ?? "{") === "{" && open.filter((c) => c === "{").length >= (rules.depth ?? 0) ? rules.assigns.exec(l) : null;
		const name = m?.slice(1).find((g) => g !== undefined);
		if (m && name) {
			const from = offset + m[0].length;
			let depth = 0, end = -1;
			for (let k = from; k < code.length; k++) {
				const c = code[k]!;
				if ("([{".includes(c)) depth++;
				else if (")]}".includes(c)) { if (--depth < 0) break; }
				else if (depth === 0 && (c === ";" || (rules.byLine && c === "\n"))) { end = c === ";" ? k + 1 : k; break; }
			}
			if (end < 0 && rules.byLine && depth === 0) end = code.length;
			const value = end < 0 ? "" : code.slice(from, end);
			// What calls nothing is the test's own input; a function is not a value.
			if (/[\w$\])]\s*\(/.test(value) && !/^\s*(?:async\s+)?(?:lambda\b|function\b|(?:\([^()]*\)|[\w$]+)\s*(?:->|=>))/.test(value) && !(rules.byLine && /\\\s*$/.test(value))) {
				const n = places.push({ line: i + 1, name }) - 1;
				const last = code.slice(0, end).trimEnd().length;
				at.push({ end: last, text: rules.record(n, name) });
			}
		}
		for (const c of l) { if ("([{".includes(c)) open.push(c); else if (")]}".includes(c)) open.pop(); }
		offset += l.length + 1;
	});
	if (!places.length) return undefined;
	let text = source;
	for (const a of [...at].sort((x, y) => y.end - x.end)) text = text.slice(0, a.end) + a.text + text.slice(a.end);
	return { source: `${text.replace(/\n*$/, "\n")}${rules.helper(out)}\n`, places };
}

/** Each line: the value's number and the value, encoded. */
export function readWatched(text: string): Map<number, string[]> {
	const out = new Map<number, string[]>();
	for (const l of text.split("\n")) {
		const [n, v] = l.split("\t");
		if (!n || v === undefined || !/^\d+$/.test(n)) continue;
		// An object that prints as its address says only what it is.
		out.set(Number(n), [...(out.get(Number(n)) ?? []), Buffer.from(v, "base64").toString("utf8").replace(/(?<=[\w$])@[0-9a-f]{3,}\b|(?<= at )0x[0-9a-f]+/g, "")]);
	}
	return out;
}

/** The values that name a file which was written to after the test had its name: value number, and how often. */
export function readTouched(text: string): Map<number, number> {
	const out = new Map<number, number>();
	for (const l of text.split("\n")) { const n = /^F(\d+)\t/.exec(l)?.[1]; if (n) out.set(Number(n), (out.get(Number(n)) ?? 0) + 1); }
	return out;
}

/** Files that the code as it was left alone and the code as it is writes to. Three rewrites of a reader opened its input for
 *  writing and saved it again on closing, under green tests (excel-solar-r8, excel-qwen-kimi-r1). */
export function touchedFiles(files: ReadonlyArray<{ path: string; places: Watched["places"]; before: ReadonlyMap<number, number>; now: ReadonlyMap<number, number> }>): Array<{ path: string; line: number; name: string }> {
	return files.flatMap((f) => [...f.now].filter(([n, times]) => times > 0 && !f.before.has(n) && f.places[n]).map(([n]) => ({ path: f.path, line: f.places[n]!.line, name: f.places[n]!.name })));
}

export interface Difference { path: string; line: number; name: string; was: string; now: string }
export interface SeenIn { path: string; places: Watched["places"]; before: Map<number, string[]>; again?: Map<number, string[]>; now: Map<number, string[]> }

/** Values that differ between the code as it was and as it is. What also differs between two runs of the code as it was (a
 *  temporary path, a time) is no difference of the code. */
export function differences(seen: readonly SeenIn[]): Difference[] {
	return seen.flatMap((s) => s.places.flatMap((p, n): Difference[] => {
		const before = s.before.get(n) ?? [], now = s.now.get(n) ?? [], again = s.again?.get(n);
		// A test that ended early on one side kept fewer values: that shows as a failing test.
		for (let i = 0; i < Math.min(before.length, now.length); i++) {
			if (before[i] === now[i] || (again && again[i] !== before[i])) continue;
			return [{ path: s.path, line: p.line, name: p.name, was: before[i]!, now: now[i]! }];
		}
		return [];
	}));
}

/** The lines of two texts that differ, the first few of each. */
function apart(was: string, now: string): { was: string; now: string } {
	const a = was.replace(/\n$/, "").split("\n"), b = now.replace(/\n$/, "").split("\n");
	const some = (own: string[], other: string[]) => { const left = own.filter((l) => !other.includes(l)); const show = left.length ? left : own; return `${show.slice(0, 4).map((l) => JSON.stringify(l.slice(0, 300))).join(", ")}${show.length > 4 ? ` and ${show.length - 4} more lines` : ""}`; };
	return { was: was.trim() ? some(a, b) || "nothing" : "nothing", now: now.trim() ? some(b, a) || "nothing" : "nothing" };
}

export function renderDifferences(found: readonly Difference[], failing: ReadonlyArray<{ name: string; message?: string }>, touched: ReadonlyArray<{ path: string; line: number; name: string }> = []): string | undefined {
	if (!found.length && !failing.length && !touched.length) return undefined;
	const shown = found.slice(0, 6).map((d) => { const t = apart(d.was, d.now); return `- ${d.path.split("/").pop()} line ${d.line}, \`${d.name}\`: was ${t.was}; is ${t.now}.`; });
	return [
		"The harness ran the project's tests, as they were before your edits, on the code as it was and on your code, in copies outside the project.",
		...(shown.length ? [`What they got from it is not the same:\n${shown.join("\n")}${found.length > 6 ? `\n- and ${found.length - 6} more values.` : ""}`] : []),
		...(touched.length ? [`Your code writes to a file that the code as it was only read: ${touched.slice(0, 2).map((t) => `the one in \`${t.name}\` (${t.path.split("/").pop()} line ${t.line})`).join(", ")}${touched.length > 2 ? ` and ${touched.length - 2} more` : ""}. Look at how it is opened and closed. Unless the request asks for it to be written, open it for reading only.`] : []),
		...(failing.length ? [`These passed on the code as it was and fail on yours: ${failing.slice(0, 6).map((f) => `${f.name}${f.message ? ` (${f.message.split("\n")[0]!.slice(0, 200)})` : ""}`).join("; ")}.`] : []),
	].join("\n");
}
