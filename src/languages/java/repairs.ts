/**
 * Build errors with one mechanical repair that a single corrected line cannot say: a clause to take out, or a word in
 * another file. The hint explains them to the model; this is the edit itself, as whole texts. Undefined whenever the
 * code leaves a choice.
 */
import type { BuildHint, FileRepair, ReadText } from "../types";
import { lastBrace } from "../engine/compile";
import { blankStringsAndComments } from "../../harness/tools/requirementCheck";

/** `files`: the sources a repair may touch. */
export function repairOf(hint: BuildHint, read: ReadText, files: readonly string[]): FileRepair | undefined {
	return ownedName(hint, read, files) ?? openPrivateMethod(hint, read, files) ?? dropUnneededCatch(hint, read, files) ?? narrowCatchFirst(hint, read, files) ?? textBlockLine(hint, read, files) ?? handleInside(hint, read, files) ?? lastBrace(hint, read, files);
}

/** A library's static member called by its name alone, where one class has it: the class goes in front, and its import in. */
function ownedName(hint: BuildHint, read: ReadText, files: readonly string[]): FileRepair | undefined {
	const named = /^`(\w+)` is a static member of `([\w.]+)`/.exec(hint.fix);
	const parts = hint.parts ?? [];
	const lines = named && parts.length && parts.every((p) => p.path === hint.path) && files.includes(hint.path) ? read(hint.path)?.split("\n") : undefined;
	if (!named || !lines) return undefined;
	for (const p of [...parts].sort((a, b) => b.line - a.line)) {
		const now = lines[p.line - 1];
		if (now === undefined || (!p.before && now.trim() !== p.was)) return undefined;
		if (p.before) lines.splice(p.line - 1, 0, ...p.now.replace(/\n$/, "").split("\n"));
		else lines[p.line - 1] = /^\s*/.exec(now)![0] + p.now;
	}
	return { path: hint.path, text: lines.join("\n"), said: `\`${named[1]}\` is \`${named[2]}\`'s, so the class now stands in front of it: ${parts.map((p) => (p.before ? `\`${p.now.trim()}\` was added` : `line ${p.line} is now \`${p.now.slice(0, 160)}\``)).join(", ")}` };
}

/** A checked exception in a method others call: caught in the method, whose declaration stays. The hint says between which lines. */
function handleInside(hint: BuildHint, read: ReadText, files: readonly string[]): FileRepair | undefined {
	const m = /Put `try \{` below line (\d+) and `(\} catch [^`]+)` above line (\d+)/.exec(hint.fix);
	const lines = m && /^unreported exception/.test(hint.error) && files.includes(hint.path) ? read(hint.path)?.split("\n") : undefined;
	if (!m || !lines) return undefined;
	const open = Number(m[1]), close = Number(m[3]);
	const pad = /^\s*/.exec(lines[close - 1] ?? "")![0];
	const unit = /^\s*/.exec(lines.slice(open, close - 1).find((l) => l.trim()) ?? "")![0].slice(pad.length) || "\t";
	const text = lines.slice(open, close - 1);
	// A text block's own lines are its text: moving them would change it.
	const body = text.some((l) => l.includes('"""')) ? text : text.map((l) => (l.trim() ? unit + l : l));
	const caught = m[2]!.split(/(?<=\}) (?=catch)/);
	return { path: hint.path, text: [...lines.slice(0, open), `${pad}${unit}try {`, ...body, `${pad}${unit}${caught.join(" ")}`, ...lines.slice(close - 1)].join("\n"), said: `the body of the method that ends on line ${close} now stands in a \`try\`, and the exceptions its declaration does not name are passed on as one it may throw. Its declaration is as it was, since other code calls it` };
}

