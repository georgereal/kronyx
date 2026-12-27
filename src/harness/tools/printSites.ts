/**
 * Where a program's output line is printed (vscode-free). A failing run's first message — "Skipping row in repos.csv
 * line 2: bad value '512KB'" — is text the program's own source wrote; the string literal that starts it names the
 * line. nemotron adv-v10-plan-r15 T11-T14: the next move said "Fix the code that does this" and the model read the
 * same 30 lines three times. The site, the lines above it (the condition that led there) and, where the message
 * quotes a value, whether that value is valid input are facts the harness can state.
 */
import { blankStringsAndComments } from "./requirementCheck";
import { parseSize } from "./outputFormat";

export interface PrintSite {
	path: string;
	line: number;
	/** First line of the numbered excerpt. */
	from: number;
	lines: string[];
	/** A fact about a value the message quotes, when certain. */
	note?: string;
	/** Where the rejected value came from: the method whose result the condition above the print tests, with its
	 *  whole body numbered, and what it should have returned for the quoted value. */
	cause?: { method: string; callLine: number; condition: string; from: number; lines: string[]; expected?: string };
}

const LITERAL = /"((?:[^"\\\n]|\\.)*)"/g;
const PRINT = /\b(?:System\.(?:out|err)\.(?:println|printf|print|format)|String\.format|\.printf|\.println)\s*\(/;

/** Whether a printed line came from this site: it starts with the site's own literal. */
export function printedAt(site: { line: number; from: number; lines: readonly string[] }, printed: string): boolean {
	const raw = site.lines[site.line - site.from] ?? "";
	const first = /"((?:[^"\\\n]|\\.)*)"/.exec(raw)?.[1]?.replace(/\\(["\\'])/g, "$1").split(/%[-#+ 0,(]*\d*(?:\.\d+)?[a-zA-Z%]|\\n/)[0]!.trimEnd();
	return !!first && first.length >= 6 && printed.trim().startsWith(first);
}

/** The code line that takes an option only as a whole argument, when the message shows it written with `=`. */
function wholeArgument(all: readonly string[], flag: string, msg: string): string | undefined {
	const written = new RegExp(`${flag}=[^\\s'"]*`).exec(msg)?.[0];
	const i = written ? all.findIndex((l) => new RegExp(`equals(?:IgnoreCase)?\\(\\s*"${flag}"\\s*\\)|case\\s+"${flag}"`).test(l)) : -1;
	return i < 0 ? undefined : `Line ${i + 1} (\`${all[i]!.trim().slice(0, 120)}\`) takes \`${flag}\` only as a whole argument, and it is written \`${written}\`: test \`startsWith("${flag}=")\` there and take what follows the \`=\`.`;
}

/** The print statement whose leading literal starts `message`, in the given Java sources. Only a literal of at least
 *  6 characters that is the first argument text of a print call on that line counts. Unique sites only. */
