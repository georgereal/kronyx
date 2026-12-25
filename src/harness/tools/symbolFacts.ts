/**
 * Unresolved-symbol extraction + import-line parsing (vscode-free). The loop
 * uses extractUnresolvedSymbols on failed verification output to target the
 * SymbolProbe; the IDE probe uses parseSymbolLine to decide whether a failing
 * line names a package the completion provider can enumerate.
 */

export interface UnresolvedSymbol {
	path: string;
	line: number;
	symbol?: string;
	/** javac's `location: class Y` — the receiver type a missing method/variable
	 *  was looked up on. Present for member-level errors (`symbol: method X`),
	 *  where the correction is enumerating Y's real members. */
	locationClass?: string;
}

const SOURCE_EXT = "java|kt|scala|ts|tsx|js|jsx|mjs|cjs|py|go|rs|cs|cpp|c|h|hpp|rb|php|swift";
const LOC = new RegExp(`(\\S+\\.(?:${SOURCE_EXT}))[:\\s]*(?:\\[(\\d+)[,\\]]|(\\d+)[:.,\\]]|\\((\\d+)[,)])`, "g");
const SYMBOL_PATTERNS = [
	/symbol:\s+(?:class|interface|enum|method|variable|constructor|package|location)\s+([\w.$]+)/,
	/\bCannot find name '([\w.$]+)'/,
	/\bhas no exported member '([\w.$]+)'/,
	/\bCannot find module '([\w.$]+)'/,
	/\bpackage ([\w.]+) does not exist/,
	/\bclass ([\w.$]+) cannot be resolved/,
	/\bTypeError: ([\w.$]+) is not a function/,
	/\bCannot find symbol ([\w.$]+)/,
];

/** Up to `cap` distinct unresolved-symbol error sites in a failed verification
 *  output. javac prints `File.java:[76,45] cannot find symbol` followed by
 *  `  symbol:   class XSSFWorkbookEventReader`; tsc prints
 *  `file.ts(12,5): error TS2304: Cannot find name 'X'` on one line. */
export function extractUnresolvedSymbols(output: string, cap = 3): UnresolvedSymbol[] {
	const lines = output.split("\n");
	const out: UnresolvedSymbol[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < lines.length && out.length < cap * 4; i++) {
		const line = lines[i]!;
		LOC.lastIndex = 0;
		const m = LOC.exec(line);
		if (!m) continue;
		const path = m[1]!;
		const lineNo = Number(m[2] ?? m[3] ?? m[4]);
		let symbol: string | undefined;
		let locationClass: string | undefined;
		for (let j = i; j < Math.min(i + 5, lines.length); j++) {
			if (!symbol) {
				for (const p of SYMBOL_PATTERNS) {
					const sm = p.exec(lines[j]!);
					if (sm) { symbol = sm[1]; break; }
				}
			}
			if (!locationClass) {
				// "location: variable rest of type java.lang.String" — the receiver's TYPE, not the variable's name.
				const lm = /location:\s+variable\s+[\w$]+\s+of\s+type\s+([\w.$]+)/.exec(lines[j]!) ?? /location:\s+(?:class|interface|enum)\s+([\w.$]+)/.exec(lines[j]!);
				if (lm) locationClass = lm[1];
			}
			if (symbol && locationClass) break;
		}
		const key = `${path}:${lineNo}:${symbol ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ path, line: lineNo, ...(symbol ? { symbol } : {}), ...(locationClass ? { locationClass } : {}) });
		if (out.length >= cap) break;
	}
	return out;
}

export type SymbolLineQuery =
	| { kind: "import"; pkg: string; afterDot: number }
	| { kind: "qualified"; pkg: string; afterDot: number };

const IMPORT_LINE = /^\s*import\s+(?:static\s+)?([\w.]+)/;
const QUALIFIED = /\b([a-z][\w]*(?:\.[a-z][\w]*)+)\.([A-Z][\w]*)?\s*[;({\s,)]?/;

/** The package part of an import/qualified reference on a source line, with
 *  the column (0-based) just after its last `.` — the position a completion
 *  provider enumerates members at. Undefined when the line carries none. */
export function parseSymbolLine(lineText: string): SymbolLineQuery | undefined {
	const im = IMPORT_LINE.exec(lineText);
	if (im) {
		const fq = im[1]!;
		const dot = fq.lastIndexOf(".");
		if (dot < 0) return undefined;
		return { kind: "import", pkg: fq.slice(0, dot), afterDot: im.index + lineText.slice(im.index).indexOf(fq) + dot + 1 };
	}
	const qm = QUALIFIED.exec(lineText);
	if (qm) {
		const fq = `${qm[1]}${qm[2] ? `.${qm[2]}` : ""}`;
		const dot = fq.lastIndexOf(".");
		if (dot < 0) return undefined;
		return { kind: "qualified", pkg: fq.slice(0, dot), afterDot: qm.index + dot + 1 };
	}
	return undefined;
}
