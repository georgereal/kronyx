/**
 * What a run of the program must print, worked out from the real input rows (vscode-free). The request states the
 * rules in words ("A githuburl that appears again is dropped", "--sort=size sorts by byte size descending",
 * "--top=N keeps only the first N rows after sorting", a summary line "Processed <N> repos, total size …"); the
 * existing class says how one row prints (outputFormat.ts). Together they give the expected output of a command as a
 * fact, so a check's expectations are not the model's guesses: nemotron adv-v10-plan-r13 expected "512.00 KB" from
 * `--sort=size --top=3`, whose three rows are Gamma Utils, kappa and beta.
 *
 * Only rules stated in recognisable words are applied, and anything the rules leave open (an unknown flag, a row both
 * duplicated and malformed, a tie the request does not order) gives no answer rather than a guess.
 */
import path from "node:path";
import { formatSize, parseSize, renderRow, type DataRows, type RowFormat } from "./outputFormat";

export interface ProgramRules {
	/** Column whose repeated value drops the later row (keep the first). */
	dedupe?: string;
	/** A row whose size does not parse is skipped and reported (its value and file name on stderr). */
	skipBadSize: boolean;
	/** `--sort=size`: byte size descending. */
	sortSize: boolean;
	/** `--sort=name`: this column, case-insensitively. */
	sortName?: string;
	/** `--top=N` keeps the first N rows after sorting. */
	top: boolean;
	/** `--format=csv`: the header it prints, with plain-byte sizes. */
	csvHeader?: string;
	/** The summary line's template, `<…>` placeholders for the count and the total size; default format only. */
	summary?: string;
	/** With no arguments the program reads the default input. */
	noArgsDefault: boolean;
	/** "the number of dropped duplicates is reported": the run's output states that count. */
	reportDropped: boolean;
	/** The request sends messages to stderr, so what it asks the program to print belongs on stdout. */
	namesStderr: boolean;
}

/** The rules a request states, read from its requirement texts. */
export function programRules(texts: readonly string[]): ProgramRules {
	const all = texts.join("\n");
	const dedupe = /\b(?:a|an|any)\s+(\w+)\s+that appears again is dropped/i.exec(all)?.[1]?.toLowerCase();
	const sortName = /--sort=name sorts by (\w+)\s+case-insensitively/i.exec(all)?.[1]?.toLowerCase();
	const csvHeader = /--format=csv prints a header(?: line)?\s+([\w]+(?:,[\w]+)+)/i.exec(all)?.[1];
	const summary = /summary line\s+"([^"]*<[^>]+>[^"]*)"/i.exec(all)?.[1];
	return {
		...(dedupe ? { dedupe } : {}),
		skipBadSize: /(?:cannot|can't|could not) be parsed is skipped/i.test(all),
		sortSize: /--sort=size sorts by (?:byte )?size descending/i.test(all),
		...(sortName ? { sortName } : {}),
		top: /--top=N keeps (?:only )?the first N rows/i.test(all),
		...(csvHeader ? { csvHeader } : {}),
		...(summary ? { summary } : {}),
		noArgsDefault: /with no arguments? it uses/i.test(all),
		reportDropped: /number of dropped duplicates is reported/i.test(all),
		namesStderr: /\bstderr\b|standard error/i.test(all),
	};
}

/** The arguments a command passes to the program: what follows the main class, up to the first shell operator. */
export function programArgs(command: string, main: string): string[] | undefined {
	const at = command.lastIndexOf(main);
	if (at < 0) return undefined;
	const tail = command.slice(at + main.length);
	const words: string[] = [];
	const re = /\s*(?:'([^']*)'|"([^"]*)"|(\d?>&?\d?|[|;&<>]+)|([^\s'"|;&<>]+))/g;
	for (let m = re.exec(tail); m && m[0].length; m = re.exec(tail)) {
		if (m[3] !== undefined) break;
		words.push(m[1] ?? m[2] ?? m[4]!);
	}
	return words;
}

export interface ExpectedRun {
	/** Every stdout line, in order. */
	stdout: string[];
	/** Values stderr must name: each skipped row's bad value and its file's name. */
	reported: string[];
	/** Whether at least one row printed (exit 0 by "Exit 0 if at least one row printed"). */
	printed: number;
	/** Rows dropped as duplicates. */
	dropped: number;
}

