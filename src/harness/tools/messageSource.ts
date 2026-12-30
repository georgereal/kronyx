/** Where a message the program prints is put together, and which value in it is the wrong one (vscode-free, pure).
 *
 *  nemotron adv-focus-r29 T19-T34: the check wanted one line naming the bad value, the file and the line number. The
 *  program printed `File: repos_dupes.csv, line 2: https://github.com/acme/eta`, and Next named the summary's print line
 *  as "the likely place" three times: half the run's tokens went there. The text of the line says where it is made. */
import { lackedIn } from "./completionChecks";
import { argumentText, splitTopLevel, statementAt, textPattern } from "./valueMismatch";

export interface MessageWant { has: string[]; number: number }

export interface MessageSite {
	path: string;
	line: number;
	/** The expressions the message is put together from, with what each one gave. */
	values: Array<{ expr: string; printed: string }>;
}

/** The message a failing check asks for, when that is all it lacks (describeMessage's words in completionChecks.ts). */
export function wantedMessage(reason: string): MessageWant | undefined {
	const m = /one line naming ((?:"(?:[^"\\]|\\.)*"(?: and )?)+) and line number (\d+)/.exec(reason);
	if (!m) return undefined;
	const texts = (s: string) => [...s.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]!);
	const has = texts(m[1]!);
	const lacks = texts(lackedIn(reason));
	return lacks.every((l) => has.includes(l)) ? { has, number: Number(m[2]) } : undefined;
}

/** The printed line that was meant as the message: it names part of what is asked for. */
export function nearMessage(want: MessageWant, printed: readonly string[]): string | undefined {
	const count = (l: string) => want.has.filter((h) => l.toLowerCase().includes(h.toLowerCase())).length;
	return [...printed].filter((l) => count(l) > 0).sort((a, b) => count(b) - count(a))[0];
}

/** Every place whose text, with its values filled in, reads as this line. */
export function messageSites(printed: string, files: ReadonlyArray<{ path: string; lines: readonly string[] }>): MessageSite[] {
	return files.flatMap((f) => f.lines.flatMap((text, i) => {
		if (!/"[^"]*[A-Za-z]{2}/.test(text) || /^\s*(?:\/\/|\*|\/\*)/.test(text)) return [];
		const stmt = statementAt(f.lines, i + 1);
		const parts = [...stmt.matchAll(/[\w>]\s*\(/g)].flatMap((c) => {
			const inner = argumentText(stmt, c.index + c[0].length);
			if (inner === undefined) return [];
			const pieces = splitTopLevel(inner);
			return /^"/.test(inner.trim()) && /%/.test(pieces[0]!) ? [{ text: inner, format: true }, ...pieces.map((p) => ({ text: p, format: false }))] : pieces.map((p) => ({ text: p, format: false }));
		});
		const set = /(?<![=!<>])=(?!=)\s*(.+?);?\s*$/.exec(stmt);
		if (set) parts.push({ text: set[1]!, format: false });
		for (const p of parts) {
			const made = textPattern(p.text, p.format);
			if (!made || (made.literal.match(/[A-Za-z]/g) ?? []).length < 3) continue;
			const hit = made.pattern.exec(printed);
			if (hit && hit.length === made.args.length + 1) return [{ path: f.path, line: i + 1, values: made.args.map((expr, k) => ({ expr, printed: hit[k + 1]! })) }];
		}
		return [];
	}));
}

/** Of several places with the same text, the one in the branch for this kind of input: the nearest line above it that
 *  names a file type names this one. */
export function siteForInput(sites: readonly MessageSite[], files: ReadonlyArray<{ path: string; lines: readonly string[] }>, extension: string | undefined): MessageSite | undefined {
	if (sites.length <= 1 || !extension) return sites.length === 1 ? sites[0] : undefined;
	const others = sites.filter((s) => {
		const lines = files.find((f) => f.path === s.path)!.lines;
		for (let i = s.line - 1; i >= 0; i--) {
			const named = /"\.?(csv|tsv|xlsx?|json|txt|xml|ya?ml)"/i.exec(lines[i]!)?.[1];
			if (named) return named.toLowerCase() === extension.toLowerCase();
		}
		return false;
	});
	return others.length === 1 ? others[0] : undefined;
}

/** The cells of one row of the check's input, when the file's text is known. */
export interface InputRow { file: string; line: number; cells: Array<{ column: string; value: string }> }

export function inputRow(files: ReadonlyMap<string, readonly string[]>, value: string): InputRow | undefined {
	for (const [file, lines] of files) {
		const header = lines[0]?.split(",").map((c) => c.trim()) ?? [];
		const at = lines.findIndex((l, i) => i > 0 && l.split(",").some((c) => c.trim() === value));
		if (at > 0) return { file, line: at + 1, cells: lines[at]!.split(",").map((c, k) => ({ column: header[k] ?? `column ${k + 1}`, value: c.trim() })) };
	}
	return undefined;
}

