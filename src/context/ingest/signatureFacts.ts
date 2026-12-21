/**
 * Signature facts (vscode-free, pure): the callable surface of the source files the run holds,
 * distilled so the model does not have to reassemble it from whole files.
 *
 * Measured nemotron r24 (T14): the request carried all four relevant files in full (~26k chars) —
 * `CSVReader.read() throws IOException`, `ExcelReaderTest.captureStdout(Runnable)` and the
 * try/catch-lambda pattern that works around it were all there, spread over 300+ lines. The model
 * wrote `captureStdout(csvReader::read)`, which cannot compile, and then rewrote the test file six
 * times. Nothing stated the three facts that call depends on. This module states them: signatures
 * with their throws clauses, helper visibility (a private helper in another test class cannot be
 * called — it must be copied), and the one Java language rule that joins a checked exception to a
 * functional-interface parameter.
 */

export interface SourceFile {
	path: string;
	lines: readonly string[];
}

const SIGNATURES_CAP_CHARS = 1600;
const PER_FILE_SIGNATURES = 12;

const NOT_A_DECLARATION = /^(return|new|if|else|for|while|switch|catch|try|throw|do|case|assert|super|this|synchronized\s*\()\b/;
const MODIFIER = /^(public|protected|private|static|final|abstract|synchronized|default|native)\b/;
const TEST_ANNOTATION = /^@(Test|ParameterizedTest|RepeatedTest|TestFactory|BeforeEach|AfterEach|BeforeAll|AfterAll|Before|After|BeforeClass|AfterClass)\b/;

/** Functional interfaces whose single method declares no checked exception. */
const NON_THROWING_FUNCTIONAL = /\b(Runnable|Supplier|Consumer|BiConsumer|Function|BiFunction|Predicate|UnaryOperator|BinaryOperator)\b/;
/** Exceptions that need no catch: a throws clause naming only these is not a constraint. */
const UNCHECKED = /^(RuntimeException|IllegalArgumentException|IllegalStateException|NullPointerException|UnsupportedOperationException|IndexOutOfBoundsException|ArithmeticException|ClassCastException|Error|AssertionError)$/;

const isTestPath = (p: string): boolean => /(^|\/)(test|tests|__tests__)\//.test(p) || /(Test|Tests|IT)\.java$/.test(p);

interface Declaration {
	text: string;
	name: string;
	visibility: "public" | "protected" | "private" | "package";
	throws: string[];
	params: string;
}

/** Class/interface/enum/record header names in a Java file. */
const typeNames = (lines: readonly string[]): string[] =>
	lines.map((l) => /^\s*(?:(?:public|protected|private|static|final|abstract|sealed|non-sealed)\s+)*(?:class|interface|enum|record)\s+(\w+)/.exec(l)?.[1]).filter((n): n is string => !!n);

/** Method and constructor declarations of a Java file, joined across lines up to `{` or `;`. */
export function javaDeclarations(lines: readonly string[]): Array<Declaration & { test: boolean }> {
	const types = new Set(typeNames(lines));
	const out: Array<Declaration & { test: boolean }> = [];
	let annotations: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const t = lines[i]!.trim();
		if (!t || t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) continue;
		if (t.startsWith("@")) {
			annotations.push(t);
			continue;
		}
		const ann = annotations;
		annotations = [];
		if (NOT_A_DECLARATION.test(t) || !t.includes("(")) continue;
		// Collect the full signature: until the body opens or the declaration ends.
		let sig = t;
		for (let j = i + 1; j < Math.min(lines.length, i + 5) && !/[{;]/.test(sig); j++) sig += ` ${lines[j]!.trim()}`;
		const head = sig.split(/[{;]/)[0]!.replace(/\s+/g, " ").trim();
		const m = /^((?:(?:public|protected|private|static|final|abstract|synchronized|default|native)\s+)*)(?:<[^>]+>\s+)?(?:([\w.<>[\],?\s]+?)\s+)?(\w+)\s*\(([^)]*)\)\s*(?:throws\s+([\w.,\s]+))?$/.exec(head);
		if (!m) continue;
		const [, mods = "", returnType, name, params = "", throwsList] = m;
		const isConstructor = !returnType && types.has(name!);
		if (!returnType && !isConstructor) continue;
		// A bare `Type name(...)` with no modifier inside a method body is a call, not a declaration.
		if (!mods && returnType && !/^[\w.<>[\],?\s]+$/.test(returnType)) continue;
		if (returnType && (NOT_A_DECLARATION.test(returnType) || MODIFIER.test(name!))) continue;
		const visibility = /\bpublic\b/.test(mods) ? "public" : /\bprotected\b/.test(mods) ? "protected" : /\bprivate\b/.test(mods) ? "private" : "package";
		out.push({
			text: head,
			name: name!,
			visibility,
			throws: (throwsList ?? "").split(",").map((s) => s.trim()).filter(Boolean),
			params,
			test: ann.some((a) => TEST_ANNOTATION.test(a)),
		});
	}
	return out;
}

/**
 * The Signatures fact block, or undefined when no Java source is held. Production files list their
 * non-private surface; test files list only their helpers (never @Test methods), private ones marked
 * as not callable from another class. A language-rule line is added when a held helper takes a
 * non-throwing functional interface and a held method throws a checked exception.
 */
export function signatureFacts(files: readonly SourceFile[]): string | undefined {
	const blocks: string[] = [];
	const checked: Array<{ owner: string; name: string; exceptions: string[] }> = [];
	const functionalHelpers: Array<{ owner: string; name: string; iface: string }> = [];
	for (const f of files) {
		if (!f.path.endsWith(".java")) continue;
		const owner = typeNames(f.lines)[0] ?? f.path.split("/").pop()!.replace(/\.java$/, "");
		const test = isTestPath(f.path);
		const decls = javaDeclarations(f.lines).filter((d) => !d.test && (test || d.visibility !== "private"));
		if (!decls.length) continue;
		const rendered: string[] = [];
		for (const d of decls.slice(0, PER_FILE_SIGNATURES)) {
			const note = test && d.visibility === "private" ? "  [private to " + owner + " — copy it to use it elsewhere]" : "";
			rendered.push(`  ${d.text}${note}`);
			const exceptions = d.throws.filter((e) => !UNCHECKED.test(e.split(".").pop()!));
			if (exceptions.length) checked.push({ owner, name: d.name, exceptions });
			const iface = NON_THROWING_FUNCTIONAL.exec(d.params)?.[1];
			if (iface) functionalHelpers.push({ owner, name: d.name, iface });
		}
		if (decls.length > PER_FILE_SIGNATURES) rendered.push(`  [+${decls.length - PER_FILE_SIGNATURES} more]`);
		blocks.push(`${f.path} (${owner}${test ? ", test helpers" : ""}):\n${rendered.join("\n")}`);
	}
	if (!blocks.length) return undefined;
	const rules: string[] = [];
	for (const h of functionalHelpers) {
		const throwers = checked.filter((c) => !(c.owner === h.owner && c.name === h.name));
		if (!throwers.length) continue;
		const named = throwers.slice(0, 3).map((c) => `${c.owner}.${c.name}() throws ${c.exceptions.join(", ")}`).join("; ");
		rules.push(`Java rule: ${h.owner}.${h.name} takes a ${h.iface}, whose method declares no checked exceptions. Checked: ${named}. A lambda or method reference that calls one of these does not compile as a ${h.iface} — catch the exception inside the lambda.`);
	}
	let text = `Signatures in the files you hold (current text):\n${blocks.join("\n")}${rules.length ? `\n${[...new Set(rules)].slice(0, 2).join("\n")}` : ""}`;
	if (text.length > SIGNATURES_CAP_CHARS) {
		const cut = text.slice(0, SIGNATURES_CAP_CHARS);
		text = `${cut.slice(0, cut.lastIndexOf("\n"))}\n[… more signatures in the files themselves]`;
		// The language rule is the highest-value line: never let the cap evict it.
		const missing = rules.filter((r) => !text.includes(r)).slice(0, 1);
		if (missing.length) text += `\n${missing[0]}`;
	}
	return text;
}
