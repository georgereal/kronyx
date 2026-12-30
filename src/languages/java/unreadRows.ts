/**
 * Collections a Java `main` fills and never reads (nemotron adv-v10-plan-r23: `main` read every row into `allRows` and
 * returned; no sort, --top, print or summary existed, every run printed no rows, and Next said only "It printed
 * nothing. Change the code so it does what r1 says" for four turns while the model hunted a CSV-parsing bug). A fact
 * about the file as it is, never a guess: reported only when every use after the declaration is a fill.
 */

export interface UnreadCollection {
	name: string;
	/** 1-based line of its declaration in main. */
	declared: number;
	/** Lines in main that fill it (`.add(` or passing it to a method that only adds to it). */
	filled: number[];
	/** Line of main's closing `}`. */
	mainEnd: number;
}

/** Text with string literals, char literals and comments blanked to spaces, so brackets and names are code only. */
function blank(text: string): string {
	return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, (m) => m.replace(/[^\n]/g, " "));
}

/** The body of the method declared at `start` (0-based line): its lines, from the declaration to its closing `}`. */
function bodyRange(code: string[], start: number): { from: number; to: number } | undefined {
	let depth = 0;
	let opened = false;
	for (let i = start; i < code.length; i++) {
		for (const ch of code[i]!) {
			if (ch === "{") { depth++; opened = true; }
			else if (ch === "}" && --depth === 0 && opened) return { from: start, to: i };
		}
	}
	return undefined;
}

