/**
 * Tool-output text hygiene (vscode-free). Raw terminal output carries noise the
 * model never needs: ANSI escape sequences, carriage-return progress redraws,
 * control characters, and duplicate-line floods. In a stateless-replay
 * architecture every byte is paid for on every later turn — and small models
 * lose track in noise — so normalization is a cost and coherence concern, not
 * cosmetics. Binary output is stubbed rather than flooded into context.
 * Pure and deterministic: the same raw bytes always normalize identically.
 */

export interface NormalizedOutput {
	text: string;
	/** Char count before/after — the savings measurement feeds the harness report. */
	preChars: number;
	postChars: number;
	/** True when the output was binary noise and the text is a stub. */
	binary: boolean;
}


/** Strips ANSI escape sequences: CSI (color, cursor), OSC (title, hyperlinks), and lone escapes. */
const stripAnsi = (text: string): string =>
	text
		// OSC sequences: ESC ] ... terminated by BEL or ST (ESC \)
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		// CSI sequences: ESC [ params final-letter
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		// character-set and other two/one-char escapes
		.replace(/\x1b[()#][0-9A-Za-z]/g, "")
		.replace(/\x1b[@-_]/g, "");

/**
 * Collapses carriage-return redraws: progress bars and spinners overwrite the
 * current line via \r — only the final overwrite carries information. \r\n
 * line endings are line endings, never redraws, and are normalized to \n in
 * the control pass.
 */
const collapseRedraws = (text: string): string =>
	text
		.split("\n")
		.map((line) => {
			if (!line.includes("\r")) return line;
			const segments = line.split("\r");
			// Each \r restarts the line: a segment overwrites the previous head.
			// The visible result is the last segment, plus any tail of a longer
			// earlier segment that was never overwritten.
			let visible = "";
			for (const seg of segments) {
				if (seg.length >= visible.length) visible = seg;
				else visible = seg + visible.slice(seg.length);
			}
			return visible;
		})
		.join("\n");

/** Strips control characters except \n and \t; \r\n collapses to \n first. */
const stripControl = (text: string): string => text.replace(/\r\n/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");

/** Collapses runs of consecutive identical lines into one line plus a repetition marker. */
const collapseDuplicates = (text: string): string => {
	const lines = text.split("\n");
	const out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (!line.trim() || line.length > 500) {
			out.push(line);
			continue;
		}
		let run = 1;
		while (i + run < lines.length && lines[i + run] === line) run++;
		if (run >= 3) {
			out.push(line, `[× ${run - 1} more identical lines]`);
			i += run - 1;
		} else {
			out.push(line);
		}
	}
	return out.join("\n");
};

/**
 * Binary detection: text decoders turn binary into runs of U+FFFD replacement
 * characters and stray control bytes. Past a small threshold this is never
 * model-readable content — stub it with its size instead of flooding context.
 */
const isBinaryNoise = (raw: string): boolean => {
	if (!raw.length) return false;
	const sample = raw.slice(0, 4096);
	const replacements = (sample.match(/\ufffd/g) ?? []).length;
	const controls = (sample.match(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g) ?? []).length;
	return (replacements + controls) / sample.length > 0.05 && replacements > 4;
};

/**
 * Collapses NON-consecutive repetition: build tools repeat the same diagnostic
 * line once per failing artifact (measured: maven printed "Unhandled exception
 * type X" 71 times in one output — each repetition inside a different test
 * block, so consecutive-run dedup can't see it). A line repeated 4+ times
 * carries its full information in the first occurrence. Only for shell-shaped
 * output: file contents must stay verbatim, so callers opt in per tool.
 * Short lines are exempt — structural lines (braces, separators) repeat
 * legitimately and carry positional meaning. So are javac's detail lines
 * (`symbol:`, `location:`, `required:`, `found:`): each belongs to the error
 * line above it, and collapsed they left later errors as a bare "cannot find
 * symbol" with nothing to say which name (56 errors in the hint corpus).
 */
const JAVAC_DETAIL = /^(?:\[ERROR\]\s*)?\s+(?:symbol|location|required|found|reason):\s/;
const collapseFrequentLines = (text: string): string => {
	const lines = text.split("\n");
	const counts = new Map<string, number>();
	for (const line of lines) {
		if (line.trim().length >= 12 && line.length <= 500 && !JAVAC_DETAIL.test(line)) counts.set(line, (counts.get(line) ?? 0) + 1);
	}
	const repeated = new Map([...counts].filter(([, n]) => n >= 4));
	if (!repeated.size) return text;
	const seen = new Set<string>();
	const out: string[] = [];
	for (const line of lines) {
		const total = repeated.get(line);
		if (total === undefined) {
			out.push(line);
			continue;
		}
		if (seen.has(line)) continue;
		seen.add(line);
		out.push(`${line}  [× ${total} occurrences in output]`);
	}
	return out.join("\n");
};

export function normalizeOutput(raw: string, opts: { frequentLines?: boolean } = {}): NormalizedOutput {
	if (!raw) return { text: raw, preChars: 0, postChars: 0, binary: false };
	if (isBinaryNoise(raw)) {
		const stub = `[binary output, ${raw.length} chars — not text]`;
		return { text: stub, preChars: raw.length, postChars: stub.length, binary: true };
	}
	let text = collapseDuplicates(collapseRedraws(stripControl(stripAnsi(raw))));
	if (opts.frequentLines) text = collapseFrequentLines(text);
	text = withStaleBuildFact(text);
	return { text, preChars: raw.length, postChars: text.length, binary: false };
}

/** The IDE's Eclipse-compiler language server writes classes into target/ with
 *  "Unresolved compilation problems" stubs when it built them mid-edit; Maven then
 *  reports "Nothing to compile" and runs those stale classes (measured r4: the
 *  model blamed its own write for what was a stale test class). A fact, not advice
 *  about the code: the model cannot discover this from the test output alone. */
export function withStaleBuildFact(text: string): string {
	if (!/Unresolved compilation problems?/.test(text) || !/Nothing to compile/.test(text)) return text;
	return `${text}\n[harness fact: these classes were compiled by the IDE's Eclipse compiler earlier, with the errors above baked in — Maven reused them ("Nothing to compile"). The errors may be stale, not from your latest edit. Re-run with a clean build (e.g. mvn clean test) to see the real result.]`;
}
