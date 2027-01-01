/** The import a compile error asks for when the missing class is a standard JDK class: `cannot find symbol … class
 *  BufferedReader` is answered with `import java.io.BufferedReader;` (nemotron adv-v10-plan-r8 T6: the model spent a
 *  turn reading the file's imports to find what was missing). Only unambiguous, common classes are listed. */
const PACKAGES: Record<string, string[]> = {
	"java.io": ["BufferedReader", "BufferedWriter", "ByteArrayInputStream", "ByteArrayOutputStream", "File", "FileInputStream", "FileNotFoundException", "FileOutputStream", "FileReader", "FileWriter", "IOException", "InputStream", "InputStreamReader", "OutputStream", "OutputStreamWriter", "PrintStream", "PrintWriter", "Reader", "StringReader", "StringWriter", "UncheckedIOException", "Writer"],
	"java.nio.file": ["Files", "Path", "Paths", "NoSuchFileException", "StandardOpenOption"],
	"java.nio.charset": ["StandardCharsets", "Charset"],
	"java.util": ["ArrayDeque", "ArrayList", "Arrays", "Collection", "Collections", "Comparator", "Deque", "EnumMap", "EnumSet", "HashMap", "HashSet", "Iterator", "LinkedHashMap", "LinkedHashSet", "LinkedList", "List", "Locale", "Map", "NoSuchElementException", "Objects", "Optional", "OptionalInt", "PriorityQueue", "Queue", "Scanner", "Set", "SortedMap", "StringJoiner", "TreeMap", "TreeSet"],
	"java.util.regex": ["Matcher", "Pattern"],
	"java.util.stream": ["Collectors", "IntStream", "Stream"],
	"java.util.function": ["BiFunction", "Consumer", "Function", "Predicate", "Supplier"],
	"java.math": ["BigDecimal", "BigInteger", "RoundingMode"],
	"java.text": ["DecimalFormat", "NumberFormat"],
};
const BY_CLASS = new Map(Object.entries(PACKAGES).flatMap(([pkg, names]) => names.map((n) => [n, `${pkg}.${n}`] as const)));
/** java.lang classes, never imported: a qualified `java.io.StringBuilder` is still a wrong package. */
const JAVA_LANG = ["AutoCloseable", "Boolean", "Character", "Comparable", "Double", "Exception", "Float", "IllegalArgumentException", "IllegalStateException", "Integer", "Iterable", "Long", "Math", "NumberFormatException", "Object", "Process", "ProcessBuilder", "Runnable", "RuntimeException", "String", "StringBuilder", "System", "Thread"];

/** The standard class `name` is, by its package (`StringBuilder` → `java.lang.StringBuilder`), for the common ones. */
export function jdkClassFq(name: string): string | undefined {
	return BY_CLASS.get(name) ?? (JAVA_LANG.includes(name) ? `java.lang.${name}` : undefined);
}

/** The import lines a build output's `cannot find symbol … class X` errors need, for standard classes only. */
export function missingJdkImports(output: string): string[] {
	const out = new Set<string>();
	for (const m of output.matchAll(/cannot find symbol[\s\S]{0,200}?symbol:\s+class\s+(\w+)/g)) {
		const fq = BY_CLASS.get(m[1]!);
		if (fq) out.add(`import ${fq};`);
	}
	// `Map.Entry` without the import reads as a package to javac.
	for (const m of output.matchAll(/package ([A-Z]\w*) does not exist/g)) {
		const fq = BY_CLASS.get(m[1]!);
		if (fq) out.add(`import ${fq};`);
	}
	return [...out];
}

/** The standard class a misspelt or shortened name means (`Match` → `java.util.regex.Matcher`), limited to `pkg` when
 *  the error names one: a unique class the name is a prefix of, else a unique one within edit distance 1 (2 for names of 8+ chars). */
export function nearJdkClass(name: string, pkg?: string): string | undefined {
	const pool = pkg ? (PACKAGES[pkg] ?? []).map((n) => `${pkg}.${n}`) : [...BY_CLASS.values()];
	const simple = (fq: string) => fq.split(".").pop()!;
	const prefix = pool.filter((fq) => simple(fq) !== name && simple(fq).startsWith(name) && name.length >= 4);
	if (prefix.length === 1) return prefix[0];
	const dist = (a: string, b: string): number => {
		const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)] as number[]);
		for (let j = 1; j <= b.length; j++) d[0]![j] = j;
		for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
		return d[a.length]![b.length]!;
	};
	// One edit for short names: two let POI's `Sheet` read as `java.util.Set` (hint corpus b57eb9deaf61).
	const limit = name.length >= 8 ? 2 : 1;
	const close = pool.filter((fq) => simple(fq) !== name && name.length >= 4 && dist(simple(fq).toLowerCase(), name.toLowerCase()) <= limit);
	return close.length === 1 ? close[0] : undefined;
}

/** One sentence naming them, or "" when the errors are not about standard classes. */
export function missingImportHint(output: string): string {
	const imports = missingJdkImports(output);
	return imports.length ? ` These are standard classes: add ${imports.map((i) => `\`${i}\``).join(", ")} with the other imports.` : "";
}

/** `text` with `statement` after its last import, or after the package line. Unchanged when the file imports a class of
 *  that name already: two of them do not compile. */
export function addImport(text: string, statement: string): string {
	const name = /\.(\w+);?$/.exec(statement)?.[1];
	if (!name || new RegExp(`^\\s*import\\s+(?:static\\s+)?(?:[\\w.]+\\.)?${name}\\s*;`, "m").test(text)) return text;
	// `import static org.junit.jupiter.api.Assertions.*;` brings the method in already.
	const all = /^import static ([\w.]+)\.\w+;?$/.exec(statement)?.[1];
	if (all && text.includes(`import static ${all}.*;`)) return text;
	const lines = text.split("\n");
	const line = statement.endsWith(";") ? statement : `${statement};`;
	let last = lines.length - 1;
	while (last >= 0 && !/^\s*import\s+(?!static\b)[\w.*]+\s*;/.test(lines[last]!)) last--;
	if (last >= 0) lines.splice(last + 1, 0, line);
	else {
		const pkg = lines.findIndex((l) => /^\s*package\s+[\w.]+\s*;/.test(l));
		lines.splice(pkg + 1, 0, ...(pkg >= 0 ? ["", line] : [line, ""]));
	}
	return lines.join("\n");
}
