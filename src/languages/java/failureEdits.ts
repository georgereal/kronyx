/**
 * The exact edit for a failure whose message and source line leave one way to write it (PLAN-030): a word a declaration
 * lacks, the assertion made for arrays, a bare `%`. Offered, not made: each was tried by applying it to its sample and
 * running that again (`npm run failure-score -- --record`). vscode-free, pure.
 */
export interface FailureEdit { path: string; line: number; was: string; now: string; delete?: true }
type Read = (file: string) => { path: string; text: string } | undefined;

/** Top-level arguments of the call that opens at `open`, and where it closes. */
function args(line: string, open: number): { parts: string[]; close: number } | undefined {
	let depth = 0, quote = "", from = open + 1;
	const parts: string[] = [];
	for (let i = open; i < line.length; i++) {
		const c = line[i]!;
		if (quote) { if (c === "\\") i++; else if (c === quote) quote = ""; continue; }
		if (c === '"' || c === "'") quote = c;
		else if ("([{".includes(c)) depth++;
		else if (")]}".includes(c)) { if (--depth === 0) { parts.push(line.slice(from, i)); return { parts, close: i }; } }
		else if (c === "," && depth === 1) { parts.push(line.slice(from, i)); from = i + 1; }
	}
	return undefined;
}

/** The line with its one match replaced. Two places leave it open which is meant. */
const one = (line: string, re: RegExp, to: string | ((...m: string[]) => string)): string | undefined => {
	const all = [...line.matchAll(new RegExp(re.source, "g"))];
	return all.length === 1 ? line.replace(re, to as string) : undefined;
};

