/**
 * How an unchanged class prints its rows, read from its own source: the row's printf format and arguments, and the
 * size formatter's units, base and number formats. With it the harness renders the input rows exactly as that code
 * prints them, so expected output in a plan's checks is a fact rather than a guess.
 *
 * Measured nemotron adv-v10-plan-r7: the plan's checks expected "512KB", "1.5 MB", "2 GB" and the literal
 * "[reponame]", while ExcelReader prints "[alpha](https://github.com/acme/alpha),alpha,512.00 KB". A weak model then
 * edits working code to match its own wrong expectation.
 *
 * Extraction is pattern-based and deliberately narrow: anything it cannot read with certainty yields undefined, and
 * the harness then says nothing about the format.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { inflateRawSync } from "node:zlib";

export interface SizeFormat {
	units: string[];
	base: number;
	/** printf format for sizes in the first unit (bytes), e.g. "%.0f %s". */
	firstUnit: string;
	/** printf format for every larger unit, e.g. "%.2f %s". */
	larger: string;
	/** What a zero (or negative) size prints, when the formatter special-cases it. */
	zero?: string;
}

export interface RowFormat {
	/** The class file it was read from. */
	file: string;
	line: number;
	/** The printf format, e.g. "[%s](%s),%s,%s\n". */
	format: string;
	/** Each printf argument: the input column it prints, or "size" for the formatted size column. */
	args: Array<{ column: string; size: boolean }>;
	size?: SizeFormat;
}

const unescape = (s: string): string => s.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\");

/** The size formatter in a Java source: a units array of B/KB/MB/GB and the String.format calls after it. */
export function sizeFormatOf(text: string): SizeFormat | undefined {
	const units = /\{\s*("B"\s*,\s*"KB"(?:\s*,\s*"[A-Z]B")*)\s*\}/.exec(text);
	if (!units) return undefined;
	const list = [...units[1]!.matchAll(/"([A-Z]+)"/g)].map((m) => m[1]!);
	const body = text.slice(units.index, units.index + 1200);
	const base = /\/=\s*(1024|1000)\b/.exec(body)?.[1];
	const formats = [...body.matchAll(/String\.format\(\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => unescape(m[1]!));
	if (!base || !formats.length) return undefined;
	// `if (unitIndex == 0) return String.format(A …); return String.format(B …);` — the first-unit branch comes first.
	const firstBranch = /if\s*\(\s*\w+\s*==\s*0\s*\)/.test(body) && formats.length >= 2;
	const before = text.slice(Math.max(0, units.index - 300), units.index);
	const zero = /if\s*\(\s*\w+\s*<=?\s*0\s*\)\s*return\s+"([^"]*)"/.exec(before)?.[1];
	return { units: list, base: Number(base), firstUnit: firstBranch ? formats[0]! : formats.at(-1)!, larger: formats.at(-1)!, ...(zero !== undefined ? { zero } : {}) };
}

/** Java's %.Nf / %s / %d for the few shapes size and row formats use. */
export function printf(format: string, args: ReadonlyArray<string | number>): string {
	let i = 0;
	return format.replace(/%(\.(\d+))?([sdf%n])/g, (all, _p, digits: string | undefined, conv: string) => {
		if (conv === "%") return "%";
		if (conv === "n") return "\n";
		const v = args[i++];
		if (conv === "f") return Number(v).toFixed(digits === undefined ? 6 : Number(digits));
		if (conv === "d") return String(Math.trunc(Number(v)));
		return String(v ?? "");
	});
}

/** Bytes from a size cell as the formatter's class reads it: a number with an optional KB/MB/GB unit. Undefined when
 *  the text is not a size (the row a reader must skip or report). */
export function parseSize(text: string, base = 1024): number | undefined {
	const t = text.trim();
	const m = /^(\d+(?:\.\d+)?)\s*([KMGT]?B)?$/i.exec(t);
	if (!m) return undefined;
	const power = { B: 0, KB: 1, MB: 2, GB: 3, TB: 4 }[(m[2] ?? "B").toUpperCase() as "B"] ?? 0;
	return Number(m[1]) * base ** power;
}