const FILL = /^\s*\.\s*(?:add|addAll|put|putAll|offer|push)\s*\(/;

export function unreadCollections(text: string): UnreadCollection[] {
	const code = blank(text).split("\n");
	const mainAt = code.findIndex((l) => /\bpublic\s+static\s+void\s+main\s*\(/.test(l));
	if (mainAt < 0) return [];
	const main = bodyRange(code, mainAt);
	if (!main) return [];
	// The file's methods and their parameter names, to judge a collection passed to one of them.
	const methods = new Map<string, { params: string[]; range: { from: number; to: number } }>();
	code.forEach((l, i) => {
		const m = /^\s*(?:(?:public|private|protected|static|final)\s+)*[\w<>[\],.? ]+?\s+(\w+)\s*\(([^)]*)\)\s*(?:throws[^{]*)?\{/.exec(l);
		if (!m || /^(?:if|for|while|switch|catch|main)$/.test(m[1]!)) return;
		const range = bodyRange(code, i);
		if (range) methods.set(m[1]!, { params: m[2]!.split(",").map((p) => p.trim().split(/\s+/).pop() ?? "").filter(Boolean), range });
	});
	// A parameter the method only adds to.
	const onlyAdds = (method: string, index: number): boolean => {
		const m = methods.get(method);
		const param = m?.params[index];
		if (!m || !param) return false;
		const uses = [...code.slice(m.range.from + 1, m.range.to + 1).join("\n").matchAll(new RegExp(`\\b${param}\\b`, "g"))];
		const after = code.slice(m.range.from + 1, m.range.to + 1).join("\n");
		// `if (!seen.add(code))` reads the set through add's answer: a fill only as a statement of its own.
		return uses.length > 0 && uses.every((u) => FILL.test(after.slice(u.index! + param.length)) && /(?:^|[;{}\n]|\belse)\s*$/.test(after.slice(0, u.index)));
	};
	const out: UnreadCollection[] = [];
	for (let i = main.from + 1; i < main.to; i++) {
		const d = /\b(?:List|ArrayList|LinkedList|Set|HashSet|LinkedHashSet|TreeSet|Map|HashMap|LinkedHashMap|TreeMap|Collection|Deque|ArrayDeque)\s*<[^;=]*>\s+(\w+)\s*=\s*new\b/.exec(code[i]!);
		if (!d) continue;
		const name = d[1]!;
		const filled: number[] = [];
		let read = false;
		for (let j = i; j <= main.to && !read; j++) {
			const line = code[j]!;
			for (const u of line.matchAll(new RegExp(`\\b${name}\\b`, "g"))) {
				if (j === i) continue; // the declaration
				// `if (!seen.add(x))` reads the set through add's result: a fill only as a statement of its own.
				const lead = line.slice(0, u.index).trimEnd();
				if (FILL.test(line.slice(u.index! + name.length)) && (lead === "" || /[;{}]$/.test(lead) || /\belse$/.test(lead))) { filled.push(j + 1); continue; }
				// Passed as an argument: which call, which position.
				const before = line.slice(0, u.index);
				const call = /(\w+)\s*\(([^()]*)$/.exec(before);
				if (call && /^\s*[,)]/.test(line.slice(u.index! + name.length))) {
					const index = call[2]!.split(",").length - 1;
					if (onlyAdds(call[1]!, index)) { filled.push(j + 1); continue; }
				}
				read = true;
				break;
			}
		}
		if (!read && filled.length) out.push({ name, declared: i + 1, filled: [...new Set(filled)], mainEnd: main.to + 1 });
	}
	return out;
}

/** The fact in words, for a failing check that printed no rows. */
export function renderUnread(path: string, u: UnreadCollection): string {
	const fills = u.filled.length === 1 ? `line ${u.filled[0]}` : `lines ${u.filled.slice(0, 4).join(", ")}`;
	return ` In ${path.split("/").pop()}, \`main\` fills \`${u.name}\` (declared at line ${u.declared}, filled at ${fills}) and nothing reads it afterwards, so nothing it holds reaches the output: no code sorts, cuts or prints it. Write the code that uses \`${u.name}\` in \`main\`, after it is filled and before \`main\`'s closing \`}\` at line ${u.mainEnd}.`;
}

export interface UnreadLocal {
	name: string;
	/** 1-based line of its declaration. */
	declared: number;
	/** 1-based lines that only fill it (`name.add(…)`, `name.addAll(…)`). */
	filled: number[];
}

/** Locals a method fills and never reads: every later mention of the name is a fill (review of r39: `cmd` was built with
 *  `cmd.add(...)` in the test's `capture` helper and never passed to ProcessBuilder). Only List/Set/Map-style locals
 *  declared with `new`; a use of the name in any other form counts as a read. */
export function unreadLocals(text: string): UnreadLocal[] {
	const code = blank(text).split("\n");
	const out: UnreadLocal[] = [];
	const decl = /\b(?:List|ArrayList|Set|HashSet|Map|HashMap|Deque|ArrayDeque)\s*(?:<[^=;]*>)?\s+(\w+)\s*=\s*new\b/;
	for (let i = 0; i < code.length; i++) {
		const m = decl.exec(code[i]!);
		if (!m) continue;
		const name = m[1]!;
		// The block the declaration sits in: from it to the first line that closes the enclosing brace.
		let depth = 0;
		let to = -1;
		for (let j = i; j < code.length && to < 0; j++) {
			for (const ch of code[j]!) {
				if (ch === "{") depth++;
				else if (ch === "}" && --depth < 0) { to = j; break; }
			}
		}
		const body = { from: i, to: to < 0 ? code.length - 1 : to };
		const mention = new RegExp(`\\b${name}\\b`);
		const fills: number[] = [];
		let read = false;
		for (let j = i + 1; j <= body.to; j++) {
			const line = code[j]!;
			if (!mention.test(line)) continue;
			if (new RegExp(`\\b${name}\\s*\\.\\s*(?:add|addAll|put|putAll|offer|push)\\s*\\(`).test(line)) {
				// A fill that also reads the name in the same statement (`cmd.add(cmd.size())`) is a read.
				if (line.replace(new RegExp(`\\b${name}\\s*\\.\\s*(?:add|addAll|put|putAll|offer|push)\\s*\\(`), "").match(mention)) read = true;
				fills.push(j + 1);
			} else read = true;
		}
		if (!read && fills.length) out.push({ name, declared: i + 1, filled: fills });
	}
	return out;
}

/** Calls `main` makes to a method of this file whose body holds no code: they do nothing. In adv-focus-r29 the
 *  no-argument run called `processInput(…)`, emptied by a rewrite, and printed nothing for the whole run. */
export function emptyCalls(path: string, text: string): string[] {
	const code = blank(text).split("\n");
	const mainAt = code.findIndex((l) => /\bpublic\s+static\s+void\s+main\s*\(/.test(l));
	const main = mainAt < 0 ? undefined : bodyRange(code, mainAt);
	if (!main) return [];
	return code.flatMap((l, i) => {
		const name = /^\s*(?:(?:public|private|protected|static|final)\s+)+void\s+(\w+)\s*\([^)]*\)\s*(?:throws[^{]*)?\{/.exec(l)?.[1];
		const range = name && name !== "main" ? bodyRange(code, i) : undefined;
		if (!range || code.slice(i, range.to + 1).join("\n").replace(/^[^{]*\{/, "").replace(/\}\s*$/, "").trim()) return [];
		const at = code.findIndex((c, k) => k > main.from && k < main.to && new RegExp(`(?<![\\w.])${name}\\s*\\(`).test(c));
		return at < 0 ? [] : [` In ${path.split("/").pop()}, \`main\` calls \`${name}(…)\` at line ${at + 1}, and that method (lines ${i + 1}-${range.to + 1}) holds no code, so the call does nothing. Write what it has to do, or call the code that does it.`];
	});
}
