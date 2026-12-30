/**
 * Finds the failures in the output of the JVM, a test library, a build tool or the `java` command, and has the rules in
 * rules/*.json say what they mean and what mends them (PLAN-030). Here is only what a rule cannot work out. vscode-free, pure.
 */
import { answer, code, pattern, type Computed, type Failure, type Filters, type MessageRule } from "../engine/messages";
import { RULE_FILES, RULES } from "./rules";

const short = (t: string): string => t.replace(/\b(?:[a-z_]\w*\.)+(?=[A-Z])/g, "").replace(/\$/g, ".").replace(/;$/, "");
/** What Java's rules may put behind a value, beside the common ones. */
export const JAVA_FILTERS: Filters = {
	short,
	less1: (t) => String(Number(t) - 1),
	dots: (t) => t.replace(/\//g, "."),
	slashes: (t) => t.replace(/\./g, "/"),
	/** A class file's version as the Java release it belongs to. */
	release: (t) => String(Number(t) - 44),
};

/** What was wanted and what came, for two values that differ in form only. */
function differ(want: string, got: string): string | undefined {
	const typed = /^([\w.$[\]]+)(?:@\w+)?$/;
	const a = Number(want), b = Number(got);
	if (want === got) return undefined;
	if (want.trim() && got.trim() && Number.isFinite(a) && Number.isFinite(b)) {
		if (a === b) return `${code(want)} and ${code(got)} are the same number written differently. Compare numbers, or write the text the test expects.`;
		if (Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a)) && /\.\d{10,}/.test(want + got)) return `The two differ only by the rounding of \`double\`. Compare them with a tolerance: \`assertEquals(${want}, value, 1e-9)\`.`;
		return undefined;
	}
	if (typed.test(want) && typed.test(got) && /@\w+$/.test(want) && want.replace(/@\w+$/, "") === got.replace(/@\w+$/, "")) return `The two are different objects of ${code(short(want.replace(/@\w+$/, "")))}, and that class has no \`equals\`, so two objects with the same content are not equal. Make it a \`record\`, give it \`equals\` and \`hashCode\`, or compare its fields.`;
	if (want.replace(/\r\n?/g, "\n") === got.replace(/\r\n?/g, "\n")) return "The two texts differ only in their line ends (`\\r\\n` and `\\n`). Compare them after `replace(\"\\r\\n\", \"\\n\")`, or print with one kind.";
	if (want.trim() === got.trim()) return `The two texts differ only in blanks or line ends around them: ${JSON.stringify(got.slice(-12)) !== JSON.stringify(want.slice(-12)) ? "at the end" : "at the start"}. \`println\` adds a line end; compare after \`strip()\`, or expect it.`;
	if (want.replace(/\s+/g, " ") === got.replace(/\s+/g, " ")) return "The two texts differ only in the blanks between their words.";
	if (want.toLowerCase() === got.toLowerCase()) return "The two texts differ only in capital and small letters.";
	if (/\d[.,]\d/.test(want) && want.replace(/[.,]/g, "") === got.replace(/[.,]/g, "")) return "The two differ only in `.` and `,`: `String.format` writes numbers the way the computer's language does. Pass `Locale.ROOT` as its first argument.";
	return undefined;
}

const COMPUTED: Computed = {
	differ: (m) => differ(m[1]!, m[2]!),
	substring: (m) => {
		const [a, b, n] = [Number(m[1]), Number(m[2]), Number(m[3])];
		return b === -1 || a === -1 ? "`substring` was given -1: `indexOf` found nothing in this text and gave that. Test for -1 before cutting."
			: a > b ? `\`substring(${a}, ${b})\` begins after it ends. The two positions were found in the wrong order, or the second search has to begin after the first hit: \`indexOf(text, from)\`.`
			: `The text has ${n} characters, and \`substring(${a}, ${b})\` reaches past them. Test its length first.`;
	},
	/** Spring draws the circle; each line of it names a bean. */
	circle: (m) => {
		const beans = [...m[1]!.matchAll(/^\|\s+(\w+)/gm)].map((x) => code(x[1]!));
		return `These beans need each other to be made: ${beans.join(" → ")} → ${beans[0]}. Take one step out: move what both use into a third class that needs neither, or pass the one as an argument of the method that uses it.`;
	},
	/** `assertDoesNotThrow` names the exception that came: that one says what went wrong. */
	inner: (m) => {
		const inner = said({ name: bare(m[1]!), msg: m[2] ?? "" });
		return `The call was to end normally and threw ${code(short(m[1]!))}.${inner ? ` ${inner}` : ""}`;
	},
};