export function formatSize(bytes: number, f: SizeFormat): string {
	if (bytes <= 0 && f.zero !== undefined) return f.zero;
	let size = bytes;
	let unit = 0;
	while (size >= f.base && unit < f.units.length - 1) {
		size /= f.base;
		unit++;
	}
	return printf(unit === 0 ? f.firstUnit : f.larger, [size, f.units[unit]!]);
}

/** The row printf of a Java class (`System.out.printf("…", a, b, …)`), with each argument traced to an input column
 *  through the variable it names: `String reponame = …` is column reponame, `formattedSize = formatX(filesize)` the
 *  size of column filesize. Undefined unless every argument traces to one of `columns`. */
export function rowFormatOf(file: string, text: string, columns: readonly string[]): RowFormat | undefined {
	const call = /System\.out\.printf\(\s*"((?:[^"\\]|\\.)*)"\s*,([^;]*)\)\s*;/.exec(text);
	if (!call) return undefined;
	const lower = new Map(columns.map((c) => [c.toLowerCase(), c.toLowerCase()] as const));
	const names = call[2]!.split(",").map((a) => a.trim());
	const args: RowFormat["args"] = [];
	for (const name of names) {
		if (!/^\w+$/.test(name)) return undefined;
		const direct = lower.get(name.toLowerCase());
		if (direct) {
			args.push({ column: direct, size: false });
			continue;
		}
		// `String formattedSize = formatFilesize(filesize);` → the size column it formats.
		const assigned = new RegExp(`\\b${name}\\s*=\\s*\\w+\\(\\s*(\\w+)\\s*\\)`).exec(text)?.[1];
		const col = assigned ? lower.get(assigned.toLowerCase()) : undefined;
		if (!col) return undefined;
		args.push({ column: col, size: true });
	}
	const line = text.slice(0, call.index).split("\n").length;
	const size = sizeFormatOf(text);
	if (args.some((a) => a.size) && !size) return undefined;
	return { file, line, format: unescape(call[1]!), args, ...(size ? { size } : {}) };
}

/** One input row as the class prints it; undefined when its size does not parse (the class would print its zero). */
export function renderRow(f: RowFormat, row: Readonly<Record<string, string>>): string | undefined {
	const values: string[] = [];
	for (const a of f.args) {
		const raw = row[a.column] ?? "";
		if (!a.size) {
			values.push(raw);
			continue;
		}
		const bytes = parseSize(raw, f.size!.base);
		if (bytes === undefined) return undefined;
		values.push(formatSize(bytes, f.size!));
	}
	return printf(f.format, values).replace(/\n$/, "");
}

const SIZE_TOKEN = /(?<![\w.])(\d+(?:\.\d+)?)\s*([KMGT]B|B)(?![A-Za-z])/gi;

/** An expected string corrected to how the class prints: each size token in its size format, and a row of the
 *  printf's shape re-rendered from the input row it names (by any of its values). Undefined when nothing changes. */
export function correctExpect(expect: string, f: RowFormat, rows: ReadonlyArray<Readonly<Record<string, string>>>): string | undefined {
	// A row of the printf's shape: the literal skeleton matches with any field text.
	const literal = f.format.replace(/\n$/, "").split(/%(?:\.\d+)?[sdf]/);
	const shaped = literal.length > 2 && literal.slice(1, -1).every((part) => part.length && expect.includes(part));
	// A line naming two or more of one input row's values, comma-joined, is that row; it prints in the code's own shape
	// (r7 expected "https://github.com/acme/alpha,alpha,512KB" from a check that keeps the default output).
	const row = rows.find((r) => {
		const named = Object.values(r).filter((v) => v.length > 1 && expect.includes(v));
		return named.some((v) => v.length > 8) && (shaped || (named.length >= 2 && expect.includes(",")));
	});
	if (row) {
		const rendered = renderRow(f, row);
		if (rendered) return rendered === expect || expect.includes(rendered) ? undefined : rendered;
	}
	if (!f.size) return undefined;
	const fixed = expect.replace(SIZE_TOKEN, (all, n: string, unit: string) => {
		const bytes = parseSize(`${n}${unit}`, f.size!.base);
		return bytes === undefined ? all : formatSize(bytes, f.size!);
	});
	return fixed === expect ? undefined : fixed;
}

export interface DataRows {
	file: string;
	header: string[];
	/** Each data row by column, with its 1-based line in the file. */
	rows: Array<{ line: number; values: Record<string, string> }>;
}

