/**
 * Symbol grounding (PLAN-024 5.3 + 6.8): the verified-symbol cache and the
 * API-grounding repair steer, as steering rules.
 *
 * Two halves, one closure (per-run state — builtinRules is instantiated per
 * run, so nothing leaks across sessions):
 *
 *  - Cache (6.8): successful language-intelligence calls
 *    (search_symbols / get_completions / get_signature_help / get_file_structure)
 *    harvest the symbol names they confirmed; a passing verification confirms
 *    every unverified symbol written so far (it compiled). Symbols referenced
 *    by writes but never confirmed either way stay "pending".
 *
 *  - Steer (5.3/6.8): while the run has never compiled green, or the latest
 *    verification failed with unresolved-symbol errors, a write that
 *    introduces a never-confirmed external-looking symbol gets a note naming
 *    the symbols and the language-intel tools to check them with — instead of
 *    letting the model invent another API shape and discover it at compile
 *    time. Symbol-error failures additionally emit a one-shot note pointing
 *    at the first error's file:line and requiring a language-intel probe
 *    before the next edit.
 *
 * Notes-level only by design: this is advisory steering for measured
 * offenders' failure shape, not a denial — a wrong note costs one steer.note
 * event, a wrong denial costs a run.
 */

import { blankStringsAndComments } from "../tools/requirementCheck";
import type { HookRule } from "../core/contracts";
import type { SteerContext } from "./steering";
import { isVerificationCommand, verificationExitCanBeMasked } from "../tools/verification";
import { classifyCallShape } from "../core/projections";
import { LANGUAGE_INTEL_TOOLS } from "../tools/readOnly";
import { classifyCompileErrors, workspaceDeclarations } from "../tools/compileErrorKind";
import { languageOf } from "../../languages";

/** Language-intelligence tools whose successful output confirms symbol names
 *  (LANGUAGE_INTEL_TOOLS minus get_call_hierarchy, whose output names callers,
 *  not declarations). */
const INTEL_TOOLS = new Set([...LANGUAGE_INTEL_TOOLS].filter((n) => n !== "get_call_hierarchy"));
/** The subset whose textual output names confirmed symbols we can harvest. */
const HARVEST_TOOLS = new Set(["search_symbols", "get_type_api", "get_completions", "get_signature_help", "get_file_structure"]);

/** The API-lookup tools to name in a note — only ones the model can call this run (measured qwen
 *  2m-r3/r5: notes recommended get_completions/get_signature_help, which were deferred behind use_tool
 *  and never called). Without an offered set, the always-direct tools. */
export function lookupHint(available?: ReadonlySet<string>): string {
	const has = (n: string) => !available || available.has(n);
	const parts = [
		available?.has("get_type_api") ? "get_type_api (class name + the member you tried — lists the real members with signatures)" : undefined,
		has("get_symbol_context") ? "get_symbol_context (path+line+character at a usage)" : undefined,
		has("search_symbols") ? "search_symbols (type names)" : undefined,
		available?.has("get_signature_help") ? "get_signature_help" : undefined,
	].filter((p): p is string => !!p);
	return parts.join(", ");
}