/** What the line reads after the edit, by the failure. */
const BY_LINE: Array<[RegExp, (m: RegExpExecArray, line: string) => string | undefined]> = [
	[/expected: \[([A-Z])(?:[\w.]+;)?@\w+<\[[\s\S]*?\]> but was: \[\1/, (_, l) => one(l, /\bassertEquals\(/, "assertArrayEquals(")],
	[/expected: java\.lang\.Integer@\w+<(-?\d+)> but was: java\.lang\.Long@\w+<\1>/, (m, l) => one(l, new RegExp(`\\bassertEquals\\(\\s*${m[1]}\\s*,`), `assertEquals(${m[1]}L,`)],
	[/expected: ([\w.$]+)@\w+<([^>]*)> but was: \1@\w+<\2>/, (_, l) => one(l, /\bassertSame\(/, "assertEquals(")],
	[/expected: <(-?\d+\.\d+)> but was: <(-?\d+\.\d+)>/, (m, l) => {
		const [a, b] = [Number(m[1]), Number(m[2])];
		if (!/\d{12,}/.test((m[1]! + m[2]!).replace(/\./g, "")) || Math.abs(a - b) > 1e-9 * Math.max(1, Math.abs(a))) return undefined;
		const at = l.indexOf("assertEquals(");
		const call = at < 0 || l.indexOf("assertEquals(", at + 1) >= 0 ? undefined : args(l, at + 12);
		return call?.parts.length === 2 ? `${l.slice(0, call.close)}, 1e-9${l.slice(call.close)}` : undefined;
	}],
	[/UnknownFormatConversionException: Conversion = '%'|MissingFormatArgumentException: Format specifier '% /, (_, l) => one(l, /(?<!%)%(?![-#+0,(\d.]*[a-zA-Z%])/, "%%")],
	[/IllegalFormatConversionException: d != java\.(?:lang\.(?:Double|Float)|math\.BigDecimal)\b/, (_, l) => one(l, /%([-+,\d]*)d/, (_a, w) => `%${w}.0f`)],
	[/IllegalFormatConversionException: f != java\.(?:lang\.(?:Integer|Long|Short|Byte)|math\.BigInteger)\b/, (_, l) => one(l, /%([-+,\d]*)(?:\.\d+)?f/, (_a, w) => `%${w}d`)],
	[/IllegalFormatPrecisionException: \d+/, (_, l) => one(l, /%([-+,\d]*)\.\d+d/, (_a, w) => `%${w}d`)],
	[/PatternSyntaxException: Dangling meta character '(.)' near index 0/, (m, l) => one(l, new RegExp(`"\\${m[1]}(?=[^"]*")`), () => `"\\\\${m[1]}`)],
	[/NumberFormatException: For input string: "(?:\s+[-+]?[\d.]+\s*|[-+]?[\d.]+\s+)"/, (_, l) => one(l, /\b(Integer\.parseInt|Long\.parseLong)\(([\w.[\]]+|"[^"]*")\)/, (_a, f, v) => `${f}(${v}.trim())`)],
	[/FileAlreadyExistsException/, (_, l) => one(l, /\bFiles\.createDirectory\(/, "Files.createDirectories(")],
];

/** A declaration that lacks a word, found by the method's name. */
const BY_NAME: Array<[RegExp, (m: RegExpExecArray, line: string) => string | undefined]> = [
	[/@(?:BeforeAll|AfterAll) method '[^']*?([\w$]+)\.(\w+)\([^']*\)' must be static/, (m, l) => l.replace(new RegExp(`((?:\\b(?:public|protected|private)\\s+)?)(\\bvoid\\s+${m[2]}\\s*\\()`), "$1static $2")],
	[/Method '[^']*?([\w$]+)\.(\w+)\([^']*\)' must be static: local factory/, (m, l) => l.replace(new RegExp(`((?:\\b(?:public|protected|private)\\s+)?)([\\w.<>\\[\\]?, ]*?[\\w>\\]]\\s+${m[2]}\\s*\\()`), (_a, mod: string, rest: string) => `${mod}${/^\s*/.exec(rest)![0]}static ${rest.trimStart()}`)],
	[/No ParameterResolver registered for parameter \[java\.(?:nio\.file\.Path|io\.File) \w+\] in method \[[^\]]*?([\w$]+)\.(\w+)\(/, (m, l) => one(l, new RegExp(`(\\b${m[2]}\\s*\\([^)]*?)((?:java\\.nio\\.file\\.)?\\bPath|(?:java\\.io\\.)?\\bFile)\\b`), "$1@org.junit.jupiter.api.io.TempDir $2")],
];

const JVM = /^(?:java|javax|jdk|sun|com\.sun|org\.(?:junit|opentest4j|mockito|apache))\./;

/** The edit, when the output names the line in a file that can be read and that line leaves one way to correct it. */
export function failureEdit(output: string, read: Read): FailureEdit | undefined {
	const found = (file: string, line: number, now: (l: string) => string | undefined): FailureEdit | undefined => {
		const f = read(file);
		const was = f?.text.split(/\r?\n/)[line - 1];
		const to = was === undefined ? undefined : now(was);
		return f && was && to && to !== was ? { path: f.path, line, was: was.trim(), now: to } : undefined;
	};
	for (const [re, now] of BY_NAME) {
		const m = re.exec(output);
		const file = m && `${m[1]!.split("$")[0]}.java`;
		const lines = file ? read(file)?.text.split(/\r?\n/) : undefined;
		const at = lines?.flatMap((l, i) => (new RegExp(`\\b${m![2]}\\s*\\(`).test(l) && now(m!, l) !== l && now(m!, l) !== undefined ? [i + 1] : [])) ?? [];
		if (file && at.length === 1) return found(file, at[0]!, (l) => now(m!, l));
	}
	// Mockito numbers the `when(…)` nobody used; one that is a whole line can go.
	const unused = /Following stubbings are unnecessary[^\n]*\n\s*1\. -> at [\w.$]+\((\w+\.java):(\d+)\)(?!\s*\n\s*2\.)/.exec(output);
	if (unused) {
		const f = read(unused[1]!);
		const was = f?.text.split(/\r?\n/)[Number(unused[2]) - 1];
		if (f && was && /^\s*(?:Mockito\.)?when\([^;]*\);\s*$/.test(was)) return { path: f.path, line: Number(unused[2]), was: was.trim(), now: "", delete: true };
	}
	// The root cause's own trace, and in it the first line of the project.
	const cause = output.slice(Math.max(0, output.lastIndexOf("\nCaused by: ")));
	for (const [re, now] of BY_LINE) {
		const m = re.exec(cause);
		if (!m) continue;
		for (const f of cause.slice(m.index).matchAll(/^\s*at\s+([\w.$<>/]+)\((\w+\.java):(\d+)\)/gm)) {
			if (JVM.test(f[1]!.replace(/^[\w.]+\//, ""))) continue;
			return found(f[2]!, Number(f[3]), (l) => now(m, l));
		}
	}
	return undefined;
}

export const renderFailureEdit = (e: FailureEdit): string => (e.delete
	? `Delete line ${e.line} of ${e.path.split("/").pop()} (\`${e.was}\`).`
	: `Change line ${e.line} of ${e.path.split("/").pop()} to \`${e.now.trim()}\`.`);