/** The output of the program run with `args`, from the rules and the input rows; undefined when it is not determined. */
export function expectedRun(
	rules: ProgramRules,
	fmt: RowFormat,
	rowsOf: (file: string) => DataRows | undefined,
	args: readonly string[],
	defaultInput?: string,
): ExpectedRun | undefined {
	const sizeCol = fmt.args.find((a) => a.size)?.column;
	if (!sizeCol || !fmt.size) return undefined;
	let sort: "size" | "name" | undefined;
	let top: number | undefined;
	let csv = false;
	const inputs: string[] = [];
	for (const a of args) {
		if (a === "--sort=size" && rules.sortSize) sort = "size";
		else if (a === "--sort=name" && rules.sortName) sort = "name";
		else if (/^--top=\d+$/.test(a) && rules.top) top = Number(a.slice(6));
		else if (a === "--format=csv" && rules.csvHeader) csv = true;
		else if (a.startsWith("-")) return undefined;
		else inputs.push(a);
	}
	// With no arguments the program reads the default input "as today": today's output, which has no summary line
	// (the reference implementation prints none there).
	const asToday = !inputs.length;
	if (!inputs.length) {
		if (!rules.noArgsDefault || !defaultInput) return undefined;
		inputs.push(defaultInput);
	}
	const kept: Array<Record<string, string>> = [];
	const reported: string[] = [];
	const seen = new Set<string>();
	let dropped = 0;
	for (const input of inputs) {
		const data = rowsOf(input);
		if (!data) return undefined;
		for (const r of data.rows) {
			const bytes = parseSize(r.values[sizeCol] ?? "", fmt.size.base);
			const key = rules.dedupe ? (r.values[rules.dedupe] ?? "") : undefined;
			const dup = key !== undefined && seen.has(key);
			if (bytes === undefined) {
				// Both rules apply and the request does not order them.
				if (dup) return undefined;
				if (!rules.skipBadSize) return undefined;
				reported.push(r.values[sizeCol] ?? "", path.basename(input));
				continue;
			}
			if (dup) {
				dropped++;
				continue;
			}
			if (key !== undefined) seen.add(key);
			kept.push(r.values);
		}
	}
	const bytesOf = (r: Record<string, string>) => parseSize(r[sizeCol] ?? "", fmt.size!.base)!;
	let rows = kept;
	if (sort === "size") {
		rows = [...kept].sort((a, b) => bytesOf(b) - bytesOf(a));
		// A tie inside what is printed leaves the order to the implementation.
		const shown = rows.slice(0, top ?? rows.length);
		if (shown.some((r, i) => i > 0 && bytesOf(r) === bytesOf(shown[i - 1]!))) return undefined;
	} else if (sort === "name") {
		const name = (r: Record<string, string>) => (r[rules.sortName!] ?? "").toLowerCase();
		rows = [...kept].sort((a, b) => (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0));
	}
	if (top !== undefined) rows = rows.slice(0, top);
	const stdout: string[] = [];
	if (csv) {
		stdout.push(rules.csvHeader!);
		// Plain bytes: the row's columns in header order, the size as its byte count (a Java double may add ".0", so the
		// expected text stops at the integer).
		const cols = rules.csvHeader!.split(",").map((c) => c.toLowerCase());
		for (const r of rows) stdout.push(cols.map((c) => (c === sizeCol ? String(Math.round(bytesOf(r))) : (r[c] ?? ""))).join(","));
	} else {
		for (const r of rows) {
			const line = renderRow(fmt, r);
			if (line === undefined) return undefined;
			stdout.push(line);
		}
		if (rules.summary && !asToday) {
			const total = rows.reduce((s, r) => s + bytesOf(r), 0);
			const placeholders = [...rules.summary.matchAll(/<([^>]+)>/g)].map((m) => m[1]!);
			if (placeholders.length !== 2) return undefined;
			stdout.push(rules.summary.replace(/<([^>]+)>/g, (_all, name: string) => (/^n$|count|number/i.test(name) ? String(rows.length) : formatSize(total, fmt.size!))));
		}
	}
	return { stdout, reported: [...new Set(reported)], printed: rows.length, dropped };
}

/** An expectation that states data (a size, a value of an input row, a column name): it can be judged against the
 *  expected output. Anything else (a message word like "duplicate" or "error") is the model's wording and left as is. */