/** Symbols that need no confirmation — platform/builtin/test-framework names. */
const BUILTIN_SYMBOLS = new Set([
	// Java/JVM
	"String", "System", "Math", "Object", "Class", "Enum", "Exception", "RuntimeException", "Error",
	"IllegalArgumentException", "IllegalStateException", "UnsupportedOperationException", "AssertionError",
	"Override", "Deprecated", "SuppressWarnings", "FunctionalInterface", "SafeVarargs", "Record",
	"Test", "BeforeAll", "BeforeEach", "AfterEach", "AfterAll", "Disabled", "DisplayName", "Timeout",
	"Assertions", "Assert", "Assumptions", "ParameterizedTest", "ValueSource", "MethodSource", "CsvSource",
	"StringUtils", "CollectionUtils", "ObjectUtils", "ArrayUtils", "BooleanUtils", "NumberUtils",
	// java.lang wrappers and core types (r7: Integer was flagged as an unconfirmed API)
	"Integer", "Long", "Double", "Float", "Short", "Byte", "Character", "Boolean", "Number", "Void", "CharSequence",
	"Throwable", "Iterable", "Appendable", "Readable", "StrictMath", "Character.UnicodeBlock",
	"IOException", "UncheckedIOException", "FileNotFoundException", "NoSuchFileException", "InputStreamReader",
	"OutputStreamWriter", "LinkedHashMap", "LinkedHashSet", "EnumMap", "EnumSet", "SortedMap", "SortedSet",
	"NavigableMap", "NavigableSet", "PriorityQueue", "ArrayDeque", "OptionalInt", "OptionalLong", "OptionalDouble",
	"IdentityHashMap", "WeakHashMap", "BitSet", "Map.Entry", "Entry", "AbstractMap", "DecimalFormat", "NumberFormat",
	"String.format", "Locale.ROOT",
	// java.util / common
	"List", "Map", "Set", "Optional", "ArrayList", "LinkedList", "HashMap", "HashSet", "TreeMap", "TreeSet",
	"Collections", "Arrays", "Objects", "Stream", "Collectors", "IntStream", "LongStream", "DoubleStream",
	"Function", "Consumer", "Supplier", "Predicate", "BiFunction", "BiConsumer", "UnaryOperator", "BinaryOperator",
	"Comparator", "Iterable", "Iterator", "Collection", "Queue", "Deque", "Stack", "Vector", "Properties",
	"UUID", "Date", "Calendar", "Timer", "TimerTask", "Random", "Scanner", "StringBuilder", "StringBuffer",
	"StringJoiner", "StringTokenizer", "Pattern", "Matcher", "BigDecimal", "BigInteger", "AtomicInteger",
	"AtomicLong", "AtomicBoolean", "AtomicReference", "ConcurrentHashMap", "CopyOnWriteArrayList",
	"Executor", "ExecutorService", "Executors", "Future", "Callable", "Thread", "Runnable", "ThreadLocal",
	"Lock", "ReentrantLock", "ReadWriteLock", "CountDownLatch", "Semaphore", "TimeUnit", "Duration", "Instant",
	"LocalDate", "LocalTime", "LocalDateTime", "ZonedDateTime", "ZoneId", "ZoneOffset", "Year", "YearMonth", "MonthDay",
	"Period", "ChronoUnit", "ChronoField", "DayOfWeek", "Month", "Files", "Path", "Paths", "File", "FileReader",
	"FileWriter", "BufferedReader", "BufferedWriter", "InputStream", "OutputStream", "FileInputStream",
	"FileOutputStream", "ByteArrayInputStream", "ByteArrayOutputStream", "ObjectInputStream", "ObjectOutputStream",
	"DataInputStream", "DataOutputStream", "PrintStream", "PrintWriter", "Reader", "Writer", "CharArrayReader",
	"CharArrayWriter", "StringReader", "StringWriter", "Serializable", "Cloneable", "AutoCloseable", "Closeable",
	"Comparable", "Comparator", "Iterable", "Iterator", "ListIterator", "Spliterator", "ServiceLoader",
	"ResourceBundle", "Locale", "Currency", "TimeZone", "SimpleTimeZone", "Charset", "StandardCharsets",
	"Base64", "URLEncoder", "URLDecoder", "URL", "URI", "URLConnection", "HttpURLConnection", "Socket",
	"ServerSocket", "InetAddress", "DatagramSocket", "MulticastSocket", "Proxy", "CookieHandler",
	"CookieManager", "CookieStore", "CookiePolicy", "Logger", "Level", "LogManager", "ConsoleHandler",
	"FileHandler", "MemoryHandler", "SocketHandler", "SimpleFormatter", "XMLFormatter", "Formatter",
	"ResourceBundle", "MissingResourceException", "IllegalFormatException", "FormatterClosedException",
	"InputMismatchException", "NoSuchElementException", "ConcurrentModificationException", "EmptyStackException",
	"NoSuchFieldException", "NoSuchMethodException", "InstantiationException", "IllegalAccessException",
	"InterruptedException", "CloneNotSupportedException", "ReflectiveOperationException", "ClassNotFoundException",
	"ClassCastException", "NullPointerException", "ArrayIndexOutOfBoundsException", "StringIndexOutOfBoundsException",
	"IndexOutOfBoundsException", "ArithmeticException", "NumberFormatException", "NegativeArraySizeException",
	"ArrayStoreException", "OutOfMemoryError", "StackOverflowError", "VirtualMachineError", "InternalError",
	"UnknownError", "LinkageError", "BootstrapMethodError", "VerifyError", "UnsatisfiedLinkError",
	"ExceptionInInitializerError", "NoClassDefFoundError", "ThreadDeath", "Package", "Module", "Process",
	"ProcessBuilder", "Runtime", "Shutdown", "SecurityManager", "System.Logger", "StackTraceElement",
	"StackWalker", "ThreadGroup", "Thread.State", "ProcessHandle", "MemorySegment", "MemoryLayout",
	// JS/TS builtins
	"Promise", "Proxy", "Reflect", "Symbol", "BigInt", "WeakMap", "WeakSet", "WeakRef", "FinalizationRegistry",
	"ArrayBuffer", "SharedArrayBuffer", "DataView", "Int8Array", "Uint8Array", "Uint8ClampedArray",
	"Int16Array", "Uint16Array", "Int32Array", "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array",
	"BigUint64Array", "JSON", "Math", "Date", "RegExp", "Error", "EvalError", "RangeError", "ReferenceError",
	"SyntaxError", "TypeError", "URIError", "AggregateError", "Function", "Generator", "GeneratorFunction",
	"AsyncFunction", "AsyncGenerator", "AsyncGeneratorFunction", "Map", "Set", "WeakMap", "WeakSet",
	"Number", "Boolean", "String", "Object", "Array", "Buffer", "URL", "URLSearchParams", "TextEncoder",
	"TextDecoder", "AbortController", "AbortSignal", "Event", "EventTarget", "CustomEvent", "MessageChannel",
	"MessagePort", "MessageEvent", "BroadcastChannel", "ReadableStream", "WritableStream", "TransformStream",
	"CompressionStream", "DecompressionStream", "Blob", "File", "FormData", "Headers", "Request", "Response",
	"fetch", "WebSocket", "Worker", "SharedWorker", "ServiceWorker", "Notification", "localStorage",
	"sessionStorage", "indexedDB", "caches", "navigator", "document", "window", "globalThis", "self",
	"console", "process", "Buffer", "setTimeout", "setInterval", "setImmediate", "clearTimeout",
	"clearInterval", "clearImmediate", "queueMicrotask", "structuredClone", "atob", "btoa", "crypto",
	"performance", "requestAnimationFrame", "cancelAnimationFrame", "requestIdleCallback",
	"cancelIdleCallback", "matchMedia", "getComputedStyle", "MutationObserver", "ResizeObserver",
	"IntersectionObserver", "PerformanceObserver", "XMLHttpRequest", "WebAssembly", "Intl", "Temporal",
	"AggregateError", "SuppressedError", "Iterator", "AsyncIterator", "DisposableStack",
	// Python builtins / unittest.mock
	"Exception", "BaseException", "ValueError", "TypeError", "KeyError", "IndexError", "AttributeError",
	"ImportError", "ModuleNotFoundError", "OSError", "IOError", "FileNotFoundError", "PermissionError",
	"IsADirectoryError", "NotADirectoryError", "StopIteration", "StopAsyncIteration", "GeneratorExit",
	"AssertionError", "RuntimeError", "NameError", "UnboundLocalError", "NotImplementedError",
	"RecursionError", "MemoryError", "OverflowError", "ZeroDivisionError", "FloatingPointError",
	"ArithmeticError", "LookupError", "EOFError", "UnicodeError", "UnicodeDecodeError", "UnicodeEncodeError",
	"Warning", "UserWarning", "DeprecationWarning", "PendingDeprecationWarning", "SyntaxWarning",
	"RuntimeWarning", "FutureWarning", "ImportWarning", "UnicodeWarning", "BytesWarning", "ResourceWarning",
	"TestCase", "FunctionTestCase", "IsolatedAsyncioTestCase", "TestResult", "TestSuite", "TestLoader",
	"TestProgram", "defaultTestLoader", "TextTestRunner", "TextTestResult", "Mock", "MagicMock",
	"AsyncMock", "NonCallableMock", "PropertyMock", "call", "ANY", "sentinel", "mock_open", "patch",
	"patch.object", "patch.dict", "patch.multiple", "patch.stopall", "seal",
	// Go common exported idents
	"Client", "Server", "Handler", "Mux", "Listener", "Conn", "PacketConn", "Addr", "TCPAddr",
	"UDPAddr", "IPAddr", "UnixAddr", "Pipe", "Once", "WaitGroup", "Mutex", "RWMutex", "Cond", "Map",
	"Pool", "Context", "CancelFunc", "DeadlineExceeded", "Canceled", "ErrClosed", "ErrTimeout",
	"MultiError", "Error", "WrapError", "JoinError", "Scanner", "Reader", "Writer", "ReadWriter",
	"ReadCloser", "WriteCloser", "Closer", "Seeker", "Flusher", "ByteReader", "ByteWriter", "RuneReader",
	"Buffer", "Bytes", "Rune", "String", "Slice", "Map", "Chan", "Func", "Interface", "Struct",
	"Pointer", "SliceHeader", "StringHeader", "UnsafePointer", "Complex64", "Complex128", "Float32",
	"Float64", "Int", "Int8", "Int16", "Int32", "Int64", "Uint", "Uint8", "Uint16", "Uint32",
	"Uint64", "Uintptr", "Bool", "Byte", "Rune", "Comparable", "any", "error", "string", "bool",
	"int", "int8", "int16", "int32", "int64", "uint", "uint8", "uint16", "uint32", "uint64",
	"uintptr", "byte", "rune", "float32", "float64", "complex64", "complex128",
	// C#/.NET common
	"String", "Object", "Int32", "Int64", "Int16", "Byte", "Boolean", "Char", "Double", "Single",
	"Decimal", "DateTime", "DateTimeOffset", "TimeSpan", "Guid", "Uri", "Version", "Type", "Enum",
	"Array", "List", "Dictionary", "HashSet", "Queue", "Stack", "IEnumerable", "IEnumerator",
	"ICollection", "IList", "IDictionary", "IReadOnlyList", "IReadOnlyCollection", "IReadOnlyDictionary",
	"Task", "ValueTask", "CancellationToken", "CancellationTokenSource", "Action", "Func",
	"Predicate", "Comparison", "Converter", "EventArgs", "EventHandler", "Delegate",
	"Attribute", "Obsolete", "STAThread", "MTAThread", "DllImport", "StructLayout", "FieldOffset",
	"Serializable", "NonSerialized", "XmlElement", "XmlAttribute", "XmlRoot", "XmlType", "XmlIgnore",
	"XmlArray", "XmlArrayItem", "XmlAnyElement", "XmlAnyAttribute", "XmlText", "XmlCDataSection",
	"XmlConvert", "XmlNode", "XmlDocument", "XmlElement", "XmlSchema", "XmlSchemaSet", "XmlSchemaElement",
	"XmlSchemaAttribute", "XmlSchemaComplexType", "XmlSchemaSimpleType", "XmlQualifiedName",
]);