/** A catch that can never run because one above it takes a wider type: the narrow one goes first. */
function narrowCatchFirst(hint: BuildHint, read: ReadText, files: readonly string[]): FileRepair | undefined {
	const m = /^exception ([\w.]+) has already been caught$/.exec(hint.error);
	const text = m && files.includes(hint.path) ? read(hint.path) : undefined;
	if (!m || text === undefined) return undefined;
	const lines = text.split("\n");
	const code = blankStringsAndComments(text).split("\n");
	const at = hint.line - 1;
	const clause = /^\s*\}\s*catch\s*\([^)]*\)\s*\{\s*$/;
	if (!clause.test(code[at] ?? "")) return undefined;
	const above = opening(code, at);
	const end = closing(code, at);
	if (above === undefined || end === undefined || !clause.test(code[above]!) || !/^\s*\}/.test(code[end]!)) return undefined;
	return { path: hint.path, text: [...lines.slice(0, above), ...lines.slice(at, end), ...lines.slice(above, at), ...lines.slice(end)].join("\n"), said: `the catch for ${m[1]!.split(".").pop()} now stands before the one of the wider type (lines ${above + 1}-${end + 1}), which used to take it first` };
}

/** Text on the line that opens a text block: it belongs on the next one. */
function textBlockLine(hint: BuildHint, read: ReadText, files: readonly string[]): FileRepair | undefined {
	const text = /^illegal text block open delimiter/.test(hint.error) && files.includes(hint.path) ? read(hint.path) : undefined;
	const lines = text?.split("\n");
	const line = lines?.[hint.line - 1];
	const at = line?.indexOf('"""') ?? -1;
	if (!lines || !line || at < 0 || line.indexOf('"""', at + 3) >= 0) return undefined;
	lines.splice(hint.line - 1, 1, line.slice(0, at + 3), `${/^\s*/.exec(line)![0]}        ${line.slice(at + 3).trimStart()}`);
	return { path: hint.path, text: lines.join("\n"), said: `the text after the opening \`"""\` on line ${hint.line} was put on its own line, where a text block's text begins` };
}

/** A method called from another class but declared private: the one word goes. */
function openPrivateMethod(hint: BuildHint, read: ReadText, files: readonly string[]): FileRepair | undefined {
	const m = /^(\w+)\(.*\) has private access in ([\w.$]+)$/.exec(hint.error);
	if (!m) return undefined;
	const owner = m[2]!.split(/[.$]/).pop()!;
	const owners = files.filter((f) => f.split("/").pop() === `${owner}.java`);
	const text = owners.length === 1 ? read(owners[0]!) : undefined;
	if (text === undefined) return undefined;
	const lines = text.split("\n");
	const code = blankStringsAndComments(text).split("\n");
	const declared = code.flatMap((l, i) => (new RegExp(`^\\s*(?:[\\w@]+\\s+)*private\\s[^;={}(]*\\b${m[1]}\\s*\\(`).test(l) ? [i] : []));
	// Two private overloads: the error does not say which of them the harness may open.
	if (declared.length !== 1) return undefined;
	const at = declared[0]!;
	lines[at] = lines[at]!.replace(/\bprivate\s+/, "");
	return { path: owners[0]!, text: lines.join("\n"), said: `\`private\` was taken off \`${m[1]}\` (line ${at + 1}), which ${hint.path.split("/").pop()} calls` };
}