/** How the project's build tool calls its file, its folders and its commands: Gradle's when the output is Gradle's. */
export const wordsFor = (output: string): Readonly<Record<string, string>> => (pattern(RULE_FILES.gradle.tool.mark).test(output) ? RULE_FILES.gradle : RULE_FILES.maven).tool.words;
let words = wordsFor("");
const ask = (rules: readonly MessageRule[], f: Failure, hit?: (r: MessageRule) => void) => answer(rules, f, COMPUTED, JAVA_FILTERS, hit, words);
const WRAPS = /^(?:Execution|Completion|InvocationTarget|ExceptionInInitializer|UncheckedIO|Runtime|UndeclaredThrowable|TestInstantiation|ArgumentConversion)$/;
const SETUP = /^(?:ParameterResolution|ExtensionConfiguration|PreconditionViolation)$/;
const bare = (n: string): string => n.split(".").pop()!.split("$").pop()!.replace(/(?:Exception|Error)$/, "");
const NAMES = new Set(RULES.failure.map((r) => r.name).filter((n): n is string => !!n));

/** The exceptions a text names, the root cause first: the last "Caused by", then the others in order. */
function failuresIn(output: string): Failure[] {
	const all: Array<Failure & { cause: boolean }> = [];
	const head = /^(?:\[ERROR\]\s*)?(?:.*?[ \t])??(Caused by: )?((?:[a-z_]\w*\.)+[A-Z][\w$]*(?:Exception|Error|Problem|Mock|ReturnValue|Stubbing|Matchers|Invoked|Wanted|Different|Invocations|Failure|Assertion)?|[A-Z]\w*(?:Exception|Error))(?::[ \t]?([^\n]*)|[ \t]*)$/gm;
	for (const m of output.matchAll(head)) {
		// A frame or a file name is no failure.
		if (/^\s*at\s|\(\w+\.java:\d+\)/.test(m[0])) continue;
		const rest = output.slice(m.index + m[0].length).split(/\n\s+at |\nCaused by|\n\[ERROR\]/)[0]!;
		all.push({ name: bare(m[2]!), msg: `${m[3] ?? ""}${rest}`.trim(), cause: !!m[1] });
	}
	// surefire's summary: `RowsTest.up:4 NullPointer Cannot invoke…`, `RowsTest.t » Timeout …`.
	for (const m of output.matchAll(/(?:»|:\d+(?:->\S+)?)\s+([A-Z]\w+)(?:\s+([^\n]*))?/g)) if (NAMES.has(m[1]!) || WRAPS.test(m[1]!)) all.push({ name: m[1]!, msg: `${m[2] ?? ""}${/^\s*$/.test(m[2] ?? "") ? output.slice(m.index + m[0].length).split("\n[ERROR]")[0]! : ""}`.trim(), cause: false });
	const last = all.map((f) => f.cause).lastIndexOf(true);
	return [...(last >= 0 ? [all[last]!] : []), ...all.filter((f, i) => i !== last && !WRAPS.test(f.name)), ...all.filter((f) => WRAPS.test(f.name))];
}

function said(f: Failure, hit?: (r: MessageRule) => void): string | undefined {
	// "CompletionException: java.lang.NumberFormatException: …": the one inside is what went wrong.
	const inside = WRAPS.test(f.name) ? /^(?:[a-z_]\w*\.)+([A-Z]\w*(?:Exception|Error))(?:: ([\s\S]*))?$/.exec(f.msg) : null;
	if (inside) return said({ name: bare(inside[1]!), msg: inside[2] ?? "" }, hit);
	return ask(RULES.failure, f, hit);
}

/** What went wrong and what mends it, from a failed command's output or one line of it. `hit` is told the rule. */
export function failureHelp(output: string, only?: "command", hit?: (r: MessageRule) => void): string | undefined {
	words = wordsFor(output);
	const tool = ask(RULES.command, { name: "", msg: output }, hit);
	if (tool || only === "command") return tool;
	const build = ask(RULES.build, { name: "", msg: output }, hit);
	if (build) return build;
	// A test JUnit could not set up says so itself; the exception under it is only how it found out.
	const all = failuresIn(output);
	for (const f of [...all.filter((f) => SETUP.test(f.name)), ...all.filter((f) => !SETUP.test(f.name))]) {
		const text = said(f, hit);
		if (text) return text;
	}
	return said({ name: "", msg: output }, hit);
}