/** Comma-separated input files with a header line (no quoting: the files this reads are the plain fixtures a
 *  request names). Unreadable or header-less files are left out. */
export function csvRows(root: string, files: readonly string[]): DataRows[] {
	const out: DataRows[] = [];
	for (const f of files) {
		if (!/\.csv$/i.test(f)) continue;
		let text: string;
		try {
			text = fs.readFileSync(path.join(root, f), "utf8");
		} catch {
			continue;
		}
		const data = csvData(f, text);
		if (data) out.push(data);
	}
	return out;
}

/** The rows of one comma-separated text. */
export function csvData(file: string, text: string): DataRows | undefined {
	const lines = text.split(/\r?\n/);
	const header = (lines[0] ?? "").split(",").map((h) => h.trim());
	if (header.length < 2 || header.some((h) => !/^[A-Za-z_][\w ]*$/.test(h))) return undefined;
	const rows: DataRows["rows"] = [];
	lines.slice(1).forEach((l, i) => {
		if (!l.trim()) return;
		const cells = l.split(",");
		// Keyed by the lowercased header: files differ in capitals (r8: repos_weird.csv's `FileSize` rendered as undefined).
		rows.push({ line: i + 2, values: Object.fromEntries(header.map((h, k) => [h.toLowerCase(), (cells[k] ?? "").trim()])) });
	});
	return { file, header, rows };
}

/** The entries of a zip archive by name (stored or deflated), read from its central directory. */
function zipEntries(buf: Buffer, wanted: (name: string) => boolean): Map<string, Buffer> {
	const out = new Map<string, Buffer>();
	let eocd = -1;
	for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
	if (eocd < 0) return out;
	const count = buf.readUInt16LE(eocd + 10);
	let at = buf.readUInt32LE(eocd + 16);
	for (let n = 0; n < count && at + 46 <= buf.length && buf.readUInt32LE(at) === 0x02014b50; n++) {
		const method = buf.readUInt16LE(at + 10);
		const size = buf.readUInt32LE(at + 20);
		const nameLen = buf.readUInt16LE(at + 28);
		const extraLen = buf.readUInt16LE(at + 30);
		const commentLen = buf.readUInt16LE(at + 32);
		const local = buf.readUInt32LE(at + 42);
		const name = buf.toString("utf8", at + 46, at + 46 + nameLen);
		at += 46 + nameLen + extraLen + commentLen;
		if (!wanted(name) || buf.readUInt32LE(local) !== 0x04034b50) continue;
		const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
		const data = buf.subarray(start, start + size);
		try {
			out.set(name, method === 0 ? Buffer.from(data) : method === 8 ? inflateRawSync(data) : Buffer.alloc(0));
		} catch {
			/* a damaged entry reads as absent */
		}
	}
	return out;
}

const xmlText = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** The first sheet of an .xlsx file as rows, keyed by its lowercased header like `csvRows`: lets the harness read
 *  the input a run with no arguments reads (nemotron adv-v10-plan-r12: the default input is tech_debt.xlsx). */
