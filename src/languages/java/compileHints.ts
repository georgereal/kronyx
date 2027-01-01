/** What a compile error means for this file, in plain words, and the edit that fixes it.
 *
 *  javac reports where parsing failed, not what is wrong: `} else ".xlsx".equals(extension) {` is reported as
 *  `';' expected` at column 45 (nemotron adv-v10-plan-r11: three turns of narrowing reads, no edit). The harness has
 *  the source line, the column, the file's brace structure and its declarations, so it says what the error means and,
 *  where the fix is certain, gives the corrected line. Every rule reads only the build output and the file as it is
 *  on disk now; a rule that cannot tell says nothing.
 *
 *  vscode-free; pure over (output, readText). */

import { libraryImport, type RuleFile } from "../engine/files";
import { RULE_FILES } from "./rules";
import { isTestPath } from "../../harness/tools/requirementCheck";
import { failureHelp } from "./failureHelp";
import { edits as levenshtein } from "../engine/near";
import { excerptsAround } from "../excerpts";
import { enumUseHint } from "./enumUse";
import { messageHelp } from "./messageHelp";
import { numberTypeHint } from "./numberType";
import { bracketBalance as bracketBalanceOf } from "../../tools/matching";
import { jdkClassFq, missingJdkImports, nearJdkClass } from "./jdkImports";
import { packageUsedAsClass } from "../../context/ingest/failureDigest";
import { blankStringsAndComments } from "../../harness/tools/requirementCheck";
import { declaredTwice } from "./declaredTwice";
import { ownTypeHint } from "./ownTypes";
import type { BuildError, BuildHint, SourceExcerpt, SourcePast } from "../types";
import { lambdaShapeHint } from "./lambdaShape";
import { jdkMembers, resolveJdkType } from "./jdkMembers";

/** Maven's form: `/abs/src/x/A.java:[70,45] ';' expected`. */
const MAVEN_ERROR = /(?:^|\s)(\/?[\w./ -]*?\.java):\[(\d+),(\d+)\]\s*(.*)$/;
/** javac's (and Gradle's) form: `src/x/A.java:70: error: ';' expected`, then the source line and a caret line. */
const JAVAC_ERROR = /^(\/?[\w./ -]*?\.java):(\d+): error: (.*)$/;

/** javac errors in a Maven/Gradle/javac output, in order, deduplicated by place and message. */
export function compileErrors(output: string): BuildError[] {
	// Output normalization marks a line repeated 4+ times with "  [× N occurrences in output]" (normalizeOutput): it is
	// not javac's text, and left on `symbol: class List` it hid the name from every rule (56 corpus errors).
	const lines = output.split("\n").map((l) => l.replace(/^\[(?:ERROR|WARNING)\]\s?/, "").replace(/\s+\[× \d+ occurrences in output\]$/, ""));
	const out: BuildError[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < lines.length; i++) {
		const maven = MAVEN_ERROR.exec(lines[i]!);
		const javac = maven ? null : JAVAC_ERROR.exec(lines[i]!.trim());
		if (!maven && !javac) continue;
		const rawPath = (maven ? maven[1]! : javac![1]!).trim();
		const path = rawPath.replace(/^.*?(?=(?:src|test|app|lib)\/)/, "");
		const line = Number(maven ? maven[2] : javac![2]);
		const message = (maven ? maven[4]! : javac![3]!).trim();
		let column = maven ? Number(maven[3]) : 0;
		let j = i + 1;
		// javac prints the source line and a caret under the column.
		if (javac && j + 1 < lines.length && /^\s*\^\s*$/.test(lines[j + 1]!)) {
			// Gradle repeats each error under "What went wrong", all of it moved in.
			column = lines[j + 1]!.indexOf("^") + 1 - /^\s*/.exec(lines[i]!)![0].length;
			j += 2;
		}
		const detail: Record<string, string> = {};
		for (; j < Math.min(lines.length, i + 8); j++) {
			// Maven prefixes javac's continuation lines too: "[ERROR]     equality constraints: java.lang.String[]".
			if (maven && /^\[ERROR\]\s{2,}\S/.test(lines[j]!) && !MAVEN_ERROR.test(lines[j]!)) lines[j] = lines[j]!.replace(/^\[ERROR\]/, "");
			const d = /^\s*(symbol|location|required|found|reason):\s*(.*)$/.exec(lines[j]!);
			if (d) {
				detail[d[1]!] = d[2]!.trim();
				continue;
			}
			// javac's second line of the message, indented under it: "bad return type in lambda expression" is
			// followed by "possible lossy conversion from double to long", which is the actual error (r14 T2).
			// `cannot infer type-variable(s) T` nests it one more line down: "(argument mismatch; bad return type in
			// lambda expression" then "String cannot be converted to double)" (r16 T6), so continuation lines join.
			const cause = /^\s{2,}(\S.*)$/.exec(lines[j]!);
			if (cause && !/^\s*where\s/.test(lines[j]!) && !MAVEN_ERROR.test(lines[j]!) && !JAVAC_ERROR.test(lines[j]!.trim()) && !/^\s*\^\s*$/.test(lines[j]!)) {
				detail.cause = detail.cause ? `${detail.cause} ${cause[1]!.trim()}` : cause[1]!.trim();
				continue;
			}
			break;
		}
		// By place and message: two errors on one line at different columns are two errors (r13: `lineNumber` at
		// 119:90 and `rawFilesize` at 119:135); Maven's bare repeat of an error has the same column.
		const key = `${path}:${line}:${column}:${message}`;
		if (seen.has(key)) continue;
		seen.add(key);
		// Maven's summary repeats an error with its message cut short ("…defined in method m(java.lang.String,java.."):
		// the same place, a message the first one starts with (nemotron adv-v10-plan-r23 listed it as a fifth error).
		const cut = message.replace(/\.{2,}$|…$/, "");
		const same = out.findIndex((x) => x.path === path && x.line === line && x.column === column && (x.message.startsWith(cut) || cut.startsWith(x.message.replace(/\.{2,}$|…$/, ""))));
		if (same >= 0) {
			if (message.length > out[same]!.message.length && !/\.{2,}$|…$/.test(message)) out[same] = { path, line, column, message, detail: Object.keys(detail).length ? detail : out[same]!.detail };
			continue;
		}
		out.push({ path, line, column, message, detail });
	}
	return out;
}

/** Brace structure of a Java file with strings and comments blanked: where each `{` that never closes was opened,
 *  and the first line where a `}` closes more than was opened. */
function braceFacts(text: string): { unclosed: number[]; extraCloseAt?: number; depthAt: number[] } {
	const code = blankStringsAndComments(text).split("\n");
	const stack: number[] = [];
	const depthAt: number[] = [];
	let extraCloseAt: number | undefined;
	code.forEach((l, i) => {
		depthAt[i + 1] = stack.length;
		for (const ch of l) {
			if (ch === "{") stack.push(i + 1);
			else if (ch === "}") {
				if (stack.length) stack.pop();
				else extraCloseAt ??= i + 1;
			}
		}
	});
	return { unclosed: stack, ...(extraCloseAt ? { extraCloseAt } : {}), depthAt };
}

/** The line a top-level declaration (class body) ends on: depth returns to 0 for the first time after it opened. */
function firstTopLevelClose(text: string): number | undefined {
	const code = blankStringsAndComments(text).split("\n");
	let depth = 0;
	let opened = false;
	for (let i = 0; i < code.length; i++) {
		for (const ch of code[i]!) {
			if (ch === "{") {
				depth++;
				opened = true;
			}
			else if (ch === "}") depth--;
			if (opened && depth === 0) return i + 1;
		}
	}
	return undefined;
}

/** The one `}`-only line whose removal leaves the file balanced with the class closing at the file's last brace and
 *  every `}`-only line indented like the line its `{` opened on. Searched in the lines up to where the class first
 *  closes; undefined when no single line fits (r16 T13–T15: "remove one `}` before line 315" sent `}` as old_text,
 *  which matched 77 places). */
export function extraBraceLine(text: string): number | undefined {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const close = firstTopLevelClose(text);
	if (!close) return undefined;
	const indent = (l: string) => /^\s*/.exec(l)![0].replace(/\t/g, "    ").length;
	const fits = (ls: string[]): { ok: boolean; consistent: boolean } => {
		const code = blankStringsAndComments(ls.join("\n")).split("\n");
		const stack: number[] = [];
		let consistent = true;
		let depthZeroAt = -1;
		for (let i = 0; i < code.length; i++) {
			for (const ch of code[i]!) {
				if (ch === "{") stack.push(i);
				else if (ch === "}") {
					const open = stack.pop();
					if (open === undefined) return { ok: false, consistent: false };
					if (/^\s*\}\s*$/.test(code[i]!) && indent(ls[i]!) !== indent(ls[open]!)) consistent = false;
					if (!stack.length) depthZeroAt = i;
				}
			}
		}
		const lastBrace = code.map((l) => /\}/.test(l)).lastIndexOf(true);
		return { ok: !stack.length && depthZeroAt === lastBrace && firstTopLevelClose(ls.join("\n")) === lastBrace + 1, consistent };
	};
	const valid: Array<{ line: number; consistent: boolean }> = [];
	for (let n = close; n >= Math.max(1, close - 40); n--) {
		if (!/^\s*\}\s*$/.test(lines[n - 1]!)) continue;
		const r = fits([...lines.slice(0, n - 1), ...lines.slice(n)]);
		if (r.ok) valid.push({ line: n, consistent: r.consistent });
	}
	const consistent = valid.filter((v) => v.consistent);
	if (consistent.length === 1) return consistent[0]!.line;
	if (!consistent.length && valid.length && valid[0]!.line === close) return close;
	return undefined;
}

/** The method declaration a line sits in (the nearest method declared above it whose body is still open there). */
function enclosingMethod(text: string, line: number): { name: string; params: string; line: number } | undefined {
	const code = blankStringsAndComments(text).split("\n");
	for (const m of methodsOf(text).filter((x) => x.line <= line).reverse()) {
		let depth = 0;
		let opened = false;
		let closedBefore = false;
		for (let i = m.line - 1; i < line && !closedBefore; i++) {
			for (const ch of code[i]!) {
				if (ch === "{") {
				depth++;
				opened = true;
			}
				else if (ch === "}" && --depth === 0 && opened && i < line - 1) closedBefore = true;
			}
		}
		if (opened && !closedBefore) return m;
	}
	return undefined;
}

/** Who uses a method besides its own file, said as the end of "which …"; undefined when nobody does. */
function calledElsewhere(m: { name: string; line: number }, path: string, text: string, ws: Workspace): string | undefined {
	const lines = blankStringsAndComments(text).split("\n");
	if (/\bprivate\b/.test(lines[m.line - 1] ?? "")) return undefined;
	if (/@Override\b/.test(`${lines[m.line - 2] ?? ""} ${lines[m.line - 1] ?? ""}`)) return "overrides one that is declared elsewhere";
	const own = path.split("/").pop()!.replace(/\.java$/, "");
	const isOwn = m.name === own;
	for (const f of ws.files) {
		if (f.path === path) continue;
		const code = blankStringsAndComments(f.text);
		// A method of the same name on something else is no call of this one: the file has to name the class too.
		if (!new RegExp(`\\b${own}\\b`).test(code)) continue;
		const at = new RegExp(isOwn ? `\\bnew\\s+${own}\\s*\\(` : `(?:\\.|::)\\s*${m.name}\\b`).exec(code);
		if (at) return `${f.path.split("/").pop()} calls on line ${code.slice(0, at.index).split("\n").length}`;
	}
	return undefined;
}

