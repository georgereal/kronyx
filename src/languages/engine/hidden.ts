/**
 * An error the code caught and said nothing about (vscode-free). Output goes missing, no message says why, and the code
 * that gave up looks as if it had run (nemotron excel-focus-r2: a library's exception, caught by a block that held only a
 * comment, was behind seven red tests for twenty turns).
 */
export interface HiddenError { path: string; /** The handler, in the lines of its file. */ from: number; to: number; error: string }

/** The code with its texts and comments blanked, line for line. */
export const withoutText = (s: string) => s.replace(/"""[^]*?"""|'''[^]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[^]*?\*\/|(?<=^|\s)#[^\n]*/g, (m) => m.replace(/[^\n]/g, " "));
const HEAD = /\bcatch\b\s*(?:\(([^)]*)\))?\s*\{|^\s*except\b([^:]*):/;
/** Anything that lets the error out, or shows it. */
const SAYS = /\b(?:throw|raise|print\w*|console|log\w*|warn\w*|err|error|fail|exit|reject|traceback|report\w*|record\w*|add)\b\s*[.(]|\bthrow\b|\braise\b|\breject\b|\bSystem\s*\.\s*(?:out|err)\b/;

/** Pure: the handler that runs on these lines, when it neither shows the error nor passes it on. `after` are the lines that
 *  ran after the error came up, in order. */
export function hidingBlock(source: string, after: readonly number[]): { from: number; to: number; empty: boolean } | undefined {
	const raw = source.split("\n");
	const code = withoutText(source).split("\n");
	const at = (l: number) => HEAD.exec(code[l - 1] ?? "");
	let from: number | undefined;
	// `except A:` and then `except B:` are both looked at; the one the code went into is the last.
	for (const l of after) { if (!at(l)) break; from = l; if (/\bcatch\b/.test(at(l)![0])) break; }
	const end = (n: number): number | undefined => {
		const m = at(n)!;
		if (!m[0].includes("catch")) {
			const pad = /^\s*/.exec(code[n - 1]!)![0].length;
			let to = n;
			for (let i = n; i < code.length; i++) { if (!code[i]!.trim()) continue; if (/^\s*/.exec(code[i]!)![0].length <= pad) break; to = i + 1; }
			return to;
		}
		let depth = 0;
		for (let i = n - 1, c = m.index + m[0].length - 1; i < code.length; i++, c = 0) for (; c < code[i]!.length; c++) { if (code[i]![c] === "{") depth++; else if (code[i]![c] === "}" && --depth === 0) return i + 1; }
		return undefined;
	};
	if (from === undefined && after.length) for (let l = after[0]!; l >= Math.max(1, after[0]! - 30); l--) if (at(l)) { if ((end(l) ?? 0) >= after[0]!) from = l; break; }
	const to = from === undefined ? undefined : end(from);
	if (from === undefined || to === undefined) return undefined;
	const m = at(from)!;
	const rest = code[from - 1]!.slice(m.index + m[0].length);
	const lines = [rest, ...code.slice(from, to)];
	const body = (to === from ? rest.replace(/\}[^}]*$/, "") : lines.join("\n").replace(m[0].includes("catch") ? /\}[^}]*$/ : /$^/, "")).trim();
	const name = m[0].includes("catch") ? /([\w$]+)\s*(?::[^)]*)?$/.exec((m[1] ?? "").trim())?.[1] : /\bas\s+(\w+)/.exec(m[2] ?? "")?.[1];
	if ((name && new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(body)) || SAYS.test(body)) return undefined;
	return raw.length ? { from, to, empty: !body || /^(?:pass|continue;?|;|\.\.\.)$/.test(body) } : undefined;
}

/** A value that cannot be read, answered with another one, is how reading is often written: only a block that does nothing
 *  hides that. */
export const hidesError = (block: { empty: boolean }, error: string): boolean => block.empty || !/NumberFormat|ValueError|DateTimeParse|InvalidOperation|KeyError|NoSuchFile|FileNotFound|ENOENT/.test(error);

/** The errors as facts, each place once. */
export function renderHidden(all: readonly HiddenError[], textOf: (path: string) => string | undefined): string | undefined {
	const places = new Map<string, HiddenError & { times: number }>();
	for (const h of all) { const k = `${h.path}:${h.from}`; const had = places.get(k); if (had) had.times++; else places.set(k, { ...h, times: 1 }); }
	if (!places.size) return undefined;
	return [...places.values()].slice(0, 3).map((h) => {
		const lines = (textOf(h.path) ?? "").split("\n").slice(h.from - 1, h.to).map((l, i) => `    ${h.from + i}: ${l.replace(/\t/g, "  ").trimEnd()}`);
		return `An error came up and was hidden: ${h.path} line ${h.from} caught \`${h.error}\`${h.times > 1 ? ` (${h.times} times)` : ""} and went on without showing it or passing it on. What was to run after the line that failed did not run.\n${lines.slice(0, 8).join("\n")}`;
	}).join("\n");
}