export function xlsxRows(root: string, file: string): DataRows | undefined {
	let buf: Buffer;
	try {
		buf = fs.readFileSync(path.join(root, file));
	} catch {
		return undefined;
	}
	const entries = zipEntries(buf, (n) => n === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
	const sheetName = [...entries.keys()].filter((n) => n.startsWith("xl/worksheets/")).sort()[0];
	if (!sheetName) return undefined;
	const shared = [...(entries.get("xl/sharedStrings.xml")?.toString("utf8") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => xmlText([...m[1]!.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")));
	const grid: Array<{ line: number; cells: string[] }> = [];
	for (const r of entries.get(sheetName)!.toString("utf8").matchAll(/<row\b[^>]*?(?:r="(\d+)")?[^>]*>([\s\S]*?)<\/row>/g)) {
		const cells: string[] = [];
		for (const c of r[2]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
			const ref = /r="([A-Z]+)\d+"/.exec(c[1]!)?.[1];
			const col = ref ? [...ref].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1 : cells.length;
			const type = /t="(\w+)"/.exec(c[1]!)?.[1];
			const v = /<v>([\s\S]*?)<\/v>/.exec(c[2] ?? "")?.[1];
			const inline = [...(c[2] ?? "").matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("");
			cells[col] = type === "s" ? (shared[Number(v)] ?? "") : type === "inlineStr" ? xmlText(inline) : xmlText(v ?? "");
		}
		grid.push({ line: Number(r[1] ?? grid.length + 1), cells: Array.from(cells, (x) => (x ?? "").trim()) });
	}
	const head = grid.shift();
	if (!head || head.cells.filter(Boolean).length < 2) return undefined;
	return { file, header: head.cells, rows: grid.filter((g) => g.cells.some(Boolean)).map((g) => ({ line: g.line, values: Object.fromEntries(head.cells.map((h, k) => [h.toLowerCase(), g.cells[k] ?? ""])) })) };
}

/** The row format of the first Java file among `javaFiles` whose printf traces to the data's columns. */
export function projectRowFormat(root: string, javaFiles: readonly string[], columns: readonly string[]): RowFormat | undefined {
	for (const f of javaFiles) {
		if (!f.endsWith(".java")) continue;
		let text: string;
		try {
			text = fs.readFileSync(path.join(root, f), "utf8");
		} catch {
			continue;
		}
		const fmt = rowFormatOf(f, text, columns);
		if (fmt) return fmt;
	}
	return undefined;
}

const FACT_CAP = 1600;

/** The facts section: how an unchanged class prints a row, and the input rows exactly as it prints them. */
export function printedRowsFacts(root: string, javaFiles: readonly string[], dataFiles: readonly string[]): string | undefined {
	const data = csvRows(root, dataFiles);
	if (!data.length) return undefined;
	const fmt = projectRowFormat(root, javaFiles, data[0]!.header);
	if (!fmt) return undefined;
	const cls = path.basename(fmt.file, ".java");
	const call = `printf(${JSON.stringify(fmt.format)}, ${fmt.args.map((a) => (a.size ? `size of ${a.column}` : a.column)).join(", ")})`;
	const lines = [`${cls} prints each row with \`${call}\` (${fmt.file} line ${fmt.line}).`];
	if (fmt.size) {
		const s = fmt.size;
		lines.push(`Sizes: \`${s.firstUnit}\` in ${s.units[0]}, \`${s.larger}\` from ${s.units[1]} up, dividing by ${s.base}${s.zero !== undefined ? `; zero prints \`${s.zero}\`` : ""}. So 512KB prints \`${formatSize(512 * s.base, s)}\` and 1.5 MB prints \`${formatSize(1.5 * s.base ** 2, s)}\`.`);
	}
	lines.push("The input rows as that line prints them — use these exact strings as expected output:");
	let used = lines.join("\n").length;
	for (const d of data) {
		for (const r of d.rows) {
			const rendered = renderRow(fmt, r.values);
			const sizeCol = fmt.args.find((a) => a.size)?.column;
			const line = rendered ?? `(line ${r.line}: ${sizeCol ?? "a value"} \`${sizeCol ? r.values[sizeCol] : ""}\` is not a size)`;
			const text = `  ${d.file}: ${line}`;
			if (used + text.length > FACT_CAP) {
				lines.push("  …");
				return lines.join("\n");
			}
			lines.push(text);
			used += text.length + 1;
		}
	}
	return lines.join("\n");
}

/** Run-check expectations rewritten to how the program's row code prints, for checks that keep the default output
 *  (a command choosing another `--format` prints differently, so it is left alone). Each change is returned so the
 *  plan note can say what changed and why. */
export function correctExpects<T extends { kind: string; command?: string; expect?: string[] }>(
	checks: readonly T[],
	fmt: RowFormat,
	data: readonly DataRows[],
): { checks: T[]; changes: Array<{ from: string; to: string }> } {
	const rows = data.flatMap((d) => d.rows.map((r) => r.values));
	const changes: Array<{ from: string; to: string }> = [];
	const out = checks.map((c) => {
		if (c.kind !== "run" || !c.expect || /--format\b/.test(c.command ?? "")) return c;
		const expect = c.expect.map((e) => {
			const fixed = correctExpect(e, fmt, rows);
			if (fixed === undefined) return e;
			changes.push({ from: e, to: fixed });
			return fixed;
		});
		return { ...c, expect };
	});
	return { checks: out, changes };
}