/** The lines of a method's `{` and `}`. */
function bodyOf(text: string, line: number): { open: number; close: number; constructor: boolean } | undefined {
	const code = blankStringsAndComments(text).split("\n");
	let depth = 0, open = 0;
	for (let i = line - 1; i < code.length; i++) for (const c of code[i]!) {
		if (c === ";" && !open) return undefined;
		if (c === "{" && ++depth === 1) open = i + 1;
		else if (c === "}" && --depth === 0) return code[open - 1]!.trimEnd().endsWith("{") && code[i]!.trim() === "}" ? { open, close: i + 1, constructor: /^\s*(?:(?:public|protected)\s+)?\w+\s*\(/.test(code[line - 1]!) } : undefined;
	}
	return undefined;
}

/** The line with its first untyped lambda parameter (`r ->`, or `name` when given) typed by the element type of the
 *  list the line sorts or streams (`allRows.sort(…)` with `List<RowData> allRows`). */
function typeLambdaParam(src: string, text: string | undefined, name?: string, line?: BuildError[]): string | undefined {
	if (!text) return undefined;
	const recv = /\b(\w+)\s*\.\s*(?:sort|stream|forEach|removeIf)\s*\(/.exec(src)?.[1];
	const code = blankStringsAndComments(text);
	// The comparator it is stored in says the type: by javac's own words on this line, else by the variable's declaration
	// (nemotron adv-focus-r31: three builds on `comp = Comparator.comparingLong(r -> …).reversed()`, answered `(Type r) -> …`).
	const stored = /\bComparator\s*\.\s*comparing/.test(src) && !recv
		? line?.map((x) => /cannot be converted to (?:java\.util\.)?Comparator<(?:[\w$]+\.)*(\w+)>$/.exec(x.message)?.[1]).find(Boolean)
			?? (() => { const v = /\b(\w+)\s*=\s*Comparator\b/.exec(src)?.[1]; return v ? new RegExp(`\\bComparator<\\s*(\\w+)\\s*>\\s+${v}\\b`).exec(code)?.[1] : undefined; })()
		: undefined;
	const type = recv ? new RegExp(`\\b(?:List|ArrayList|Collection|Set|Iterable)<\\s*(\\w+)\\s*>\\s+${recv}\\b`).exec(code)?.[1] : stored;
	if (!type) return undefined;
	const p = new RegExp(`(?<![\\w)]\\s*)\\b(${name ?? "[a-z]\\w*"})\\s*->`);
	const m = p.exec(src);
	if (!m) return undefined;
	return src.slice(0, m.index) + `(${type} ${m[1]}) ->` + src.slice(m.index + m[0].length);
}

/** Method declarations of a Java source, as `name(params)` with their line. */
function methodsOf(text: string): Array<{ name: string; params: string; line: number }> {
	const out: Array<{ name: string; params: string; line: number }> = [];
	const code = blankStringsAndComments(text).split("\n");
	code.forEach((first, i) => {
		// A header may go on over the next lines.
		let l = first;
		for (let n = i + 1; n < code.length && n < i + 10 && /\w\s*\(/.test(first) && !/[;{}=]/.test(l); n++) l += ` ${code[n]!.trim()}`;
		const m = /^\s*(?:(?:public|private|protected|static|final|abstract|synchronized|native|default)\s+)*(?:<[^>]+>\s+)?([A-Za-z_][\w<>[\],.?]*(?:\s*<[^>]*>)?(?:\[\])*)\s+(\w+)\s*\(([^)]*)\)\s*(?:throws\s+[\w., ]+)?\s*[{;]/.exec(l);
		if (m && !/^(return|new|else|throw|case)$/.test(m[1]!) && !/^(if|for|while|switch|catch|return|new|else)$/.test(m[2]!)) out.push({ name: m[2]!, params: m[3]!.trim(), line: i + 1 });
	});
	return out;
}

/** The methods of these files that the run wrote, as `file name`. */
export const writtenMethods = (paths: readonly string[], read: (path: string) => string | undefined, past: SourcePast | undefined): string[] => [...new Set(paths)].flatMap((p) => {
	const before = new Set(methodsOf(past?.green?.(p) ?? "").map((m) => m.name));
	return [...new Set(methodsOf(read(p) ?? "").map((m) => m.name))].filter((n) => !before.has(n)).map((n) => `${p} ${n}`);
});

/** The innermost class whose lines hold a line. */
function classAt(text: string, line: number): string | undefined {
	return [...blankStringsAndComments(text).matchAll(/\b(?:class|record)\s+(\w+)/g)]
		.flatMap((m) => { const r = classRange(text, m[1]!); return r && r.from <= line && line <= r.to ? [{ name: m[1]!, size: r.to - r.from }] : []; })
		.sort((a, b) => a.size - b.size)[0]?.name;
}

function encloses(text: string, outer: string, inner: string): boolean {
	const [o, i] = [classRange(text, outer), classRange(text, inner)];
	return !!o && !!i && o.from <= i.from && i.to <= o.to;
}

/** A method `name` with `arity` parameters that another Java file of the workspace declares, with its modifiers, from
 *  the point of view of `from` (its package decides whether a package-private method is visible). */
function elsewhereMethod(ws: Workspace | undefined, name: string, arity: number, from: string, fromText: string): { cls: string; file: string; line: number; decl: string; isStatic: boolean; isPrivate: boolean } | undefined {
	const pkg = (t: string) => /^\s*package\s+([\w.]+)\s*;/m.exec(t)?.[1] ?? "";
	const here = pkg(fromText);
	const fromName = from.split("/").pop();
	for (const f of ws?.files ?? []) {
		if (!/\.java$/.test(f.path) || f.path.split("/").pop() === fromName) continue;
		const m = methodsOf(f.text).find((x) => x.name === name && (x.params ? x.params.split(",").length : 0) === arity);
		if (!m) continue;
		const declLine = (f.text.split("\n")[m.line - 1] ?? "").trim().replace(/\s*\{.*$/, "");
		const isPrivate = /\bprivate\b/.test(declLine);
		const isPublic = /\bpublic\b/.test(declLine);
		if (!isPrivate && !isPublic && pkg(f.text) !== here) continue;
		return { cls: classOfFile(f.path), file: f.path.split("/").pop()!, line: m.line, decl: declLine, isStatic: /\bstatic\b/.test(declLine), isPrivate };
	}
	return undefined;
}

/** Fields and constructor parameters of a class declared in this file (top-level or nested), by simple name. */
function classMembers(text: string, cls: string): { fields: string[]; ctors: string[][] } | undefined {
	const code = blankStringsAndComments(text);
	const decl = new RegExp(`\\b(?:class|record)\\s+${cls}\\b([^{]*)\\{`).exec(code);
	if (!decl) return undefined;
	// The class body: from its "{" to the matching "}".
	let depth = 0;
	let end = code.length;
	const start = decl.index + decl[0].length - 1;
	for (let i = start; i < code.length; i++) {
		if (code[i] === "{") depth++;
		else if (code[i] === "}" && --depth === 0) { end = i; break; }
	}
	const body = code.slice(start + 1, end);
	// Members at the class's own depth only: blank nested bodies.
	let flat = "";
	let d = 0;
	for (const ch of body) {
		// Keep the braces of members declared at the class's depth (a constructor's `{`), blank what is inside them.
		if (ch === "{") { flat += d === 0 ? "{" : " "; d++; continue; }
		if (ch === "}") { d--; flat += d === 0 ? "}" : " "; continue; }
		flat += d === 0 || ch === "\n" ? ch : " ";
	}
	const fields = [...flat.matchAll(/(?:^|[;}\n])\s*(?:(?:public|private|protected|static|final|transient|volatile)\s+)*[A-Za-z_][\w<>[\],.?]*\s+([a-z_]\w*)\s*(?:=[^;]*)?;/g)].map((m) => m[1]!);
	const recordParams = /^\s*\(([^)]*)\)/.exec(decl[1] ?? "")?.[1];
	if (recordParams) fields.push(...recordParams.split(",").map((p) => p.trim().split(/\s+/).pop()!).filter(Boolean));
	const ctors = [...flat.matchAll(new RegExp(`\\b${cls}\\s*\\(([^)]*)\\)\\s*(?:throws[^{]*)?\\{`, "g"))].map((m) => m[1]!.split(",").map((p) => p.trim()).filter(Boolean));
	return { fields: [...new Set(fields)], ctors };
}

/** The 1-based lines a class's declaration spans: its `class X` line to its closing brace. */
export function classRange(text: string, cls: string): { from: number; to: number } | undefined {
	const code = blankStringsAndComments(text);
	const decl = new RegExp(`\\b(?:class|record)\\s+${cls}\\b[^{]*\\{`).exec(code);
	if (!decl) return undefined;
	let depth = 0;
	let end = code.length - 1;
	for (let i = decl.index + decl[0].length - 1; i < code.length; i++) {
		if (code[i] === "{") depth++;
		else if (code[i] === "}" && --depth === 0) { end = i; break; }
	}
	// Include a doc comment or annotations directly above it.
	const lineOf = (i: number) => code.slice(0, i).split("\n").length;
	let from = lineOf(decl.index);
	const lines = text.split("\n");
	while (from > 1 && /^\s*(?:\/\*\*|\*|@\w|\/\/)/.test(lines[from - 2] ?? "")) from--;
	return { from, to: lineOf(end) };
}

/** Lines with `new X(` for a class. */
export function constructionLines(text: string, cls: string): number[] {
	const out: number[] = [];
	blankStringsAndComments(text).split("\n").forEach((l, i) => {
		if (new RegExp(`\\bnew\\s+${cls}\\s*[(<]`).test(l)) out.push(i + 1);
	});
	return out;
}

/** Which argument of the call `name(` on this line the column falls in (1-based), and its text. */
function argumentAt(src: string, name: string, column: number): { index: number; text: string } | undefined {
	const at = src.search(new RegExp(`\\b${name}\\s*\\(`));
	if (at < 0) return undefined;
	let i = src.indexOf("(", at) + 1;
	let depth = 0;
	let argStart = i;
	const args: Array<{ from: number; to: number }> = [];
	for (; i < src.length; i++) {
		const ch = src[i];
		if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth--;
		else if (ch === "," && depth === 0) { args.push({ from: argStart, to: i }); argStart = i + 1; }
		else if (ch === ")" && depth === 0) { args.push({ from: argStart, to: i }); break; }
	}
	const k = args.findIndex((a) => column - 1 >= a.from && column - 1 <= a.to);
	if (k < 0) return undefined;
	return { index: k + 1, text: src.slice(args[k]!.from, args[k]!.to).trim() };
}

/** Simple type text: package and outer-class qualifiers dropped, spaces removed (`java.util.List<x.T.RowData>` is
 *  `List<RowData>`). */
const bareType = (t: string): string => t.replace(/\b(?:[\w$]+\.)+([\w$]+)/g, "$1").replace(/\s+/g, "");

/** The arguments of the first call `name(…)` on a line, split at top-level commas, with the call's span. */
function callArgs(src: string, name: string): { args: string[]; from: number; to: number } | undefined {
	const at = src.search(new RegExp(`\\b${name}\\s*\\(`));
	if (at < 0) return undefined;
	const open = src.indexOf("(", at);
	let depth = 0;
	let start = open + 1;
	const args: string[] = [];
	for (let i = open + 1; i < src.length; i++) {
		const ch = src[i];
		if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth++;
		else if ((ch === ")" || ch === "]" || ch === "}" || ch === ">") && depth > 0) depth--;
		else if (ch === "," && depth === 0) { args.push(src.slice(start, i).trim()); start = i + 1; }
		else if (ch === ")" && depth === 0) { if (src.slice(start, i).trim() || args.length) args.push(src.slice(start, i).trim()); return { args, from: at, to: i + 1 }; }
	}
	return undefined;
}

/** The file's method a call to an undeclared `name` most likely meant: same arity, its parameter types a reordering
 *  of the call's argument types (as javac lists them), and at least half its name's words shared. */
function reorderedCall(own: ReadonlyArray<{ name: string; params: string; line: number }>, name: string, argTypes: string, src: string): { m: { name: string; params: string; line: number }; line: string; reordered: boolean } | undefined {
	const types = argTypes.trim() ? splitTopLevel(argTypes).map(bareType) : [];
	const call = callArgs(src, name);
	if (!call || call.args.length !== types.length || !types.length) return undefined;
	const words = (n: string) => n.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(" ");
	const mine = new Set(words(name));
	const hits = own.flatMap((m) => {
		const params = m.params ? splitTopLevel(m.params).map((p) => bareType(p.trim().replace(/\s+\w+$/, "").replace(/^final\s+/, ""))) : [];
		if (params.length !== types.length || m.name === name || m.name === "main") return [];
		const shared = words(m.name).filter((w) => mine.has(w)).length;
		if (shared * 2 < Math.max(mine.size, words(m.name).length)) return [];
		// Each parameter takes the first unused argument of its type, keeping same-typed arguments in their order.
		const used = new Set<number>();
		const order: number[] = [];
		for (const t of params) {
			const k = types.findIndex((x, i) => !used.has(i) && x === t);
			if (k < 0) return [];
			used.add(k);
			order.push(k);
		}
		return [{ m, order }];
	});
	if (hits.length !== 1) return undefined;
	const { m, order } = hits[0]!;
	const line = `${src.slice(0, call.from)}${m.name}(${order.map((k) => call.args[k]).join(", ")})${src.slice(call.to)}`;
	return { m, line, reordered: order.some((k, i) => k !== i) };
}

/** Split at commas outside `<>`, `()`, `[]`. */
function splitTopLevel(s: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (ch === "<" || ch === "(" || ch === "[") depth++;
		else if ((ch === ">" || ch === ")" || ch === "]") && depth > 0) depth--;
		else if (ch === "," && depth === 0) { out.push(s.slice(start, i)); start = i + 1; }
	}
	out.push(s.slice(start));
	return out.map((x) => x.trim()).filter(Boolean);
}

const editDistance = (a: string, b: string): number => {
	const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)] as number[]);
	for (let j = 1; j <= b.length; j++) d[0]![j] = j;
	for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
	return d[a.length]![b.length]!;
};

/** What the file shows about a name javac cannot find, never a guess at the fix (nemotron adv-v10-plan-r16: "declare
 *  it before this line" for a lambda parameter typed Object, repeated four turns): where the file declares it, or that
 *  it declares it nowhere. */
function declaredOutside(text: string, name: string, line: number): string {
	const decl = blankStringsAndComments(text).split("\n").map((l, i) => ({ l, n: i + 1 })).filter(({ l }) => new RegExp(`\\b(?:[A-Z][\\w<>[\\],.? ]*|int|long|double|float|boolean|char|byte|short|var)\\s+${name}\\s*(?=[=;,):])`).test(l)).map(({ n }) => n);
	// Declared only in other methods: a method sees its own parameters and variables, not its caller's (nemotron
	// adv-v10-plan-r23: `path` was main's loop variable, line 229 sat in processCsvRows, and "declare it where line 229 can
	// see it" led to two unchanged edits and a `currentPath` in main with the same error).
	const here = enclosingMethod(text, line);
	if (decl.length && here && decl.every((d) => enclosingMethod(text, d)?.line !== here.line)) {
		const lines = text.split("\n");
		const declLine = lines[decl[0]! - 1] ?? "";
		const type = new RegExp(`\\b([A-Z][\\w<>[\\],.? ]*?|int|long|double|float|boolean|char|byte|short)\\s+${name}\\b`).exec(declLine)?.[1]?.split(/,(?![^<]*>)/).pop()?.trim();
		const owner = enclosingMethod(text, decl[0]!);
		// The JVM calls main: nothing can pass it anything (nemotron adv-focus-r27 T43: "add a parameter … to `main(String[] args)`").
		if (here.name === "main") {
			const mine = blankStringsAndComments(text).split("\n").map((l, i) => ({ m: /^\s*(?:final\s+)?([A-Za-z_][\w.<>[\], ]*?)\s+(\w+)\s*=(?!=)/.exec(l), n: i + 1 })).find(({ m, n }) => m && m[2] !== name && n > here.line && n < line && (m[2]!.startsWith(name) || name.startsWith(m[2]!)) && Math.min(name.length, m[2]!.length) >= 4 && enclosingMethod(text, n)?.line === here.line);
			return `Line ${line} is in \`main\`, and \`${name}\` is declared only in ${owner ? `\`${owner.name}\` (line ${decl[0]})` : `another method (line ${decl[0]})`}, so \`main\` cannot see it. ${mine ? `\`main\` has \`${mine.m![1]} ${mine.m![2]}\` (line ${mine.n}): use that on line ${line}${/\]$/.test(mine.m![1]!) ? ` (its number is \`${mine.m![2]}[0]\`)` : ""}, or give the variable one name everywhere.` : `Declare \`${name}\` in \`main\` before line ${line}, or have \`${owner?.name ?? "that method"}\` return it. \`main\` takes only \`String[] args\`.`}`;
		}
		const calls = blankStringsAndComments(text).split("\n").map((l, i) => ({ l, n: i + 1 })).filter(({ l, n }) => n !== here.line && new RegExp(`\\b${here.name}\\s*\\(`).test(l)).map(({ n }) => n);
		const callText = calls.length === 1 ? ` (line ${calls[0]}: ${quote(lines[calls[0]! - 1]!.trim(), 140)})` : calls.length ? ` (lines ${calls.slice(0, 4).join(", ")})` : "";
		// `return rows;` in a method that never made `rows`: it is this method's own result, not something to pass in
		// (nemotron adv-focus-r27 T8).
		const back = lines.findIndex((l, i) => i + 1 >= here.line && new RegExp(`^\\s*return\\s+${name}\\s*;`).test(l) && enclosingMethod(text, i + 1)?.line === here.line) + 1;
		const returns = type && back > 0 && simpleType((lines[here.line - 1] ?? "").split("(")[0]!).endsWith(simpleType(type) + here.name);
		const init = new RegExp(`\\b${name}\\s*=\\s*(new\\s+\\w+(?:<[^()]*>)?\\(\\))\\s*;`).exec(declLine)?.[1];
		if (returns) return `Method \`${here.name}\` (line ${here.line}) returns \`${name}\` on line ${back} and never declares it; the \`${name}\` at line ${decl[0]} belongs to ${owner ? `\`${owner.name}\`` : "another method"}. Declare it at the start of \`${here.name}\`, after line ${here.line}${init ? `: ${quote(`${type} ${name} = ${init};`, 160)}` : ""}, and fill it in \`${here.name}\`.`;
		const changes = new RegExp(`(?:\\+\\+|--)\\s*${name}\\b|\\b${name}\\s*(?:\\+\\+|--|[-+*/%]?=(?!=))`).test(blankStringsAndComments(text).split("\n")[line - 1] ?? "");
		// A value passed in is a copy: what this method does to it stays here (nemotron adv-focus-r38: `dropped++`, "add a
		// parameter `int dropped`", and the count printed 0).
		if (changes) return `Line ${line} changes \`${name}\` in method \`${here.name}\` (line ${here.line}), and \`${name}\` is declared only in ${owner ? `\`${owner.name}\` (line ${decl[0]})` : `another method (line ${decl[0]})`}. Passed in, it would only be a copy, and the change would be lost. Declare one \`static\` field \`${type ?? "<type>"} ${name}\` that both use, in place of the variable at line ${decl[0]}, or have \`${here.name}\` return what it counted.`;
		return `Line ${line} is in method \`${here.name}\` (line ${here.line}), and \`${name}\` is declared only in ${owner ? `\`${owner.name}\` (line ${decl[0]})` : `another method (line ${decl[0]})`}: a method sees only its own parameters and variables. Pass it in: add a parameter \`${type ?? "<type>"} ${name}\` to \`${here.name}(${here.params})\` at line ${here.line}, and pass \`${name}\` where it is called${callText}, in the same edit.`;
	}
	return decl.length
		? `\`${name}\` is declared at line${decl.length === 1 ? "" : "s"} ${decl.slice(0, 4).join(", ")}, but not in scope on line ${line}: a variable exists only inside the \`{ }\` block it is declared in. Use it inside that block, or declare it where line ${line} can see it.`
		: `Nothing in this file declares \`${name}\`, and javac finds no \`${name}\` in scope on line ${line}. Use a name the file declares, or declare \`${name}\` first.`;
}

/** Identifiers declared in a Java source (fields, locals, parameters), for "did you mean". */
function declaredNames(text: string): string[] {
	const code = blankStringsAndComments(text);
	const names = new Set<string>();
	for (const m of code.matchAll(/\b(?:[A-Z][\w<>[\],.? ]*|int|long|double|float|boolean|char|byte|short|var|String)\s+([a-z_]\w*)\s*(?=[=;,):])/g)) names.add(m[1]!);
	return [...names];
}

/** A type without package qualifiers or spaces: `java.util.List<java.lang.String[]>` is `List<String[]>`. */
const simpleType = (t: string): string => t.replace(/\b(?:[a-z]\w*\.)+(?=[A-Z])/g, "").replace(/\s+/g, "");

/** The declaration of variable `name` nearest at or above line `before` (1-based), in comment- and string-blanked code. */
function variableDeclaration(code: string[], name: string, before: number): { line: number; type: string } | undefined {
	const re = new RegExp(`(?:^|[\\s(,;])((?:final\\s+)?[A-Za-z_][\\w.]*(?:\\s*<[^;=()]*>)?(?:\\s*\\[\\s*\\])*)\\s+${name}\\s*(?:=(?!=)|;|,|\\)|:)`);
	for (let n = before; n >= 1; n--) {
		const m = re.exec(code[n - 1] ?? "");
		if (m && !/^(?:return|new|throw|else|case|instanceof)$/.test(m[1]!.trim())) return { line: n, type: m[1]!.replace(/^final\s+/, "").trim() };
	}
	return undefined;
}

/** For an assignment or declaration on `line` whose value has type argument `got` where the variable's type has
 *  `want`: the declaration to change, with its corrected text. A cast to the variable's type comes out of the line. */
function retargetDeclaration(line: number, text: string, want: string, got: string): string | undefined {
	const raw = text.replace(/\r\n/g, "\n").split("\n");
	const code = blankStringsAndComments(text).replace(/\r\n/g, "\n").split("\n");
	const asg = /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:final\s+)?(?:([A-Za-z_][\w.]*(?:\s*<[^;=()]*>)?(?:\s*\[\s*\])*)\s+)?(\w+)\s*=(?!=)\s*(.+?);\s*$/.exec(code[line - 1] ?? "");
	if (!asg) return undefined;
	const [, inlineType, name, exprCode] = asg;
	const decl = inlineType && !/^(?:return|new|throw)$/.test(inlineType) ? { line, type: inlineType.trim() } : variableDeclaration(code, name!, line - 1);
	if (!decl) return undefined;
	const declSimple = simpleType(decl.type);
	if (!declSimple.includes(want)) return undefined;
	// Swap the type argument in the declaration as written (it may be qualified: `java.util.List<String[]>`).
	const declRaw = raw[decl.line - 1]!;
	const typeAt = declRaw.indexOf(decl.type);
	if (typeAt < 0) return undefined;
	const wantRe = new RegExp(`(?<![\\w.])(?:[a-z]\\w*\\.)*${want.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w\\[])`);
	const newType = decl.type.replace(wantRe, got);
	if (newType === decl.type) return undefined;
	let fixed = declRaw.slice(0, typeAt) + newType + declRaw.slice(typeAt + decl.type.length);
	const cast = new RegExp(`\\(\\s*${decl.type.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\)\\s*`);
	const hadCast = decl.line === line && cast.test(fixed);
	if (hadCast) fixed = fixed.replace(cast, "");
	const expr = raw[line - 1]!.trim().slice(raw[line - 1]!.trim().length - exprCode!.length - 1).replace(/;\s*$/, "").trim();
	const value = expr.length > 60 ? `the value on line ${line}` : `\`${expr}\``;
	if (decl.line === line) return `${value} holds \`${got}\` values, and line ${line} declares \`${name}\` as \`${decl.type}\`, which holds \`${want}\`.${hadCast ? " A cast does not change what it holds." : ""} If the values are \`${got}\`s, line ${line} becomes ${quote(fixed.trim(), 200)}; then every other use of \`${name}\` takes \`${got}\` too.`;
	return `${value} on line ${line} holds \`${got}\` values, but \`${name}\` is declared \`${decl.type}\` at line ${decl.line}, which holds \`${want}\`. If \`${name}\` holds \`${got}\`s, change line ${decl.line} to ${quote(fixed.trim(), 200)} (no cast on line ${line}); otherwise build a value of \`${want}\` there.`;
}