export function printSiteOf(message: string, sources: ReadonlyArray<{ path: string; text: string }>, sizeBase?: number, flags: readonly string[] = [], args: readonly string[] = []): PrintSite | undefined {
	const msg = message.trim();
	if (msg.length < 6) return undefined;
	const hits: Array<{ path: string; line: number; text: string }> = [];
	for (const src of sources) {
		const lines = src.text.replace(/\r\n/g, "\n").split("\n");
		const code = blankStringsAndComments(src.text.replace(/\r\n/g, "\n")).split("\n");
		lines.forEach((raw, i) => {
			if (!PRINT.test(code[i] ?? "")) return;
			const first = LITERAL.exec(raw.slice(raw.search(PRINT)));
			LITERAL.lastIndex = 0;
			if (!first) return;
			// The literal up to its first format placeholder is fixed text the output must start with.
			const head = first[1]!.replace(/\\(["\\'])/g, "$1").split(/%[-#+ 0,(]*\d*(?:\.\d+)?[sdfxXeEgGcbn%]|\\n/)[0]!;
			// Printed lines are trimmed, so a literal ending in a space (`"…extension: " + ext` with ext empty) is matched without it.
			if (head.trimEnd().length >= 6 && msg.startsWith(head.trimEnd())) hits.push({ path: src.path, line: i + 1, text: src.text });
		});
	}
	if (hits.length !== 1) return undefined;
	const hit = hits[0]!;
	const all = hit.text.replace(/\r\n/g, "\n").split("\n");
	const from = Math.max(1, hit.line - 6);
	const to = Math.min(all.length, hit.line + 1);
	const quoted = /'([^']{1,40})'|"([^"]{1,40})"/.exec(msg);
	const value = quoted?.[1] ?? quoted?.[2];
	const bytes = value !== undefined && sizeBase ? parseSize(value, sizeBase) : undefined;
	// A flag the request names, reported as if it were something else (r15 T15: "unknown file extension '' for path:
	// --sort=size"): the arguments reached this code with the flags still in them.
	// `Unknown file extension:` with nothing after it (r19): the argument that reached the message has no value to show.
	const emptyValue = /:\s*$/.test(msg);
	const flag = flags.find((f) => new RegExp(`(?:^|[\\s'"])${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:=|\\b)`).test(msg));
	const note =
		value !== undefined && bytes !== undefined
			? `\`${value}\` is a valid size (${Math.round(bytes)} bytes), so the check that sent it here rejects a good value.`
			: flag
				? wholeArgument(all, flag, msg) ?? `\`${flag}\` is one of the request's options, so it reached this code as if it were an input: take the options out of the arguments before the input paths are read.`
				: emptyValue && args.length
					? `The value printed after \`${msg.replace(/\s*:\s*$/, "").slice(-40)}:\` is empty. The example also passes ${args.map((a) => `\`${a}\``).join(", ")}, which have no file extension: if the code reads every argument as an input path, they reach this line. Take the options out of the arguments before the input paths are read.`
					: undefined;
	const cause = causeOf(all, hit.line, value, bytes);
	return { path: hit.path, line: hit.line, from, lines: all.slice(from - 1, to), ...(note ? { note } : {}), ...(cause ? { cause } : {}) };
}

/** The condition just above the print (`if (fileSize < 0)`), the assignment that set its variable from a call in this
 *  file (`long fileSize = parseFileSizePlain(filesizeStr);`), and that method's declaration and body. r15: the message
 *  was printed in readCsv, the bug was in parseFileSizePlain on the next lines, and the model read readCsv three times. */
function causeOf(all: readonly string[], printLine: number, value: string | undefined, bytes: number | undefined): PrintSite["cause"] {
	let cond: { line: number; variable: string; text: string } | undefined;
	for (let i = printLine - 2; i >= Math.max(0, printLine - 5); i--) {
		const m = /\bif\s*\(\s*!?\s*([a-z_]\w*)\b[^)]*\)/.exec(all[i] ?? "");
		if (m) {
			cond = { line: i + 1, variable: m[1]!, text: m[0] };
			break;
		}
	}
	if (!cond) return undefined;
	let call: { line: number; method: string } | undefined;
	for (let i = cond.line - 1; i >= Math.max(0, cond.line - 8); i--) {
		const m = new RegExp(`\\b${cond.variable}\\s*=\\s*(?:\\w+\\.)?([a-z_]\\w*)\\s*\\(`).exec(all[i] ?? "");
		if (m) {
			call = { line: i + 1, method: m[1]! };
			break;
		}
	}
	if (!call) return undefined;
	const decl = all.findIndex((l) => new RegExp(`^\\s*(?:(?:public|private|protected|static|final)\\s+)*[\\w<>\\[\\],. ]+\\s+${call!.method}\\s*\\([^)]*\\)\\s*(?:throws [\\w., ]+)?\\{?\\s*$`).test(l));
	if (decl < 0) return undefined;
	let depth = 0;
	let opened = false;
	let end = decl;
	for (let i = decl; i < all.length && i < decl + 60; i++) {
		for (const ch of all[i]!.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\/\/.*$/g, "")) {
			if (ch === "{") {
				depth++;
				opened = true;
			} else if (ch === "}") depth--;
		}
		end = i;
		if (opened && depth <= 0) break;
	}
	if (!opened || depth > 0) return undefined;
	const expected = value !== undefined && bytes !== undefined ? `\`${call.method}("${value}")\` should give ${Math.round(bytes)}, but gives a value \`${cond.text}\` (line ${cond.line}) rejects` : undefined;
	return { method: call.method, callLine: call.line, condition: cond.text, from: decl + 1, lines: all.slice(decl, end + 1), ...(expected ? { expected } : {}) };
}

const numbered = (from: number, lines: readonly string[], mark?: number): string =>
	lines.map((l, i) => `${mark === from + i ? ">" : " "}${String(from + i).padStart(4)}| ${l}`).join("\n");

/** The site as the next move states it: the cause first when it is known (the method that produced the value, with
 *  what it should return), else the print site and its note. Lines are numbered for replace_lines. */
export function renderSite(site: PrintSite): string {
	const file = site.path.split("/").pop();
	if (site.cause) {
		const c = site.cause;
		const at = site.lines.findIndex((l) => l.includes(c.condition));
		const condLine = at >= 0 ? ` (line ${site.from + at})` : "";
		return ` It is printed at ${file} line ${site.line}, after \`${c.condition}\`${condLine} tests the result of \`${c.method}(…)\` (line ${c.callLine}).${c.expected ? ` ${c.expected}.` : ""} The fix is in \`${c.method}\`; its lines as the file is now (numbered for replace_lines):\n${numbered(c.from, c.lines)}\n`;
	}
	return ` It is printed at ${file} line ${site.line}${site.note ? `; ${site.note}` : "."} Those lines (numbered for replace_lines):\n${numbered(site.from, site.lines, site.line)}\n`;
}