export function statesData(expect: string, rows: ReadonlyArray<Readonly<Record<string, string>>>, header: readonly string[]): boolean {
	if (/(?<![\w.])\d+(?:\.\d+)?\s*(?:[KMGT]B|B)(?![A-Za-z])/i.test(expect)) return true;
	if (header.some((h) => h.toLowerCase() === expect.trim().toLowerCase())) return true;
	return rows.some((r) => Object.values(r).some((v) => v.length >= 3 && expect.includes(v)));
}

/** How each input row's printed line starts, up to its size, in the format `args` select (`--format=csv` or the
 *  default): a printed line starting with one of these is a row, whatever size it shows. Every row of the inputs
 *  counts, kept, duplicated or unparseable, so a skipped row printed as `0 B` is seen. Undefined when undetermined. */
export function rowPrefixes(
	rules: ProgramRules,
	fmt: RowFormat,
	rowsOf: (file: string) => DataRows | undefined,
	args: readonly string[],
	defaultInput?: string,
): string[] | undefined {
	const sizeCol = fmt.args.find((a) => a.size)?.column;
	if (!sizeCol || !fmt.size) return undefined;
	const csv = rules.csvHeader !== undefined && args.includes("--format=csv");
	const inputs = args.filter((a) => !a.startsWith("-"));
	if (!inputs.length && defaultInput) inputs.push(defaultInput);
	const marker = "\u0000SIZE\u0000";
	const out = new Set<string>();
	for (const input of inputs) {
		const data = rowsOf(input);
		if (!data) return undefined;
		for (const r of data.rows) {
			let line: string | undefined;
			if (csv) {
				const cols = rules.csvHeader!.split(",").map((c) => c.toLowerCase());
				line = cols.map((c) => (c === sizeCol ? marker : (r.values[c] ?? ""))).join(",");
			} else {
				// The row with a size that renders, then cut where the size starts.
				const sized = renderRow(fmt, { ...r.values, [sizeCol]: "1" });
				const at = sized ? sized.lastIndexOf(formatSize(1, fmt.size)) : -1;
				line = sized && at > 0 ? `${sized.slice(0, at)}${marker}` : undefined;
			}
			const prefix = line?.split(marker)[0]?.trim();
			if (prefix && prefix.length >= 6) out.add(prefix);
		}
	}
	return [...out];
}

/** The extension of an argument the request says to refuse ("any other extension … exits non-zero"): one it does not
 *  name as supported. Undefined when the requirement has no such rule, or the argument is a supported file or an option. */
export function refusedExtension(requirement: string, arg: string): string | undefined {
	if (!/\bother extension\b/i.test(requirement) || !/non-?zero exit|\bexits? (?:with )?(?:a )?non-?zero/i.test(requirement)) return undefined;
	const ext = arg.startsWith("-") ? undefined : /\.([a-z0-9]+)$/i.exec(arg)?.[1]?.toLowerCase();
	return ext && ![...requirement.matchAll(/\.([a-z0-9]{2,5})\b/gi)].some((m) => m[1]!.toLowerCase() === ext) ? ext : undefined;
}

/** What a clear error about a refused file may say, any one of them: its extension (the path carries it too), an
 *  extension the request does support, or the plain words for it. */
export function refusalWords(requirement: string, ext: string): string[] {
	return [...new Set([ext, ...[...requirement.matchAll(/\.([a-z0-9]{2,5})\b/gi)].map((m) => `.${m[1]!.toLowerCase()}`), "extension", "supported", "file type", "file format"])];
}

/** A requirement about rows with a blank cell ("Rows with missing required values are skipped"), not about a value that
 *  is there and cannot be read. */
/** Texts in the shape of a column's own values that no reader can take for one: a value with something in front of it, one
 *  with a second decimal point, and one with no letter in it. A program can report the one bad value its input holds and let
 *  each of these through (nemotron adv-focus-r44: `abc12KB` was read as 12 KB, `12/3` was dropped without a word, and every
 *  check passed). `reads`: whether a text is a value of the column. */