/** A catch for a checked exception nothing in its try throws: the clause goes, and the try with it when nothing else needs it. */
function dropUnneededCatch(hint: BuildHint, read: ReadText, files: readonly string[]): FileRepair | undefined {
	const m = /^exception ([\w.]+) is never thrown in body of corresponding try statement$/.exec(hint.error);
	const text = m && files.includes(hint.path) ? read(hint.path) : undefined;
	if (!m || text === undefined) return undefined;
	const lines = text.split("\n");
	const code = blankStringsAndComments(text).split("\n");
	const at = hint.line - 1;
	// A multi-catch (`A | B`) keeps its other type, which is a different edit.
	const clause = /^(\s*)\}\s*catch\s*\(\s*(?:final\s+)?([\w.]+)\s+\w+\s*\)\s*\{\s*$/.exec(code[at] ?? "");
	if (!clause || clause[2]!.split(".").pop() !== m[1]!.split(".").pop()) return undefined;
	const end = closing(code, at);
	const start = opening(code, at);
	if (end === undefined || start === undefined) return undefined;
	const said = `the catch for ${clause[2]} was taken out (lines ${hint.line}-${end + 1}), since nothing in its try throws it`;
	const done = (out: string[], more = ""): FileRepair => ({ path: hint.path, text: out.join("\n"), said: said + more });
	const last = code[end]!.trim();
	// Another clause follows on the closing line: that line's `}` now closes the try.
	if (/^\}\s*(?:catch\b|finally\b)/.test(last)) return done([...lines.slice(0, at), ...lines.slice(end)]);
	if (last !== "}") return undefined;
	const after = code.slice(end + 1).find((l) => l.trim());
	if (after && /^\s*(?:catch|finally)\b/.test(after)) return undefined;
	const opener = code[start]!.trim();
	if (/^\}\s*catch\b/.test(opener) || /^try\s*\(/.test(opener)) return done([...lines.slice(0, at), `${clause[1]}}`, ...lines.slice(end + 1)]);
	if (opener !== "try {") return undefined;
	const body = lines.slice(start + 1, at);
	if (clashes(code.slice(start + 1, at), code.slice(end + 1))) return undefined;
	const outer = /^\s*/.exec(lines[start]!)![0];
	const inner = /^\s*/.exec(body.find((l) => l.trim()) ?? "")![0];
	const unit = inner.startsWith(outer) ? inner.slice(outer.length) : "";
	const moved = body.map((l) => (unit && l.startsWith(outer + unit) ? outer + l.slice(outer.length + unit.length) : l));
	return done([...lines.slice(0, start), ...moved, ...lines.slice(end + 1)], `; its \`try {\` (line ${start + 1}) went too and the body stays`);
}

/** The line of the `}` closing the last `{` on `line`. Lines counted from 0. */
function closing(code: readonly string[], line: number): number | undefined {
	let depth = 0;
	for (let n = line; n < code.length; n++) {
		for (let k = n === line ? code[n]!.lastIndexOf("{") : 0; k < code[n]!.length; k++) {
			if (code[n]![k] === "{") depth++;
			else if (code[n]![k] === "}" && --depth === 0) return n;
		}
	}
	return undefined;
}

/** The line of the `{` that the first `}` on `line` closes. */
function opening(code: readonly string[], line: number): number | undefined {
	let depth = 0;
	for (let n = line; n >= 0; n--) {
		for (let k = n === line ? code[n]!.indexOf("}") : code[n]!.length - 1; k >= 0; k--) {
			if (code[n]![k] === "}") depth++;
			else if (code[n]![k] === "{" && --depth === 0) return n;
		}
	}
	return undefined;
}

/** A name the body declares that the rest of the enclosing block declares too: without the try they are one scope. */
function clashes(body: readonly string[], rest: readonly string[]): boolean {
	const names = new Set<string>();
	let depth = 0;
	for (const l of body) {
		const name = depth === 0 ? /^\s*(?:final\s+)?[A-Za-z_][\w.<>\[\], ?]*[\s\]>]([A-Za-z_]\w*)\s*(?:=[^=]|;)/.exec(l)?.[1] : undefined;
		if (name && !/^\s*(?:return|throw)\b/.test(l)) names.add(name);
		for (const c of l) depth += c === "{" ? 1 : c === "}" ? -1 : 0;
	}
	depth = 0;
	for (const l of rest) {
		for (const name of names) if (new RegExp(`[\\w>\\]]\\s+${name}\\s*(?:=[^=]|;|:|,|\\))`).test(l) && !/^\s*return\b/.test(l)) return true;
		for (const c of l) depth += c === "{" ? 1 : c === "}" ? -1 : 0;
		if (depth < 0) break;
	}
	return false;
}