const SHELL_TOOLS = new Set(["run_command", "start_process"]);

const shellCommand = (call: { name: string; input?: unknown }): string =>
	String(((call.input ?? {}) as { command?: unknown }).command ?? "");

const isShell = (call: { name: string }): boolean => SHELL_TOOLS.has(call.name);

const harnessRefusal = (output: string | undefined): boolean => /^(Refused by|Blocked:)/.test(output ?? "");

/** Unresolved-symbol / missing-API failure shapes worth grounding before repair. */
const SYMBOL_ERROR = /cannot find symbol|cannot resolve symbol|cannot resolve|does not exist|has no method|no method named|undefined method|undefined function|unresolved reference|unresolved import|package .* does not exist|cannot locate symbol|member .* does not exist|no member named|no such file or directory.*import|module .* has no|is not defined|is not a function|has no attribute|has no property|unknown type name|expected .* before|missing symbol|cannot be resolved|no matching constructor|ambiguous reference|method .* cannot be applied|no overload matches|cannot convert|incompatible types/i;

/** First error's file:line when the compiler printed one (`File.java:42:5`,
 *  `file.ts(12,5)`, Java's `File.java:[42,13]`). */
const firstErrorLocation = (spec: string): string | undefined => {
	for (const line of spec.split(" | ")) {
		const file = /([^\s([\]:]+\.(?:java|kt|scala|ts|tsx|js|jsx|mjs|cjs|py|go|rs|cs|cpp|c|h|hpp|rb|php|swift))/.exec(line);
		if (!file) continue;
		const after = line.slice(file.index + file[0].length);
		const lm = /:(\d+)(?:[.,](\d+))?/.exec(after) ?? /:\[(\d+),(\d+)\]/.exec(after);
		return lm ? `${file[1]}:${lm[1]}` : file[1];
	}
	return undefined;
};

/** Names a successful intel tool output confirms. One name per result line's
 *  leading token (search_symbols/get_file_structure: `name  kind …`;
 *  get_completions: `label  detail [kind]`; get_signature_help: `> label — …`). */
const harvestSymbols = (tool: string, output: string | undefined): string[] => {
	if (!output || /^(No |\(none\)|No matching|No completions|No signature|No symbols)/i.test(output.trim())) return [];
	const names = new Set<string>();
	for (const raw of output.split(/\r?\n/)) {
		const line = raw.trim().replace(/^>\s*/, "");
		if (!line) continue;
		const name = line.split(/[\s(—\[]/, 1)[0] ?? "";
		if (/^[A-Za-z_$][\w$]{1,60}$/.test(name)) names.add(name);
	}
	return [...names];
};

/** External-looking symbol candidates a write introduces: constructor calls,
 *  extends/implements, capitalized static access (`Foo.bar`), and bare
 *  capitalized calls (`Foo(...)` — Python/JS style). */
const WRITE_SYMBOL_PATTERNS: RegExp[] = [
	/\bnew\s+([A-Z][A-Za-z0-9_]*)/g,
	/\b(?:extends|implements|class|interface|trait)\s+([A-Z][A-Za-z0-9_]*)/g,
	/\b([A-Z][A-Za-z0-9_]*)\s*\.\s*[A-Za-z_$][\w$]*/g,
	/\b([A-Z][A-Za-z0-9_]*)\s*\(/g,
];

const DECLARED_PATTERNS = (name: string): RegExp[] => [
	new RegExp(`\\b(?:class|interface|enum|record|trait|struct|typedef|type|function|def|func|module)\\s+${name}\\b`),
	new RegExp(`\\b(?:const|let|var|val|final|public|private|protected|internal|static|abstract|sealed|open|data|sealed|value|annotation)\\s+${name}\\b`),
	new RegExp(`\\b${name}\\s*[:=]\\s*(?:async\\s+)?(?:function|class|\\(|[A-Za-z_{"'\[])`),
	// Import statements deliberately do NOT exempt: a hallucinated
	// `import com.fake.Widget` is exactly the failure this rule exists to
	// catch — only a language-intel hit or a green compile confirms a symbol.
];

const collectWriteContent = (input: unknown): string => {
	const i = (input ?? {}) as Record<string, unknown>;
	const parts: string[] = [];
	if (typeof i.content === "string") parts.push(i.content);
	if (Array.isArray(i.edits)) {
		for (const e of i.edits as Record<string, unknown>[]) {
			if (typeof e.new_text === "string") parts.push(e.new_text);
			if (typeof e.new_string === "string") parts.push(e.new_string);
		}
	}
	for (const k of ["new_text", "new_string", "replacement", "text"] as const) {
		if (typeof i[k] === "string") parts.push(i[k] as string);
	}
	return parts.join("\n");
};

const candidateSymbols = (content: string): string[] => {
	const found = new Set<string>();
	// Names in comments and string literals are prose, not code (nemotron adv-v10-plan-r10: "CSV, XLSX" from the
	// model's comments were flagged as unconfirmed APIs).
	const code = blankStringsAndComments(content);
	for (const pattern of WRITE_SYMBOL_PATTERNS) {
		pattern.lastIndex = 0;
		for (const m of code.matchAll(pattern)) {
			const name = m[1];
			if (name && name.length > 1 && !BUILTIN_SYMBOLS.has(name)) found.add(name);
		}
	}
	return [...found].filter((name) => !DECLARED_PATTERNS(name).some((re) => re.test(content)));
};

/** Symbols a change uses that the file itself does not declare (import statements do not count). */
export function undeclaredSymbols(text: string, fileText: string): string[] {
	return candidateSymbols(text).filter((name) => !DECLARED_PATTERNS(name).some((re) => re.test(fileText)));
}

/**
 * Registered rules for symbol grounding. Returns [] callers can spread into
 * builtinRules unconditionally — state is per-invocation.
 */
export function symbolGroundingRules(opts: { workspaceRoot?: string } = {}): Array<{ point: "beforeTool" | "afterTool"; rule: HookRule<unknown> }> {
	/** Symbols confirmed via language intelligence. */
	const confirmed = new Set<string>();
	/** Symbols written but not yet confirmed by intel or a green compile. */
	const pending = new Set<string>();
	/** Symbols already noted — one note per symbol per run. */
	const noted = new Set<string>();
	let lastVerifyOk = false;
	let symbolErrorOwed = false;
	let groundingNoteEmitted = false;
	let notesEmitted = 0;
	const MAX_NOTES = 5;

	const after: HookRule<SteerContext["afterTool"]> = {
		id: "implementation.symbol-grounding.state",
		point: "afterTool",
		order: 12,
		decide: ({ call, ok, output, available }) => {
			if (INTEL_TOOLS.has(call.name)) {
				if (ok && HARVEST_TOOLS.has(call.name)) {
					for (const name of harvestSymbols(call.name, output)) confirmed.add(name);
				}
				// Any successful intel probe counts as grounding engagement — the
				// model looked before writing, which is what 5.3 demands.
				if (ok) symbolErrorOwed = false;
				return { kind: "allow" };
			}
			const command = shellCommand(call);
			if (!isShell(call) || !isVerificationCommand(command) || verificationExitCanBeMasked(command, output) || harnessRefusal(output)) {
				return { kind: "allow" };
			}
			if (ok) {
				lastVerifyOk = true;
				symbolErrorOwed = false;
				// Everything written so far compiled — pending symbols are confirmed.
				pending.clear();
				return { kind: "allow" };
			}
			lastVerifyOk = false;
			const spec = (output ?? "")
				.split(/\r?\n/)
				.map((line) => line.trim())
				// The harness's own annotations ("[harness: removed … class file(s) with baked-in compile errors …]")
				// and the tool's exit banner are not the build's errors — measured r24: the note named a deleted
				// target/test-classes/…/CSVReaderTest.class as the "first error location".
				.filter((line) => !/^(?:\[harness[:\s]|tool error:\s*exit\b)/i.test(line))
				.filter((line) => line.length > 8 && /error|fail|cannot find symbol|expected|ERR!|Tests run/i.test(line))
				.slice(0, 8)
				.join(" | ");
			// Only a gap a member lookup can answer earns the note: a name missing on a library type, a type nobody
			// declares, or a member misremembered on a platform type (File.writeBytes — the real members answer it).
			// An undeclared local, a missing member on the project's own class, or a type mismatch between its own
			// and platform types is the model's own code: the compiler's text is the answer (solar adv-v11: 17
			// turns of "confirm the real API" over a four-line parsing slip). Shapes the classifier does not know
			// fall back to the text match.
			const classified = classifyCompileErrors(output ?? "", workspaceDeclarations(opts.workspaceRoot, { fresh: true }));
			const apiGap = classified.length ? classified.some((e) => e.kind === "unknown-api" || e.kind === "standard-api") : SYMBOL_ERROR.test(spec);
			if (apiGap) {
				symbolErrorOwed = true;
				const loc = firstErrorLocation(spec);
				const aim = loc ? ` First error location: ${loc} —` : "";
				if (!groundingNoteEmitted) {
					groundingNoteEmitted = true;
					return {
						kind: "note",
						text: `Verification failed with unresolved-symbol/API errors.${aim}${lookupHint(available) ? ` Before editing, confirm the real API — ${lookupHint(available)} — instead of guessing another shape.` : ""} First errors: ${spec.slice(0, 400)}`,
					};
				}
			}
			return { kind: "allow" };
		},
	};

	const before: HookRule<SteerContext["beforeTool"]> = {
		id: "implementation.symbol-grounding",
		point: "beforeTool",
		order: 11,
		decide: ({ call, available }) => {
			if (classifyCallShape(call.name, call.input) !== "write") return { kind: "allow" };
			const content = collectWriteContent(call.input);
			if (!content) return { kind: "allow" };
			// Only where a build names unknown symbols and there is a tool to look them up with: Python code was told to expect
			// `cannot find symbol` and to "confirm with , or".
			const target = (call.input as { path?: unknown } | undefined)?.path;
			if (!lookupHint(available) || (typeof target === "string" && !languageOf(target)?.types)) return { kind: "allow" };
			// Types the workspace declares are the project's own code, not an API to confirm (solar adv-v11:
			// the model's own Repo and CsvReader were flagged as unconfirmed on every write).
			const own = workspaceDeclarations(opts.workspaceRoot, { fresh: true }).types;
			// A name the write itself imports from the platform (java.*, javax.*, jdk.*) is a standard class, not an API to confirm.
			const platform = new Set([...content.matchAll(/^\s*import\s+(?:static\s+)?(?:java|javax|jdk)\.[\w.]*\.([A-Z]\w*)\s*;/gm)].map((m) => m[1]!));
			const candidates = candidateSymbols(content).filter((name) => !own.has(name) && !platform.has(name) && !BUILTIN_SYMBOLS.has(name));
			const unverified = candidates.filter((name) => !confirmed.has(name) && !noted.has(name));
			for (const name of candidates) {
				if (!confirmed.has(name) && !BUILTIN_SYMBOLS.has(name)) pending.add(name);
			}
			// Armed while the project has never compiled green, the latest
			// verification failed, or a symbol-error repair is owed a probe.
			if (!unverified.length || notesEmitted >= MAX_NOTES) return { kind: "allow" };
			if (lastVerifyOk && !symbolErrorOwed) return { kind: "allow" };
			notesEmitted++;
			for (const name of unverified) noted.add(name);
			const list = unverified.slice(0, 4).join(", ");
			const more = unverified.length > 4 ? ` (+${unverified.length - 4} more)` : "";
			const owed = symbolErrorOwed ? " The compile is already failing on unresolved symbols — guessing another shape will not converge." : "";
			return {
				kind: "note",
				text: `This write references ${list}${more} — no language-intelligence call or successful compile has confirmed ${unverified.length === 1 ? "it" : "them"}.${owed} Before writing more code against ${unverified.length === 1 ? "it" : "them"}, confirm with ${lookupHint(available)}, or expect \`cannot find symbol\`-class failures.`,
			};
		},
	};

	return [
		{ point: "beforeTool", rule: before as HookRule<unknown> },
		{ point: "afterTool", rule: after as HookRule<unknown> },
	];
}