export function unreadableValues(good: readonly string[], reads: (text: string) => boolean): string[] {
	const value = good.map((g) => g.trim()).find((g) => /^\d+(?:\.\d+)?\s*[a-z%]+$/i.test(g) && reads(g)) ?? good.map((g) => g.trim()).find((g) => /^\d/.test(g) && reads(g));
	if (!value) return [];
	return [`x${value}`, value.replace(/^\d+(?:\.\d+)?/, "1.2.3"), "12/3"].filter((v) => !reads(v) && !/["'\\,\s]/.test(v));
}

export const skipsBlankRows = (requirement: string): boolean =>
	/\b(?:missing|blank|empty)\b[^.]*\b(?:skipped|ignored|dropped)\b|\b(?:skip|ignore|drop)s?\b[^.]*\b(?:missing|blank|empty)\b/i.test(requirement) && !/cannot be parsed|malformed/i.test(requirement);

/** The expects of a check whose run the harness can compute that it drops: row data the computed output does not
 *  print, and any other wording the output does not print and neither the request nor the command states. That is
 *  the plan's own addition, and it could only hold the requirement open (nemotron adv-v10-plan-r28: the T1 plan
 *  expected "Hello World!" from the no-argument run; the request never asks for it, the rewritten main no longer
 *  printed it, and r1 read not met on it at T16, T25, T26 and T29). */
export function unprintedExpects(expect: readonly string[], output: string, request: string, command: string, isData: (e: string) => boolean): string[] {
	// The request states it as output: quoted, or in a sentence about what is printed or reported. A word that only says
	// how to do it ("sorts by reponame case-insensitively") is printed by nothing, and held r4 open whatever the code did
	// (nemotron adv-v10-plan-r23 expected "case-insensitive" from the --sort=name run).
	const sentences = request.split(/(?<=[.;:!?])\s+|\n/).map((x) => x.toLowerCase());
	const asOutput = (e: string) => sentences.some((x) => x.includes(e) && (/\b(?:message|report|error|warn|stderr|stdout|print|output|show|say)/.test(x) || new RegExp(`["'\`][^"'\`]*${e.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(x)));
	const stated = (e: string) => asOutput(e.trim().toLowerCase()) || command.split(/\s+/).includes(e.trim());
	return expect.filter((e) => !output.includes(e) && (isData(e) || !stated(e) || requestProse(e, request)));
}

/** An expected text that is the request's own sentence and not output it quotes: four or more words copied from it
 *  outside quotes. No program prints it (nemotron adv-focus-r25: the --format=csv check waited for "prints a header line
 *  githuburl,reponame,filesize and plain-byte sizes instead of the default human-readable rows", so r5 could not close). */
export function requestProse(expect: string, request: string): boolean {
	const flat = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();
	const e = flat(expect).replace(/[.;:]$/, "");
	if (e.split(" ").length < 4 || !flat(request).includes(e)) return false;
	const quoted = [...request.matchAll(/"([^"\n]+)"|`([^`\n]+)`|(?<!\w)'([^'\n]+)'(?!\w)/g)].map((m) => flat(m[1] ?? m[2] ?? m[3]!));
	return !quoted.some((q) => q.includes(e));
}

/** A check that the program fails, held to what the request says rather than to wording the plan made up: an expect
 *  stays when the request states it or it is one of the command's own arguments, and an expect quoting an argument
 *  that names a file becomes that argument (the error names the input it rejects). nemotron adv-v10-plan-r24 expected
 *  "Unknown file extension: something.invalid" for "Any other extension is a clear error with non-zero exit". A check
 *  left with nothing to look for is kept as sent: with no expect it would read as a build check, one that must pass. */
export function withoutInventedWording<C extends { kind: string; command?: string; expect?: string[]; exit?: string }>(check: C, request: string): { check: C; dropped: string[] } {
	if (check.kind !== "run" || (check as { any?: boolean }).any || check.exit !== "nonzero" || !check.expect?.length || !check.command) return { check, dropped: [] };
	const words = check.command.split(/\s+/).filter((w) => w.length > 2 && !w.startsWith("-"));
	const stated = (e: string) => request.toLowerCase().includes(e.toLowerCase().trim());
	const keep = check.expect.filter((e) => stated(e) || words.includes(e.trim()));
	const named = words.filter((w) => /\.\w+$/.test(w) && check.expect!.some((e) => e.includes(w)) && !keep.includes(w));
	const next = [...keep, ...named];
	if (!next.length || (next.length === check.expect.length && next.every((e, i) => e === check.expect![i]))) return { check, dropped: [] };
	return { check: { ...check, expect: next }, dropped: check.expect.filter((e) => !keep.includes(e)) };
}