/** The facts about a wrong message: where it is made, which value in it is wrong, and where that value was lost. */
export function renderMessage(want: MessageWant, printed: string, site: MessageSite, lines: readonly string[], row?: InputRow): string {
	const name = site.path.split("/").pop()!;
	const low = printed.toLowerCase();
	const missing = want.has.filter((h) => !low.includes(h.toLowerCase()));
	const right = (v: string) => want.has.some((h) => h.toLowerCase() === v.trim().toLowerCase());
	const isNumber = (v: string) => /^\d+$/.test(v.trim());
	const out = [` The message \`${printed.slice(0, 200)}\` is made at ${name} line ${site.line}: \`${lines[site.line - 1]!.trim().slice(0, 220)}\`.`];
	if (missing.length) {
		const wrong = site.values.filter((v) => !right(v.printed) && !isNumber(v.printed) && v.printed.trim());
		const need = missing.map((m) => `\`${m}\``).join(" and ");
		if (wrong.length === 1) {
			const v = wrong[0]!;
			const from = row?.cells.find((c) => c.value === v.printed.trim())?.column;
			const to = row?.cells.find((c) => missing.includes(c.value))?.column;
			out.push(`\`${v.expr}\` gives \`${v.printed}\` there, and ${need} belongs in its place${from && to && from !== to ? ` (${row!.file} line ${row!.line}: that is the \`${from}\` column, and the message needs the text of the \`${to}\` column)` : ""}.`);
			const set = assigned(lines, v.expr, site.line);
			if (set) out.push(`\`${v.expr}\` is set on line ${set.line}: \`${set.text}\`.`);
			const made = madeAt(lines, `${v.expr} ${set?.text ?? ""}`);
			if (made) out.push(`The \`${made.type}\` it comes from is made here, so ${need} has to be passed in and kept there:\n${made.lines.map((n) => `${name} ${String(n).padStart(4)}| ${lines[n - 1]!.trim()}`).join("\n")}\n`);
		} else {
			const said = `${need}${site.values.some((v) => isNumber(v.printed)) ? "" : ` and the line number ${want.number}`}`;
			const one = missing.length === 1 && said === need;
			const column = row?.cells.find((c) => missing.includes(c.value));
			// Values of an object that does not hold what is missing: it has to come in where the object is made.
			const made = madeAt(lines, site.values.map((v) => v.expr).join(" "));
			out.push(`${said} ${one ? "is" : "are"} not among the values it prints: add ${one ? "it" : "them"} there, taken from what the program reads, not as fixed text${column ? ` (\`${column.value}\` is the text of the row's \`${column.column}\` column)` : ""}.${made ? ` The \`${made.type}\` its values come from is made here, so what is missing has to be passed in and kept there:\n${made.lines.map((n) => `${name} ${String(n).padStart(4)}| ${lines[n - 1]!.trim()}`).join("\n")}\n` : ""}`);
		}
	}
	const counter = site.values.find((v) => isNumber(v.printed) && Number(v.printed) !== want.number && !right(v.printed));
	if (counter && !site.values.some((v) => isNumber(v.printed) && Number(v.printed) === want.number)) {
		const id = /^\w+$/.test(counter.expr) ? counter.expr : undefined;
		const sets = id ? counterLines(lines, id, site.line) : [];
		out.push(`\`${counter.expr}\` gives ${counter.printed} there, and the line number is ${want.number}${row ? " (the row's own line in the file, the header being line 1)" : ""}.${sets.length ? ` It is set here:\n${sets.map((x) => `${name} ${String(x.n).padStart(4)}| ${x.text.trim()}`).join("\n")}\n` : ""}`);
	}
	return out.join(" ");
}

/** Where the counter a line reads starts, and where it moves, up to the next variable of that name. */
function counterLines(lines: readonly string[], id: string, line: number): Array<{ n: number; text: string }> {
	const starts = new RegExp(`\\b${id}\\s*=(?!=)`);
	const moves = new RegExp(`\\b${id}\\s*(?:\\+\\+|\\+=)|\\+\\+${id}\\b`);
	let from = line - 2;
	while (from >= 0 && !starts.test(lines[from]!)) from--;
	if (from < 0) return [];
	const out = [{ n: from + 1, text: lines[from]! }];
	for (let i = from + 1; i < lines.length && i < from + 80 && !starts.test(lines[i]!); i++) if (moves.test(lines[i]!)) out.push({ n: i + 1, text: lines[i]! });
	return out.slice(0, 4);
}

/** The nearest assignment above a line, for a plain local name. */
function assigned(lines: readonly string[], expr: string, before: number): { line: number; text: string } | undefined {
	if (!/^\w+$/.test(expr)) return undefined;
	for (let i = before - 2; i >= Math.max(0, before - 40); i--) if (new RegExp(`\\b${expr}\\s*=(?!=)`).test(lines[i]!)) return { line: i + 1, text: lines[i]!.trim().slice(0, 200) };
	return undefined;
}

/** For a value read off an object (`row.name`): the lines that make objects of the class with that field. */
function madeAt(lines: readonly string[], text: string): { type: string; lines: number[] } | undefined {
	for (const field of [...text.matchAll(/\b[a-z]\w*\.([a-z]\w*)\b(?!\s*\()/g)].map((m) => m[1]!)) {
		const at = lines.findIndex((l) => new RegExp(`^\\s*(?:(?:private|public|protected|final)\\s+)*[\\w<>\\[\\]]+\\s+${field}\\s*;`).test(l) && !/^\s*return\b/.test(l));
		let type: string | undefined;
		for (let i = at; i >= 0 && !type; i--) type = /\b(?:class|record)\s+(\w+)/.exec(lines[i]!)?.[1];
		type ??= lines.map((l) => new RegExp(`\\brecord\\s+(\\w+)\\s*\\([^)]*\\b${field}\\b`).exec(l)?.[1]).find(Boolean);
		if (!type) continue;
		const made = lines.flatMap((l, i) => (new RegExp(`\\bnew\\s+${type}\\s*\\(`).test(l) ? [i + 1] : []));
		if (made.length && made.length <= 5) return { type, lines: made };
	}
	return undefined;
}