const quote = (s: string, max = 120): string => {
	const t = s.trim();
	return `\`${t.length > max ? `${t.slice(0, max - 1)}…` : t}\``;
};

/** A one-line statement whose parentheses do not balance by exactly one, with the corrected line: an extra `)` is
 *  the first one that closes nothing (removed); a missing one goes before the statement's final `;`. Only for a line
 *  that is a whole statement (ends with `;`), so a call spanning lines is never "fixed". */
/** A line holding one complete statement and, after its `;`, a fragment that closes brackets it never opened:
 *  the tail of an edit that matched only part of the line (nemotron adv-v10-plan-r18 line 109,
 *  `… sort.equals("size"));"size");` — the bracket rule "fixed" it as `…"size"));"size";`, and the model copied that). */
export function leftoverTail(src: string): { tail: string; fixed: string } | undefined {
	const code = blankStringsAndComments(src);
	let depth = 0;
	for (let k = 0; k < code.length; k++) {
		if (code[k] === "(" || code[k] === "[" || code[k] === "{") depth++;
		else if (code[k] === ")" || code[k] === "]" || code[k] === "}") depth--;
		if (depth < 0) return undefined;
		if (code[k] !== ";" || depth !== 0) continue;
		const tail = src.slice(k + 1).trim();
		if (!tail || /^\/\//.test(tail)) return undefined;
		const tailCode = code.slice(k + 1);
		let d = 0, under = false;
		for (const c of tailCode) {
			if (c === "(" || c === "[") d++;
			else if (c === ")" || c === "]") d--;
			if (d < 0) under = true;
		}
		if (!under) return undefined;
		// The leftover repeats the end of the statement before it (an edit that replaced only the line's start).
		const head = src.slice(0, k + 1);
		const bare = (t: string) => t.replace(/[\s)\];]/g, "");
		if (!bare(tail) || !bare(head).endsWith(bare(tail))) return undefined;
		return { tail, fixed: head.trim() };
	}
	return undefined;
}

/** Whether a corrected line could stand in the file: with it in place of line `lineNo`, the file's parentheses, brackets
 *  and string literals are no less balanced than now (a continuation line may close what an earlier line opened); the
 *  line holds at most one statement (a `for` header's `;` are inside its parentheses) and no leftover tail. */
export function plausibleLine(fileText: string, lineNo: number, line: string): boolean {
	const lines = fileText.replace(/\r\n/g, "\n").split("\n");
	if (lineNo < 1 || lineNo > lines.length) return true;
	const before = bracketBalanceOf(lines.join("\n"));
	lines[lineNo - 1] = (/^\s*/.exec(lines[lineNo - 1]!)?.[0] ?? "") + line.trim();
	const after = bracketBalanceOf(lines.join("\n"));
	if (Math.abs(after.paren) > Math.abs(before.paren) || Math.abs(after.square) > Math.abs(before.square) || after.openStrings > before.openStrings) return false;
	const code = blankStringsAndComments(line);
	let depth = 0, semis = 0;
	for (const c of code) {
		if (c === "(" || c === "[") depth++;
		else if (c === ")" || c === "]") depth--;
		else if (c === ";" && depth <= 0) semis++;
	}
	return semis <= 1 && !leftoverTail(line);
}

export function parenFix(src: string): { extra: boolean; column: number; fixed: string } | undefined {
	if (!/;\s*(?:\/\/.*)?$/.test(src)) return undefined;
	const code = blankStringsAndComments(src);
	let depth = 0;
	let extraAt = -1;
	for (let k = 0; k < code.length; k++) {
		if (code[k] === "(") depth++;
		else if (code[k] === ")") {
			if (depth === 0 && extraAt < 0) extraAt = k;
			else depth--;
		}
	}
	if (extraAt >= 0 && depth === 0) return { extra: true, column: extraAt + 1, fixed: (src.slice(0, extraAt) + src.slice(extraAt + 1)).trim() };
	if (extraAt < 0 && depth === 1) {
		const semi = code.lastIndexOf(";");
		return { extra: false, column: semi + 1, fixed: `${src.slice(0, semi)})${src.slice(semi)}`.trim() };
	}
	return undefined;
}

/** The workspace's other Java sources, for errors about a name another file declares or imports; and the dependency
 *  jars' classes by simple name (`classpathIndex`), for a class imported from the wrong package or not at all. */
interface Workspace {
	files: Array<{ path: string; text: string }>;
	library?: ReadonlyMap<string, readonly string[]>;
	/** The library map lists every dependency jar, so a name it lacks is in no dependency. */
	libraryComplete?: boolean;
}
/** Dependency classes named `name`, outside `notIn`. */
const libraryClasses = (ws: Workspace | undefined, name: string, notIn?: string): string[] => [...(ws?.library?.get(name) ?? [])].filter((fq) => !notIn || fq !== `${notIn}.${name}`);
const listFq = (fqs: readonly string[]) => fqs.slice(0, 3).map((f) => `\`${f}\``).join(", ") + (fqs.length > 3 ? `, …` : "");
const classOfFile = (p: string) => p.split("/").pop()!.replace(/\.java$/, "");
const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The one other file declaring `name` as a type that is not its own top-level class: a nested type, named
 *  `Owner.name` outside its owner (nemotron: `Merged merged = RepoPipeline.read(…)` for `RepoPipeline.Merged`). */
function nestedIn(ws: Workspace | undefined, owner: string): string {
	const code = blankStringsAndComments(ws?.files.find((f) => classOfFile(f.path) === owner)?.text ?? "");
	const names = [...new Set([...code.matchAll(/\b(?:class|record|enum|interface)\s+([A-Z]\w*)/g)].map((m) => m[1]!).filter((n) => n !== owner))];
	return names.length ? `The types declared in ${owner}.java: ${names.slice(0, 8).map((n) => `\`${n}\``).join(", ")}.` : `${owner}.java declares no type inside the class.`;
}

function nestedOwner(ws: Workspace | undefined, name: string, self: string, src: string, errors: BuildError[]): { owner: string; line: number } | undefined {
	const files = ws?.files ?? [];
	const pkg = (code: string) => /\bpackage\s+([\w.]+)\s*;/.exec(code)?.[1] ?? "";
	const caller = files.find(f => f.path === self);
	const callerPackage = pkg(blankStringsAndComments(caller?.text ?? ""));
	// A bare type on the left of a method result needs evidence from that method.
	// A unique workspace spelling alone says nothing about a library receiver.
	const assignment = new RegExp(`\\b${escapeRe(name)}\\s+\\w+\\s*=\\s*([\\w.]+)\\s*\\(`).exec(src);
	const hits = files.flatMap((f) => {
		const owner = classOfFile(f.path);
		if (f.path === self || owner === name) return [];
		const code = blankStringsAndComments(f.text);
		const m = new RegExp(`\\b(?:class|record|enum|interface)\\s+${escapeRe(name)}\\b`).exec(code);
		if (!m || pkg(code) !== callerPackage) return [];
		const before = code.slice(0, m.index);
		const modifiers = before.slice(Math.max(before.lastIndexOf("{"), before.lastIndexOf("}"), before.lastIndexOf(";")) + 1);
		if (/\bprivate\b/.test(modifiers) || bracketBalanceOf(before).brace !== 1) return [];
		const qualified = escapeRe(owner + "." + name);
		const conflict = new RegExp(`(?:^|[. ])${qualified} has private access|cannot be converted to (?:[\\w$]+\\.)*${qualified}$`);
		if (errors.some(other => other.path === self && conflict.test(other.message))) return [];
		if (assignment) {
			const [receiver, method, extra] = assignment[1]!.split(".");
			if (receiver !== owner || !method || extra) return [];
			const declarations = [...code.matchAll(new RegExp(`\\b([\\w.]+)\\s+${escapeRe(method)}\\s*\\(`, "g"))];
			if (declarations.length !== 1 || ![name, owner + "." + name].includes(declarations[0]![1]!)) return [];
		}
		return [{ owner, line: lineOf(f.text, m.index) }];
	});
	// The owner the line itself names (`Merged merged = RepoPipeline.read(…)`) is the one meant.
	const named = hits.filter((h) => new RegExp(`(?<![\\w.])${h.owner}\\s*\\.`).test(src));
	if (named.length === 1) return named[0];
	if (hits.length !== 1) return undefined;
	// A line naming a class whose source is not at hand may mean that class's nested type: no guess.
	const known = new Set(files.map((f) => classOfFile(f.path)));
	const unseen = [...src.matchAll(/(?<![\w.])([A-Z]\w*)\s*\.\s*[a-z]\w*\s*\(/g)].map((m) => m[1]!).filter((q) => !known.has(q) && !/^(?:System|Math|String|Integer|Long|Double|Arrays|Collections|List|Map|Set|Files|Paths|Path|Objects|Optional|Stream|Collectors|Comparator|Character|Boolean)$/.test(q));
	return unseen.length ? undefined : hits[0];
}

/** Whether any workspace file declares a type `name`. */
const declaredType = (ws: Workspace, name: string) => ws.files.some((f) => new RegExp(`\\b(?:class|record|enum|interface)\\s+${name}\\b`).test(blankStringsAndComments(f.text)));

/** The one qualified name other files import `name` as (`org.apache.poi.ss.usermodel.Cell`). */
function importedElsewhere(ws: Workspace | undefined, name: string, self: string): { name: string; file: string } | undefined {
	const found = new Map<string, string>();
	for (const f of ws?.files ?? []) {
		if (f.path === self) continue;
		for (const m of f.text.matchAll(new RegExp(`^\\s*import\\s+([\\w.]+\\.${name})\\s*;`, "gm"))) if (!found.has(m[1]!)) found.set(m[1]!, classOfFile(f.path));
	}
	return found.size === 1 ? { name: [...found.keys()][0]!, file: [...found.values()][0]! } : undefined;
}

/** The one other workspace class declaring a non-private static method `name` (not `except`). */
function staticDeclarer(ws: Workspace | undefined, name: string, except: string): { owner: string; line: number } | undefined {
	const hits = (ws?.files ?? []).flatMap((f) => {
		if (classOfFile(f.path) === except) return [];
		const code = blankStringsAndComments(f.text);
		const m = new RegExp(`^[^;{}=\\n]*\\bstatic\\b[^;{}=\\n(]*\\b${name}\\s*\\(`, "m").exec(code);
		return m && !/\bprivate\b/.test(m[0]) ? [{ owner: classOfFile(f.path), line: lineOf(f.text, m.index) }] : [];
	});
	return hits.length === 1 ? hits[0] : undefined;
}

/** The index of the `)` closing the `(` at `open`, in code with strings blanked. */
function closeParen(code: string, open: number): number {
	let depth = 0;
	for (let k = open; k < code.length; k++) {
		if (code[k] === "(") depth++;
		else if (code[k] === ")" && --depth === 0) return k;
	}
	return -1;
}

/** `Owner.method(` everywhere on the line, with `Other.method(`. */
const requalify = (src: string, from: string, to: string, method: string) => src.replace(new RegExp(`(?<![\\w.])${from}\\.${method}\\s*\\(`, "g"), `${to}.${method}(`);

/** A line using an array as a list (`fields.get(i)`, `fields.size()`), rewritten with `[i]` and `.length`. */
function arrayFix(src: string, v: string): string | undefined {
	let out = src;
	for (let guard = 0; guard < 8; guard++) {
		const at = out.search(new RegExp(`(?<![\\w.])${v}\\.get\\s*\\(`));
		if (at < 0) break;
		const open = out.indexOf("(", at);
		const close = closeParen(blankStringsAndComments(out), open);
		if (close < 0) return undefined;
		out = `${out.slice(0, at)}${v}[${out.slice(open + 1, close).trim()}]${out.slice(close + 1)}`;
	}
	out = out.replace(new RegExp(`(?<![\\w.])${v}\\.(?:size|length)\\s*\\(\\s*\\)`, "g"), `${v}.length`);
	return out !== src ? out : undefined;
}

/** What javac's `symbol:` line would have said, read from the source at the error's column: output normalization drops
 *  repeated `symbol:` lines, and older logs carry the bare `cannot find symbol`. Types and variables only: a method's
 *  argument types cannot be read off the line. */
function symbolAt(src: string, column: number): string | undefined {
	if (column < 1) return undefined;
	let i = column - 1;
	if (src[i] === ".") i++;
	const m = /^[A-Za-z_]\w*/.exec(src.slice(i));
	if (!m || (i > 0 && /\w/.test(src[i - 1]!))) return undefined;
	if (/^\s*\(/.test(src.slice(i + m[0].length))) return undefined;
	return /^[A-Z](?![A-Z0-9_]+$)/.test(m[0]) ? `class ${m[0]}` : `variable ${m[0]}`;
}

/** Lines other than imports that use `name` as a word. */
function usesOf(text: string, name: string): number[] {
	return blankStringsAndComments(text)
		.split("\n")
		.flatMap((l, i) => (!/^\s*import\s/.test(l) && new RegExp(`(?<![\\w.])${name}\\b`).test(l) ? [i + 1] : []));
}

/** The line of the `}` closing the block a clause on `line` opens (`} catch (X e) {`). */
function blockEnd(text: string, line: number): number | undefined {
	const code = blankStringsAndComments(text).split("\n");
	const first = code[line - 1] ?? "";
	const start = first.lastIndexOf("{");
	if (start < 0) return undefined;
	let depth = 0;
	for (let n = line - 1; n < code.length; n++) {
		const l = code[n]!;
		for (let k = n === line - 1 ? start : 0; k < l.length; k++) {
			if (l[k] === "{") depth++;
			else if (l[k] === "}" && --depth === 0) return n + 1;
		}
	}
	return undefined;
}

/** Errors about the names of a whole import line (`import a.b.C;`): wrong package, class that does not exist, package
 *  no dependency provides. */
function importHint(e: BuildError, text: string, src: string, ws: Workspace | undefined): string | undefined {
	const imp = /^\s*import\s+(?:static\s+)?([\w.]+)\.(\w+)\s*;/.exec(src);
	if (!imp) return undefined;
	const [, pkg, name] = imp as unknown as [string, string, string];
	if (/^\s*import\s+static\b/.test(src)) return /\.[A-Z]\w*$/.test(`.${pkg}`) ? `\`${pkg}\` has no static member \`${name}\`. Import one it has, or delete line ${e.line} and write the call with the class's name in front.` : `A static import names a class and then its member, \`import static java.lang.Math.max;\`: \`${pkg}\` is a package. Name the class, or delete line ${e.line}.`;
	const uses = usesOf(text, name);
	const usedAt = uses.length ? `line${uses.length === 1 ? "" : "s"} ${uses.slice(0, 6).join(", ")}${uses.length > 6 ? ", …" : ""}` : "";
	const noPkg = /^package ([\w.]+) does not exist$/.exec(e.message);
	if (noPkg) {
		const library = /^org\.(?:junit|mockito)\b/.test(noPkg[1]!) ? failureHelp(e.message) : undefined;
		if (library) return library;
		return `No dependency of this build provides \`${noPkg[1]}\`. Delete line ${e.line}${uses.length ? `, and write the code using \`${name}\` (${usedAt}) with the JDK or a dependency the project already has` : `: nothing else in the file uses \`${name}\``}. A new dependency would have to be downloaded into the build first.`;
	}
	if (!/^cannot find symbol$/.test(e.message)) return undefined;
	// A standard class in the wrong package, or a near name of one (`java.util.Match`), has its own rule.
	if (!libraryClasses(ws, name).length && !(ws && declaredType(ws, name)) && ((jdkClassFq(name) && !jdkClassFq(name)!.startsWith(`${pkg}.`)) || nearJdkClass(name, pkg) || nearJdkClass(name))) return undefined;
	const other = importedElsewhere(ws, name, e.path);
	if (other && other.name !== `${pkg}.${name}`) return `There is no \`${name}\` in ${pkg}; ${other.file}.java imports it as \`${other.name}\`: line ${e.line} becomes \`import ${other.name};\`.`;
	// The class exists in a dependency, in another package (`xssf.usermodel.SXSSFWorkbook` is `xssf.streaming`).
	const lib = libraryClasses(ws, name, pkg);
	if (lib.length === 1) return `There is no \`${name}\` in ${pkg}; the dependency has it as \`${lib[0]}\`: line ${e.line} becomes \`import ${lib[0]};\`.`;
	if (lib.length > 1) return `There is no \`${name}\` in ${pkg}; the dependencies have ${listFq(lib)}: import the one you mean.`;
	const none = ws?.libraryComplete ? " (no dependency has a class of that name)" : "";
	if (!uses.length) return `There is no class \`${name}\` in ${pkg} on this build's classpath${none}, and nothing in this file uses it: delete line ${e.line}.`;
	return `There is no class \`${name}\` in ${pkg} on this build's classpath${none}, and this file uses it at ${usedAt}. ${none ? "Write those lines with a type that exists" : "Find the class's real package before using it, or write those lines without it"}.`;
}

/** A line's string literals with each escape Java does not have corrected: an odd run of 3+ backslashes loses one
 *  (an escape written once too often), a single backslash in a regex call's string is doubled (the regex's own escape),
 *  and elsewhere a single one is dropped. undefined when the line has no such escape. */
export function escapeFix(src: string): { line: string; bad: string[]; regex: boolean } | undefined {
	const regex = /\b(?:Pattern\s*\.\s*compile|matches|replaceAll|replaceFirst|split)\s*\(/.test(src);
	const bad: string[] = [];
	const line = src.replace(/"(?:\\.|[^"\\\n])*"/g, (lit) =>
		lit.replace(/(\\+)([^\\])/g, (all, run: string, ch: string, at: number) => {
			// `\u` begins a character's number, four digits long: in `"C:\users"` it is a folder, so every backslash there is a real one.
			const badUnicode = (s: string) => /(?:^|[^\\])(?:\\\\)*\\u(?![0-9a-fA-F]{4})/.test(s);
			if (run.length % 2 && (ch === "u" ? badUnicode(lit.slice(at)) : badUnicode(lit))) { bad.push(`\\${ch}`); return `\\${run}${ch}`; }
			// In a regex string a single `\s` or `\b` compiles, but it is a space or a backspace, not the regex's class or
			// boundary. The corrected line doubles them too, as the hint's own rule says (nemotron adv-v10-plan-r28 T32: the
			// line kept `\s` single next to `\\[`, and the model's repair doubled some escapes and missed others).
			if (regex && run.length === 1 && /[sb]/.test(ch)) return `\\\\${ch}`;
			if (run.length % 2 === 0 || /[btnfrs"'0-7u]/.test(ch)) return all;
			bad.push(`\\${ch}`);
			if (run.length >= 3) return `${run.slice(1)}${ch}`;
			return regex ? `\\\\${ch}` : ch;
		}));
	return bad.length ? { line, bad, regex } : undefined;
}

const NATURAL_ORDER = /(?:\(\s*(?:java\.util\.)?Comparator\s*<[^()]*>\s*\)\s*)?(?:java\.util\.)?\bComparator\s*(?:\.\s*super\s*)?\.\s*(?:<[^()]*>\s*)?(natural|reverse)Order\s*\(\s*\)/;

/** `Comparator.naturalOrder()` for a class of the project that has no order of its own. javac reports it four ways, by how the
 *  call is spelled, and none says what to write (nemotron adv-focus-r27 T5-T29: 24 builds cycling through the four). The
 *  line is given as certain only where the code itself says the rows keep their order (`NONE`). */
function naturalOrderHint(msg: string, e: BuildError, src: string, text: string | undefined, at: string): string | undefined {
	const call = NATURAL_ORDER.exec(src);
	if (!call || !text) return undefined;
	const said = `${msg} ${Object.values(e.detail).join(" ")}`;
	if (!/java\.lang\.Comparable|not an enclosing class: (?:java\.util\.)?Comparator|cannot be converted to (?:java\.util\.)?Comparator</.test(said)
		&& !(/^method \w+Order in interface java\.util\.Comparator/.test(msg))) return undefined;
	const code = blankStringsAndComments(text).split("\n");
	const near = [src, ...code.slice(Math.max(0, e.line - 12), e.line - 1).reverse()];
	const types = [/equality constraints:\s*([\w.$]+)/.exec(said)?.[1], /Comparator<([\w.$]+)>\s*$/.exec(msg)?.[1], /type argument ([\w.$]+) does not/.exec(said)?.[1], ...near.map((l) => /Comparator\s*<\s*([\w.]+)\s*>/.exec(l)?.[1])];
	const type = types.filter((t): t is string => !!t).map((t) => t.split(".").pop()!).find((t) => new RegExp(`\\b(?:class|record|enum)\\s+${t}\\b`).test(code.join("\n")));
	if (!type) return undefined;
	const why = `\`${type}\` has no order of its own (it does not implement \`Comparable\`), so no spelling of \`${call[1]}Order()\` works for it.`;
	// Only where a lambda stands alone: returned, assigned, or the one argument of a sort.
	const rest = src.slice(call.index + call[0].length);
	const alone = /(?:\breturn\s+|=\s*|\.sort\(\s*)$/.test(src.slice(0, call.index)) && /^\s*\)?\s*;\s*(?:\/\/.*)?$/.test(rest) && !/\bvar\s/.test(src);
	const fixed = alone ? src.replace(call[0], "(left, right) -> 0").replace(/;\s*\/\/.*$/, ";") : undefined;
	const start = code.slice(0, e.line - 1).map((l, i) => ({ l, i })).reverse().slice(0, 6);
	const label = start.find(({ l }) => /^\s*(?:case\s+)?"?[A-Z][A-Z_]*\b"?\s*(?:\([^)]*\))?\s*(?:\{|->|:)/.test(l))?.l;
	if (fixed && label && /\b(?:NONE|UNSORTED|INPUT|ORIGINAL|AS_IS)(?:_ORDER)?\b/.test(label)) return `${why} This is the choice that does not sort, so it keeps the rows as they are: ${at} becomes ${quote(fixed.trim(), 200)}.`;
	const field = classMembers(text, type)?.fields[0]?.split(/\s+/).pop();
	return `${why} To keep the rows in the order they are, ${fixed ? `write ${quote(fixed.trim(), 200)}` : "do not sort, or use `(left, right) -> 0`"}; to sort them, name what to sort by: \`Comparator.comparing((${type} r) -> r.${field ?? "<field>"})\`.`;
}

/** Members misremembered on standard types, where the corrected line is certain. */
function standardMemberHint(method: string, loc: string, src: string, at: string): string | undefined {
	// `java.io.PrintStream.setOut(ps)` (nemotron adv-focus-r31, four builds, answered with the methods PrintStream has).
	const std = /^set(?:Out|Err|In)$/.test(method) && /\b(?:Print|Input|Output)Stream$/.test(loc) ? new RegExp(`(?<![\\w.])\\w+(?:\\s*\\.\\s*\\w+)*\\s*\\.\\s*${method}\\s*\\(`).exec(src) : null;
	if (std) return `\`${method}\` is a method of \`System\`, not of \`${loc.split(/[.\s]/).pop()}\`: ${at} becomes ${quote(src.replace(std[0], `System.${method}(`), 200)}.`;
	// `Comparator.naturalOrder().ignoreCase()` (nemotron adv-v10-plan-r20, three builds): no such method; the
	// case-insensitive order is `String.CASE_INSENSITIVE_ORDER`.
	if (/^(?:ignoreCase|caseInsensitive|ignoringCase)$/.test(method) && /Comparator/.test(loc)) {
		const order = /Comparator\s*\.\s*(?:<\s*String\s*>\s*)?naturalOrder\s*\(\s*\)\s*\.\s*\w+\s*\(\s*\)/.exec(src);
		if (order) return `Comparator has no \`${method}()\`; the case-insensitive order of strings is \`String.CASE_INSENSITIVE_ORDER\`: ${at} becomes ${quote(src.replace(order[0], "String.CASE_INSENSITIVE_ORDER"), 200)}.`;
	}
	if (method === "ignoringCase" && /Comparator/.test(loc)) {
		const code = blankStringsAndComments(src);
		const call = code.search(/\bComparator\s*\.\s*comparing\s*\(/);
		const open = call >= 0 ? code.indexOf("(", call) : -1;
		const close = open >= 0 ? closeParen(code, open) : -1;
		const tail = close >= 0 ? /^\s*\.\s*ignoringCase\s*\(\s*\)/.exec(src.slice(close + 1)) : null;
		const fixed = tail ? `${src.slice(0, close)}, String.CASE_INSENSITIVE_ORDER)${src.slice(close + 1 + tail[0].length)}` : undefined;
		return `Comparator has no \`ignoringCase()\`. Pass the case-insensitive order as \`comparing\`'s second argument${fixed ? `: ${at} becomes ${quote(fixed, 200)}` : ": `Comparator.comparing(key, String.CASE_INSENSITIVE_ORDER)`"}.`;
	}
	if (method === "getExtension" && /java\.nio\.file\.Path/.test(loc)) {
		const m = /\b(?:Paths\s*\.\s*get|Path\s*\.\s*of)\s*\(\s*(\w+)\s*\)\s*\.\s*getExtension\s*\(\s*\)/.exec(src);
		const fixed = m ? src.replace(m[0], `${m[1]}.substring(${m[1]}.lastIndexOf('.') + 1)`) : undefined;
		return `Path has no \`getExtension()\` in this JDK. Take the text after the last \`.\` of the file name${fixed ? `: ${at} becomes ${quote(fixed, 200)} (it is the whole name when there is no \`.\`)` : ": `name.substring(name.lastIndexOf('.') + 1)`"}.`;
	}
	return undefined;
}

/** The hint for one error, or undefined when no rule can tell what it means. */
function hintFor(e: BuildError, text: string | undefined, all: BuildError[], ws?: Workspace): string | undefined {
	const lines = text?.replace(/\r\n/g, "\n").split("\n");
	const src = lines?.[e.line - 1] ?? "";
	const at = (n: number) => `line ${n}`;
	const msg = e.message;

	// An escape Java does not have (nemotron adv-v10-plan-r20: `"^([0-9.\\\,]+)…"`, three backslashes before a comma).
	if (msg === "illegal escape character") {
		const fixed = escapeFix(src);
		if (fixed) return `${at(e.line)} has a backslash escape Java does not have (${fixed.bad.map((b) => `\`${b}\``).join(", ")}). Replace the line with ${quote(fixed.line, 220)}.${fixed.regex ? " In a regex string a backslash the regex needs is written `\\\\`." : ""}`;
	}
	// Parse errors: javac names the token it wanted, not the mistake. Read the line.
	if (/^'[;(){}\[\]]' expected$|^<identifier> expected$|^illegal start of (?:expression|type)$|^not a statement$/.test(msg)) {
		const elseCond = /^(\s*\}?\s*else\s+)(?!if\b|\{)(.+?)\s*\{\s*$/.exec(src);
		if (elseCond) {
			const cond = elseCond[2]!.replace(/^\((.*)\)$/, "$1");
			return `\`else\` is followed by a condition, which Java does not allow. Write it as \`else if (…)\`: ${at(e.line)} becomes ${quote(`${elseCond[1]}if (${cond}) {`)}.`;
		}
		const bareIf = /^(\s*\}?\s*(?:else\s+)?)(if|while|for|switch)\s+(?!\()(.+?)\s*\{\s*$/.exec(src);
		if (bareIf) return `\`${bareIf[2]}\` needs its condition in parentheses: ${at(e.line)} becomes ${quote(`${bareIf[1]}${bareIf[2]} (${bareIf[3]}) {`)}.`;
		// `public static void main old(String[] args) {`: a leftover the model named in two words (nemotron adv-focus-r1: 36 turns
		// on it, with "rewrite the line" for a hint).
		const two = msg === "'(' expected" ? /^(\s*(?:(?:public|private|protected|static|final|abstract|synchronized)\s+)*(?:[\w.]+(?:<[^()]*>)?(?:\[\])*)\s+)(\w+)\s+(\w+)(\s*\(.*\{\s*)$/.exec(src) : null;
		if (two && !/^\s*(?:new|return|else|throw)\b/.test(src)) {
			let close = e.line;
			while (close < lines!.length && !lines![close]!.trim()) close++;
			const name = `\`${two[2]} ${two[3]}\` on ${at(e.line)} is two words, and a method name is one.`;
			if (/^\s*}\s*$/.test(lines![close] ?? "")) return `${name} The method is empty, so nothing needs it: delete lines ${e.line}-${close + 1} with replace_lines (start_line ${e.line}, end_line ${close + 1}, new_text "").`;
			return `${name} ${at(e.line).replace(/^l/, "L")} becomes ${quote(`${two[1]}${two[2]}${two[3]![0]!.toUpperCase()}${two[3]!.slice(1)}${two[4]}`, 200)}.`;
		}
		if (text) {
			const braces = braceFacts(text);
			const methods = methodsOf(text);
			// A method declared where only statements may stand: the method above it was never closed.
			const nested = methods.find((m) => m.line <= e.line && m.line >= e.line - 1 && (braces.depthAt[m.line] ?? 0) >= 2);
			if (nested && /illegal start of expression|';' expected/.test(msg)) {
				const outer = [...methods].reverse().find((m) => m.line < nested.line);
				return `${at(nested.line)} declares method \`${nested.name}\` inside another method${outer ? ` (\`${outer.name}\`, line ${outer.line})` : ""}: the \`}\` that closes the method above it is missing. Add it before line ${nested.line}.`;
			}
		}
		const rest = leftoverTail(src);
		if (rest) return `${at(e.line)} is a complete statement followed by leftover text, ${quote(rest.tail, 60)}, which closes brackets it never opened (what is left of an edit that matched only part of the line). Delete the leftover: replace the line with ${quote(rest.fixed, 200)}.`;
		const paren = parenFix(src);
		if (paren) return paren.extra ? `${at(e.line)} has one \`)\` too many (column ${paren.column}). Replace the line with: ${quote(paren.fixed, 200)}.` : `${at(e.line)} has one \`)\` too few. Replace the line with: ${quote(paren.fixed, 200)}.`;
		if (msg === "';' expected") {
			const t = src.replace(/\/\/.*$/, "").trimEnd();
			if (t && !/[;{},(]$/.test(t) && !/^\s*@/.test(t) && e.column >= t.length) return `${at(e.line)} ends without a \`;\`: ${quote(t)} needs \`;\` at the end.`;
		}
		if (src) {
			const col = Math.max(1, Math.min(e.column, src.length));
			const here = src.slice(col - 1, col + 24).trim();
			return `javac stopped at column ${e.column} of ${at(e.line)}${here ? `, at ${quote(here, 30)}` : ""}: ${quote(src)}. The code before that point on the line is not a complete statement or expression; rewrite the line, not the lines around it.`;
		}
		return undefined;
	}
	if (msg === "'else' without 'if'") {
		const earlier = all.find((o) => o.path === e.path && o.line < e.line);
		if (earlier) return `This follows from the error on line ${earlier.line}; fixing that line removes it.`;
		const prev = lines?.slice(Math.max(0, e.line - 6), e.line - 1).map((l, i) => ({ l, n: e.line - 5 + i })).reverse().find(({ l }) => /\bif\s*\(.*\)\s*;\s*$/.test(l));
		if (prev) return `${at(prev.n)} ends its \`if (…)\` with \`;\`, which ends the if there: remove that \`;\`.`;
		return `The \`else\` on ${at(e.line)} has no \`if\` right before it: a \`}\` or \`;\` between them ends the if early. Check the braces just above it.`;
	}
	// Java 21+ reads code after an early-closed class as an "implicitly declared class": those errors are follow-ons.
	if (/^implicitly declared class/.test(msg)) {
		const cause = all.find((o) => o.path === e.path && /^class, interface, enum, or record expected$/.test(o.message));
		if (cause) return `This follows from line ${cause.line} (code outside the class: the class closed early); fixing that removes this error on line ${e.line} too.`;
	}
	if (/^class, interface, enum, or record expected$/.test(msg) && text) {
		const close = firstTopLevelClose(text);
		const extra = extraBraceLine(text);
		if (extra) {
			const ls = text.replace(/\r\n/g, "\n").split("\n");
			const prev = ls.slice(0, extra - 1).map((l, i) => ({ l, n: i + 1 })).reverse().find(({ l }) => l.trim());
			// A lone `}` names no place for edit_file; the line above it does.
			const viaEdit = prev ? ` (or edit_file with old_text the two lines ${prev.n} and ${extra}, \`${prev.l.trim()}\` and \`}\`, and new_text line ${prev.n} alone)` : "";
			return `${at(e.line)} is outside the class: the class closed early, at line ${close}. The extra \`}\` is line ${extra}: delete that line with replace_lines (start_line ${extra}, end_line ${extra}, new_text "")${viaEdit}.`;
		}
		return `${at(e.line)} is outside the class${close ? `: the class already closed at line ${close}` : ""}. An extra \`}\` above it ends the class early; remove one \`}\` before line ${e.line}, or move the code inside the class.`;
	}
	if (/^reached end of file while parsing$/.test(msg) && text) {
		const { unclosed } = braceFacts(text);
		const comment = all.find((o) => o.path === e.path && o.message === "unclosed comment");
		if (comment) return `This follows from line ${comment.line}: its \`/*\` has no \`*/\`, so the rest of the file is read as a comment.`;
		return unclosed.length ? `The file opens ${unclosed.length} more \`{\` than it closes; the last unclosed one is at line ${unclosed.at(-1)}. Add the missing \`}\`.` : "The file ends inside a statement: add the missing closing `}`.";
	}
	const text2 = msg === "unclosed character literal" ? quotedAsText(src) : undefined;
	if (text2) return `Single quotes hold one character in Java; longer text takes double quotes. ${at(e.line)} becomes \`${text2}\`.`;
	if (/^unclosed (?:string|character) literal$/.test(msg)) return `${at(e.line)} opens a quote it never closes: ${quote(src)}. Close it on the same line.`;

	const shape = lambdaShapeHint(msg, e.line, src, ws?.files ?? []);
	if (shape) return shape;

	// Types and values.
	// A String-returning lambda given to comparingDouble/Long/Int: the key is a String, so it is `Comparator.comparing`.
	// javac says "bad return type … String cannot be converted to double" or "cannot infer type-variable(s) T" (r16 T5–T10).
	const strKey = /^incompatible types: (?:bad return type in lambda expression|cannot infer type-variable\(s\).*)$/.test(msg) ? /(?:java\.lang\.)?String cannot be converted to (double|long|int)/.exec(e.detail.cause ?? "") : null;
	if (strKey && /\bcomparing(?:Double|Long|Int)\s*\(/.test(src)) {
		let fixed = src.replace(/\bcomparing(?:Double|Long|Int)\s*\(/, "comparing(");
		const typed = /\.reversed\(\)/.test(fixed) ? typeLambdaParam(fixed, text) : undefined;
		if (typed) fixed = typed;
		return `The lambda on ${at(e.line)} returns a String, and \`comparingDouble\`/\`comparingLong\`/\`comparingInt\` need a number. A String key takes \`Comparator.comparing\`: ${at(e.line)} becomes ${quote(fixed, 200)}.`;
	}
	const lossy = /^incompatible types: possible lossy conversion from (\w+) to (\w+)$/.exec(msg) ?? (/^incompatible types: bad return type in lambda expression$/.test(msg) ? /possible lossy conversion from (\w+) to (\w+)/.exec(e.detail.cause ?? "") : null);
	if (lossy) {
		const [, from, to] = lossy;
		const hint = text ? numberTypeHint(from!, to!, e, text, ws?.files ?? []) : undefined;
		if (hint) return hint;
	}
	const boxedKey = /^incompatible types: bad return type in lambda expression$/.test(msg) ? /(java\.lang\.\w+) cannot be converted to (\w+)/.exec(e.detail.cause ?? "") : null;
	const key = boxedKey && ((text && numberTypeHint(boxedKey[1]!.replace(/^java\.lang\./, ""), boxedKey[2]!, e, text, ws?.files ?? [])) || numberConversion(boxedKey[1]!, boxedKey[2]!, src, at(e.line)));
	if (key) return key;
	const order = naturalOrderHint(msg, e, src, text, at(e.line));
	if (order) return order;
	// A generic value whose type argument differs from the variable's (`header = Arrays.asList(cells)` with `cells` a
	// String[] and `header` a List<String[]>; nemotron ab2-minimal-r2 seq 90/99). The variable's declaration is the
	// place to change, and a cast is not: javac says "inference variable T has incompatible bounds" with the two types
	// on the next lines, or "List<String> cannot be converted to List<String[]>" once the model adds a cast.
	const bounds = /^incompatible types: inference variable \w+ has incompatible bounds$/.test(msg) ? /equality constraints:\s*(\S+?),?\s+(?:lower|upper) bounds:\s*(\S+?),?(?:\s|$)/.exec(e.detail.cause ?? "") : null;
	const genericConv = /^incompatible types: ([\w.]+)<(.+)> cannot be converted to ([\w.]+)<(.+)>$/.exec(msg);
	const typeArgs = bounds ? { want: bounds[1]!, got: bounds[2]! } : genericConv && simpleType(genericConv[1]!) === simpleType(genericConv[3]!) ? { want: genericConv[4]!, got: genericConv[2]! } : undefined;
	if (typeArgs && text) {
		const hint = retargetDeclaration(e.line, text, simpleType(typeArgs.want), simpleType(typeArgs.got));
		if (hint) return hint;
	}
	const conv = /^incompatible types: (.+) cannot be converted to (.+)$/.exec(msg);
	if (conv && conv[1] === "void") {
		const call = /([\w.]+)\s*\([^()]*\)\s*;?\s*$/.exec(src)?.[1];
		if (call === "System.setOut" || call === "System.setErr") {
			const stream = call === "System.setOut" ? "System.out" : "System.err";
			return `\`${call}(…)\` returns nothing (void), so its result cannot be assigned. Keep the old stream first, then set the new one: \`java.io.PrintStream old = ${stream};\` and \`${call}(…);\` as two statements; restore with \`${call}(old);\`.`;
		}
		return `${call ? `\`${call}(…)\`` : "The call on this line"} returns nothing (void), so its result cannot be assigned to a \`${conv[2]}\`. Call it as its own statement and get the value another way.`;
	}
	if (conv && text) {
		const ctor = /\bnew\s+(\w+)\s*\(/.exec(src);
		const arg = ctor ? argumentAt(src, ctor[1]!, e.column) : undefined;
		const members = ctor ? classMembers(text, ctor[1]!) : undefined;
		if (ctor && arg && members?.ctors.length) {
			const param = members.ctors.map((c) => c[arg.index - 1]).find(Boolean);
			if (param) return `Argument ${arg.index} of \`new ${ctor[1]}(…)\` on ${at(e.line)} is \`${arg.text}\`, a \`${conv[1]}\`; ${ctor[1]}'s parameter ${arg.index} is \`${param}\` (in order: ${members.ctors[0]!.join(", ")}). Either the wrong value is in that place, or ${ctor[1]} should keep a \`${conv[1]}\` there: then change its declaration.`;
		}
	}
	if (conv) {
		const box = conv[1]!.replace(/^java\.lang\./, "");
		const receiver = text && BOXES[box] && !/\(\s*(?:int|long|float|short|byte)\s*\)/.test(src) ? numberTypeHint(box, conv[2]!.replace(/^java\.lang\./, ""), e, text, ws?.files ?? []) : undefined;
		const number = receiver ?? numberConversion(conv[1]!, conv[2]!, src, at(e.line));
		if (number) return number;
		// A cast between two classes that share nothing: the compiler knows the value can never be the other one.
		const to = conv[2]!.replace(/<.*$/, "").split(".").pop()!;
		if (/^\w+$/.test(to) && new RegExp(`\\(\\s*(?:[\\w.]+\\.)?${to}\\b[^()]*\\)\\s*[\\w(]`).test(src)) return `${at(e.line)} casts a \`${conv[1]}\` to \`${conv[2]}\`, and no \`${conv[1]}\` can ever be one. The line as it is now fails: ${quote(src)}. Take the value where it is a \`${conv[2]}\`: catch or declare it as that type, or check \`x instanceof ${to}\` on a more general type first.`;
		const list = /^(?:java\.util\.)?(?:\w*List|\w*Set|Collection|\w*Map|Optional)<(.+)>$|^(.+)\[\]$/.exec(conv[1]!);
		if (list && !/[<[]/.test(conv[2]!) && !/^(?:java\.lang\.)?(?:Object|Iterable)$/.test(conv[2]!)) return `${at(e.line)} gives a \`${conv[1]}\`, which can hold none, one or several values, where one \`${conv[2]}\` is needed: ${quote(src)}. What the line is to do with several of them is the request's to say: go over them with a loop and do it for each, or work out the one value from all of them.`;
		return `${at(e.line)} gives a \`${conv[1]}\` where \`${conv[2]}\` is needed. The line as it is now fails: ${quote(src)}. Change the value it passes, or the type it is stored in.`;
	}
	if (msg === "missing return statement") return `The method ending at ${at(e.line)} can reach its end without returning a value. Add a \`return …;\` before that \`}\`, or throw on the path that has no value.`;
	const unreported = /^unreported exception ([\w.]+); must be caught or declared to be thrown$/.exec(msg);
	if (unreported) {
		const ex = unreported[1]!;
		const lambdaAt = (n: number) => /->/.test(lines?.[n - 1] ?? "") || (lines ?? []).slice(Math.max(0, n - 4), n - 1).some((l) => /->\s*\{?\s*$/.test(l));
		if (lambdaAt(e.line)) return `${at(e.line)} calls code that throws ${ex} inside a lambda, and a lambda cannot pass a checked exception on: catch it inside the lambda (\`try { … } catch (${ex} e) { throw new RuntimeException(e); }\`).`;
		// Name the method to change and give its corrected line: "the enclosing method" sent r16 T11 to the callee,
		// whose `throws` it removed.
		const encl = text ? enclosingMethod(text, e.line) : undefined;
		const declLine = encl ? lines?.[encl.line - 1] : undefined;
		// Every exception this build reports in the method goes into the one declaration: a line for each of them alone
		// was a different version of the same line, and the last one applied undid the others.
		const thrown = encl ? all.flatMap((o) => { const x = o.path === e.path && !lambdaAt(o.line) ? /^unreported exception ([\w.]+);/.exec(o.message)?.[1] : undefined; return x && enclosingMethod(text!, o.line)?.line === encl.line ? [{ ex: x, line: o.line }] : []; }) : [];
		const short = (x: string) => (text && new RegExp(`^\\s*import\\s+${x.replace(/\./g, "\\.")}\\s*;`, "m").test(text) ? x.split(".").pop()! : x);
		const names = [...new Set(thrown.map((t) => t.ex))];
		const calls = [...new Set(thrown.map((t) => t.line))];
		const simple = names.map(short).join(", ");
		const who = calls.length > 1 ? `The calls on lines ${calls.join(", ")} can throw ${names.join(", ")}, and they sit` : `The call on ${at(e.line)} can throw ${names.join(", ")}, and it sits`;
		// Others call it: a declaration that throws more breaks them, and it may be one the request wants kept (nemotron
		// excel-focus-r3: the harness added two exceptions to the project's public `read()`, and six turns went on the rest).
		const used = encl && text && ws ? calledElsewhere(encl, e.path, text, ws) : undefined;
		if (used && encl) {
			const body = bodyOf(text!, encl.line);
			const declared = /\bthrows\s+([\w.]+)/.exec(lines!.slice(encl.line - 1, body?.open ?? encl.line).join(" "))?.[1];
			const wrap = declared && !/^(?:RuntimeException|Exception|Throwable)$/.test(declared) ? `throw e instanceof ${declared} ? (${declared}) e : new ${declared}(e);` : "throw new RuntimeException(e);";
			const start = `${who} in \`${encl.name}\` (line ${encl.line}), which ${used}. Its declaration stays as it is, so that this still compiles: handle the exception inside.`;
			return body && body.close > body.open + 1 && !body.constructor
				? `${start} Put \`try {\` below line ${body.open} and \`} catch (RuntimeException e) { throw e; } catch (Exception e) { ${wrap} }\` above line ${body.close}, the end of the method.`
				: `${start} Wrap the call in \`try { … } catch (Exception e) { ${wrap} }\`.`;
		}
		// A header over several lines takes its `throws` on the last one (solar excel-solar-r7: the one error left had no line).
		const opens = encl ? (/\{\s*$/.test(declLine ?? "") ? encl.line : bodyOf(text!, encl.line)?.open ?? encl.line) : 0;
		const header = lines?.[opens - 1];
		if (encl && header && names.length && /\)\s*\{\s*$/.test(header) && !/\bthrows\b/.test(header)) {
			const fixed = header.replace(/\)\s*\{\s*$/, `) throws ${simple} {`);
			return `${who} in \`${encl.name}\` (line ${encl.line}), which does not declare ${names.length > 1 ? "them" : "it"}. Line ${opens} becomes ${quote(fixed, 400)} (change only that line; the method it calls keeps its own \`throws\`).${calls.length === 1 && names.length === 1 ? ` Or wrap line ${e.line} in \`try { … } catch (${simple} e) { … }\`.` : ""}`;
		}
		if (encl && header && names.length && /\bthrows\b/.test(header) && /\{\s*$/.test(header)) {
			const fixed = header.replace(/\s*\{\s*$/, `, ${simple} {`);
			return `${who} in \`${encl.name}\` (line ${encl.line}), which does not declare ${names.length > 1 ? "them" : "it"}. Line ${opens} becomes ${quote(fixed, 400)}.`;
		}
		return `The call on ${at(e.line)} can throw ${ex}: add \`throws ${ex}\` to the enclosing method's signature, or wrap the call in \`try { … } catch (${ex} e) { … }\`.`;
	}
	const uninit = /^variable (\w+) might not have been initialized$/.exec(msg);
	if (uninit) {
		// The declaration above the use, named with its corrected line (nemotron adv-pkg-r40: "give it one where it is
		// declared" sent the model to add a second `rows` instead of giving the first one a value).
		const name = uninit[1]!;
		const decl = lines ? declarationOf(lines, name, e.line) : undefined;
		if (decl) {
			const value = /^(int|long|short|byte|double|float)$/.test(decl.type) ? "0" : decl.type === "boolean" ? "false" : decl.type === "char" ? "'\\0'" : "null";
			const fixed = decl.text.replace(new RegExp(`\\b${name}\\s*;`), `${name} = ${value};`);
			const sets = blankStringsAndComments(lines!.join("\n")).split("\n").flatMap((l, i) => (i + 1 > decl.line && i + 1 < e.line && new RegExp(`(?<![\\w.])${name}\\s*=(?!=)`).test(l) ? [i + 1] : []));
			return `\`${name}\` has no value on every path to ${at(e.line)}. Line ${decl.line} declares it. ${sets.length ? `It gets its value on line${sets.length === 1 ? "" : "s"} ${sets.slice(0, 4).join(", ")}, and a path that skips ${sets.length === 1 ? "it" : "them"} has none. Give it the right value on that path. Only if \`${value}\` is the right one there, change line ${decl.line} to ${quote(fixed, 200)}.` : `Nothing sets it before it is used: \`${value}\` would compile (${quote(fixed, 200)}) and be the value used, so give it the one it should have.`} Do not declare it a second time.`;
		}
		return `\`${name}\` has no value on every path to ${at(e.line)}: give it one where it is declared (\`= null\`, \`= 0\`), or assign it on every branch before this line.`;
	}
	const twice = /^variable (\w+) is already defined in (.+)$/.exec(msg);
	if (twice && lines) {
		// Declared above, given its value there, and declared again further down: what is left when options are parsed in a
		// new block and the old lines stay (adv-focus-r2: 22,000 characters of thought over three such lines).
		const name = twice[1]!;
		const first = lines.slice(0, e.line - 1).map((l, i) => ({ l, n: i + 1 })).reverse().find(({ l }) => new RegExp(`^\\s*(?:final\\s+)?\\w[\\w.<>\\[\\], ]*\\s${name}\\s*(?:=[^=]|;)`).test(l) && !/^\s*return\b/.test(l));
		const set = first && lines.slice(first.n, e.line - 1).findIndex((l) => new RegExp(`(?:^|[^.\\w])${name}\\s*=[^=]`).test(l));
		if (first && set !== undefined && set >= 0 && /;\s*$/.test(src)) {
			const said = `\`${name}\` is already declared on line ${first.n} and gets its value on line ${first.n + set + 1}`;
			const value = new RegExp(`\\b${name}\\s*=(?!=).*;\\s*$`).exec(src)?.[0].trim();
			// Which of the two is wanted is not in the text, unless they are the same line (nemotron adv-focus-r44 T8: the
			// second one was the fix, and this called it left over).
			return !value || first.l.trim() === src.trim()
				? `${said}, so ${at(e.line)} declares it again. Take ${at(e.line)} out (${quote(src.trim(), 120)}); the code after it then uses that value.`
				: `${said}, and ${at(e.line)} declares it again (${quote(src.trim(), 120)}). If the value on ${at(e.line)} is the one you want from there on, change ${at(e.line)} to ${quote(value, 200)}. If it is an older line that stayed, take it out.`;
		}
	}
	if (twice) {
		const again = new RegExp(`^(?:final\\s+)?(\\w[\\w.<>\\[\\], ]*?)\\s+(${twice[1]}\\s*=[^=].*;)$`).exec(src.trim());
		const before = lines ? variableDeclaration(blankStringsAndComments(lines.join("\n")).split("\n"), twice[1]!, e.line - 1) : undefined;
		const same = again && before && simpleType(before.type) === simpleType(again[1]!);
		return `\`${twice[1]}\` is declared twice in ${twice[2]}${before ? `, first on line ${before.line}` : ""}. ${same ? `If it is the same variable, change ${at(e.line)} to ${quote(again[2]!, 200)}; if it is another one, give it another name.` : `On ${at(e.line)} drop the type to reuse the existing variable, or give the new one another name.`}`;
	}
	const nonStatic = /^non-static (method|variable) (\S+?)(?:\(.*\))? cannot be referenced from a static context$/.exec(msg);
	if (nonStatic) return `\`${nonStatic[2]}\` is an instance ${nonStatic[1]} used from static code on ${at(e.line)}: declare it \`static\`, or use it through an instance.`;
	if (msg === "unreachable statement") return `${at(e.line)} comes after a \`return\`, \`break\`, \`continue\` or \`throw\`, so it can never run: move it before that statement or delete it.`;
	const deref = /^(\w+) cannot be dereferenced$/.exec(msg);
	if (deref) return `${at(e.line)} calls a method on ${/^[aeiou]/.test(deref[1]!) ? "an" : "a"} \`${deref[1]}\`, which is a primitive and has none.${/\.equals\s*\(/.test(src) ? " Compare two primitives with \`==\`." : /\.compareTo\s*\(/.test(src) ? ` Compare two of them with \`${boxOf(deref[1]!)}.compare(a, b)\`.` : ` The methods for it are static, on \`${boxOf(deref[1]!)}\`.`} If the value was meant to be an object, its declaration is what to change.`;
	const operand = /^bad operand types for binary operator '(.+)'$/.exec(msg);
	if (operand) return `${at(e.line)} applies \`${operand[1]}\` to types javac cannot combine${e.detail.first ? "" : ""}: ${quote(src)}. ${operandAdvice(operand[1]!, e.detail.cause)}`;
	if (/^cannot return a value from method whose result type is void$|^incompatible types: unexpected return value$/.test(msg)) return `The method around ${at(e.line)} is declared \`void\`, so it cannot return a value: change its return type, or return nothing.`;
	const applied = /^(?:method|constructor) (\w+) in (?:class|interface|enum|record) ([\w.<>]+) cannot be applied to given types/.exec(msg);
	if (applied && (e.detail.required || e.detail.found)) {
		// The project's own method: the call may be the newer of the two (nemotron adv-focus-r19 T41: it had just given the
		// call the parameters it needed, and "match the call to the declared parameters" sent it back).
		const owner = applied[2]!.replace(/<.*/, "").split(".").pop()!;
		const own = text && classRange(text, owner) ? text : ws?.files.find((f) => classOfFile(f.path) === owner)?.text;
		const found = own ? [...blankStringsAndComments(own).matchAll(new RegExp(`^[ \\t]*(?:[\\w.<>\\[\\],?@]+[ \\t]+)${applied[2]!.endsWith(applied[1]!) ? "*" : "+"}${applied[1]}[ \\t]*\\([^;{}]*\\)[^;{}]*\\{`, "gm"))].filter((d) => !/^\s*(?:return|new|else)\b/.test(d[0])) : [];
		if (own && found.length === 1) {
			const line = lineOf(own, found[0]!.index);
			return `${at(e.line)} passes (${e.detail.found ?? "?"}) to \`${applied[1]}\`, which ${own === text ? "" : `${owner}.java `}line ${line} declares with (${e.detail.required ?? "?"}): ${quote(own.split("\n")[line - 1]!.trim(), 200)}. Make the two agree: if the call has what the method now needs, change the declaration on line ${line} and what its body does with it; else correct the call.`;
		}
	}
	// `List.copyOf(args)` on an array: copyOf takes a collection.
	const copy = applied?.[1] === "copyOf" && /^[\w.$]+\[\]$/.test(e.detail.found ?? "") ? /\b(List|Set)\s*\.\s*copyOf\s*\(/.exec(src) : null;
	if (copy) return `\`${copy[1]}.copyOf\` takes a collection, and ${at(e.line)} passes an array. \`${copy[1]}.of\` takes an array: ${at(e.line)} becomes ${quote(src.replace(copy[0], `${copy[1]}.of(`), 200)}.`;
	if (applied && (e.detail.required || e.detail.found)) return `\`${applied[2]}.${applied[1]}\` takes (${e.detail.required ?? "?"}) but ${at(e.line)} passes (${e.detail.found ?? "?"}). ${/^(?:java|javax|org|com\.(?:sun|google|fasterxml))\./.test(applied[2]!) || !ws?.files.some((f) => classRange(f.text, applied[2]!.replace(/<.*/, "").split(".").pop()!)) ? "Match the call to the declared parameters." : "Make the two agree: the declaration is this project's own, so change it if the call has what is needed, else correct the call."}`;

	// `Owner::name` where `name` is a field of Owner, not a method (r16 T5: `RowData::filesize`).
	const plain = /^incompatible types: ([\w.$<>?, ]+) is not a functional interface/.exec(msg);
	if (plain) {
		const type = simpleType(plain[1]!);
		const call = text ? [...src.slice(0, Math.max(0, (e.column ?? src.length) - 1)).matchAll(/([\w.]*?)(\w+)\s*\(/g)].map((m) => m[2]!).reverse() : [];
		const own = text ? methodsOf(text).find((m) => call.includes(m.name) && new RegExp(`\\b${type}\\b`).test(m.params)) : undefined;
		return `${at(e.line)} passes a piece of code (a lambda or a \`Type::method\`) where a plain \`${type}\` is taken. Only a parameter whose type is an interface with one method, such as \`Function\`, takes code.${own ? ` The method called there is this file's own \`${own.name}(${own.params})\` (line ${own.line}).` : ""} Pass a \`${type}\` value, or call the method that takes code.`;
	}
	if (/^invalid method reference$/.test(msg) && text) {
		const ref = /^method (\w+)\(\)$/.exec(e.detail.symbol ?? "");
		const owner = /^class\s+([\w.$]+)/.exec(e.detail.location ?? "")?.[1]?.split(/[.$]/).pop();
		if (ref && owner && classMembers(text, owner)?.fields.includes(ref[1]!) && src.includes(`${owner}::${ref[1]}`)) {
			const v = owner[0]!.toLowerCase();
			const fixed = src.replace(`${owner}::${ref[1]}`, `(${owner} ${v}) -> ${v}.${ref[1]}`);
			return `\`${owner}::${ref[1]}\` names a method, and \`${ref[1]}\` is a field of ${owner}, not a method. Use a lambda with its type: ${at(e.line)} becomes ${quote(fixed, 200)}.`;
		}
	}

	// An import line naming what the classpath does not have.
	if (text && /^\s*import\s/.test(src)) {
		const imp = importHint(e, text, src, ws);
		if (imp) return imp;
	}
	const noPkg = /^package ([\w.]+) does not exist$/.exec(msg);
	// `Map.Entry` without the import: javac takes the class's name for a package (nemotron tiers-r10-java-billing: "No
	// dependency of this build provides `Map`").
	const asPackage = noPkg && /^[A-Z]\w*$/.test(noPkg[1]!) ? noPkg[1]! : undefined;
	if (asPackage) {
		const own = ws?.files.find((f) => new RegExp(`\\b(?:class|interface|record|enum)\\s+${asPackage}\\b`).test(blankStringsAndComments(f.text)));
		const jdk = jdkClassFq(asPackage);
		const library = libraryClasses(ws, asPackage);
		const pack = own ? /^\s*package\s+([\w.]+)\s*;/m.exec(own.text)?.[1] : undefined;
		const fq = own ? pack && `${pack}.${asPackage}` : jdk ?? (library.length === 1 ? library[0] : undefined);
		return `\`${asPackage}\` is a class this file does not import, so javac reads it as a package: ${fq ? `add \`import ${fq};\` with the other imports` : library.length ? `import the one that is meant: ${listFq(library)}` : "import it, or correct its name"}.`;
	}
	if (noPkg) return (/^org\.(?:junit|mockito)\b/.test(noPkg[1]!) ? failureHelp(msg) : undefined) ?? `No dependency of this build provides \`${noPkg[1]}\`: write ${at(e.line)} with the JDK or a dependency the project already has. A new dependency would have to be downloaded into the build first.`;
	const never = /^exception ([\w.]+) is never thrown in body of corresponding try statement$/.exec(msg);
	if (never) {
		const simple = never[1]!.split(".").pop();
		const end = text ? blockEnd(text, e.line) : undefined;
		return `Nothing in the try block throws \`${simple}\`, so javac refuses a catch for it. Delete the catch clause (${end ? `lines ${e.line}-${end}` : `from ${at(e.line)}`}${end ? ", keeping the `}` that closes the try" : ""}); if it is the try's only catch and there is no finally, remove the \`try {\` too and keep its body.`;
	}
	const privateAccess = /^(\w+)\((.*)\) has private access in ([\w.$]+)$/.exec(msg);
	if (privateAccess) {
		const [, m, , ownerFull] = privateAccess as unknown as [string, string, string, string];
		const owner = ownerFull.split(/[.$]/).pop()!;
		const other = staticDeclarer(ws, m, owner);
		if (other && src.includes(`${owner}.${m}(`)) return `\`${owner}.${m}\` is private; \`${other.owner}\` declares a \`${m}\` this file can call (${other.owner}.java line ${other.line}): ${at(e.line)} becomes ${quote(requalify(src, owner, other.owner, m), 200)}.`;
		const ownerText = ws?.files.find((f) => classOfFile(f.path) === owner)?.text;
		const decl = ownerText ? new RegExp(`\\bprivate\\b[^;{}=\\n(]*\\b${m}\\s*\\(`).exec(ownerText) : null;
		return `\`${m}\` is declared \`private\` in ${owner}${decl ? ` (${owner}.java line ${lineOf(ownerText!, decl.index)})` : ""}, so only ${owner} can call it: drop \`private\` there, or do the work in this file.`;
	}

	// Names.
	if (/^cannot find symbol$/.test(msg)) {
		const sym = e.detail.symbol ?? symbolAt(src, e.column) ?? "";
		const loc = e.detail.location ?? "";
		const pkg = packageUsedAsClass(`symbol: ${sym}`, `location: ${loc}`);
		if (pkg) return pkg;
		const asEnum = text ? enumUseHint(sym, src, text, at(e.line), /^variable \w+ of type (?:[\w$]+\.)*(\w+)$/.exec(loc)?.[1]) : undefined;
		if (asEnum) return asEnum;
		const call = /^method (\w+)\((.*)\)$/.exec(sym);
		if (call) {
			const std = standardMemberHint(call[1]!, loc, src, at(e.line));
			if (std) return std;
			// A list method on an array: `fields.get(i)` where `fields` is a `String[]`.
			const arr = /^variable (\w+) of type ([\w.$<>]+)\[\]$/.exec(loc)?.slice(1) ?? (() => {
				const v = new RegExp(`(?<![\\w.])(\\w+)\\.${call[1]}\\s*\\(`).exec(src)?.[1];
				const t = v && text ? new RegExp(`\\b([\\w.$<>]+)\\[\\]\\s+${v}\\b`).exec(blankStringsAndComments(text))?.[1] : undefined;
				return v && t ? [v, t] : undefined;
			})();
			if (arr && /^(?:get|size|length)$/.test(call[1]!)) {
				const fixed = arrayFix(src, arr[0]!);
				return `\`${arr[0]}\` is an array (\`${arr[1]!.split(".").pop()}[]\`), and arrays have no methods: an element is \`${arr[0]}[i]\` and the size is \`${arr[0]}.length\`${fixed ? `. ${at(e.line)} becomes ${quote(fixed, 200)}` : ""}.`;
			}
			// A static method called on the wrong workspace class (`ExcelReader.formatBytes` declared in Config).
			const owner = /^class\s+([\w.$]+)$/.exec(loc)?.[1]?.split(/[.$]/).pop();
			if (owner && owner !== classOfFile(e.path) && src.includes(`${owner}.${call[1]}`)) {
				const other = staticDeclarer(ws, call[1]!, owner);
				if (other) return `\`${owner}\` declares no \`${call[1]}\`; \`${other.owner}\` does (${other.owner}.java line ${other.line}): ${at(e.line)} becomes ${quote(requalify(src, owner, other.owner, call[1]!), 200)}.`;
			}
		}
		const cls = /^class (\w+)$/.exec(sym);
		if (cls) {
			// `java.util.Matcher` in full on the line: an import does not help it (nemotron adv-focus-r4 T5-T14: the import was
			// added, asked for again and taken out over ten turns, and the line stayed as it was).
			const inFull = /^package ([\w.]+)$/.exec(loc)?.[1];
			const imp = inFull && src.includes(`${inFull}.${cls[1]}`) ? [] : missingJdkImports(`cannot find symbol\nsymbol: class ${cls[1]}`);
			if (imp.length) return `\`${cls[1]}\` is a standard class that is not imported: add \`${imp[0]}\` with the other imports.`;
			const inPkg = /^package ([\w.]+)$/.exec(loc)?.[1];
			// A standard class qualified with the wrong package: `java.io.StringBuilder` is `java.lang.StringBuilder`.
			const jdk = inPkg ? jdkClassFq(cls[1]!) : undefined;
			if (jdk && jdk !== `${inPkg}.${cls[1]}` && src.includes(`${inPkg}.${cls[1]}`)) {
				const fixed = src.replace(new RegExp(`\\b${escapeRe(`${inPkg}.${cls[1]}`)}\\b`, "g"), jdk.startsWith("java.lang.") ? cls[1]! : jdk);
				return `\`${cls[1]}\` is \`${jdk}\`, not in ${inPkg}: ${at(e.line)} becomes ${quote(fixed, 200)}.`;
			}
			// A near name of a standard class: `java.util.regex.Match` is `Matcher` (r16 T5–T10 imported `Match`). Not
			// for a name a dependency or the workspace has: POI's `Sheet` is not `java.util.Set`.
			// r16's own line was `java.util.Match`: the class it means lives in another package.
			const known = libraryClasses(ws, cls[1]!).length > 0 || (ws ? declaredType(ws, cls[1]!) : false);
			const near = known ? undefined : nearJdkClass(cls[1]!, inPkg) ?? (inPkg ? nearJdkClass(cls[1]!) : undefined);
			if (near) {
				const simple = near.split(".").pop()!;
				const fixed = src.replace(new RegExp(`\\b${inPkg ? `${inPkg.replace(/\./g, "\\.")}\\.` : ""}${cls[1]}\\b`), inPkg ? near : simple);
				return `There is no class \`${cls[1]}\`${inPkg ? ` in ${inPkg}` : ""}; the standard class is \`${near}\`.${fixed !== src ? ` ${at(e.line)} becomes ${quote(fixed, 200)}.` : ""}${inPkg ? "" : ` Import it with \`import ${near};\`.`} Remove any \`import ${inPkg ?? "…"}.${cls[1]};\` line too.`;
			}
			// javac's location is the class it looked in: this file's own class for a bare name, another class for `W.Type`.
			const locClass = /^(?:class|interface|enum|record)\s+([\w.$]+)$/.exec(loc)?.[1];
			const self = classOfFile(e.path);
			const inSelf = !locClass || locClass.split(/[.$]/).includes(self);
			const qualifier = locClass && !inSelf ? locClass.split(/[.$]/).pop()! : undefined;
			if (qualifier && ws?.files.some((f) => classOfFile(f.path) === qualifier) && src.includes(`${qualifier}.${cls[1]}`)) {
				// `ExcelReader.Row` where Row is CsvReader's (hint corpus 22cad311dfbb).
				const nested = nestedOwner(ws, cls[1]!, e.path, src.replace(`${qualifier}.`, ""), all);
				const fixed = nested && nested.owner !== qualifier ? src.replace(new RegExp(`\\b${qualifier}\\.${cls[1]}\\b`, "g"), `${nested.owner}.${cls[1]}`) : undefined;
				return `\`${qualifier}\` has no nested type \`${cls[1]}\`${nested && nested.owner !== qualifier ? `; \`${nested.owner}\` declares it (${nested.owner}.java line ${nested.line}): ${at(e.line)} becomes ${quote(fixed!, 200)}` : `. ${nestedIn(ws, qualifier)} Use one that exists, or declare \`${cls[1]}\` in \`${qualifier}\``}.`;
			}
			if (!inPkg && inSelf) {
				// A type nested in another workspace class is named `Owner.Type` outside it.
				const nested = nestedOwner(ws, cls[1]!, e.path, src, all);
				const fixed = nested ? src.replace(new RegExp(`(?<![\\w.])${escapeRe(cls[1]!)}\\b`, "g"), `${nested.owner}.${cls[1]}`) : src;
				if (nested && fixed !== src) {
					return `\`${cls[1]}\` is declared inside \`${nested.owner}\` (${nested.owner}.java line ${nested.line}), so outside it the type is \`${nested.owner}.${cls[1]}\`: ${at(e.line)} becomes ${quote(fixed, 200)}.`;
				}
				const other = importedElsewhere(ws, cls[1]!, e.path);
				if (other) return `\`${cls[1]}\` is not imported in this file; ${other.file}.java imports it as \`${other.name}\`: add \`import ${other.name};\` with the other imports.`;
				const lib = libraryClasses(ws, cls[1]!);
				if (lib.length === 1) return `\`${cls[1]}\` is not imported in this file; the dependency has it as \`${lib[0]}\`: add \`import ${lib[0]};\` with the other imports.`;
				// One of them stands inside a class this file already works with.
				const inside = lib.filter((fq) => { const owner = /\.([A-Z]\w*)\.\w+$/.exec(fq)?.[1]; return owner && new RegExp(`(?<![\\w.])${owner}\\b`).test(text ?? ""); });
				if (inside.length === 1) { const name = inside[0]!.split(".").slice(-2).join("."); const fixed = src.replace(new RegExp(`(?<![\\w.])${escapeRe(cls[1]!)}\\b`, "g"), name); if (fixed !== src) return `\`${cls[1]}\` is a class inside \`${name.split(".")[0]}\`, which this file uses: its name is \`${name}\`. ${at(e.line)} becomes ${quote(fixed, 200)}.`; }
				if (lib.length > 1) return `\`${cls[1]}\` is not imported in this file; the dependencies have ${listFq(lib)}: import the one you mean.`;
				if (ws?.libraryComplete && !declaredType(ws, cls[1]!)) return `No dependency of this build and no file of this project declares a class \`${cls[1]}\`. If it is a JDK class, import it; otherwise ${at(e.line)} needs a type that exists.`;
			} else if (inPkg && ws?.libraryComplete && !libraryClasses(ws, cls[1]!).length && /^(?:org|com|net|io)\./.test(inPkg)) {
				return `No dependency of this build has a class \`${cls[1]}\`, in ${inPkg} or any other package: ${at(e.line)} needs a type that exists.`;
			}
			// A nested type a library class does not have (`Row.DataCellIterator`).
			const outer = /^(?:class|interface|enum)\s+([\w.]+)$/.exec(loc)?.[1];
			if (outer && ws?.libraryComplete && /^(?:org|com|net|io)\./.test(outer) && !libraryClasses(ws, cls[1]!).some((fq) => fq === `${outer}.${cls[1]}`)) {
				return `\`${outer.split(".").pop()}\` has no nested type \`${cls[1]}\`${libraryClasses(ws, cls[1]!).length ? `; the dependencies have ${listFq(libraryClasses(ws, cls[1]!))}` : ", and no dependency has a class of that name"}: ${at(e.line)} needs a type that exists.`;
			}
			return undefined;
		}
		// A lambda parameter javac typed as Object: the target type was lost, typically to `.reversed()` chained on
		// `Comparator.comparing…(r -> …)` (r16 T6–T9 were told to "declare filesize before this line").
		const lam = /^variable (\w+) of type (?:java\.lang\.)?Object$/.exec(loc);
		if (lam && new RegExp(`\\b${lam[1]}\\s*->`).test(src)) {
			const typed = typeLambdaParam(src, text, lam[1], all.filter((x) => x.path === e.path && x.line === e.line));
			const why = /\.reversed\(\)/.test(src) ? "`.reversed()` chained after it stops Java from inferring the lambda's parameter type" : "Java cannot infer the lambda's parameter type here";
			return `On ${at(e.line)} the lambda parameter \`${lam[1]}\` is typed Object: ${why}, so \`${lam[1]}\` has no members. Give the parameter its type${typed ? `: ${at(e.line)} becomes ${quote(typed, 200)}` : `, as \`(Type ${lam[1]}) -> …\``}.`;
		}
		// A member of a type: `location: variable row of type x.RowData` / `location: class x.RowData`.
		const owner = /^(?:variable \w+ of type|class)\s+([\w.$]+)/.exec(loc)?.[1]?.split(/[.$]/).pop();
		const field = /^variable (\w+)$/.exec(sym);
		if (field && owner && text && /^variable \w+ of type/.test(loc)) {
			const members = classMembers(text, owner);
			if (members) {
				// Every field of this class the build misses, so one edit adds them all (r13: three on lines 118-119).
				const missing = [...new Set(all.filter((x) => x.path === e.path && /^cannot find symbol/.test(x.message) && /^variable \w+$/.test(x.detail.symbol ?? "") && new RegExp(`of type [\\w.$]*\\b${owner}$`).test(x.detail.location ?? "")).map((x) => x.detail.symbol!.replace(/^variable /, "")))];
				const names = (missing.length ? missing : [field[1]!]).map((f) => `\`${f}\``).join(", ");
				const range = classRange(text, owner);
				const built = constructionLines(text, owner);
				const where = range ? ` (lines ${range.from}-${range.to})` : " (declared in this file)";
				const calls = built.length ? ` It is constructed at line${built.length === 1 ? "" : "s"} ${built.join(", ")}: a field set in the constructor is a new constructor parameter, so update ${built.length === 1 ? "that call" : "those calls"} in the same edit.` : "";
				return `\`${owner}\`${where} has no field${missing.length > 1 ? "s" : ""} ${names}; its fields are ${members.fields.map((f) => `\`${f}\``).join(", ") || "none"}. Use those, or add ${names} to ${owner}.${calls}`;
			}
		}
		const method = /^method (\w+)\((.*)\)$/.exec(sym);
		const inClass = /^class\s+([\w.$]+)/.exec(loc)?.[1]!.split(/[.$]/).pop();
		const fileClass = e.path.split("/").pop()!.replace(/\.java$/, "");
		// The file's own class, or one nested in it: a static method of the outer class serves both (nemotron adv-focus-r25
		// T9-T21: the call sat in `ThreadEstimator.RowCollector`, no hint was given, and the call was renamed for 13 turns).
		if (method && text && inClass && (inClass === fileClass || (classRange(text, inClass) && classRange(text, fileClass)))) {
			const own = methodsOf(text);
			const named = own.filter((m) => m.name === method[1]);
			const same = named.filter((m) => { const home = classAt(text, m.line); return !home || home === inClass || encloses(text, home, inClass); });
			if (named.length && !same.length) {
				const m = named[0]!;
				const home = classAt(text, m.line)!;
				const isStatic = /\bstatic\b/.test(text.split("\n")[m.line - 1] ?? "");
				return `\`${m.name}(${m.params})\` is declared in class \`${home}\` (line ${m.line}), so \`${inClass}\` cannot call it by its name alone: call it ${isStatic ? `as \`${home}.${m.name}(…)\`` : `on a \`${home}\` object`}. Do not declare a copy.`;
			}
			if (same.length) return `\`${method[1]}\` is declared here as ${same.map((m) => `\`${m.name}(${m.params})\` (line ${m.line})`).join(", ")}, but ${at(e.line)} calls it with (${method[2]}). Pass what it declares.`;
			// A method of the same arity whose parameter types are the call's argument types, in another order, and whose
			// name shares most words with it: the call meant that one (nemotron adv-v10-plan-r23 T14:
			// `parseExcelOutput(captured, seenUrls, allRows, path)` for `processExcelOutput(String, String, Set, List)`).
			// One that gives another type than the call needs is not what was meant (nemotron adv-focus-r43 T22: the call had
			// just been moved away from it for that reason).
			const reordered = reorderedCall(own, method[1]!, method[2]!, src);
			const needs = reordered && neededAt(text, src, method[1]!, e.line);
			const gives = reordered && resultOf(text, reordered.m);
			const meant = needs && gives && simpleType(needs) !== simpleType(gives) && !(NUMBERS.has(needs) && NUMBERS.has(gives)) ? undefined : reordered;
			if (meant) return `This file declares no \`${method[1]}\`; \`${meant.m.name}(${meant.m.params})\` at line ${meant.m.line} takes the same arguments${meant.reordered ? " in another order" : ""}. ${at(e.line)} becomes ${quote(meant.line, 200)}.`;
			const near = own.map((m) => ({ m, d: editDistance(m.name.toLowerCase(), method[1]!.toLowerCase()) })).filter((x) => x.d <= 2).sort((a, b) => a.d - b.d)[0];
			if (near) return `This file declares no \`${method[1]}\`; it has \`${near.m.name}(${near.m.params})\` at line ${near.m.line}. Call that, or declare \`${method[1]}\`.`;
			const arity = method[2]!.trim() ? method[2]!.split(",").length : 0;
			// Another class of the project declares it: call that one. A copy declared here would make the tests check the
			// copy, not the program (nemotron adv-v10-plan-r29 T29–T34: "This file declares no method `parseFilesize`:
			// declare it" while ThreadEstimator declared it static in the same package, and the model copied four methods
			// into the test).
			const there = elsewhereMethod(ws, method[1]!, arity, e.path, text);
			if (there) return there.isPrivate
				? `\`${there.cls}\` declares \`${there.decl}\` (${there.file} line ${there.line}), but it is private, so this file cannot call it. ${there.isStatic ? "Drop \`private\` there" : `Make it \`${there.decl.replace(/\bprivate\s+/, "static ")}\` there`} and call \`${there.cls}.${method[1]}(…)\` here; a copy declared in this file would be checked instead of ${there.cls}'s.`
				: !there.isStatic
					? `\`${there.cls}\` declares \`${there.decl}\` (${there.file} line ${there.line}) as an instance method: call it on a \`${there.cls}\` object. Do not declare a copy here.`
					: `\`${there.cls}\` declares \`${there.decl}\` (${there.file} line ${there.line}): call it as \`${there.cls}.${method[1]}(…)\`${src ? `; ${at(e.line)} becomes ${quote(src.trim().replace(new RegExp(`(^|[^\\w.])${method[1]}\\s*\\(`, "g"), `$1${there.cls}.${method[1]}(`), 200)}` : ""}. Do not declare a copy here: it would be checked instead of ${there.cls}'s.`;
			// A library's method called by its name alone: it needs its import, never a copy (nemotron tiers-r1 java-slug: "declare
			// it as `private static … assertTrue(boolean)`").
			const brought = libraryImport(Object.values(RULE_FILES) as unknown as RuleFile[], method[1]!, text);
			if (brought) return `\`${method[1]}\` is a library's method, and this file does not import it: add \`${brought}\` with the other imports.`;
			if (brought === false && isTestPath(e.path)) return `\`${method[1]}\` is a test library's method, and this file does not import it. Import it as the project's other tests do; do not declare it here.`;
			const fit = own.filter((m) => (m.params ? m.params.split(",").length : 0) === arity && m.name !== "main");
			// The declaration as the call uses it: `!m(…)` or `if (m(…))` wants a boolean, `T v = m(…)` a T; the class's
			// closing `}` is where it goes (nemotron adv-v10-plan-r22: "declare it (`private static … m(String)`)" left the
			// model replacing the calling line for six turns).
			const returns = returnTypeAt(src, method[1]!);
			const params = method[2]!.trim() ? method[2]!.split(",").map((t, i) => `${t.trim().replace(/^java\.lang\./, "")} ${["value", "second", "third", "fourth"][i] ?? `p${i + 1}`}`).join(", ") : "";
			const close = classCloseLine(text, e.path);
			// A lambda, a method reference or a type javac is still working out tells nothing about the parameters: a declaration
			// made from them is a made-up one (nemotron tiers-r10-java-billing wrote `groupingBy(Invoice invoice, Long aLong)`
			// after eleven such hints).
			if (/::|->|#|\?|-\[/.test(method[2]!)) return `Nothing this file can call by its bare name is called \`${method[1]}\`. A library's method needs its class in front (\`Class.${method[1]}(…)\`) and that class's import.${fit.length ? ` This file's own with ${arity} parameter${arity === 1 ? "" : "s"}: ${fit.slice(0, 5).map((m) => `\`${m.name}(${m.params})\` (line ${m.line})`).join(", ")}.` : ""}`;
			const decl = `private static ${returns ?? "…"} ${method[1]}(${params}) { … }`;
			const place = close ? ` Put it before the class's closing \`}\` at line ${close} (replace_lines ${close}-${close} with the method followed by \`}\`).` : "";
			return `This file declares no method \`${method[1]}\`, and neither does another class of the project. If the program needs it as a method of its own, declare it as \`${decl}\`${returns ? "" : " with the type line " + e.line + " needs"}.${place} Or call one that exists${fit.length ? ` — with ${arity} parameter${arity === 1 ? "" : "s"}: ${fit.slice(0, 5).map((m) => `\`${m.name}(${m.params})\` (line ${m.line})`).join(", ")}` : ""}.`;
		}
		// A method a JDK class does not have (review of r39: `pb.args(args)`, `proc.exitCode()`): name the real ones.
		const jdkCall = /^method (\w+)\((.*)\)$/.exec(sym);
		const onJdk = /^variable (\w+) of type ([\w.$]+)$/.exec(loc);
		if (jdkCall && onJdk && text) {
			const simple = onJdk[2]!.replace(/^.*\./, "");
			const imports = (lines ?? []).filter((l) => /^\s*import\s/.test(l));
			const fqn = resolveJdkType(simple, imports);
			const methods = fqn ? jdkMembers(fqn) : undefined;
			if (fqn && methods && !all.some((x) => x.path === e.path && /^class \w+/.test(x.message) && x.detail.symbol === simple)) {
				const wanted = jdkCall[2]!.trim() ? jdkCall[2]!.split(",").length : 0;
				const names = [...new Set(methods.map((m) => m.name))];
				const near = names.filter((n) => n !== jdkCall[1] && (levenshtein(n, jdkCall[1]!) <= 3 || (n.length >= 4 && jdkCall[1]!.length >= 4 && n.slice(0, 4) === jdkCall[1]!.slice(0, 4))));
				const sameArity = [...new Set(methods.filter((m) => m.params === wanted).map((m) => m.name))];
				const sig = (n: string) => { const ps = methods.find((m) => m.name === n && m.params === wanted) ?? methods.find((m) => m.name === n); return `${n}(${ps && ps.params > 0 ? "…" : ""})`; };
				const list = (sameArity.length ? sameArity : names).slice(0, 8);
				const needs = near[0] && needsFirst(fqn, near[0], onJdk[1]!, jdkCall[1]!, lines ?? [], e.line);
				if (needs) return `${at(e.line)}: ${simple} has no method \`${jdkCall[1]}\`. ${needs}`;
				const closest = near[0] ? ` Closest: \`${sig(near[0])}\`.` : "";
				return `${at(e.line)}: ${simple} has no method \`${jdkCall[1]}\`.${closest} Its public methods${sameArity.length ? ` taking ${wanted} argument${wanted === 1 ? "" : "s"}` : ""}: ${list.map((n) => `\`${sig(n)}\``).join(", ")}.`;
			}
		}
		const variable = /^variable (\w+)$/.exec(sym);
		// `row.lineNumber` where `row` is a String: javac's location names the variable and its type (nemotron
		// adv-v10-plan-r22: the hint said `lineNumber` was out of scope; the fix is that `row` is the wrong variable).
		const onVar = /^variable (\w+) of type ([\w.$<>[\], ?]+)$/.exec(loc);
		if (variable && text && onVar) {
			const type = onVar[2]!.replace(/^java\.(?:lang|util)\./, "");
			const owners = [...blankStringsAndComments(text).matchAll(/\b(?:class|record)\s+(\w+)/g)].map((m) => m[1]!).filter((c, i, a) => a.indexOf(c) === i && (classMembers(text, c)?.fields ?? []).includes(variable[1]!));
			const ownerLines = owners.map((c) => `\`${c}\` at line ${blankStringsAndComments(text).split("\n").findIndex((l) => new RegExp(`\\b(?:class|record)\\s+${c}\\b`).test(l)) + 1}`);
			return `\`${onVar[1]}\` on ${at(e.line)} is a \`${type}\`, and a ${type} has no \`${variable[1]}\`.${owners.length ? ` (${ownerLines.join(", ")} declare${owners.length === 1 ? "s" : ""} one.)` : ""} So \`${onVar[1]}.${variable[1]}\` does not exist: take the value from where this code has it.`;
		}
		if (variable && text) {
			// A capitalized name used as `X.MEMBER` is a class javac read as a variable because nothing imports it
			// (nemotron adv-v10-plan-r20: `CellType.STRING` got "declare `CellType` first" for four builds; it is POI's).
			const typeName = variable[1]!;
			if (/^[A-Z]/.test(typeName) && new RegExp(`(?<![\\w.])${escapeRe(typeName)}\\.\\w`).test(src) && !declaredNames(text).includes(typeName)) {
				const std = missingJdkImports(`cannot find symbol\nsymbol: class ${typeName}`);
				if (std.length) return `\`${typeName}\` is a standard class that is not imported: add \`${std[0]}\` with the other imports.`;
				const other = importedElsewhere(ws, typeName, e.path);
				if (other) return `\`${typeName}\` is a class this file does not import; ${other.file}.java imports it as \`${other.name}\`: add \`import ${other.name};\` with the other imports.`;
				const all = libraryClasses(ws, typeName);
				// Several dependency classes share the name: the one in a package this file already imports from.
				const imported = new Set([...text.matchAll(/^\s*import\s+([\w.]+)\.\w+\s*;/gm)].map((m) => m[1]!));
				const samePkg = all.filter((c) => imported.has(c.slice(0, c.lastIndexOf("."))));
				const lib = samePkg.length === 1 ? samePkg : all;
				if (lib.length === 1) return `\`${typeName}\` is a class this file does not import; the dependency has it as \`${lib[0]}\`: add \`import ${lib[0]};\` with the other imports.`;
				if (lib.length > 1) return `\`${typeName}\` is a class this file does not import; the dependencies have ${listFq(lib)}: import the one you mean.`;
			}
			// The file declaring the name elsewhere is a fact; a near name is only offered when it declares it nowhere, and
			// never for names too short for a distance to mean anything (`n` → `k`).
			const declaredHere = declaredNames(text).includes(variable[1]!);
			const near = declaredHere || variable[1]!.length < 3 ? undefined : declaredNames(text).map((n) => ({ n, d: editDistance(n.toLowerCase(), variable[1]!.toLowerCase()) })).filter((x) => x.d <= 2 && x.n !== variable[1]).sort((a, b) => a.d - b.d)[0];
			return near ? `\`${variable[1]}\` is not declared where ${at(e.line)} uses it; the file has \`${near.n}\`. Use that name, or declare \`${variable[1]}\` before this line.` : declaredOutside(text, variable[1]!, e.line);
		}
	}
	return undefined;
}

/** The line with each `'…'` of two or more characters written as a string: `indexOf('](')`. Undefined when it has none, or
 *  a quote is really left open (nemotron adv-focus-r9 T4-T8: the hint said "opens a quote it never closes" of a line whose
 *  quotes were closed, and the same line was sent back three times, then twice mangled). */
export function quotedAsText(line: string): string | undefined {
	let changed = false;
	const out = line.replace(/"(?:[^"\\]|\\.)*"|'((?:[^'\\]|\\.)+)'/g, (whole, inner: string | undefined) => {
		if (inner === undefined || /^(?:[^\\]|\\(?:[btnfrs"'\\]|u+[0-9a-fA-F]{4}|[0-7]{1,3}))$/.test(inner)) return whole;
		changed = true;
		return `"${inner.replace(/\\'/g, "'").replace(/(?<!\\)"/g, '\\"')}"`;
	});
	const rest = out.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)+'/g, "").replace(/\/\/.*$/, "");
	return changed && !/["'`]/.test(rest) && !out.includes("`") ? out.trim() : undefined;
}

/** Whether the correction of a line takes this other error of the line with it: the name javac misses is no longer on it,
 *  or the comparator whose type was lost has it back. */
function goneWith(e: BuildError, was: string, now: string): boolean {
	const name = /^(?:variable|class) (\w+)$/.exec(e.detail.symbol ?? "")?.[1];
	// `sortSpec.sortSize`: what is asked of the variable, not a variable of that name.
	const of = /^variable (\w+) of type /.exec(e.detail.location ?? "")?.[1];
	if (name && of) { const asked = new RegExp(`\\b${of}\\s*\\.\\s*${name}\\b`); return asked.test(was) && !asked.test(now); }
	if (name) { const has = (s: string) => new RegExp(`\\b${name}\\b`).test(blankStringsAndComments(s)); return has(was) && !has(now); }
	return /Comparator<java\.lang\.Object> cannot be converted to/.test(e.message) && /\(\w+ \w+\) ->/.test(now) && !/\(\w+ \w+\) ->/.test(was);
}

/** Hints for the first errors of a build, at most `max`, each tied to its file and line. Errors no rule explains
 *  are skipped, so an empty list means: nothing to add to javac's own message. */
export function compileFixHints(output: string, readText: (path: string) => string | undefined, max = 6, sources?: readonly string[], library?: { bySimple: ReadonlyMap<string, readonly string[]>; complete: boolean }, past?: SourcePast): BuildHint[] {
	const errors = compileErrors(output);
	const out: BuildHint[] = [];
	const texts = new Map<string, string | undefined>();
	// The workspace's other Java sources, read once and only when a rule asks (a type nested in another class, a
	// method another class declares, an import another file has).
	let ws: Workspace | undefined;
	const workspace = (): Workspace => {
		if (!ws) {
			const paths = [...new Set([...(sources ?? []).filter((p) => p.endsWith(".java")).slice(0, 300), ...errors.map((x) => x.path)])];
			ws = { files: paths.flatMap((p) => { const t = readText(p); return t === undefined ? [] : [{ path: p, text: t }]; }), ...(library ? { library: library.bySimple, libraryComplete: library.complete } : {}) };
		}
		return ws;
	};
	const lazy: Workspace = { get files() { return workspace().files; }, ...(library ? { library: library.bySimple, libraryComplete: library.complete } : {}) };
	// Corrected lines so far, by path and line: a second error on a line is hinted against the line the first fix
	// gives, and both hints then name the whole corrected line (`List<ReportRow>` and `java.io.StringBuilder` on one).
	const corrected = new Map<string, { hint: BuildHint; line: string; original: string }>();
	const correctedLine = (fix: string) => /[Ll]ine \d+ becomes `([^`]+)`/.exec(fix)?.[1];
	for (const e of errors) {
		if (!texts.has(e.path)) texts.set(e.path, readText(e.path));
		const key = `${e.path}:${e.line}`;
		let prior = corrected.get(key);
		let text = texts.get(e.path);
		// The same mistake reported twice (`'(' expected` and `')' expected`) has the same hint on the line as written.
		if (prior && hintFor(e, text, errors, lazy) === prior.original) prior = undefined;
		if (prior && text) {
			const ls = text.replace(/\r\n/g, "\n").split("\n");
			ls[e.line - 1] = (/^\s*/.exec(ls[e.line - 1] ?? "")?.[0] ?? "") + prior.line;
			text = ls.join("\n");
		}
		// The line as corrected no longer holds what this error is about: one fix covers both (nemotron adv-focus-r31: the
		// corrected line was then called "the line as it is now fails").
		if (prior && goneWith(e, texts.get(e.path)?.replace(/\r\n/g, "\n").split("\n")[e.line - 1] ?? "", prior.line)) {
			if (!prior.hint.also?.includes(e.line)) prior.hint.also = [...(prior.hint.also ?? []), e.line];
			continue;
		}
		// Before any rule that would import a class of that name, or measure the code against the wrong one.
		const own = ownTypeHint(e, text, errors, past, (name) => declaredType(lazy, name)) ?? declaredTwice(e, text, past) ?? hintFor(e, text, errors, lazy);
		let fix = own ?? messageHelp(e.message, Object.entries(e.detail).map(([k, v]) => `${k}: ${v}`).join("\n"));
		if (!fix) continue;
		// A corrected line is shown only when it could compile as a line: a wrong one is copied (nemotron adv-v10-plan-r18:
		// `…("size"));"size";` went into the model's old_text five times). Then the hint gives the line as it is.
		const proposed = [...fix.matchAll(/(?:[Ll]ine (\d+) becomes|Replace the line with:?|replace the line with|change line (\d+) to) `([^`]+)`/g)].map((m) => ({ line: Number(m[1] ?? m[2] ?? e.line), text: m[3]! }));
		if (text && proposed.some((p) => !p.text.endsWith("…") && !plausibleLine(text!, p.line, p.text))) {
			const src = texts.get(e.path)?.replace(/\r\n/g, "\n").split("\n")[e.line - 1]?.trim();
			fix = `javac reports "${e.message}" on line ${e.line}${src ? `, which is \`${src.length > 160 ? `${src.slice(0, 159)}…` : src}\`` : ""}. There is no certain fix for it: rewrite that line as the statement you mean (replace_lines).`;
		}
		// A parse error after a missing `}` the hints already named is a cascade of it: javac stops where the parser
		// lost its place, which is not where the mistake is (nemotron adv-r17 seq 180: five "rewrite the line" hints for
		// one `}` missing on line 40).
		const parse = /^'[;(){}\[\]]' expected$|^<identifier> expected$|^illegal start of (?:expression|type)$|^not a statement$/.test(e.message);
		const root = out.find((h) => h.path === e.path && h.line < e.line && /missing/.test(h.fix) && /^'[;(){}\[\]]' expected$|^<identifier> expected$|^illegal start of (?:expression|type)$|^not a statement$|declares method|inside another method/.test(h.error) || (h.path === e.path && h.line < e.line && h.fix.startsWith("line ") && /`}` that closes/.test(h.fix)));
		if (parse && root && !/^This follows from/.test(fix)) fix = `This follows from line ${root.line}: the missing \`}\` named there removes this error too.`;
		const now = correctedLine(fix);
		if (prior && now && !prior.line.endsWith("…") && !now.endsWith("…")) {
			prior.hint.fix = prior.hint.fix.replace(`becomes \`${prior.line}\``, `becomes \`${now}\``);
			prior.line = now;
		}
		// One mistake javac reports several times (`'(' expected` and `')' expected` on one line, a class used on five
		// lines and imported nowhere) gets one fix, naming every line it covers.
		const same = out.find((h) => h.fix === fix && h.path === e.path);
		if (same) {
			if (same.line !== e.line && !same.also?.includes(e.line)) same.also = [...(same.also ?? []), e.line];
			continue;
		}
		if (out.length >= max) continue;
		const src = texts.get(e.path)?.replace(/\r\n/g, "\n").split("\n")[e.line - 1]?.trim();
		const hint: BuildHint = { path: e.path, line: e.line, error: e.message, fix, ...(src ? { source: src.length > 160 ? `${src.slice(0, 159)}…` : src } : {}), ...(own ? {} : { general: true as const }) };
		out.push(hint);
		if (now && !corrected.has(key)) corrected.set(key, { hint, line: now, original: fix });
	}
	return out;
}

/** The lines a build's errors touch, numbered from the file as it is now: each error line with 2 around it, then
 *  what its fix changes (a class missing fields: its declaration and the lines constructing it), then `extra` lines
 *  (leftovers the board waits on), merged and capped at `maxLines`. A whole-file write leaves no numbered copy in the
 *  request, and every note addresses the file by line (nemotron adv-v10-plan-r13 T4 read lines 1-250 to find them). */
export function compileExcerpts(output: string, readText: (path: string) => string | undefined, extra: Readonly<Record<string, readonly number[]>> = {}, maxLines = 60): SourceExcerpt[] {
	const errors = compileErrors(output);
	return excerptsAround(errors, readText, extra, maxLines, (add, lines) => {
		// The extra `}` an early-closed class names: shown numbered, so replace_lines can delete it.
		for (const e of errors.filter((x) => /^class, interface, enum, or record expected$/.test(x.message))) {
			const text = lines(e.path)?.join("\n");
			const brace = text ? extraBraceLine(text) : undefined;
			if (brace) add(e.path, brace - 2, brace + 1);
		}
		for (const e of errors) {
			const owner = /^variable \w+ of type\s+([\w.$]+)/.exec(e.detail.location ?? "")?.[1]?.split(/[.$]/).pop();
			const text = lines(e.path)?.join("\n");
			if (!owner || !text || !/^cannot find symbol/.test(e.message)) continue;
			const range = classRange(text, owner);
			if (range) add(e.path, range.from, range.to);
			for (const l of constructionLines(text, owner)) add(e.path, l, l);
		}
	});
}

/** One line per hint, for notes: `File.java line N: fix`. */
export function renderCompileHints(hints: readonly BuildHint[]): string {
	return hints.map((h) => `${h.path.split("/").pop()} line ${h.line}${h.also?.some((n) => n !== h.line) ? ` (and lines ${h.also.filter((n) => n !== h.line).join(", ")})` : ""}: ${h.fix}`).join("\n");
}

/** The type a call site needs from a method it calls: a boolean in a condition (`!m(`, `if (m(`, `&& m(`, `|| m(`, a
 *  `? :` test), the declared type in `T v = m(`. Undefined when the line does not say. */
function returnTypeAt(line: string, name: string): string | undefined {
	const at = `${name}(`;
	if (new RegExp(`(?:!|\\bif\\s*\\(|&&|\\|\\||\\bwhile\\s*\\()\\s*${escapeRe(at)}`).test(line)) return "boolean";
	const decl = new RegExp(`\\b([A-Za-z_][\\w<>\\[\\],. ?]*?)\\s+\\w+\\s*=\\s*${escapeRe(at)}`).exec(line);
	return decl && !/^(?:return|new|else)$/.test(decl[1]!.trim()) ? decl[1]!.trim() : undefined;
}

const NUMBERS = new Set(["byte", "short", "int", "long", "float", "double"]);

/** A JDK method that only answers once another has run: what is true of it here (nemotron adv-focus-r44 T15: `exitCode()` was
 *  answered "Closest: `exitValue()`", the edit put it in the place of `p.waitFor()`, and six tests ended "process hasn't exited"). */
function needsFirst(fqn: string, method: string, on: string, asked: string, lines: readonly string[], line: number): string | undefined {
	const code = blankStringsAndComments(lines.join("\n")).split("\n");
	/** Lines of the same method above this one. */
	const above = (re: RegExp) => { for (let i = line - 2; i >= 0; i--) { const m = re.exec(code[i]!); if (m) return { m, n: i + 1 }; if (/^\s*(?:(?:public|private|protected|static|final|synchronized)\s+)*[\w<>\[\], .?]+\s\w+\s*\([^;]*\)\s*(?:throws [^{]*)?\{\s*$/.test(code[i]!) && !/^\s*(?:if|for|while|switch|try|catch|else|return|new)\b/.test(code[i]!)) return undefined; } return undefined; };
	if (fqn === "java.lang.Process" && method === "exitValue") {
		const kept = above(new RegExp(`\\b(?:int|var)\\s+(\\w+)\\s*=\\s*${on}\\.waitFor\\(\\s*\\)`));
		const src = lines[line - 1] ?? "";
		if (kept) return `\`${kept.m[1]}\` on line ${kept.n} already holds the exit code, which is what \`waitFor()\` returns: change line ${line} to \`${src.replace(new RegExp(`\\b${on}\\.${asked}\\(\\s*\\)`), kept.m[1]!).trim()}\` and leave line ${kept.n} as it is.`;
		const waits = above(new RegExp(`\\b${on}\\.waitFor\\(`));
		return waits
			? `The exit code is \`${on}.exitValue()\`. It throws unless the process has ended, so \`${on}.waitFor(…)\` on line ${waits.n} stays above it.`
			: `\`${on}.waitFor()\` waits for the process to end and returns its exit code. \`exitValue()\` alone throws while the process is running.`;
	}
	if (fqn === "java.util.regex.Matcher" && /^(?:group|start|end)$/.test(method)) {
		const tried = above(new RegExp(`\\b${on}\\.(?:matches|find|lookingAt)\\(`));
		return tried ? undefined : `Closest: \`${method}(…)\`. It throws unless \`${on}.matches()\` or \`${on}.find()\` has returned true before it.`;
	}
	return undefined;
}

/** The type a call has to give: what its line says, or the declared type of the variable it is stored in. */
function neededAt(text: string, src: string, name: string, line: number): string | undefined {
	const said = returnTypeAt(src, name);
	if (said) return said === "var" ? undefined : said;
	const into = new RegExp(`^\\s*(\\w+)\\s*=\\s*${escapeRe(name)}\\s*\\(`).exec(src)?.[1];
	const type = into ? variableDeclaration(blankStringsAndComments(text).split("\n"), into, line)?.type : undefined;
	return type === "var" ? undefined : type;
}

/** The type a method declares to return. */
function resultOf(text: string, m: { name: string; line: number }): string | undefined {
	const head = (text.split("\n")[m.line - 1] ?? "").split(`${m.name}(`)[0]!.trim().replace(/^(?:(?:public|private|protected|static|final|synchronized|abstract)\s+)+/, "").trim();
	return head || undefined;
}

/** The line of the file's top-level class closing `}`: the last line holding only `}`. */
function classCloseLine(text: string, path: string): number | undefined {
	const cls = path.split("/").pop()?.replace(/\.java$/, "");
	if (!cls || !new RegExp(`\\b(?:class|record|enum)\\s+${escapeRe(cls)}\\b`).test(text)) return undefined;
	const code = blankStringsAndComments(text.replace(/\r\n/g, "\n")).split("\n");
	const start = code.findIndex((l) => new RegExp(`\\b(?:class|record|enum)\\s+${escapeRe(cls)}\\b`).test(l));
	let depth = 0;
	let opened = false;
	for (let i = start; i >= 0 && i < code.length; i++) {
		for (const ch of code[i]!) {
			if (ch === "{") { depth++; opened = true; }
			else if (ch === "}" && --depth === 0 && opened) return code[i]!.trim() === "}" ? i + 1 : undefined;
		}
	}
	return undefined;
}

/** The declaration of a local `name` above line `useLine`, as its line text and type (`List<RowData> rows;` → List<RowData>). */
function declarationOf(lines: readonly string[], name: string, useLine: number): { line: number; text: string; type: string } | undefined {
	const re = new RegExp(`^\\s*((?:final\\s+)?[\\w.<>\\[\\], ?]+?)\\s+${name}\\s*;\\s*$`);
	// Above the use line, never the use itself; a statement such as `return rows;` is not a declaration.
	const STATEMENT = /^(?:return|throw|yield|else|case|new|break|continue|assert)$/;
	for (let i = Math.min(useLine, lines.length) - 2; i >= 0; i--) {
		const m = re.exec(lines[i]!);
		const type = m?.[1]!.replace(/^final\s+/, "").trim();
		if (m && type && !STATEMENT.test(type)) return { line: i + 1, text: lines[i]!.trim(), type };
	}
	return undefined;
}

/** What to do about two operands javac cannot combine, by what they are. */
function operandAdvice(operator: string, cause = ""): string {
	const [, first, second] = /first type:\s*(\S+)\s+second type:\s*(\S+)/.exec(cause) ?? [];
	if (!first || !second) return "Look up the type of each side and compare or combine values of one type.";
	const is = `The left side is a \`${first.replace(/^java\.lang\./, "")}\` and the right side a \`${second.replace(/^java\.lang\./, "")}\`.`;
	const text = (t: string) => t === "java.lang.String" || t === "String";
	// What is wrong depends on the operator: `"-h" || "--help"` asks nothing, `a < b` orders, `a - b` counts.
	const yes = (t: string) => /^(?:java\.lang\.)?boolean$/i.test(t);
	if (/^(?:&&|\|\|)$/.test(operator)) return `${is} Each side of \`${operator}\` has to be true or false by itself: ${[first, second].every(yes) ? "one of them is not" : `make a comparison of the side${!yes(first) && !yes(second) ? "s that are" : " that is"} not, such as \`"text".equals(x)\``}.`;
	if (text(first) && text(second)) return /^[<>]=?$/.test(operator) ? `${is} Java orders two texts with \`a.compareTo(b) ${operator} 0\`; if they hold numbers, turn both into numbers first.` : `${is} \`${operator}\` works on numbers: turn both texts into numbers first.`;
	if (text(first) || text(second)) return `${is} One of them has the wrong type for \`${operator}\`: use the number the text stands for, or the text of the number, whichever the line means.`;
	return is;
}
const boxOf = (primitive: string): string => Object.keys(BOXES).find((k) => BOXES[k] === primitive) ?? (primitive === "char" ? "Character" : "Boolean");

const NUMBER_ORDER = ["byte", "short", "int", "long", "float", "double"];
const BOXES: Record<string, string> = { Byte: "byte", Short: "short", Integer: "int", Long: "long", Float: "float", Double: "double" };

/** A number object and a primitive of another type. Java has no cast between them: `(long) x` with a `Double x` is the
 *  same error again (nemotron adv-focus-r29 T39-T43, four turns on a line that was given back as its own fix). */
function numberConversion(from: string, to: string, src: string, line: string): string | undefined {
	const box = from.replace(/^java\.lang\./, "");
	const target = to.replace(/^java\.lang\./, "");
	const becomes = (fixed: string) => `${line} becomes ${quote(fixed, 220)}.`;
	if (BOXES[box] && Object.values(BOXES).includes(target)) {
		const why = `The value on ${line} is a \`${box}\` object, and Java does not convert it to \`${target}\`, with a cast or without:`;
		if (/\bInteger\.compare\s*\(/.test(src) && /^(?:Double|Float|Long)$/.test(box)) return `\`Integer.compare\` takes ints, and ${line} gives it \`${box}\` values. Use \`${box}.compare\`: ${becomes(src.replace(/\bInteger\.compare\s*\(/g, `${box}.compare(`))}`;
		if (/\bcomparing(?:Long|Int)\s*\(/.test(src) && box === "Double") return `${why} use \`comparingDouble\`. ${becomes(src.replace(/\bcomparing(?:Long|Int)\s*\(/, "comparingDouble("))}`;
		const mapped = /\bmapTo(?:Long|Int)\s*\(\s*(\w+)\s*->\s*([\w.]+)\s*\)/.exec(src);
		if (mapped) return `${why} call \`${target}Value()\` on it. ${becomes(src.replace(mapped[0], mapped[0].replace(/([\w.]+)\s*\)$/, `$1.${target}Value())`)))}`;
		const casts = [...src.matchAll(new RegExp(`\\(\\s*${target}\\s*\\)\\s*([A-Za-z_][\\w.]*)(?![\\w.]*\\s*[(\\[])`, "g"))];
		if (casts.length === 1) return `${why} call \`${target}Value()\` on it. ${becomes(src.replace(casts[0]![0], `${casts[0]![1]}.${target}Value()`))}`;
		return `${why} call \`.${target}Value()\` on the value.`;
	}
	if (Object.values(BOXES).includes(box) && BOXES[target]) return `The value on ${line} is a \`${box}\`, and a \`${target}\` object takes only a \`${BOXES[target]}\`: ${NUMBER_ORDER.indexOf(box) < NUMBER_ORDER.indexOf(BOXES[target]!) ? `cast it, \`(${BOXES[target]}) (…)\`; nothing is lost by it` : `give what receives it the type \`${Object.keys(BOXES).find((k) => BOXES[k] === box)}\`; a cast to \`${BOXES[target]}\` can change the number`}.`;
	return undefined;
}
